// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { base64UrlEncode, type Turn } from '@shared/remote'
import { generateKeyPair } from '@shared/remote/crypto'
import { HostConnection } from '../transport/host-connection'
import { encodeKeyPair, type DeviceKeyRecord } from '../transport/device-keys'
import { HostSim, testKeyPair } from '../test/host-sim'
import { Workbench } from './Workbench'
import { useWorkbench as useWB } from './workbench-store'

/**
 * UAT round 4 regressions (owner screenshots on the UAT3 bundle):
 *  1. STACKED TIMELINES: clicking rail sessions A→B→C left A and B panes rendered inside
 *     C's view — separate scrollable segments, each with its own jump-to-bottom button.
 *     Root cause (this file's red→green): Timeline and Composer were keyed IDENTICALLY
 *     (`${host}:${sessionKey}`) as siblings under .workbench-center. React's keyed
 *     reconciliation maps old children by key, so the Composer registration overwrote the
 *     Timeline's — on switch the old Timeline fiber could become unreachable and its DOM
 *     pane survived next to the new session's pane (React warns: duplicate keys "may cause
 *     children to be duplicated and/or omitted"). The earlier UAT3 test (sequential
 *     A→B→C landings only) happened to delete cleanly along that path; revisiting sessions
 *     (A→B→C→A→C, with an older-page load in between) retained all three panes.
 *     Fix: unique prefixed keys (`timeline:…` / `composer:…`).
 *  2. RECONNECT DURING SWITCH: the socket dropping while the target session.open is in
 *     flight left the selection on "Đang tải phiên…" forever — afterOnline only reopens
 *     sessions the connection still watches, and the failed open never entered the watch
 *     set. Fix: on each transition into `online`, re-open the selected session when its
 *     stamped timeline is missing.
 *  3. RECOVERY RACES (review): that recovery open must not duplicate with afterOnline's
 *     resume — HostConnection dedupes in-flight session.open per sessionKey and skips
 *     sessions already opened on the current connection generation (counted here via
 *     hub.openCalls). The transition guard is PER HOST: switching A(online)→B(online)
 *     still recovers B's missing selection.
 *
 *  Determinism (review flake): waits poll explicit conditions (hub.openCalls, hello
 *  counters, socket identity, rendered markers) instead of sleeps wherever an observable
 *  condition exists; each multi-landing test carries an explicit 20s timeout — the
 *  default 5s expires under parallel load even though every waitFor is healthy.
 *
 * These tests drive the REAL rail-click path: Workbench rendered against a real
 * HostConnection + HostSim hub (faithful mini-hub: per-entry seq/ring/subscription,
 * snapshot slice(-20), cursor replay), clicking actual rail rows like the owner.
 * The composer half of UAT4 (no permanent 56px reserve) is pinned in composer-send.test.tsx.
 */

const HOST_STATIC = testKeyPair('cc'.repeat(32))
const HOST = 'host_uat4'
const A = 'p1/alpha.jsonl'
const B = 'p1/beta.jsonl'
const C = 'p1/gamma.jsonl'
const KEYS = [A, B, C]
const MARK: Record<string, string> = { [A]: 'alpha-marker', [B]: 'beta-marker', [C]: 'gamma-marker' }
const TITLES: Record<string, string> = { [A]: 'Alpha', [B]: 'Beta', [C]: 'Gamma' }
const PAGE = 20
const TOTAL = 60

function makeDevice(hostId: string = HOST): DeviceKeyRecord {
  const kp = encodeKeyPair(generateKeyPair())
  return { hostId, hostName: 'UAT4 Host', hostPub: base64UrlEncode(HOST_STATIC.pub), ...kp, endpoints: [], createdAt: 1, lastConnectedAt: null, deviceId: null }
}
const helloFor = (hostId: string) => ({ hostId, hostName: 'UAT4 Host', version: '0.7.14', epoch: 'e_1', deviceId: 'dev_test', role: 'operator' as const, features: ['tuiInject'], assets: [], ownerProtocol: 1 })
const HELLO = helloFor(HOST)

function makeTurn(sk: string, n: number): Turn {
  const mark = MARK[sk]
  return {
    id: `turn-${mark}-${n}`,
    anchor: `anchor-${mark}-${n}`,
    status: 'done',
    user: { text: `${mark}-user-${n}` },
    activity: { counts: { read: 0, edit: 0, write: 0, run: 0, search: 0, think: 0, other: 0 }, failed: 0 },
    steps: [],
    answer: `${mark}-answer-${n}`,
    files: [],
  } as Turn
}

/** Faithful mini-hub: per-entry seq/ring/subscription, snapshot slice(-20), replay on cursor. */
function makeHub(opts: { openDelayMs?: Partial<Record<string, number>>; helloDelayMs?: (call: number) => number; hostId?: string } = {}) {
  const hostId = opts.hostId ?? HOST
  /** sessionKeys in the order session.open handlers were ENTERED (RPC count evidence). */
  const openCalls: string[] = []
  let helloCalls = 0
  let helloDelivered = 0
  const full: Record<string, Turn[]> = {}
  const seq: Record<string, number> = {}
  const rings: Record<string, Array<Record<string, unknown>>> = {}
  for (const sk of KEYS) {
    full[sk] = Array.from({ length: TOTAL }, (_, i) => makeTurn(sk, i))
    seq[sk] = TOTAL
    rings[sk] = []
  }
  let subscribedTo: string | null = null

  const snapshot = (sk: string) => ({
    sessionKey: sk, title: sk, epoch: 'e_1', seq: seq[sk], kind: 'snapshot',
    turns: full[sk].slice(-PAGE), hasOlder: full[sk].length > PAGE,
    state: { running: false }, pendingUi: [],
  })

  const sim = new HostSim({
    hostStatic: HOST_STATIC,
    hostId,
    handlers: {
      'host.hello': async () => {
        helloCalls += 1
        const delay = opts.helloDelayMs?.(helloCalls) ?? 0
        if (delay) await new Promise((r) => setTimeout(r, delay))
        helloDelivered += 1
        return helloFor(hostId)
      },
      'host.status': () => ({ appVersion: '0.7.14', platform: 'browser', sdkVersion: '1' }),
      'project.list': () => ({ projects: [{ id: 'p1', name: 'P1' }] }),
      'session.watchList': () => ({ sessions: KEYS.map((sk, i) => ({ sessionKey: sk, projectId: 'p1', title: TITLES[sk], status: 'idle' as const, updatedAt: 100 - i })) }),
      'session.unwatchList': () => ({}),
      'session.open': async (raw: unknown) => {
        const p = raw as { sessionKey: string; cursor?: { epoch: string; seq: number } }
        openCalls.push(p.sessionKey)
        const delay = opts.openDelayMs?.[p.sessionKey] ?? 0
        if (delay) await new Promise((r) => setTimeout(r, delay))
        subscribedTo = p.sessionKey
        if (p.cursor && p.cursor.epoch === 'e_1') {
          const patches = rings[p.sessionKey].filter((x) => (x.seq as number) > p.cursor!.seq)
          return { sessionKey: p.sessionKey, title: p.sessionKey, epoch: 'e_1', seq: seq[p.sessionKey], kind: 'replay', patches, state: { running: false }, pendingUi: [] }
        }
        return snapshot(p.sessionKey)
      },
      'session.close': (raw: unknown) => {
        const p = raw as { sessionKey: string }
        if (subscribedTo === p.sessionKey) subscribedTo = null
        return {}
      },
      'session.stats': () => ({ context: null, usage: null }),
      'command.list': () => ({ commands: [] }),
      'model.list': () => ({ models: [], availableThinking: [] }),
      'session.branches': () => ({ branches: [] }),
      'file.list': () => ({ entries: [], truncated: false }),
      'session.writerOwners': () => ({ kind: 'worker' }),
      'turn.page': (raw: unknown) => {
        const p = raw as { sessionKey: string; before: string; limit: number }
        const list = full[p.sessionKey]
        const idx = list.findIndex((t) => t.anchor === p.before)
        if (idx < 0) throw new Error('anchor not found')
        const start = Math.max(0, idx - p.limit)
        return { turns: list.slice(start, idx), hasOlder: start > 0 }
      },
      'turn.send': () => ({ accepted: true }),
    },
  })

  /** Publish patches like the hub: seq++ per entry, ring, deliver only if subscribed. */
  const publish = (sk: string, bodies: Array<Record<string, unknown>>) => {
    const patches: Array<Record<string, unknown>> = bodies.map((b) => ({ ...b, seq: ++seq[sk] }))
    rings[sk].push(...patches)
    for (const p of patches) if (p.op === 'turn.upsert') full[sk].push(p.turn as Turn)
    if (subscribedTo === sk) act(() => { sim.push('turn.patch', { sessionKey: sk, patches }) })
    return patches
  }
  /** Raw frame bypassing subscription (in-flight frame racing the unsubscribe). */
  const pushRaw = (sk: string, bodies: Array<Record<string, unknown>>) => {
    const patches = bodies.map((b) => ({ ...b, seq: ++seq[sk] }))
    rings[sk].push(...patches)
    act(() => { sim.push('turn.patch', { sessionKey: sk, patches }) })
  }

  return { sim, publish, pushRaw, openCalls, helloCallCount: () => helloCalls, helloDeliveredCount: () => helloDelivered }
}

function makeHarness(opts: { openDelayMs?: Partial<Record<string, number>>; helloDelayMs?: (call: number) => number; hostId?: string } = {}) {
  const hostId = opts.hostId ?? HOST
  const hub = makeHub(opts)
  const conn = new HostConnection({
    endpoint: 'wss://x.tail1234.ts.net/ws',
    device: makeDevice(hostId),
    socketFactory: () => hub.sim.newSocket() as unknown as WebSocket,
    backoff: { baseMs: 50, factor: 2, capMs: 200, jitter: 0, rng: () => 0.5 },
  })
  return {
    ...hub, conn, hostId,
    start: async () => {
      act(() => { render(<Workbench connections={[{ hostId, conn }]} />) })
      act(() => { conn.start() })
      act(() => { hub.sim.socket.open() })
      await waitFor(() => expect(screen.getByText('Alpha')).toBeTruthy(), { timeout: 8000 })
    },
  }
}

/** Poll until the hub's session.open handler was entered for `sk` at least `count` times. */
async function waitForOpen(hub: { openCalls: string[] }, sk: string, count = 1) {
  await waitFor(() => expect(hub.openCalls.filter((k) => k === sk).length).toBeGreaterThanOrEqual(count), { timeout: 8000 })
}

/** Poll until the reconnect backoff mints a FRESH socket (identity change), ready to open. */
async function waitForFreshSocket(sim: { socket: unknown }, previous: unknown) {
  await waitFor(() => expect(sim.socket).not.toBe(previous), { timeout: 8000 })
}

function clickRow(title: string) { fireEvent.click(screen.getByText(title).closest('button') as HTMLElement) }
async function landOn(mark: string) { await waitFor(() => expect(screen.getAllByText(new RegExp(mark))[0]).toBeTruthy(), { timeout: 8000 }) }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Scroll the timeline to the top (jsdom metrics are writable mocks) so older pages load. */
function scrollTimelineTop() {
  const tl = document.querySelector('.timeline') as HTMLElement
  Object.defineProperties(tl, { scrollTop: { value: 0, configurable: true, writable: true }, scrollHeight: { value: 5000, configurable: true }, clientHeight: { value: 800, configurable: true } })
  fireEvent.scroll(tl)
}

function assertOnlySelected(sk: string) {
  // Exactly ONE timeline instance/container and at most one jump button in the DOM.
  expect(document.querySelectorAll('.timeline-wrap')).toHaveLength(1)
  expect(document.querySelectorAll('.timeline')).toHaveLength(1)
  expect(document.querySelectorAll('.jump-latest').length).toBeLessThanOrEqual(1)
  // Only the selected session's items render.
  for (const other of KEYS) {
    if (other === sk) continue
    expect(screen.queryAllByText(new RegExp(MARK[other]))).toHaveLength(0)
  }
  expect(screen.getAllByText(new RegExp(MARK[sk])).length).toBeGreaterThan(0)
  const domTurns = [...document.querySelectorAll('[data-turn-id]')].map((el) => el.getAttribute('data-turn-id'))
  expect(domTurns.length).toBeGreaterThan(0)
  for (const id of domTurns) expect(id).toContain(MARK[sk])
  // The store timeline for the selection holds only its own turns.
  const tl = useWB.getState().slices[HOST]?.timelines[sk]
  expect(tl, `timeline for ${sk}`).toBeTruthy()
  for (const t of tl!.turns) expect(t.user.text).toContain(MARK[sk])
}

let h: ReturnType<typeof makeHarness>
/** Second-host connections a multi-host test must stop in afterEach too. */
const extraConns: HostConnection[] = []
beforeEach(() => {
  vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation(() => null)
  useWB.setState({ slices: {}, activeHostId: null, notice: null })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  act(() => { h?.conn.stop(); for (const c of extraConns) c.stop() })
  extraConns.length = 0
  useWB.setState({ slices: {}, activeHostId: null, notice: null })
})

/** Poll the full pane invariant until it holds (replaces settle sleeps after a landing). */
async function waitOnlySelected(sk: string) {
  await waitFor(() => assertOnlySelected(sk), { timeout: 8000 })
}

describe('UAT4 symptom 2: stacked timelines on rail switch (duplicate-key retention)', () => {
  it('A (older page loaded) → B → C → A → C via rail clicks leaves exactly one pane holding only C', async () => {
    h = makeHarness()
    await h.start()

    clickRow('Alpha'); await landOn('alpha-marker')
    // Owner scrolls up in A: an older page prepends into A's timeline.
    scrollTimelineTop()
    await waitFor(() => expect(screen.getAllByText(/alpha-marker-user-39/)[0]).toBeTruthy(), { timeout: 5000 })

    clickRow('Beta'); await landOn('beta-marker')
    assertOnlySelected(B)
    clickRow('Gamma'); await landOn('gamma-marker')
    assertOnlySelected(C)

    // Revisit A, then back to C — the sequence that retained all three panes under the
    // duplicate Timeline/Composer key (pre-fix: 3 .timeline-wrap elements in the DOM).
    clickRow('Alpha'); await landOn('alpha-marker')
    assertOnlySelected(A)
    clickRow('Gamma'); await landOn('gamma-marker')
    await waitOnlySelected(C)
  }, 20_000)

  it('owner script: streaming A, slow B/C opens, in-flight late frames — landing on C shows only C', async () => {
    h = makeHarness({ openDelayMs: { [B]: 350, [C]: 350 } })
    await h.start()

    clickRow('Alpha'); await landOn('alpha-marker')
    act(() => { h.publish(A, [{ op: 'turn.upsert', turn: makeTurn(A, 1000) }]) })
    await waitFor(() => expect(screen.getAllByText(/alpha-marker-user-1000/)[0]).toBeTruthy(), { timeout: 8000 })
    scrollTimelineTop()
    await waitFor(() => expect(screen.getAllByText(/alpha-marker-user-39/)[0]).toBeTruthy(), { timeout: 8000 })

    // B's open is slow; the hub is still subscribed to A and A keeps publishing meanwhile.
    clickRow('Beta')
    await waitForOpen(h, B)
    act(() => { h.publish(A, [{ op: 'turn.upsert', turn: makeTurn(A, 1001) }]) })
    await landOn('beta-marker')
    assertOnlySelected(B)

    // C's open is slow; in-flight A/B frames race in after the click.
    clickRow('Gamma')
    await waitForOpen(h, C)
    act(() => {
      h.pushRaw(B, [{ op: 'turn.upsert', turn: makeTurn(B, 1002) }])
      h.pushRaw(A, [{ op: 'turn.upsert', turn: makeTurn(A, 1003) }])
    })
    await landOn('gamma-marker')
    await waitOnlySelected(C)
  }, 20_000)

  it('cached second round A→B→C→A→B→C (fragment-to-fragment, no loading detour) keeps one pane and no duplicate-key warning', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      h = makeHarness()
      await h.start()
      // Round 1: first visits (each open passes through the loading branch).
      clickRow('Alpha'); await landOn('alpha-marker'); assertOnlySelected(A)
      clickRow('Beta'); await landOn('beta-marker'); assertOnlySelected(B)
      clickRow('Gamma'); await landOn('gamma-marker'); assertOnlySelected(C)
      // Round 2: every timeline is cached, so selection moves fragment-to-fragment
      // directly (scout repro: this is exactly where duplicate-key retention stacks panes).
      clickRow('Alpha'); await landOn('alpha-marker'); assertOnlySelected(A)
      clickRow('Beta'); await landOn('beta-marker'); assertOnlySelected(B)
      clickRow('Gamma'); await landOn('gamma-marker'); assertOnlySelected(C)
      // Store-level: C's timeline data itself holds only C turns (DOM orphan vs data mix).
      const cTurns = useWB.getState().slices[HOST]?.timelines[C]?.turns ?? []
      expect(cTurns.length).toBeGreaterThan(0)
      for (const t of cTurns) expect(t.user.text).toContain('gamma-marker')
      // React must never warn about duplicate keys in this tree.
      const dupWarn = errSpy.mock.calls.some((args) => args.some((a) => typeof a === 'string' && a.includes('same key')))
      expect(dupWarn).toBe(false)
    } finally {
      errSpy.mockRestore()
    }
  }, 20_000)

  it('rapid browsing with slow opens (clicks 120ms apart, opens 300ms) lands on C only', async () => {
    h = makeHarness({ openDelayMs: { [A]: 300, [B]: 300, [C]: 300 } })
    await h.start()
    clickRow('Alpha'); await waitForOpen(h, A); await sleep(120)
    clickRow('Beta'); await waitForOpen(h, B); await sleep(120)
    clickRow('Gamma')
    await landOn('gamma-marker')
    await waitOnlySelected(C)
  }, 20_000)
})

describe('UAT4 reconnect during switch: selected session recovers without reload', () => {
  it('socket drops while B open is in flight → B renders after reconnect, exactly one pane', async () => {
    h = makeHarness({ openDelayMs: { [B]: 300 } })
    await h.start()
    clickRow('Alpha'); await landOn('alpha-marker')

    clickRow('Beta')
    await waitForOpen(h, B)
    const droppedSocket = h.sim.socket
    act(() => { h.sim.close(1006) })
    await waitForFreshSocket(h.sim, droppedSocket)
    act(() => { h.sim.socket.open() })
    await waitFor(() => expect(useWB.getState().slices[HOST]?.state).toBe('online'), { timeout: 8000 })
    await landOn('beta-marker')
    await waitOnlySelected(B)
  }, 20_000)

  it('recovery completes before the reconnect hello returns → afterOnline does not re-open (one session.open RPC)', async () => {
    // B's pre-drop open is slow (250ms) and dies with the socket; the reconnect hello is
    // delayed 900ms so the online-state recovery open (250ms) LANDS first with a wide
    // margin. When hello finally returns, afterOnline's resume must skip B — exactly one
    // post-reconnect session.open for B reaches the hub.
    h = makeHarness({ openDelayMs: { [B]: 250 }, helloDelayMs: (call) => (call === 1 ? 0 : 900) })
    await h.start()
    clickRow('Alpha'); await landOn('alpha-marker')

    clickRow('Beta')
    await waitForOpen(h, B)
    const droppedSocket = h.sim.socket
    act(() => { h.sim.close(1006) })
    await waitForFreshSocket(h.sim, droppedSocket)
    h.openCalls.length = 0 // count only post-reconnect opens from here
    act(() => { h.sim.socket.open() })

    // Land B via recovery while hello#2 is still in flight (900ms delay).
    await landOn('beta-marker')
    await waitFor(() => expect(h.helloCallCount()).toBe(2), { timeout: 8000 })
    expect(h.helloDeliveredCount()).toBeLessThan(2)
    await waitForOpen(h, B)
    expect(h.openCalls.filter((k) => k === B)).toHaveLength(1)

    // Hello lands; afterOnline runs its resume loop now. A duplicate open would enter the
    // hub handler immediately — poll the count, then hold a short settle window after the
    // deterministic hello-delivered condition before the final exact count.
    await waitFor(() => expect(h.helloDeliveredCount()).toBe(2), { timeout: 8000 })
    await sleep(200)
    expect(h.openCalls.filter((k) => k === B)).toHaveLength(1)
    await waitOnlySelected(B)
  }, 20_000)
})

describe('UAT4 reconnect recovery guard is per-host', () => {
  const HOST_B = 'host_uat4_b'

  it('switch A(online) → B(online) still recovers B selection whose timeline is missing', async () => {
    const a = makeHarness()
    const b = makeHarness({ hostId: HOST_B })
    h = a
    extraConns.push(b.conn)
    act(() => { render(<Workbench connections={[{ hostId: HOST, conn: a.conn }, { hostId: HOST_B, conn: b.conn }]} />) })
    act(() => { a.conn.start(); b.conn.start() })
    act(() => { a.sim.socket.open(); b.sim.socket.open() })
    await waitFor(() => expect(useWB.getState().activeHostId).toBe(HOST), { timeout: 8000 })
    await waitFor(() => expect(useWB.getState().slices[HOST_B]?.state).toBe('online'), { timeout: 8000 })
    await waitFor(() => expect(screen.getByText('Alpha')).toBeTruthy(), { timeout: 8000 })

    // Host A works normally: open Alpha on A.
    clickRow('Alpha'); await landOn('alpha-marker')
    const aOpensBeforeSwitch = a.openCalls.filter((k) => k === A).length
    expect(aOpensBeforeSwitch).toBeGreaterThanOrEqual(1)

    // B was left with Beta selected but NO timeline (its open died earlier / it reconnected
    // while inactive — the recovery effect never observed B's transition).
    act(() => { useWB.getState().selectSession(HOST_B, B) })
    expect(useWB.getState().slices[HOST_B]?.timelines[B]).toBeUndefined()

    // Switching to the already-online B must run B's recovery exactly once.
    act(() => { useWB.getState().setActiveHost(HOST_B) })
    await landOn('beta-marker')
    await waitFor(() => expect(b.openCalls.filter((k) => k === B)).toHaveLength(1), { timeout: 8000 })
    await sleep(150) // settle window: a second B open would have entered the hub by now
    expect(b.openCalls.filter((k) => k === B)).toHaveLength(1)
    expect(a.openCalls.filter((k) => k === A)).toHaveLength(aOpensBeforeSwitch)
    const bTurns = useWB.getState().slices[HOST_B]?.timelines[B]?.turns ?? []
    expect(bTurns.length).toBeGreaterThan(0)
    for (const t of bTurns) expect(t.user.text).toContain('beta-marker')
  }, 20_000)

  it('previously-active host reconnecting while inactive still recovers on switch back (generation-keyed prev entry)', async () => {
    // Reviewer regression (the branch the test above cannot reach): B was ACTIVE and online
    // (its prev entry froze as {connB, 'online'}), then went inactive, dropped, and reconnected
    // on the SAME HostConnection object. The per-host guard must not treat that frozen entry as
    // "still online" — the connection generation moved while B was inactive.
    const a = makeHarness()
    const b = makeHarness({ hostId: HOST_B, openDelayMs: { [B]: 2000 } })
    h = a
    extraConns.push(b.conn)
    act(() => { render(<Workbench connections={[{ hostId: HOST, conn: a.conn }, { hostId: HOST_B, conn: b.conn }]} />) })
    act(() => { a.conn.start(); b.conn.start() })
    act(() => { a.sim.socket.open(); b.sim.socket.open() })
    await waitFor(() => expect(useWB.getState().activeHostId).toBe(HOST), { timeout: 8000 })
    await waitFor(() => expect(useWB.getState().slices[HOST_B]?.state).toBe('online'), { timeout: 8000 })
    await waitFor(() => expect(screen.getByText('Alpha')).toBeTruthy(), { timeout: 8000 })

    clickRow('Alpha'); await landOn('alpha-marker')

    // Activate B while online: the recovery effect observes B online on its first generation.
    act(() => { useWB.getState().setActiveHost(HOST_B) })
    await waitFor(() => expect(screen.getByText('Beta')).toBeTruthy(), { timeout: 8000 })
    await waitFor(() => expect(useWB.getState().slices[HOST_B]?.state).toBe('online'), { timeout: 8000 })

    // B's Beta open goes in flight (2s hub delay), then B goes inactive mid-open and its
    // socket drops while inactive — the open dies, never lands in the watch set, no timeline.
    clickRow('Beta')
    await waitForOpen(b, B)
    act(() => { useWB.getState().setActiveHost(HOST) })
    expect(useWB.getState().slices[HOST_B]?.timelines[B]).toBeUndefined()
    const droppedSocket = b.sim.socket
    act(() => { b.sim.close(1006) })
    await waitFor(() => expect(b.conn.online).toBe(false), { timeout: 8000 })
    await waitForFreshSocket(b.sim, droppedSocket)

    // B reconnects while A is still active. afterOnline cannot resume Beta (never watched),
    // so B comes back online with its selection still missing its timeline.
    act(() => { b.sim.socket.open() })
    await waitFor(() => expect(useWB.getState().slices[HOST_B]?.state).toBe('online'), { timeout: 8000 })
    await waitFor(() => expect(b.helloDeliveredCount()).toBeGreaterThanOrEqual(2), { timeout: 8000 })
    expect(useWB.getState().slices[HOST_B]?.selectedSessionKey).toBe(B)
    expect(useWB.getState().slices[HOST_B]?.timelines[B]).toBeUndefined()
    const bOpensBeforeSwitchBack = b.openCalls.filter((k) => k === B).length
    expect(bOpensBeforeSwitchBack).toBe(1) // only the pre-drop open that died

    // Switch back to B: recovery must run exactly once and land the timeline.
    // Pre-fix the frozen same-conn 'online' prev entry swallowed it forever (0 opens).
    act(() => { useWB.getState().setActiveHost(HOST_B) })
    await waitFor(() => expect(b.openCalls.filter((k) => k === B)).toHaveLength(bOpensBeforeSwitchBack + 1), { timeout: 8000 })
    await landOn('beta-marker')
    await sleep(250) // settle window: a duplicate B open would have entered the hub by now
    expect(b.openCalls.filter((k) => k === B)).toHaveLength(bOpensBeforeSwitchBack + 1)
    const bTurns = useWB.getState().slices[HOST_B]?.timelines[B]?.turns ?? []
    expect(bTurns.length).toBeGreaterThan(0)
    for (const t of bTurns) expect(t.user.text).toContain('beta-marker')
  }, 20_000)
})
