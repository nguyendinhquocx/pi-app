import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppEvent } from '@shared/app-events'
import type { TurnPatch } from '@shared/remote'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import { UiRouter } from '../ui-router'
import type { HubClient } from '../session-hub'
import { SessionHub } from '../session-hub'
import { FakeHost } from '../testing/fake-host'
import { registeredExternalChangeTargetCount, startSessionFileWatcher, stopSessionFileWatcher } from '../session-file-watcher'
import { canonicalTranscriptPathHashSync } from '../tui-bridge-client'
import type { HostTimelineItem } from '../host-port'

/**
 * External (file-watcher) reconcile over a FakeHost plus REAL temp files, so stamps carry a
 * real mtime: running derivation depends on file inactivity, not just item shapes.
 */

let dir: string
let host: FakeHost
let ui: UiRouter
let hub: SessionHub
let clock = 0
let fileSeq = 0
const now = (): number => clock

class FakeClient implements HubClient {
  readonly id: string
  readonly events: Array<{ m: string; p: unknown }> = []
  readonly patches: TurnPatch[] = []
  constructor(id: string) {
    this.id = id
  }
  sendEvent(m: string, p: unknown): void {
    this.events.push({ m, p })
  }
  queuePatches(_key: string, patches: TurnPatch[]): void {
    this.patches.push(...patches)
  }
}

function mkItems(turns: Array<{ user: string; answer?: string; stop?: boolean; entryId?: string; tools?: string[] }>): HostTimelineItem[] {
  const items: HostTimelineItem[] = []
  let e = 0
  for (const t of turns) {
    const entryId = t.entryId ?? `e${++e}`
    items.push({ id: `h-${entryId}`, type: 'user-message', text: t.user, sessionEntryId: entryId, timestamp: 1000 + e })
    for (const tool of t.tools ?? []) {
      items.push({ id: `h-${entryId}-t${items.length}`, type: 'tool-call', toolCallId: `call-${entryId}-${items.length}`, toolName: tool, toolArgs: {}, toolOutput: 'ok', timestamp: 1000 + e })
    }
    if (t.answer !== undefined) {
      items.push({
        id: `h-${entryId}-a`,
        type: 'assistant-message',
        text: t.answer,
        sessionEntryId: `${entryId}-a`,
        timestamp: 1000 + e,
        ...(t.stop === false ? {} : { stopReason: 'stop' }),
      })
    }
  }
  return items
}

/** Register a session on the fake host AND create the real file (with explicit mtime) for stats. */
async function addSession(items: HostTimelineItem[], mtimeMs: number): Promise<string> {
  const projectId = dir
  const file = join(projectId, '.pi', 'sessions', `ext-${++fileSeq}.jsonl`)
  host.sessions.set(file, {
    row: { sessionFile: file, projectId, title: 'ext', createdAt: 1, updatedAt: 1, firstMessage: items[0]?.text },
    items,
    running: false,
    model: 'm',
    thinking: 'high',
  })
  await mkdir(join(projectId, '.pi', 'sessions'), { recursive: true })
  await writeFile(file, items.map((i) => JSON.stringify(i)).join('\n') || '\n', 'utf8')
  await utimes(file, new Date(mtimeMs), new Date(mtimeMs))
  return file
}

async function touch(file: string, items: HostTimelineItem[], mtimeMs: number): Promise<void> {
  const s = host.sessions.get(file)
  if (s) s.items = items
  await writeFile(file, items.map((i) => JSON.stringify(i)).join('\n'), 'utf8')
  await utimes(file, new Date(mtimeMs), new Date(mtimeMs))
}

function slotEvent(file: string, partial: Partial<AppEvent> & Pick<AppEvent, 'type'>): AppEvent {
  return { seq: 1, workspaceId: dir, sessionFile: file, timestamp: clock, ...partial } as AppEvent
}

const upserts = (client: FakeClient): Array<Extract<TurnPatch, { op: 'turn.upsert' }>> =>
  client.patches.filter((p): p is Extract<TurnPatch, { op: 'turn.upsert' }> => p.op === 'turn.upsert')
const resets = (client: FakeClient): Array<Extract<TurnPatch, { op: 'timeline.reset' }>> =>
  client.patches.filter((p): p is Extract<TurnPatch, { op: 'timeline.reset' }> => p.op === 'timeline.reset')
const settles = (client: FakeClient): Array<Extract<TurnPatch, { op: 'turn.settle' }>> =>
  client.patches.filter((p): p is Extract<TurnPatch, { op: 'turn.settle' }> => p.op === 'turn.settle')

/** Keep the external callback result protocol out of the behavior-focused assertions. */
async function reconcile(file: string) {
  const result = await hub.onExternalChange(file)
  return result.status === 'processed' ? result.signal ?? null : null
}

async function refreshRowsQuiet(): Promise<void> {
  await (hub as unknown as { refreshRowsQuiet(): Promise<void> }).refreshRowsQuiet()
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lix-hub-ext-'))
  host = new FakeHost({ projects: [dir] })
  ui = new UiRouter(host, () => {})
  // Fake agent dir: writer-owner resolution (running derivation) must never see the real
  // lease registry from the developer machine; tests write lease files under dir/agent.
  hub = new SessionHub(host, ui, () => [dir], now, { agentDir: () => join(dir, 'agent') })
  clock = 1000
})

/** Terminal turn + persisted compaction entry as the tail (a completed compaction appends this). */
function mkCompactionTailItems(): HostTimelineItem[] {
  const items = mkItems([{ user: 'hi', answer: 'done' }])
  items.push({ id: 'h-compaction', type: 'compaction', text: 'summary', timestamp: 2000 })
  return items
}

/** Write an open lease for `file` under the fake agent dir (pidAlive rides on process.pid).
 *  `heartbeatAtMs` writes the SDK heartbeat field; omitting it models a non-strict owner
 *  (or a heartbeat that never landed) whose `writer_state` proves nothing about recency. */
async function writeLease(file: string, pid: number, opts?: { writerState?: string; heartbeatAtMs?: number; processStartUtc?: string }): Promise<void> {
  const leasesDir = join(dir, 'agent', 'session-open-leases', 'leases')
  await mkdir(leasesDir, { recursive: true })
  await writeFile(join(leasesDir, 'lease-1.json'), JSON.stringify({
    lease_id: 'lease-1',
    session_id: 'sess-1',
    path_hash: canonicalTranscriptPathHashSync(file),
    runtime: 'desktop',
    build_hash: 'build',
    opened_at: '2026-12-10T00:00:00.000000Z',
    pid,
    process_start_utc: opts?.processStartUtc ?? 'UNKNOWN',
    lease_state: 'open',
    owner_kind: 'lix-worker',
    owner_epoch: 1,
    writer_state: opts?.writerState ?? 'idle',
    ...(opts?.heartbeatAtMs !== undefined ? { heartbeat_utc: new Date(opts.heartbeatAtMs).toISOString() } : {}),
  }), 'utf8')
}

afterEach(async () => {
  hub.dispose()
  hub.disposeExternalWatch()
  host.dispose()
  await rm(dir, { recursive: true, force: true })
})

describe('SessionHub external session-list invalidation', () => {
  it('notifies the desktop once when external sessions are added, even with no remote list watcher', async () => {
    await hub.listSummaries(dir) // establish an empty-row baseline
    expect(host.calls.sessionsNotified).toEqual([])

    const file = await addSession(mkItems([{ user: 'new TUI session', answer: 'hello' }]), 1000)
    await hub.listSummaries(dir)
    expect(host.calls.sessionsNotified).toEqual([dir])

    host.sessions.delete(file)
    await hub.listSummaries(dir)
    expect(host.calls.sessionsNotified).toEqual([dir, dir])
  })

  it('coalesces existing title changes into one project-scoped desktop refresh', async () => {
    const first = await addSession(mkItems([{ user: 'first', answer: 'hello' }]), 1000)
    const second = await addSession(mkItems([{ user: 'second', answer: 'hello' }]), 1000)
    await hub.listSummaries(dir)
    host.calls.sessionsNotified.length = 0

    const firstSession = host.sessions.get(first)
    const secondSession = host.sessions.get(second)
    if (!firstSession || !secondSession) throw new Error('test sessions missing')
    firstSession.row.title = 'renamed first'
    secondSession.row.title = 'renamed second'
    await refreshRowsQuiet()

    expect(host.calls.sessionsNotified).toEqual([dir])
    await refreshRowsQuiet()
    expect(host.calls.sessionsNotified).toEqual([dir])
  })

  it('does not notify for an unchanged empty workspace', async () => {
    await hub.listSummaries(dir)
    await hub.listSummaries(dir)

    expect(host.calls.sessionsNotified).toEqual([])
  })

  it('does not re-list for transcript appends whose only session-row change is updatedAt', async () => {
    const file = await addSession(mkItems([{ user: 'existing', answer: 'first' }]), 1000)
    await hub.listSummaries(dir)
    host.calls.sessionsNotified.length = 0

    await touch(file, mkItems([{ user: 'existing', answer: 'updated transcript' }]), 2000)
    const session = host.sessions.get(file)
    if (!session) throw new Error('test session missing')
    // Production listSessions derives updatedAt from the last message timestamp, so an append
    // changes the row even though its membership/title are unchanged.
    session.row.updatedAt = 2000
    await refreshRowsQuiet()

    expect(host.calls.sessionsNotified).toEqual([])
  })

  it('does not re-list for firstMessage-only row changes', async () => {
    const file = await addSession(mkItems([{ user: 'existing', answer: 'first' }]), 1000)
    await hub.listSummaries(dir)
    host.calls.sessionsNotified.length = 0

    const session = host.sessions.get(file)
    if (!session) throw new Error('test session missing')
    session.row.firstMessage = 'changed preview'
    await refreshRowsQuiet()

    expect(host.calls.sessionsNotified).toEqual([])
  })

  it('does not emit desktop refreshes when overlapping list scans with updatedAt changes resolve out of order', async () => {
    await addSession(mkItems([{ user: 'existing', answer: 'first' }]), 1000)
    await hub.listSummaries(dir)
    host.calls.sessionsNotified.length = 0

    const rows = await host.listSessions(dir)
    const olderRows = rows.map((row) => ({ ...row, updatedAt: 2000 }))
    const newerRows = rows.map((row) => ({ ...row, updatedAt: 3000 }))
    let resolveOlder: ((value: typeof rows) => void) | undefined
    let resolveNewer: ((value: typeof rows) => void) | undefined
    let calls = 0
    host.listSessions = async () => {
      calls++
      return new Promise<typeof rows>((resolve) => {
        if (calls === 1) resolveOlder = resolve
        else resolveNewer = resolve
      })
    }

    const olderScan = hub.listSummaries(dir)
    const newerScan = hub.listSummaries(dir)
    expect(calls).toBe(2)
    resolveNewer?.(newerRows)
    await newerScan
    resolveOlder?.(olderRows)
    await olderScan

    expect(host.calls.sessionsNotified).toEqual([])
  })

  it('skips an overlapping quiet refresh for the same workspace', async () => {
    const file = await addSession(mkItems([{ user: 'existing', answer: 'first' }]), 1000)
    await hub.listSummaries(dir)
    host.calls.sessionsNotified.length = 0

    const rows = await host.listSessions(dir)
    let calls = 0
    let resolveRows: ((value: typeof rows) => void) | undefined
    host.listSessions = async () => {
      calls++
      return new Promise<typeof rows>((resolve) => { resolveRows = resolve })
    }

    const first = refreshRowsQuiet()
    const overlapping = refreshRowsQuiet()
    expect(calls).toBe(1) // the per-project refreshing guard drops the overlapping timer tick

    resolveRows?.(rows.map((row) => row.sessionFile === file ? { ...row, title: 'renamed during scan' } : row))
    await Promise.all([first, overlapping])
    expect(host.calls.sessionsNotified).toEqual([dir])
  })
})

describe('SessionHub external reconcile', () => {
  it('a snapshot seeds the full baseline so the first watcher tick never appends older turns after the tail', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }, { user: 'go', answer: 'done' }]), 1000)
    const client = new FakeClient('c1')
    const open = await hub.open(client, file)
    expect(open.kind).toBe('snapshot')
    expect(open.turns?.map((t) => t.user.text)).toEqual(['hi', 'go'])

    const signal = await reconcile(file)
    expect(signal).toEqual({ sessionFile: file, running: false })
    // Snapshot already gave these turns; watcher must not append duplicate/older upserts.
    expect(upserts(client)).toHaveLength(0)
  })

  it('an entry with no prior snapshot seeds an empty baseline by publishing all turns once', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }, { user: 'go', answer: 'done' }]), 1000)
    const signal = await reconcile(file)
    expect(signal?.running).toBe(false)
    // No client had a snapshot: first reconcile publishes the full state to the ring.
    const entryClient = new FakeClient('c1')
    const open = await hub.open(entryClient, file, { epoch: hub.epoch, seq: 0 })
    expect(open.kind).toBe('replay')
    const patches = (open as { patches?: TurnPatch[] }).patches ?? []
    expect(patches.filter((p) => p.op === 'turn.upsert')).toHaveLength(2)
  })

  it('a new turn in the file publishes exactly one upsert for that turn', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file) // seed baseline
    client.patches.length = 0

    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'more', answer: 'second' }]), 4000)
    clock = 4000
    const signal = await reconcile(file)
    expect(signal?.running).toBe(false)
    expect(upserts(client)).toHaveLength(1)
    expect(upserts(client)[0].turn.user.text).toBe('more')
  })

  it('an edited turn publishes one upsert, no reset (anchor still present)', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file)
    client.patches.length = 0

    await touch(file, mkItems([{ user: 'hi', answer: 'hello EDITED with tools', tools: ['read'] }]), 4000)
    clock = 4000
    await reconcile(file)
    expect(resets(client)).toHaveLength(0)
    expect(upserts(client)).toHaveLength(1)
  })

  it('a structural change (history shrank / anchor vanished) publishes timeline.reset', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }, { user: 'go', answer: 'done' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file) // baseline has 2 turns
    client.patches.length = 0

    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }]), 4000) // rewound: 1 turn left
    clock = 4000
    await reconcile(file)
    expect(resets(client)).toHaveLength(1)
    expect(upserts(client)).toHaveLength(0)
    // The baseline now mirrors the reset state: the next reconcile publishes nothing.
    client.patches.length = 0
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }]), 5000)
    clock = 5000
    await reconcile(file)
    expect(client.patches).toHaveLength(0)
  })

  it('skips the entry while a slot is actively streaming (running), then recovers after 60s', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file)
    client.patches.length = 0

    // Slot takes over at t=2000.
    hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' }))
    client.patches.length = 0
    clock = 2500
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'slot', answer: 'slot work', stop: false }]), 2500)
    const skipped = await reconcile(file)
    expect(skipped).toBeNull()
    expect(client.patches).toHaveLength(0)

    // Slot quiet for >60s (crashed without an idle event): external reconciles from disk.
    clock = 62_000
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'slot', answer: 'slot work' }]), 62_000)
    const signal = await reconcile(file)
    expect(signal).not.toBeNull()
    expect(upserts(client)).toHaveLength(1) // the slot turn, now complete on disk
  })

  it('keeps a live slot protected after 60s silence and only recovers once the worker is gone', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const stored = host.sessions.get(file)
    if (!stored) throw new Error('test session missing')
    stored.running = true
    const client = new FakeClient('c1')
    const open = await hub.open(client, file)
    expect(open.state?.running).toBe(true)
    expect(await reconcile(file)).toBeNull() // authoritative liveState protects the slot
    client.patches.length = 0

    hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' }))
    client.patches.length = 0
    clock = 2500
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'slot', answer: 'thinking', stop: false }]), 2500)
    expect(await reconcile(file)).toBeNull() // recent slot event

    clock = 62_500 // >60s event silence and >90s of external-running threshold
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'slot', answer: 'still thinking', stop: false }]), 62_500)
    expect(await reconcile(file)).toBeNull() // worker is still live; do not clear its live turn
    expect(client.patches).toHaveLength(0)

    stored.running = false // slot crashed; no worker owns the file now
    clock = 63_000
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'slot', answer: 'finished on disk' }]), 63_000)
    const recovered = await reconcile(file)
    expect(recovered?.running).toBe(false)
    expect(upserts(client).some((p) => p.turn.answer === 'finished on disk')).toBe(true)
  })

  it('skips while a live turn is open, and right after a slot settle (no duplicate publish)', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file)
    client.patches.length = 0

    hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' }))
    hub.onAppEvent(slotEvent(file, { type: 'message', role: 'user', phase: 'start', text: 'live' }))
    hub.onAppEvent(slotEvent(file, { type: 'message', role: 'user', phase: 'end', sessionEntryId: 'e2' }))
    hub.onAppEvent(slotEvent(file, { type: 'message', role: 'assistant', phase: 'delta', text: 'pending', contentKind: 'text' }))
    clock = 2000
    // Live turn is open (running): external file change is skipped.
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'live', answer: 'pending', stop: false }]), 2000)
    expect(await reconcile(file)).toBeNull()

    // Slot settles properly (idle event): baseline already carries the settle.
    hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'idle', settled: true }))
    client.patches.length = 0
    clock = 2500
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'live', answer: 'pending' }]), 2500)
    expect(await reconcile(file)).toBeNull() // 60s window after the settle
    expect(client.patches).toHaveLength(0) // no duplicate publish

    clock = 61_500 // window over: reconcile runs, content matches the baseline → no patches
    await reconcile(file)
    expect(client.patches).toHaveLength(0)
  })

  it('a slot turn that never sent idle (crash) settles from disk after the window', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file)
    client.patches.length = 0

    // Phone started a slot turn; worker wrote the assistant leaf then crashed (no idle event).
    hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' }))
    hub.onAppEvent(slotEvent(file, { type: 'message', role: 'user', phase: 'start', text: 'from phone' }))
    hub.onAppEvent(slotEvent(file, { type: 'message', role: 'user', phase: 'end', sessionEntryId: 'e2' }))
    clock = 2000
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'from phone', answer: 'written then crashed' }]), 2000)

    client.patches.length = 0 // count only what THIS reconcile publishes
    clock = 62_000
    const signal = await reconcile(file)
    expect(signal?.running).toBe(false)
    expect(settles(client)).toHaveLength(1)
    expect(settles(client)[0].status).toBe('done')
    expect(upserts(client)).toHaveLength(1) // authoritative final text missing from the live slot baseline
    expect(upserts(client)[0].turn.answer).toBe('written then crashed')
    // The stale running flag is also cleared on the wire (full state publish).
    const state = client.patches.find((p) => p.op === 'session.state')
    expect(state && state.op === 'session.state' && state.state.running).toBe(false)
  })

  it('open/enrich reads do not break the baseline (history cache eviction)', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file) // seed baseline for our entry
    client.patches.length = 0

    // Force >40 other entries through loadHistoryTurns so the history cache evicts ours.
    const other = new FakeClient('c2')
    for (let i = 0; i < 45; i++) {
      const f = await addSession(mkItems([{ user: `t${i}`, answer: `a${i}` }]), 1000 + i)
      await hub.open(other, f)
    }

    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'new', answer: 'fresh' }]), 5000)
    clock = 5000
    await reconcile(file)
    expect(upserts(client)).toHaveLength(1) // baseline survived the eviction: only the new turn
    expect(upserts(client)[0].turn.user.text).toBe('new')
  })

  it('warm reconnect after no subscribers replays the ring fed by external changes', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const a = new FakeClient('a')
    const openA = await hub.open(a, file)
    expect(openA.kind).toBe('snapshot')
    await reconcile(file) // baseline seed
    const cursorSeq = a.patches.at(-1)?.seq ?? openA.seq
    a.patches.length = 0

    hub.close(a, file) // phone leaves; the entry (and ring) stays in the map
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'quiet1', answer: 'one' }]), 4000)
    clock = 4000
    await reconcile(file)
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'quiet1', answer: 'one' }, { user: 'quiet2', answer: 'two' }]), 5000)
    clock = 5000
    await reconcile(file)

    const b = new FakeClient('b')
    const openB = await hub.open(b, file, { epoch: hub.epoch, seq: cursorSeq })
    expect(openB.kind).toBe('replay')
    const patches = (openB as { patches?: TurnPatch[] }).patches ?? []
    expect(patches.filter((p) => p.op === 'turn.upsert')).toHaveLength(2) // quiet1 + quiet2 replayed
  })

  describe('running derivation (raw items + mtime)', () => {
    it('user-only turn tail with a fresh mtime is running', async () => {
      const file = await addSession(mkItems([{ user: 'typing…', answer: undefined }]), 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 3000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('tool-call tail mid-turn with a fresh mtime is running', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 3000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('a terminal assistant tail is idle', async () => {
      const file = await addSession(mkItems([{ user: 'hi', answer: 'done' }]), 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 3000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(false)
    })

    it('long-running turn with a live writer stays running long past the 90s file-silence backstop', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 1000)
      await writeLease(file, process.pid)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 1000 + 10 * 60_000 // thinking / long tool call: nothing appended for 10 minutes
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
      // Ticks keep it running while the writer lives — no idle flip signal.
      expect(await hub.onWatchTick(new Map())).toEqual([])
    })

    it('crash mid-turn: stale lease record from a dead pid does not keep the session running', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 1000)
      await writeLease(file, 2_147_483_000) // certainly-dead pid: lease file without a writer
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 1000 + 10 * 60_000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(false)
    })

    it('terminal tail is idle even while a writer is still alive (idle TUI keeps its lease)', async () => {
      const file = await addSession(mkItems([{ user: 'hi', answer: 'done' }]), 1000)
      await writeLease(file, process.pid)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 1000 + 10 * 60_000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(false)
    })

    // Regression (UAT 2026-12-14): a completed compaction leaves a `compaction` leaf; the
    // derivation reads it as mid-turn while the file is fresh or the writer pid lives, so a
    // compaction leaf against a live-but-idle TUI pins at running (known residual). The lease
    // heartbeat is deliberately NOT trusted to settle it: SDK writer_state keys off the agent
    // run only, so it reads idle during a manual compaction drain exactly like genuine idle —
    // trusting it trades stuck-running for false-idle. Closing this needs an SDK-side
    // compaction/drain-aware signal. The tests below pin that the heartbeat changes nothing.

    it('compaction leaf + idle heartbeat predating the append (compaction still generating) stays running', async () => {
      const file = await addSession(mkCompactionTailItems(), 100_000)
      await writeLease(file, process.pid, { writerState: 'idle', heartbeatAtMs: 99_000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 105_000 // heartbeat is fresh (6s) but was emitted BEFORE the entry landed: untrusted
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('compaction leaf + absent heartbeat (non-strict owner) fails closed to running on a stale mtime', async () => {
      const file = await addSession(mkCompactionTailItems(), 1000)
      await writeLease(file, process.pid) // writer_state idle, no heartbeat_utc: recency unprovable
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 601_000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('compaction leaf + stale idle heartbeat is not trusted blindly (stays running)', async () => {
      const file = await addSession(mkCompactionTailItems(), 1000)
      await writeLease(file, process.pid, { writerState: 'idle', heartbeatAtMs: 2000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 601_000 // heartbeat age ~10min >> 3 heartbeat intervals: dead writer timer, prove nothing
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('compaction leaf + fresh running heartbeat stays running (auto-compaction willRetry)', async () => {
      const file = await addSession(mkCompactionTailItems(), 1000)
      await writeLease(file, process.pid, { writerState: 'running', heartbeatAtMs: 596_000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 601_000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('long tool tail + fresh running heartbeat stays running past the backstop (no false idle)', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 1000)
      await writeLease(file, process.pid, { writerState: 'running', heartbeatAtMs: 596_000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 601_000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('pre-turn idle heartbeat does not false-idle a fresh tool tail (startup-to-first-heartbeat race)', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 100_000)
      await writeLease(file, process.pid, { writerState: 'idle', heartbeatAtMs: 99_000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 105_000 // turn appended at 100_000; the last heartbeat predates it and says idle
      const signal = await reconcile(file)
      expect(signal?.running).toBe(true)
    })

    it('aborted assistant tail is idle even with a live writer reporting running', async () => {
      const items = mkItems([{ user: 'hi', answer: 'partial' }])
      items.at(-1)!.stopReason = 'aborted'
      const file = await addSession(items, 1000)
      await writeLease(file, process.pid, { writerState: 'running', heartbeatAtMs: 596_000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 601_000
      const signal = await reconcile(file)
      expect(signal?.running).toBe(false)
    })

    it('lease heartbeat never overrides slot ownership (slot deferral wins)', async () => {
      const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
      await writeLease(file, process.pid, { writerState: 'idle', heartbeatAtMs: 3000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      await reconcile(file) // seed baseline (terminal tail, idle)
      clock = 1000
      hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' })) // slot owns the session now
      clock = 4000
      await touch(file, mkCompactionTailItems(), 2500)
      expect(await reconcile(file)).toBeNull() // deferred to the slot, heartbeat does not clobber it
      const key = normalizeSessionFileKey(file)
      const summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
      expect(summary?.status).toBe('running')
    })

    // F1 regression: an append landing BETWEEN the pre-read stat and readHistory must not be
    // settled by an idle beat emitted during generation (before that append). Derivation has
    // to compare the beat against the POST-read mtime of the items it actually derived from.
    it('append during readHistory is not settled by a pre-append idle beat (onExternalChange post-read stamp)', async () => {
      const file = await addSession(mkItems([{ user: 'hi', answer: 'done' }]), 1000)
      await writeLease(file, process.pid, { writerState: 'idle', heartbeatAtMs: 99_000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      const original = host.readHistory.bind(host)
      host.readHistory = async () => {
        // Compaction entry lands while the hub is mid-read; the read returns it.
        await touch(file, mkCompactionTailItems(), 100_000)
        return { items: mkCompactionTailItems(), model: 'm', thinking: 'high' }
      }
      try {
        clock = 105_000 // beat age 6s (fresh) but predates the append at 100_000
        const signal = await reconcile(file)
        expect(signal?.running).toBe(true)
      } finally {
        host.readHistory = original
      }
    })

    it('append during the tick seed read is not settled by a pre-append idle beat (onWatchTick post-seed stamp)', async () => {
      const file = await addSession(mkItems([{ user: 'hi', answer: 'done' }]), 1000)
      await writeLease(file, process.pid, { writerState: 'idle', heartbeatAtMs: 99_000 })
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 3000
      expect((await reconcile(file))?.running).toBe(false) // terminal seed, stamp=1000:...
      const original = host.readHistory.bind(host)
      host.readHistory = async () => {
        await touch(file, mkCompactionTailItems(), 100_000)
        return { items: mkCompactionTailItems(), model: 'm', thinking: 'high' }
      }
      try {
        clock = 105_000
        // Watcher stamp predates the append (poll captured it before the seed read straddled it).
        const stamps = new Map([[normalizeSessionFileKey(file), '5000:999']])
        const ticks = await hub.onWatchTick(stamps)
        expect(ticks).toEqual([{ sessionFile: file, running: true }])
      } finally {
        host.readHistory = original
      }
    })

    it('watch tick derives running from the real tail for an entry never externally read', async () => {
      const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }, { user: 'ep work', answer: 'thinking', stop: false }]), 1000)
      await hub.listSummaries() // rows only; no entry, no rawItems
      // Entry exists (slot created it) but nothing ever read the file tail into rawItems.
      hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'idle' }))
      clock = 62_000 // past the 60s slot-quiet window so the tick may reconcile from disk
      await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'ep work', answer: 'thinking', stop: false }]), clock)
      const ticks = await hub.onWatchTick(new Map())
      expect(ticks).toEqual([{ sessionFile: file, running: true }])
    })

    it('open() snapshot does not mark the entry derived: the next tick still derives running', async () => {
      const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }, { user: 'ep work', answer: 'thinking', stop: false }]), 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file) // snapshot reads history but must not seed rawItems
      clock = 3000
      const ticks = await hub.onWatchTick(new Map())
      expect(ticks).toEqual([{ sessionFile: file, running: true }])
    })

    it('seed-terminal entry revives running when a new turn appends (batch 4A stamp-changed tick)', async () => {
      const terminal = mkItems([{ user: 'hi', answer: 'hello' }])
      const file = await addSession(terminal, 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 3000
      expect((await reconcile(file))?.running).toBe(false) // seeded terminal: rawItems cached, idle

      // Turn mới append to the file BEFORE any reconcile runs again: the watcher tick
      // must notice the stamp moved since the last raw read, re-read the tail, and revive.
      const midTurn = mkItems([{ user: 'hi', answer: 'hello' }, { user: 'ep work', answer: 'thinking', stop: false }])
      await touch(file, midTurn, 6000)
      clock = 9000 // past the 5s raw-seed gate since the reconcile read at t=3000
      const st = await stat(file)
      const stamps = new Map([[normalizeSessionFileKey(file), `${st.mtimeMs}:${st.size}`]])
      const ticks = await hub.onWatchTick(stamps)
      expect(ticks).toEqual([{ sessionFile: file, running: true }])
    })

    it('mid-turn raw tail is re-derived every tick even while projector idle (batch 4A no-skip)', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 1000 + 10 * 60_000 // stale mtime + no writer yet: seed derives idle
      expect((await reconcile(file))?.running).toBe(false)
      // Writer appears (bridge/lease lands) with NO new file bytes: the tick must not skip
      // this entry just because projector/externalRunning are idle — cached tail is mid-turn.
      await writeLease(file, process.pid)
      const ticks = await hub.onWatchTick(new Map())
      expect(ticks).toEqual([{ sessionFile: file, running: true }])
    })

    it('stamp-changed tick re-read respects the 5s raw-seed gate (batch 4A review)', async () => {
      const terminal = mkItems([{ user: 'hi', answer: 'hello' }])
      const file = await addSession(terminal, 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 3000
      expect((await reconcile(file))?.running).toBe(false)
      const midTurn = mkItems([{ user: 'hi', answer: 'hello' }, { user: 'ep work', answer: 'thinking', stop: false }])
      await touch(file, midTurn, 6000)
      const st = await stat(file)
      const stamps = new Map([[normalizeSessionFileKey(file), `${st.mtimeMs}:${st.size}`]])
      clock = 7000 // 4s after the seed read: gate closed, tick must not re-read yet
      expect(await hub.onWatchTick(stamps)).toEqual([])
      clock = 8500 // 5.5s after: gate open, tail re-read and running revives
      expect(await hub.onWatchTick(stamps)).toEqual([{ sessionFile: file, running: true }])
    })

    it('a nostat: seed (file missing at first read) re-reads once a real stamp appears (batch 4A review)', async () => {
      const file = join(dir, '.pi', 'sessions', 'nostat.jsonl')
      const terminal = mkItems([{ user: 'hi', answer: 'hello' }])
      host.sessions.set(file, {
        row: { sessionFile: file, projectId: dir, title: 'ext', createdAt: 1, updatedAt: 1, firstMessage: 'hi' },
        items: terminal,
        running: false,
        model: 'm',
        thinking: 'high',
      })
      clock = 1000
      hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'idle' }))
      clock = 62_000 // past slot-quiet; file still missing -> seed stamps nostat: (unknown)
      expect(await hub.onWatchTick(new Map())).toEqual([])
      await mkdir(join(dir, '.pi', 'sessions'), { recursive: true })
      await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'ep work', answer: 'thinking', stop: false }]), 63_000)
      clock = 68_000 // past the 5s seed gate; real stamp now differs from unknown
      const st = await stat(file)
      const stamps = new Map([[normalizeSessionFileKey(file), `${st.mtimeMs}:${st.size}`]])
      expect(await hub.onWatchTick(stamps)).toEqual([{ sessionFile: file, running: true }])
    })

    it('watch tick does not clobber a slot that activated while its disk read was in flight', async () => {
      const terminal = mkItems([{ user: 'hi', answer: 'hello' }])
      const file = await addSession(terminal, 1000)
      const key = normalizeSessionFileKey(file)
      await hub.listSummaries()
      hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'idle' })) // entry exists, rawItems unset, slot quiet
      clock = 62_000 // past the 60s slot-quiet window: tick may reconcile from disk
      const original = host.readHistory.bind(host)
      let resolveRead: ((v: Awaited<ReturnType<FakeHost['readHistory']>>) => void) | undefined
      host.readHistory = () => new Promise((resolve) => { resolveRead = resolve })
      try {
        const tickP = hub.onWatchTick(new Map())
        await new Promise((r) => setTimeout(r, 0)) // let the tick reach its disk-read await
        // Slot activates while the tick is awaiting its disk read.
        hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' }))
        resolveRead?.({ items: terminal, model: 'm', thinking: 'high' })
        const ticks = await tickP
        expect(ticks).toEqual([]) // deferred: stale terminal tail must not publish idle
      } finally {
        host.readHistory = original
      }
      const summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
      expect(summary?.status).toBe('running')
    })

    it('a non-terminal tail with >90s of inactivity is idle (crash backstop)', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 91_500 // file mtime=1000: silent for >90s
      const signal = await reconcile(file)
      expect(signal?.running).toBe(false)
    })

    it('re-evaluates every tick while running and flips to idle after silence (>90s)', async () => {
      const file = await addSession(mkItems([{ user: 'work', answer: undefined, tools: ['bash'] }]), 1000)
      const client = new FakeClient('c1')
      await hub.open(client, file)
      clock = 3000
      expect((await reconcile(file))?.running).toBe(true)

      // No file change at all: the tick still re-evaluates from the cached raw items + stamp.
      clock = 5000
      const ticks = await hub.onWatchTick(new Map())
      expect(ticks).toEqual([]) // still running, nothing flipped

      clock = 91_500 // silence crossed the backstop
      const flipped = await hub.onWatchTick(new Map())
      expect(flipped).toEqual([{ sessionFile: file, running: false }])
      // The LAST full-state patch is the flip: running=false (earlier patches carried running=true).
      const states = client.patches.filter((p) => p.op === 'session.state')
      const last = states.at(-1)
      expect(last && last.op === 'session.state' && last.state.running).toBe(false)
    })
  })

  it('a torn tail (unreadable file) skips the cycle without touching the baseline', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    await reconcile(file) // seed
    client.patches.length = 0

    host.unwritten.add(file) // FakeHost throws invalid_session = torn tail
    expect(await reconcile(file)).toBeNull()
    expect(client.patches).toHaveLength(0)
    host.unwritten.delete(file)

    // Baseline intact: the next good read only upserts the genuinely new turn.
    await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'after', answer: 'ok' }]), 4000)
    clock = 4000
    await reconcile(file)
    expect(upserts(client)).toHaveLength(1)
    expect(upserts(client)[0].turn.user.text).toBe('after')
  })

  it('dispose unregisters the watcher target', () => {
    const before = registeredExternalChangeTargetCount()
    const extra = new SessionHub(host, ui, () => [dir], now)
    expect(registeredExternalChangeTargetCount()).toBe(before + 1)
    extra.dispose()
    extra.disposeExternalWatch()
    expect(registeredExternalChangeTargetCount()).toBe(before)
  })

  it('observes a rows-only session (no entry, no visible) and processes its external change', async () => {
    // Regression for the 0.7.12 UAT failure: the watcher only polled hub entries + the visible
    // session, so a TUI session nobody had opened (no entry) was never watched.
    const file = await addSession(mkItems([{ user: 'q', answer: 'a' }]), 1000)
    await hub.listSummaries() // fills rows via loadRows; creates no entries
    const seen: string[] = []
    const w = startSessionFileWatcher((s) => seen.push(s.sessionFile))
    try {
      clock += 2000
      await touch(file, mkItems([{ user: 'q', answer: 'a' }, { user: 'q2', answer: 'a2' }]), clock)
      await w.tick()
      expect(seen).toContain(file)
    } finally {
      stopSessionFileWatcher()
    }
  })

  it('phone open() during an external run keeps running=true (no slot-probe clobber)', async () => {
    // Regression for GLM review finding 2: open() seeded state from the (empty) slot pool,
    // flipping a mid-run external session to idle and hiding Stop on the phone.
    const file = await addSession(mkItems([{ user: 'q', answer: 'working', stop: false }]), 1000)
    await hub.listSummaries()
    const key = normalizeSessionFileKey(file)
    const w = startSessionFileWatcher(() => {})
    try {
      await w.tick() // reconcile derives externalRunning=true (non-terminal tail, fresh mtime)
      const client = new FakeClient('open-mid-run')
      const opened = await hub.open(client, key)
      expect(opened.state.running).toBe(true)
      clock += 2000
      await w.tick() // watch tick must not flip it back either
      const again = await hub.open(client, key)
      expect(again.state.running).toBe(true)
    } finally {
      stopSessionFileWatcher()
    }
  })

  it('long tool call: the 90s backstop idle flip carries no settledOutcome, the terminal tail does (fresh only)', async () => {
    // Mid-turn: user + tool-call tail; the agent is inside a long terminal command so the file
    // gets no writes for >90s — the backstop flips status to idle but this is NOT a completion.
    const file = await addSession(mkItems([{ user: 'run the build', tools: ['terminal_request'] }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    const key = normalizeSessionFileKey(file)

    clock = 1000 + 91_000
    await reconcile(file)
    let summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(summary?.status).toBe('idle')
    expect(summary?.settledOutcome).toBeUndefined()

    // The command finishes: terminal tail lands fresh (mtime = now).
    clock += 1_000
    await touch(file, mkItems([{ user: 'run the build', tools: ['terminal_request'] }, { user: '', answer: 'build done' }]), clock)
    await reconcile(file)
    summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(summary?.status).toBe('idle')
    expect(summary?.settledOutcome).toBe('success')

    // After the 2-minute reconnect window the outcome ages out (rename/refresh replays stay silent).
    clock += 121_000
    summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(summary?.settledOutcome).toBeUndefined()
    expect(summary?.settledAt).toBeUndefined()
  })

  it('a new external turn retires the previous success before a later backstop idle flip', async () => {
    const first = mkItems([{ user: 'turn A', answer: 'done A' }])
    const file = await addSession(first, 1000)
    const key = normalizeSessionFileKey(file)
    await hub.listSummaries()
    await reconcile(file)
    let summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(summary?.settledOutcome).toBe('success')

    // TUI starts turn B with a long-running command; no terminal tail yet.
    clock = 5_000
    await touch(file, mkItems([{ user: 'turn A', answer: 'done A' }, { user: 'turn B', tools: ['terminal_request'] }]), clock)
    await reconcile(file)
    summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(summary?.status).toBe('running')
    expect(summary?.settledOutcome).toBeUndefined()

    // The file stays quiet through the 90s backstop. It may flip idle, but must not reuse A's
    // still-fresh success as B's completion proof.
    clock = 96_000
    await reconcile(file)
    summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(summary?.status).toBe('idle')
    expect(summary?.settledOutcome).toBeUndefined()
  })

  it('needsInput summary never carries a stale completion outcome', async () => {
    const file = await addSession(mkItems([{ user: 'turn A', answer: 'done A' }]), 1000)
    const key = normalizeSessionFileKey(file)
    await hub.listSummaries()
    await reconcile(file)
    const completed = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(completed?.settledOutcome).toBe('success')

    ui.onDesktopRequest({
      id: 'ask-1', sessionFile: file, method: 'custom', kind: 'ask_user_question',
      questions: [{ question: 'choose', options: [{ label: 'A' }, { label: 'B' }] }],
    })
    const waiting = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(waiting?.status).toBe('needsInput')
    expect(waiting?.settledOutcome).toBeUndefined()
    expect(waiting?.settledAt).toBeUndefined()
  })

  it('external failed tail marks the inbox summary failed with the failure preview', async () => {
    const items = mkItems([{ user: 'run command', answer: 'exit code 1' }])
    items.at(-1)!.stopReason = 'error'
    const file = await addSession(items, 1000)
    const key = normalizeSessionFileKey(file)
    await hub.listSummaries()
    await reconcile(file)
    const summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
    expect(summary?.status).toBe('failed')
    expect(summary?.settledOutcome).toBe('failed')
    expect(summary?.preview).toBe('exit code 1')
  })

  it('worker slot settle stamps settledOutcome on summaries', async () => {
    const file = await addSession(mkItems([{ user: 'hi', answer: 'hello' }]), 1000)
    const client = new FakeClient('c1')
    await hub.open(client, file)
    const key = normalizeSessionFileKey(file)
    const w = startSessionFileWatcher(() => {})
    try {
      clock = 1500
      hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' }))
      hub.onAppEvent(slotEvent(file, { type: 'message', role: 'user', phase: 'start', text: 'live' }))
      hub.onAppEvent(slotEvent(file, { type: 'message', role: 'assistant', phase: 'delta', text: 'pending', contentKind: 'text' }))
      let summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
      expect(summary?.status).toBe('running')
      expect(summary?.settledOutcome).toBeUndefined()

      hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'idle', settled: true }))
      summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
      expect(summary?.status).toBe('idle')
      expect(summary?.settledOutcome).toBe('success')

      // A second slot turn starts before the first outcome ages out, then crashes mid-tool.
      clock = 2_000
      hub.onAppEvent(slotEvent(file, { type: 'run', phase: 'running' }))
      hub.onAppEvent(slotEvent(file, { type: 'message', role: 'user', phase: 'start', text: 'turn B' }))
      hub.onAppEvent(slotEvent(file, { type: 'message', role: 'user', phase: 'end', sessionEntryId: 'turn-b' }))
      hub.onAppEvent(slotEvent(file, { type: 'message', role: 'assistant', phase: 'delta', text: 'working', contentKind: 'text' }))
      await touch(file, mkItems([{ user: 'hi', answer: 'hello' }, { user: 'turn B', tools: ['terminal_request'] }]), clock)
      clock = 93_000 // >90s since file activity and >60s since slot event, still <180s since A settled
      await reconcile(file)
      summary = (await hub.listSummaries(dir)).find((s) => s.sessionKey === key)
      expect(summary?.status).toBe('idle')
      expect(summary?.settledOutcome).toBeUndefined()
    } finally {
      stopSessionFileWatcher()
    }
  })
})
