/**
 * Synchronous foreign-lease fence shared by the main process and the session
 * worker (SPEC-2026-12-07 T4 point-of-mutation guards).
 *
 * `SessionManager.appendSessionInfo` (rename) and branched-session creation
 * (fork) bypass the SDK open-lease — their only gate is in-process. A caller
 * about to append to a transcript therefore checks the on-disk lease registry
 * synchronously in the same JS turn as the append: any *live* foreign lease
 * (another pid, proven alive by start-identity death-proof) refuses the write.
 *
 * Fail-closed semantics mirror the SDK registry: unprovable ownership
 * (unreadable/malformed records, invalid pid, unprovable liveness) counts as
 * owned. Only a proven-dead holder (process gone, PID reuse mismatch, or a
 * different Linux boot id) counts as not owning.
 */

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'

/** Strict ISO form the SDK stores (`YYYY-MM-DDTHH:mm:ss.ffffffZ`) with valid date parts. */
function isValidIsoIdentity(value: string): boolean {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/)
  if (!m) return false
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number)
  if (month! < 1 || month! > 12 || hour! > 23 || minute! > 59 || second! > 59) return false
  const leap = year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month! - 1]!
  return day! >= 1 && day! <= days
}

/** Liveness with SDK death-proof semantics: only proven death returns false. */
export function leaseHolderAlive(pid: number, startUtc: string): boolean {
  if (startUtc === 'UNKNOWN') return true
  if (process.platform === 'win32') {
    // A malformed stored identity can never be death-proof: fail closed.
    if (!isValidIsoIdentity(startUtc)) return true
    try {
      // -ErrorAction Stop + try/catch: a non-terminating CIM error must never masquerade
      // as "process not found" (which would be mistaken for death-proof).
      const query =
        `try { $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop; ` +
        `if ($null -eq $p) { '__PI_PROCESS_NOT_FOUND__' } else { $p.CreationDate.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'") } } catch { '__PI_QUERY_ERROR__' }`
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      })
      if (run.status !== 0 || run.error) return true
      const line = String(run.stdout).split(/\r?\n/).find((c) => c.trim() !== '')?.trim()
      // ONLY the explicit not-found sentinel proves death; empty/garbled output is unknown = alive.
      if (line === '__PI_PROCESS_NOT_FOUND__') return false
      if (!line || !isValidIsoIdentity(line)) return true
      return line === startUtc
    } catch {
      return true
    }
  }
  if (process.platform === 'linux') {
    const match = startUtc.match(/^linux-v1:([^:]+):(\d+)$/)
    if (!match) return true
    try {
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      if (bootId !== match[1]) return false
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]
      return ticks === match[2]
    } catch (e) {
      return (e as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT'
    }
  }
  return true
}

/**
 * Schema validation mirroring SDK `parseLeaseRecord` (session-open-lease.ts):
 * a record failing ANY check is malformed — counted before path filtering by
 * the SDK, so here it fails closed regardless of which transcript it names.
 */
function isValidLeaseRecordShape(rec: unknown): boolean {
  if (!rec || typeof rec !== 'object') return false
  const r = rec as Record<string, unknown>
  const isStr = (v: unknown): boolean => typeof v === 'string'
  if (!isStr(r.lease_id) || !isStr(r.session_id) || !isStr(r.path_hash) || !isStr(r.runtime) || !isStr(r.build_hash) || !isStr(r.opened_at)) return false
  if (!/^[a-f0-9]{64}$/.test(r.path_hash as string)) return false
  if (typeof r.pid !== 'number' || !Number.isInteger(r.pid) || r.pid <= 0) return false
  if (typeof r.process_start_utc !== 'string') return false
  const start = r.process_start_utc
  if (start !== 'UNKNOWN' && !isValidIsoIdentity(start) && !/^linux-v1:[^:\s]+:\d+$/.test(start)) return false
  if (r.lease_state !== 'open') return false
  if (r.owner_epoch !== undefined && (typeof r.owner_epoch !== 'number' || !Number.isInteger(r.owner_epoch) || r.owner_epoch < 1)) return false
  if (r.owner_kind !== undefined && r.owner_kind !== 'tui' && r.owner_kind !== 'lix-worker' && r.owner_kind !== 'protocol-test') return false
  if (r.writer_state !== undefined && r.writer_state !== 'idle' && r.writer_state !== 'running' && r.writer_state !== 'handoff-pending') return false
  if (r.heartbeat_utc !== undefined && typeof r.heartbeat_utc !== 'string') return false
  if (r.owner_protocol_version !== undefined && (typeof r.owner_protocol_version !== 'number' || !Number.isInteger(r.owner_protocol_version) || r.owner_protocol_version < 1)) return false
  if (r.handoff_token !== undefined && (typeof r.handoff_token !== 'string' || r.handoff_token.length < 16)) return false
  if (r.handoff_token_hash !== undefined && (typeof r.handoff_token_hash !== 'string' || !/^[a-f0-9]{32}$/.test(r.handoff_token_hash))) return false
  if (r.handoff_token !== undefined && r.handoff_token_hash !== undefined) return false
  if (r.handoff_epoch !== undefined && (typeof r.handoff_epoch !== 'number' || !Number.isInteger(r.handoff_epoch) || r.handoff_epoch < 1)) return false
  const hasHandoffToken = r.handoff_token !== undefined || r.handoff_token_hash !== undefined
  if (hasHandoffToken && r.writer_state !== 'handoff-pending') return false
  if (r.writer_state === 'handoff-pending' && (!hasHandoffToken || r.handoff_epoch === undefined)) return false
  return true
}

export interface ForeignLeaseCheckInput {
  /** Canonical transcript path hash (SDK `canonicalTranscriptIdentity(file).pathHash`). */
  pathHash: string
  /** Agent dir holding `session-open-leases/leases/`. */
  agentDir: string
}

/**
 * True when another live process holds an open lease for this transcript.
 * Synchronous by design: callers run it in the same JS turn as the append it
 * fences, so no cross-process publish can interleave between check and write
 * on this side of the fence.
 */
export function foreignLiveLeaseExists(input: ForeignLeaseCheckInput): boolean {
  try {
    const leasesDir = join(input.agentDir, 'session-open-leases', 'leases')
    if (!existsSync(leasesDir)) return false
    for (const name of readdirSync(leasesDir)) {
      if (!name.endsWith('.json')) continue
      let record: { path_hash?: unknown; lease_state?: unknown; pid?: unknown; process_start_utc?: unknown }
      try {
        record = JSON.parse(readFileSync(join(leasesDir, name), 'utf8')) as typeof record
      } catch {
        return true
      }
      // Malformed/schema-invalid records fail closed BEFORE path filtering (SDK stance):
      // a record we cannot prove belongs to another transcript must refuse the write.
      if (!isValidLeaseRecordShape(record)) return true
      if (record?.path_hash !== input.pathHash) continue
      // Malformed pid (wrong type/value) fails closed — never coerced into an own-lease match.
      if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return true
      if (record.pid === process.pid) continue
      if (leaseHolderAlive(record.pid, String(record.process_start_utc ?? 'UNKNOWN'))) return true
    }
    return false
  } catch {
    return true
  }
}

// ---------------------------------------------------------------------------
// Identity guard: short inter-process mutex mirroring the SDK registry's
// withIdentityGuard protocol (session-open-lease.ts @ pinned SDK revision):
// guard record at `<agentDir>/session-open-leases/guards/<pathHash>.lock`,
// published by atomic hard-link of a fully-written temp file, reclaimed only
// on OS death-proof of the recorded owner. Lease acquisition on the SDK side
// runs under this same guard for its claim/update transactions, so holding it
// across check+append serializes us against a concurrent TUI lease claim.
// ---------------------------------------------------------------------------

let ownStartCache: string | undefined

function ownStartUtc(): string {
  if (ownStartCache) return ownStartCache
  let result = 'UNKNOWN'
  if (process.platform === 'win32') {
    try {
      const query =
        `try { $p = Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid}" -ErrorAction Stop; ` +
        `if ($null -eq $p) { '__PI_PROCESS_NOT_FOUND__' } else { $p.CreationDate.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'") } } catch { '__PI_QUERY_ERROR__' }`
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      })
      if (run.status === 0 && !run.error) {
        const line = String(run.stdout).split(/\r?\n/).find((c) => c.trim() !== '')?.trim()
        if (line && line !== '__PI_PROCESS_NOT_FOUND__' && isValidIsoIdentity(line)) result = line
      }
    } catch { /* UNKNOWN stays */ }
  } else if (process.platform === 'linux') {
    try {
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8')
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]
      if (bootId && ticks) result = `linux-v1:${bootId}:${ticks}`
    } catch { /* UNKNOWN stays */ }
  }
  if (result !== 'UNKNOWN') ownStartCache = result
  return result
}

interface GuardRecord {
  guard_id: string
  path_hash: string
  owner_pid: number
  owner_start_utc: string
  started_at: string
}

type AcquireResult =
  | { ok: true; guardPath: string; guardId: string }
  | { ok: false; message: string }

function readGuardRecord(guardPath: string): GuardRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(guardPath, 'utf8')) as Partial<GuardRecord>
    if (typeof parsed?.guard_id !== 'string' || !parsed.guard_id) return undefined
    if (typeof parsed?.path_hash !== 'string' || !parsed.path_hash) return undefined
    if (typeof parsed?.owner_pid !== 'number' || !Number.isInteger(parsed.owner_pid) || parsed.owner_pid <= 0) return undefined
    if (typeof parsed?.owner_start_utc !== 'string' || !parsed.owner_start_utc) return undefined
    if (typeof parsed?.started_at !== 'string' || !parsed.started_at) return undefined
    return parsed as GuardRecord
  } catch {
    return undefined
  }
}

function acquireIdentityGuard(agentDir: string, pathHash: string): AcquireResult {
  const guardsDir = join(agentDir, 'session-open-leases', 'guards')
  try {
    mkdirSync(guardsDir, { recursive: true })
  } catch (e) {
    return { ok: false, message: `cannot create identity guard dir: ${String(e)}` }
  }
  const guardPath = join(guardsDir, `${pathHash}.lock`)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const guardId = randomUUID().replace(/-/g, '')
    const record: GuardRecord = {
      guard_id: guardId,
      path_hash: pathHash,
      owner_pid: process.pid,
      owner_start_utc: ownStartUtc(),
      started_at: new Date().toISOString(),
    }
    const tmpPath = `${guardPath}.${process.pid}.${process.hrtime.bigint()}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(tmpPath, 'wx')
      writeSync(fd, `${JSON.stringify(record, null, 2)}\n`, 0, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
    } catch (e) {
      if (fd !== undefined) closeSync(fd)
      try { rmSync(tmpPath, { force: true }) } catch { /* best effort */ }
      return { ok: false, message: `failed to write identity guard: ${String(e)}` }
    }
    try {
      linkSync(tmpPath, guardPath)
      rmSync(tmpPath, { force: true })
      return { ok: true, guardPath, guardId }
    } catch (e) {
      try { rmSync(tmpPath, { force: true }) } catch { /* best effort */ }
      if ((e as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
        return { ok: false, message: `failed to acquire identity guard: ${String(e)}` }
      }
    }
    // Contention: reclaim only with OS death-proof of the recorded owner.
    const existing = readGuardRecord(guardPath)
    if (!existing) return { ok: false, message: 'identity guard record exists but is unreadable' }
    if (existing.owner_pid === process.pid) return { ok: false, message: 'identity guard is already held by this process' }
    if (leaseHolderAlive(Number(existing.owner_pid), String(existing.owner_start_utc ?? 'UNKNOWN'))) {
      return { ok: false, message: `identity guard held by live owner (pid ${existing.owner_pid})` }
    }
    const stalePath = `${guardPath}.${existing.guard_id}.stale-${process.hrtime.bigint()}`
    try {
      renameSync(guardPath, stalePath)
    } catch (e) {
      return { ok: false, message: `failed to reclaim stale identity guard: ${String(e)}` }
    }
    const quarantined = readGuardRecord(stalePath)
    if (!quarantined || quarantined.guard_id !== existing.guard_id || quarantined.path_hash !== pathHash) {
      try { renameSync(stalePath, guardPath) } catch { /* successor already re-published */ }
      return { ok: false, message: 'identity guard was replaced during stale-owner reclaim' }
    }
    try {
      unlinkSync(stalePath)
    } catch {
      return { ok: false, message: 'failed to remove quarantined dead identity guard' }
    }
    // Dead owner reclaimed: loop once to publish our own record.
  }
  return { ok: false, message: 'identity guard acquisition exhausted' }
}

function releaseIdentityGuard(guardPath: string, guardId: string): void {
  try {
    const current = readGuardRecord(guardPath)
    if (current && current.guard_id === guardId) rmSync(guardPath, { force: true })
  } catch { /* never crash the caller on release */ }
}

export type LeaseGuardResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'writer_conflict' | 'io_error'; message: string }

// In-process refcount so nested fences for the same transcript (e.g. an RPC-level
// fence around a port call whose implementation also fences) share ONE on-disk
// guard instead of refusing themselves. Cross-process exclusion is unaffected:
// only the outermost acquire publishes/quarantines the guard record.
const heldGuards = new Map<string, { guardPath: string; guardId: string; depth: number }>()

export interface ForeignLeaseGuardHandle {
  release(): void
}

function makeGuardHandle(key: string, held: { guardPath: string; guardId: string; depth: number }): ForeignLeaseGuardHandle {
  let released = false
  return {
    release: () => {
      if (released) return
      released = true
      held.depth -= 1
      if (held.depth <= 0) {
        heldGuards.delete(key)
        releaseIdentityGuard(held.guardPath, held.guardId)
      }
    },
  }
}

/**
 * Acquire the per-transcript identity guard WITHOUT running a callback: hold it
 * across an async mutation so a TUI lease claim in another process (which
 * serializes on the same guard in the SDK registry) cannot interleave between
 * the foreign-lease check and the side effect. Returns null when the guard
 * cannot be acquired or a foreign live lease already owns the transcript —
 * callers must fail closed (refuse the mutation), never proceed unfenced.
 */
export function acquireForeignLeaseGuard(input: ForeignLeaseCheckInput): ForeignLeaseGuardHandle | null {
  const key = `${input.agentDir}|${input.pathHash}`
  const held = heldGuards.get(key)
  if (held) {
    held.depth += 1
    return makeGuardHandle(key, held)
  }
  const acquired = acquireIdentityGuard(input.agentDir, input.pathHash)
  if (!acquired.ok) return null
  if (foreignLiveLeaseExists(input)) {
    releaseIdentityGuard(acquired.guardPath, acquired.guardId)
    return null
  }
  const entry = { guardPath: acquired.guardPath, guardId: acquired.guardId, depth: 1 }
  heldGuards.set(key, entry)
  return makeGuardHandle(key, entry)
}

/** Async form of {@link withForeignLeaseGuard}: the guard stays held across `fn`'s awaits. */
export async function withForeignLeaseGuardAsync<T>(
  input: ForeignLeaseCheckInput,
  fn: () => Promise<T>,
): Promise<LeaseGuardResult<T>> {
  const handle = acquireForeignLeaseGuard(input)
  if (!handle) {
    return { ok: false, code: 'writer_conflict', message: 'identity guard unavailable or another live writer owns this session' }
  }
  try {
    return { ok: true, value: await fn() }
  } finally {
    handle.release()
  }
}

/**
 * Run `fn` (synchronous) while holding the per-transcript identity guard and
 * no foreign live lease exists. This is the point-of-mutation fence for
 * SessionManager writes that bypass the open-lease: lease acquisition on the
 * SDK side serializes on the same guard, so a TUI claim cannot interleave
 * between the lease check inside and the sync append in `fn`.
 */
export function withForeignLeaseGuard<T>(
  input: ForeignLeaseCheckInput,
  fn: () => T,
): LeaseGuardResult<T> {
  const handle = acquireForeignLeaseGuard(input)
  if (!handle) {
    return { ok: false, code: 'writer_conflict', message: 'identity guard unavailable or another live writer owns this session' }
  }
  try {
    return { ok: true, value: fn() }
  } finally {
    handle.release()
  }
}
