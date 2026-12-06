/**
 * V8 compile cache bootstrap (SPEC-2026-12-06-li-worker-turn-start-perf T4).
 *
 * MUST be the first import of the worker entry: `enableCompileCache()` only helps the
 * module graph loaded AFTER it runs, and the SDK is dynamically imported during init.
 * The cache directory comes from the fork env (`NODE_COMPILE_CACHE`) — the host passes
 * it per-fork and never mutates its own process.env. Kill-switch: LIX_DISABLE_COMPILE_CACHE=1.
 */
import { enableCompileCache } from 'node:module'

export type CompileCacheStatus = 'on' | 'already-on' | 'off' | 'failed'

let status: CompileCacheStatus = 'off'
let directory: string | null = null

const killSwitch = process.env.LIX_DISABLE_COMPILE_CACHE === '1'
if (!killSwitch && typeof enableCompileCache === 'function') {
  try {
    const r = enableCompileCache()
    if (r?.status === 0) {
      status = 'on'
      directory = r.directory ?? null
    } else if (r?.status === 1) {
      status = 'already-on'
      directory = r.directory ?? null
    } else {
      status = 'failed'
    }
  } catch {
    status = 'failed'
  }
} else if (killSwitch) {
  status = 'off'
}

/** Short status for the [perf] worker-init evidence line (T4 paired gate). */
export function compileCacheStatus(): CompileCacheStatus {
  return status
}

export function compileCacheDirectory(): string | null {
  return directory
}

try {
  console.log(
    `[perf] ${JSON.stringify({ t: Date.now(), pid: process.pid, stage: 'compile-cache', status, directory, kill_switch: killSwitch })}`,
  )
} catch {
  /* logging must never break the worker */
}
