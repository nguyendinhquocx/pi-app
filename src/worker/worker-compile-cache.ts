/**
 * V8 compile cache bootstrap (SPEC-2026-12-06-li-worker-turn-start-perf T4).
 *
 * MUST be the first import of the worker entry: `enableCompileCache()` only helps the
 * module graph loaded AFTER it runs, and the SDK is dynamically imported during init.
 * The cache directory comes from the fork env (`NODE_COMPILE_CACHE`) — the host passes
 * it per-fork and never mutates its own process.env. Kill-switch: LIX_DISABLE_COMPILE_CACHE=1.
 *
 * `enableCompileCache` is resolved through createRequire (stable export since Node 12) with
 * an optional lookup: a static named import would hard-crash the ESM link on runtimes older
 * than 22.8 (WSL mode runs this SAME bundle with the distro's node) before any code — even
 * the kill-switch — could execute. Old nodes degrade to status 'off' instead.
 */
import { createRequire } from 'node:module'

export type CompileCacheStatus = 'on' | 'off' | 'failed'

/**
 * Map Node's compileCacheStatus constants (FAILED: 0, ENABLED: 1, DISABLED: 2) to our
 * evidence vocabulary. Review P2: the previous map had 0/1 inverted, reporting FAILED as
 * enabled. ENABLED is returned on every successful call (the dir may be Node's default if
 * a previous enable won the process race — the perf evidence line records the real dir).
 */
export function mapCompileCacheStatus(nodeStatus: number | undefined): CompileCacheStatus {
  if (nodeStatus === 1) return 'on'
  if (nodeStatus === 2) return 'off'
  return 'failed'
}

let status: CompileCacheStatus = 'off'
let directory: string | null = null

const killSwitch = process.env.LIX_DISABLE_COMPILE_CACHE === '1'
// No NODE_COMPILE_CACHE env (host kill-switch, WSL mode, or very old host): enabling without
// it is a no-op that would report FAILED — report 'off' honestly instead.
const hasCacheEnv = !!process.env.NODE_COMPILE_CACHE

if (!killSwitch && hasCacheEnv) {
  try {
    const nodeModule = createRequire(import.meta.url)('node:module') as {
      enableCompileCache?: () => { status: number; directory?: string }
    }
    const enable = nodeModule.enableCompileCache
    if (typeof enable === 'function') {
      const r = enable.call(nodeModule)
      status = mapCompileCacheStatus(r?.status)
      directory = status === 'on' ? r?.directory ?? null : null
    }
  } catch {
    status = 'failed'
  }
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
