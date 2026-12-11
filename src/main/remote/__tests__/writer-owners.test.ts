import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TurnPatch } from '@shared/remote'
import { UiRouter } from '../ui-router'
import { SessionHub, type HubClient } from '../session-hub'
import { FakeHost } from '../testing/fake-host'
import { canonicalTranscriptPathHashSync } from '../tui-bridge-client'
import { SessionFileWatcher } from '../session-file-watcher'
import { setVisibleSessionFile } from '../../completion-notification-events'

/**
 * T5 writer-owner resolution (spec C): passive lease + bridge-discovery signals under a
 * fake agent dir. `pidAlive` uses kill(pid, 0), so live signals ride on `process.pid`
 * (this test process) and dead signals on a certainly-dead pid.
 */

let tmpDir: string
let agentDir: string
let bridgeDir: string
let leasesDir: string
let host: FakeHost
let hub: SessionHub
let sessionFile: string
let pathHash: string
let watcher: SessionFileWatcher | null = null

const DEAD_PID = 2_147_483_000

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

async function writeLease(rec: Record<string, unknown>): Promise<void> {
  await mkdir(leasesDir, { recursive: true })
  await writeFile(join(leasesDir, 'lease-1.json'), JSON.stringify(rec), 'utf8')
}

function leaseRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lease_id: 'lease-1',
    session_id: 'sess-1',
    path_hash: pathHash,
    runtime: 'desktop',
    build_hash: 'build',
    opened_at: '2026-12-10T00:00:00.000000Z',
    pid: process.pid,
    process_start_utc: 'UNKNOWN',
    lease_state: 'open',
    owner_kind: 'lix-worker',
    owner_epoch: 2,
    writer_state: 'idle',
    ...over,
  }
}

async function writeDiscovery(adv: Record<string, unknown>): Promise<void> {
  await mkdir(bridgeDir, { recursive: true })
  await writeFile(join(bridgeDir, `${pathHash}.json`), JSON.stringify(adv), 'utf8')
}

function discoveryV2(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: process.pid,
    port: 47901,
    tokenFingerprint: 'fp-secret',
    sessionId: 'sess-1',
    writerState: 'idle',
    protocolVersion: 2,
    pidStartIdentity: '2026-12-10T00:00:00.000000Z',
    generation: 7,
    ...over,
  }
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'lix-writer-owners-'))
  agentDir = join(tmpDir, 'agent')
  bridgeDir = join(agentDir, 'owner-bridge')
  leasesDir = join(agentDir, 'session-open-leases', 'leases')
  host = new FakeHost({ projects: ['/work/pi-app'] })
  sessionFile = host.addSession('/work/pi-app', 'owner test', [{ user: 'hi', answer: 'hello' }])
  // The hub hashes the realpath of the file; the fake session file may not exist on disk,
  // and the sync hash falls back to the raw path in that case — same fallback on both sides.
  pathHash = canonicalTranscriptPathHashSync(sessionFile)
  const ui = new UiRouter(host, () => {})
  hub = new SessionHub(host, ui, () => ['/work/pi-app'], Date.now, { agentDir: () => agentDir })
})

afterEach(async () => {
  watcher?.stop()
  watcher = null
  hub.disposeExternalWatch()
  hub.dispose()
  host.dispose()
  await rm(tmpDir, { recursive: true, force: true })
})

describe('writerOwnerFor signal resolution', () => {
  it('no signals → kind none, bridge absent', () => {
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'none', bridgeState: 'absent', epoch: 0 })
    expect(info.pid).toBeUndefined()
  })

  it('live lix-worker lease → kind worker with lease pid + ownerEpoch', async () => {
    await writeLease(leaseRecord())
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'worker', pid: process.pid, ownerEpoch: 2, bridgeState: 'absent' })
  })

  it('dead lease holder → kind none (stale record ignored)', async () => {
    await writeLease(leaseRecord({ pid: DEAD_PID }))
    expect(hub.writerOwnerFor(sessionFile).kind).toBe('none')
  })

  it('discovery v2 + corroborating tui lease → kind tui, bridgeState verified-owner, no secret material', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
    await writeFile(join(bridgeDir, `${pathHash}.token`), 'super-secret-token', 'utf8')
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'tui', pid: process.pid, ownerEpoch: 5, bridgeState: 'verified-owner', generation: 7, protocolVersion: 2 })
    const wire = JSON.stringify(info)
    expect(wire).not.toContain('super-secret-token')
    expect(wire).not.toContain('fp-secret')
    expect(wire).not.toContain('token')
    expect(Object.keys(info).sort()).toEqual(['bridgeState', 'epoch', 'generation', 'kind', 'ownerEpoch', 'pid', 'protocolVersion'])
  })

  it('discovery v2 without lease → kind tui, bridgeState present (uncorroborated)', async () => {
    await writeDiscovery(discoveryV2())
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'tui', bridgeState: 'present', generation: 7 })
    expect(info.ownerEpoch).toBeUndefined()
  })

  it('legacy discovery (no protocolVersion) → bridgeState unsupported, kind tui while pid alive', async () => {
    const adv = discoveryV2()
    delete adv.protocolVersion
    await writeDiscovery(adv)
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'tui', bridgeState: 'unsupported', protocolVersion: 1 })
  })

  it('malformed discovery + no lease → kind unknown (never guess)', async () => {
    await mkdir(bridgeDir, { recursive: true })
    await writeFile(join(bridgeDir, `${pathHash}.json`), '{not json', 'utf8')
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'unknown', bridgeState: 'unverified' })
  })

  it('two open leases claiming the transcript → kind unknown (conflict, never guess)', async () => {
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
    await mkdir(leasesDir, { recursive: true })
    await writeFile(join(leasesDir, 'lease-2.json'), JSON.stringify(leaseRecord({ lease_id: 'lease-2', owner_kind: 'tui', owner_epoch: 9, pid: DEAD_PID })), 'utf8')
    expect(hub.writerOwnerFor(sessionFile).kind).toBe('unknown')
  })

  it('matching lease with invalid owner_kind → kind unknown (writer class unprovable)', async () => {
    await writeLease(leaseRecord({ owner_kind: 'mystery' }))
    expect(hub.writerOwnerFor(sessionFile).kind).toBe('unknown')
  })

  it('negative protocolVersion in discovery → bridgeState unverified, never echoed (schema-valid)', async () => {
    await writeDiscovery(discoveryV2({ protocolVersion: -1 }))
    const info = hub.writerOwnerFor(sessionFile)
    expect(info.bridgeState).toBe('unverified')
    expect(info.protocolVersion).toBeUndefined()
  })

  it('pid reuse: lease identity disagrees with advertisement identity → kind unknown, not verified', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5, process_start_utc: '2026-01-01T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2({ pidStartIdentity: '2026-06-01T00:00:00.000000Z' }))
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'unknown', bridgeState: 'present' })
  })

  it('agreeing lease + advertisement start identities corroborate verified-owner', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
    expect(hub.writerOwnerFor(sessionFile).bridgeState).toBe('verified-owner')
  })

  it('UNKNOWN lease identity never corroborates → bridgeState present, not verified-owner', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5 })) // process_start_utc: 'UNKNOWN'
    await writeDiscovery(discoveryV2())
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'tui', bridgeState: 'present', ownerEpoch: 5 })
  })

  it('malformed v2 discovery (missing sessionId) + live pid → kind unknown, never tui-from-bridge', async () => {
    await writeDiscovery(discoveryV2({ sessionId: undefined }))
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'unknown', bridgeState: 'unverified' })
    expect(info.pid).toBeUndefined()
  })

  it('corroborating pair + conflicting second lease → kind unknown, never verified-owner', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await mkdir(leasesDir, { recursive: true })
    await writeFile(join(leasesDir, 'lease-2.json'), JSON.stringify(leaseRecord({ lease_id: 'lease-2', owner_kind: 'tui', owner_epoch: 9, pid: DEAD_PID })), 'utf8')
    await writeDiscovery(discoveryV2())
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'unknown', bridgeState: 'present' })
  })

  it('corroborating pair + garbage lease file → kind unknown, never verified-owner (fail-closed registry)', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await mkdir(leasesDir, { recursive: true })
    await writeFile(join(leasesDir, 'garbage.json'), '{broken', 'utf8')
    await writeDiscovery(discoveryV2())
    const info = hub.writerOwnerFor(sessionFile)
    expect(info).toMatchObject({ kind: 'unknown', bridgeState: 'present' })
  })

  it('non-open lease_state on a matching record → kind unknown (malformed, never ignored)', async () => {
    await writeLease(leaseRecord({ lease_state: 'bogus' }))
    expect(hub.writerOwnerFor(sessionFile).kind).toBe('unknown')
  })
})

describe('epoch consistency', () => {
  it('lease-only flip (no watcher call) is caught by read-path revalidation and bumps epoch', async () => {
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
    const before = hub.writerOwnerFor(sessionFile)
    expect(before).toMatchObject({ kind: 'worker', ownerEpoch: 2 })
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 3 }))
    const after = hub.writerOwnerFor(sessionFile)
    expect(after.ownerEpoch).toBe(3)
    expect(after.epoch).toBeGreaterThan(before.epoch)
  })

  it('stable signals keep serving the cached answer with a stable epoch', async () => {
    await writeLease(leaseRecord())
    const a = hub.writerOwnerFor(sessionFile)
    const b = hub.writerOwnerFor(sessionFile)
    expect(b).toEqual(a)
  })

  it('watcher dir-signal flip worker→tui refreshes the hub and notifies list subscribers', async () => {
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
    const client = new FakeClient('c1')
    await hub.watchList(client, '/work/pi-app')
    const before = hub.writerOwnerFor(sessionFile)
    expect(before.kind).toBe('worker')

    watcher = new SessionFileWatcher(() => {}, Date.now, () => bridgeDir)
    await watcher.tick() // seeds the discovery baseline (empty)

    // TUI takes over: bridge discovery appears + lease flips to tui.
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 6, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
    await watcher.tick()

    const after = hub.writerOwnerFor(sessionFile)
    expect(after).toMatchObject({ kind: 'tui', bridgeState: 'verified-owner', ownerEpoch: 6 })
    expect(after.epoch).toBeGreaterThan(before.epoch)
    await vi.waitFor(() => {
      expect(client.events.some((e) => e.m === 'sessions.update')).toBe(true)
    })
  })

  it('watcher vanish tui→none refreshes after discovery removal', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 6 }))
    await writeDiscovery(discoveryV2())
    expect(hub.writerOwnerFor(sessionFile).kind).toBe('tui')

    watcher = new SessionFileWatcher(() => {}, Date.now, () => bridgeDir)
    await watcher.tick() // seed with discovery present
    const { rm } = await import('node:fs/promises')
    await rm(join(bridgeDir, `${pathHash}.json`))
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 7 }))
    await watcher.tick()

    expect(hub.writerOwnerFor(sessionFile)).toMatchObject({ kind: 'worker', bridgeState: 'absent', ownerEpoch: 7 })
  })

  it('lease-only flip (no discovery change) is caught in the watcher cycle via onWatchTick', async () => {
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
    const client = new FakeClient('c2')
    await hub.watchList(client, '/work/pi-app')
    const before = hub.writerOwnerFor(sessionFile)
    expect(before.kind).toBe('worker')
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 3 }))
    await hub.onWatchTick(new Map())
    // Notification landed from the tick itself — no writerOwnerFor read was needed.
    await vi.waitFor(() => {
      expect(client.events.some((e) => e.m === 'sessions.update')).toBe(true)
    })
    const after = hub.writerOwnerFor(sessionFile)
    expect(after.ownerEpoch).toBe(3)
    expect(after.epoch).toBe(before.epoch + 1)
  })

  it('first watcher tick never fires a flood of appeared callbacks', async () => {
    await writeDiscovery(discoveryV2())
    // Hub already resolved tui before the watcher starts; seeding must not bump epoch.
    const before = hub.writerOwnerFor(sessionFile)
    watcher = new SessionFileWatcher(() => {}, Date.now, () => bridgeDir)
    await watcher.tick()
    const after = hub.writerOwnerFor(sessionFile)
    expect(after.epoch).toBe(before.epoch)
    expect(existsSync(join(bridgeDir, `${pathHash}.json`))).toBe(true)
  })
})

describe('fastPathSessionFiles (T6)', () => {
  const ENV = 'LI_TUI_PROMPT_INJECT'
  let prevEnv: string | undefined
  beforeEach(() => {
    prevEnv = process.env[ENV]
    process.env[ENV] = '1'
  })
  afterEach(() => {
    if (prevEnv === undefined) delete process.env[ENV]
    else process.env[ENV] = prevEnv
    setVisibleSessionFile(null)
  })

  async function tuiSignals(): Promise<void> {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
  }
  async function openVisible(id = 'vis'): Promise<FakeClient> {
    const c = new FakeClient(id)
    await hub.open(c, sessionFile)
    return c
  }

  it('flag off => no fast-path sessions even when visible + verified tui', async () => {
    await tuiSignals()
    await openVisible()
    delete process.env[ENV]
    expect(hub.fastPathSessionFiles()).toEqual([])
  })

  it('tui-owned but not visible (never opened, renderer elsewhere) => excluded', async () => {
    await tuiSignals()
    expect(hub.writerOwnerFor(sessionFile)).toMatchObject({ kind: 'tui', bridgeState: 'verified-owner' })
    expect(hub.fastPathSessionFiles()).toEqual([])
  })

  it('visible via an open client (subscriber) => included; close() drops eligibility', async () => {
    await tuiSignals()
    const c = await openVisible()
    expect(hub.fastPathSessionFiles()).toEqual([sessionFile])
    hub.close(c, sessionFile)
    expect(hub.fastPathSessionFiles()).toEqual([])
  })

  it('fastPathStillEligible: fresh re-check follows flip-away, flip-back, and close', async () => {
    await tuiSignals()
    const c = await openVisible()
    expect(hub.fastPathStillEligible(sessionFile)).toBe(true)
    await rm(join(bridgeDir, `${pathHash}.json`), { force: true })
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 8 }))
    expect(hub.fastPathStillEligible(sessionFile)).toBe(false)
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 9, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
    expect(hub.fastPathStillEligible(sessionFile)).toBe(true)
    hub.close(c, sessionFile)
    expect(hub.fastPathStillEligible(sessionFile)).toBe(false)
  })

  it('visible via the desktop renderer session => included without any subscriber or hub entry', async () => {
    await tuiSignals()
    // No authorize/open: the hub has NO entry for this session yet. The renderer-visible
    // file alone (which the watcher already tracks via observedSessionFiles) qualifies it.
    setVisibleSessionFile(sessionFile)
    expect(hub.fastPathSessionFiles()).toEqual([sessionFile])
  })

  it('bridgeState present (v2 discovery, uncorroborated) => included', async () => {
    await writeDiscovery(discoveryV2())
    await openVisible()
    expect(hub.fastPathSessionFiles()).toEqual([sessionFile])
  })

  it('legacy unsupported bridge (kind tui, no v2) => excluded (baseline cadence)', async () => {
    const adv = discoveryV2()
    delete adv.protocolVersion
    await writeDiscovery(adv)
    await openVisible()
    expect(hub.writerOwnerFor(sessionFile)).toMatchObject({ kind: 'tui', bridgeState: 'unsupported' })
    expect(hub.fastPathSessionFiles()).toEqual([])
  })

  it('lease-only tui (no bridge advertisement) => excluded (baseline cadence)', async () => {
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 5 }))
    await openVisible()
    expect(hub.writerOwnerFor(sessionFile)).toMatchObject({ kind: 'tui', bridgeState: 'absent' })
    expect(hub.fastPathSessionFiles()).toEqual([])
  })

  it('ownership flip lands via tickFastPath (epoch bump + list notify) and flip-back reverts eligibility', async () => {
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
    const listClient = new FakeClient('lister')
    await hub.watchList(listClient, '/work/pi-app')
    await openVisible()
    watcher = new SessionFileWatcher(() => {}, Date.now, () => bridgeDir)
    await watcher.tick() // seed discovery baseline (empty)
    const before = hub.writerOwnerFor(sessionFile)
    expect(before.kind).toBe('worker')
    expect(hub.fastPathSessionFiles()).toEqual([])

    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 6, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
    const revBefore = hub.writerOwnerEpochRevision()
    listClient.events.length = 0 // drop pre-flip noise: only a NEW sessions.update may satisfy the assertion below
    await watcher.tickFastPath()
    // Pure-read revision first: the tick itself must have bumped it (writerOwnerFor below
    // re-resolves and could otherwise mask a tick that missed the flip).
    expect(hub.writerOwnerEpochRevision()).toBeGreaterThan(revBefore)
    const after = hub.writerOwnerFor(sessionFile)
    expect(after).toMatchObject({ kind: 'tui', bridgeState: 'verified-owner', ownerEpoch: 6 })
    expect(after.epoch).toBeGreaterThan(before.epoch)
    expect(hub.fastPathSessionFiles()).toEqual([sessionFile])
    await vi.waitFor(() => {
      expect(listClient.events.some((e) => e.m === 'sessions.update' && JSON.stringify(e.p).includes(sessionFile))).toBe(true)
    })

    await rm(join(bridgeDir, `${pathHash}.json`), { force: true })
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 7 }))
    await watcher.tickFastPath()
    expect(hub.writerOwnerFor(sessionFile)).toMatchObject({ kind: 'worker', bridgeState: 'absent', ownerEpoch: 7 })
    expect(hub.fastPathSessionFiles()).toEqual([]) // reverted: baseline 5s gate from here on
  })

  it('flag off: tickFastPath alone never propagates an ownership flip (main tick still does, baseline)', async () => {
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
    await openVisible()
    watcher = new SessionFileWatcher(() => {}, Date.now, () => bridgeDir)
    await watcher.tick()
    const before = hub.writerOwnerFor(sessionFile)
    delete process.env[ENV]
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 6, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
    const revBefore = hub.writerOwnerEpochRevision()
    await watcher.tickFastPath()
    // Flag off: the fast tick must not propagate the flip (pure-read revision unchanged —
    // a resolving probe here could bump it and fake a pass).
    expect(hub.writerOwnerEpochRevision()).toBe(revBefore)
    expect(hub.fastPathSessionFiles()).toEqual([])
    await watcher.tick()
    expect(hub.writerOwnerEpochRevision()).toBeGreaterThan(revBefore) // baseline main tick lands it
    expect(hub.writerOwnerFor(sessionFile).kind).toBe('tui')
    expect(hub.writerOwnerFor(sessionFile).epoch).toBeGreaterThan(before.epoch)
  })

  it('first-sight flip for a visible session notifies list subscribers from the fast tick (no prior owner poll)', async () => {
    await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
    const listClient = new FakeClient('first-sight')
    await hub.watchList(listClient, '/work/pi-app')
    await openVisible()
    watcher = new SessionFileWatcher(() => {}, Date.now, () => bridgeDir)
    await watcher.tick() // seed discovery baseline; owner never resolved on this hub yet
    const revBefore = hub.writerOwnerEpochRevision()
    await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 6, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
    await writeDiscovery(discoveryV2())
    listClient.events.length = 0 // drop pre-flip noise: only a NEW sessions.update may satisfy the assertion below
    await watcher.tickFastPath()
    // No writerOwnerFor call before these assertions: notification must come from the tick.
    expect(hub.writerOwnerEpochRevision()).toBeGreaterThan(revBefore)
    await vi.waitFor(() => {
      expect(listClient.events.some((e) => e.m === 'sessions.update' && JSON.stringify(e.p).includes(sessionFile))).toBe(true)
    })
  })

  it('SLO harness: ownership-flip -> hub epoch latency, fast tick (1s) vs baseline tick (3s)', async () => {
    const offsets = [100, 900, 1500, 2100, 2900]
    async function measure(fast: boolean, offsetMs: number): Promise<number> {
      let nowMs = 0
      const hub2 = new SessionHub(host, new UiRouter(host, () => {}), () => ['/work/pi-app'], () => nowMs, { agentDir: () => agentDir })
      const w2 = new SessionFileWatcher(() => {}, () => nowMs, () => bridgeDir)
      try {
        const c = new FakeClient('slo')
        await hub2.open(c, sessionFile) // visible: subscriber on hub2's entry
        await rm(join(bridgeDir, `${pathHash}.json`), { force: true })
        await writeLease(leaseRecord({ owner_kind: 'lix-worker', owner_epoch: 2 }))
        const before = hub2.writerOwnerFor(sessionFile)
        expect(before.kind).toBe('worker')
        const beforeRevision = hub2.writerOwnerEpochRevision()
        if (fast) await w2.tickFastPath()
        else await w2.tick()
        let flipped = false
        for (let t = 100; t <= 12000; t += 100) {
          nowMs = t
          if (!flipped && t >= offsetMs) {
            await writeLease(leaseRecord({ owner_kind: 'tui', owner_epoch: 6, process_start_utc: '2026-12-10T00:00:00.000000Z' }))
            await writeDiscovery(discoveryV2())
            flipped = true
          }
          let ticked = false
          if (fast && t % 1000 === 0) {
            await w2.tickFastPath()
            ticked = true
          }
          if (!fast && t % 3000 === 0) {
            await w2.tick()
            ticked = true
          }
          // Checked only at tick boundaries via the pure-read revision: discovery/lease
          // re-resolution inside the tick is what bumps it. (writerOwnerFor re-resolves on
          // every call, so probing with it could fake a pass if the tick had missed.)
          if (ticked && hub2.writerOwnerEpochRevision() > beforeRevision) return t - offsetMs
        }
        throw new Error('ownership flip never propagated within the harness window')
      } finally {
        w2.stop()
        hub2.disposeExternalWatch()
        hub2.dispose()
      }
    }
    const pct = (xs: number[], q: number) => {
      const s = [...xs].sort((a, b) => a - b)
      return s[Math.max(0, Math.ceil(q * s.length) - 1)] as number
    }
    const baseline: number[] = []
    const fastPath: number[] = []
    for (const off of offsets) baseline.push(await measure(false, off))
    for (const off of offsets) fastPath.push(await measure(true, off))
    expect(baseline).toEqual([2900, 2100, 1500, 900, 100])
    expect(fastPath).toEqual([900, 100, 500, 900, 100])
    expect([pct(baseline, 0.5), pct(baseline, 0.95)]).toEqual([1500, 2900])
    expect([pct(fastPath, 0.5), pct(fastPath, 0.95)]).toEqual([500, 900])
    expect(pct(fastPath, 0.95)).toBeLessThan(pct(baseline, 0.95))
  })
})
