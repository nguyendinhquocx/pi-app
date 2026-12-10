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
