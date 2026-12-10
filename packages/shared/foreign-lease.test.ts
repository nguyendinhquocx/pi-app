import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { foreignLiveLeaseExists, withForeignLeaseGuard } from './foreign-lease'

let agentDir: string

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
    expect(foreignLiveLeaseExists({ pathHash: 'h1', agentDir })).toBe(false)
  })

  it('foreign live lease (unprovable liveness) → owned', async () => {
    await writeLease({ path_hash: 'h1', lease_state: 'open', pid: 999_999, process_start_utc: 'UNKNOWN' })
    expect(foreignLiveLeaseExists({ pathHash: 'h1', agentDir })).toBe(true)
    expect(foreignLiveLeaseExists({ pathHash: 'other', agentDir })).toBe(false)
  })

  it('malformed pid types fail closed (no string coercion into own-lease match)', async () => {
    await writeLease({ path_hash: 'h1', lease_state: 'open', pid: String(process.pid), process_start_utc: 'UNKNOWN' })
    expect(foreignLiveLeaseExists({ pathHash: 'h1', agentDir })).toBe(true)
  })

  it('record for this path with a non-open lease_state fails closed', async () => {
    await writeLease({ path_hash: 'h1', lease_state: 'bogus', pid: 999_999, process_start_utc: 'UNKNOWN' })
    expect(foreignLiveLeaseExists({ pathHash: 'h1', agentDir })).toBe(true)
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

  it('own-pid lease is not foreign', async () => {
    await writeLease({ path_hash: 'h1', lease_state: 'open', pid: process.pid, process_start_utc: 'UNKNOWN' })
    expect(foreignLiveLeaseExists({ pathHash: 'h1', agentDir })).toBe(false)
  })
})

describe('withForeignLeaseGuard', () => {
  it('runs fn when no foreign lease exists and releases the guard', async () => {
    const fn = vi.fn(() => 'appended')
    const result = withForeignLeaseGuard({ pathHash: 'h1', agentDir }, fn)
    expect(result).toEqual({ ok: true, value: 'appended' })
    expect(fn).toHaveBeenCalledOnce()
    // Guard released: a second guarded run also succeeds.
    expect(withForeignLeaseGuard({ pathHash: 'h1', agentDir }, fn).ok).toBe(true)
  })

  it('refuses without running fn while a foreign live lease exists', async () => {
    await writeLease({ path_hash: 'h1', lease_state: 'open', pid: 999_999, process_start_utc: 'UNKNOWN' })
    const fn = vi.fn(() => 'appended')
    const result = withForeignLeaseGuard({ pathHash: 'h1', agentDir }, fn)
    expect(result.ok).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })
})
