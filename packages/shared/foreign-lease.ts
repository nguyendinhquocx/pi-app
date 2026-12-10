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
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Liveness with SDK death-proof semantics: only proven death returns false. */
export function leaseHolderAlive(pid: number, startUtc: string): boolean {
  if (startUtc === 'UNKNOWN') return true
  if (process.platform === 'win32') {
    try {
      const query =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
        `if ($null -eq $p) { '__PI_PROCESS_NOT_FOUND__' } else { $p.CreationDate.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'") }`
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      })
      if (run.status !== 0 || run.error) return true
      const line = String(run.stdout).split(/\r?\n/).find((c) => c.trim() !== '')?.trim()
      if (!line || line === '__PI_PROCESS_NOT_FOUND__') return false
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
      if (record?.path_hash !== input.pathHash || record?.lease_state !== 'open') continue
      const pid = Number(record.pid)
      if (!Number.isInteger(pid) || pid <= 0) return true
      if (pid === process.pid) continue
      if (leaseHolderAlive(pid, String(record.process_start_utc ?? 'UNKNOWN'))) return true
    }
    return false
  } catch {
    return true
  }
}
