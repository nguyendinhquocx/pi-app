import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { foreignLiveLeaseExists, withForeignLeaseGuard } from './foreign-lease'

let agentDir: string
const HASH = 'a'.repeat(64)
const OTHER_HASH = 'b'.repeat(64)

function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lease_id: 'lease-1',
    session_id: 'sess-1',
    path_hash: HASH,
    pid: 999_999,
    process_start_utc: 'UNKNOWN',
    runtime: 'lix-worker',
    build_hash: '2',
    opened_at: '2026-12-10T00:00:00.000Z',
    lease_state: 'open',
    ...overrides,
  }
}

async function writeLease(record: Record<string, unknown>): Promise<void> {
  const leasesDir = join(agentDir, 'session-open-leases', 'leases')
  await mkdir(leasesDir, { recursive: true })
  await writeFile(join(leasesDir, 'lease-1.json'), JSON.stringify(record), 'utf8')
}

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'lix-foreign-lease-'))
})

afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true })
})

describe('foreignLiveLeaseExists', () => {
  it('no leases dir → not owned', () => {
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(false)
  })

  it('foreign live lease (unprovable liveness) → owned; other path → not owned', async () => {
    await writeLease(validRecord())
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(true)
    expect(foreignLiveLeaseExists({ pathHash: OTHER_HASH, agentDir })).toBe(false)
  })

  it('malformed pid types fail closed (no string coercion into own-lease match)', async () => {
    await writeLease(validRecord({ pid: String(process.pid) }))
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(true)
  })

  it('schema-invalid record (missing path_hash) fails closed before path filtering', async () => {
    await writeLease({ lease_id: 'x' })
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(true)
  })

  it('record for this path with a non-open lease_state fails closed', async () => {
    await writeLease(validRecord({ lease_state: 'bogus' }))
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(true)
  })

  it('malformed guard record fails closed (fn never runs)', async () => {
    const guardsDir = join(agentDir, 'session-open-leases', 'guards')
    await mkdir(guardsDir, { recursive: true })
    await writeFile(join(guardsDir, 'h1.lock'), JSON.stringify({ guard_id: 'x' }), 'utf8')
    const fn = vi.fn(() => 'appended')
    const result = withForeignLeaseGuard({ pathHash: 'h1', agentDir }, fn)
    expect(result.ok).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('handoff-pending without token/epoch is schema-invalid (SDK mirror) → fail closed', async () => {
    await writeLease(validRecord({ writer_state: 'handoff-pending' }))
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(true)
    // ...even for a different path's check (invalid records count before path filtering).
    expect(foreignLiveLeaseExists({ pathHash: OTHER_HASH, agentDir })).toBe(true)
  })

  it('non-string heartbeat_utc is schema-invalid → fail closed', async () => {
    await writeLease(validRecord({ heartbeat_utc: 12345 }))
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(true)
  })

  it('own-pid lease is not foreign', async () => {
    await writeLease(validRecord({ pid: process.pid }))
    expect(foreignLiveLeaseExists({ pathHash: HASH, agentDir })).toBe(false)
  })
})

describe('withForeignLeaseGuard', () => {
  it('runs fn when no foreign lease exists and releases the guard', async () => {
    const fn = vi.fn(() => 'appended')
    const result = withForeignLeaseGuard({ pathHash: HASH, agentDir }, fn)
    expect(result).toEqual({ ok: true, value: 'appended' })
    expect(fn).toHaveBeenCalledOnce()
    // Guard released: a second guarded run also succeeds.
    expect(withForeignLeaseGuard({ pathHash: HASH, agentDir }, fn).ok).toBe(true)
  })

  it('refuses without running fn while a foreign live lease exists', async () => {
    await writeLease(validRecord())
    const fn = vi.fn(() => 'appended')
    const result = withForeignLeaseGuard({ pathHash: HASH, agentDir }, fn)
    expect(result.ok).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })
})
