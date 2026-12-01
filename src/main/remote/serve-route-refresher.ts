/**
 * TTL/backoff policy for Serve-route probes, shared by every Serve consumer (admin API, desktop
 * Remote screen). SPEC-2026-12-01 semantics:
 *
 * - a `null` result (no active route) is re-probed after `nullBackoffMs` — never cache the empty
 *   state for a full TTL, because the route may have just been enabled and the next poll must see it;
 * - a non-null result is stable for `ttlMs`;
 * - a detector error keeps the last known value (fail-soft: advertising a stale-but-plausible route
 *   beats advertising "no route", which breaks pairing) and re-probes after `nullBackoffMs`;
 * - overlapping callers share one in-flight probe (single-flight) instead of spawning duplicates.
 *
 * Pure module: no Electron imports, so the policy is unit-testable with an injected clock.
 */

export interface ServeRouteRefresher {
  /** Probe (or return the cached) route; resolves with the last known value, never throws. */
  refresh(): Promise<string | null>
}

export interface ServeRouteRefresherOptions {
  /** The actual probe; may throw or reject — both are treated as "unknown, retry soon". */
  detect: () => Promise<string | null>
  /** Injected clock for tests; defaults to Date.now. */
  now?: () => number
  nullBackoffMs?: number
  ttlMs?: number
}

const DEFAULT_NULL_BACKOFF_MS = 5_000
const DEFAULT_TTL_MS = 60_000

export function createServeRouteRefresher(options: ServeRouteRefresherOptions): ServeRouteRefresher {
  const { detect, now = Date.now, nullBackoffMs = DEFAULT_NULL_BACKOFF_MS, ttlMs = DEFAULT_TTL_MS } = options
  let lastSettledAt = -Infinity
  let backoffWindow = 0 // 0 = always due (never probed yet)
  let lastValue: string | null = null
  let inflight: Promise<string | null> | null = null

  const probe = async (): Promise<string | null> => {
    try {
      lastValue = await detect()
      backoffWindow = lastValue !== null ? ttlMs : nullBackoffMs
    } catch {
      // Keep the last known value; re-check soon rather than after the full TTL.
      backoffWindow = nullBackoffMs
    }
    lastSettledAt = now()
    return lastValue
  }

  return {
    refresh(): Promise<string | null> {
      if (inflight) return inflight
      if (now() - lastSettledAt < backoffWindow) return Promise.resolve(lastValue)
      const current = probe()
      inflight = current
      return current.finally(() => {
        if (inflight === current) inflight = null
      })
    },
  }
}
