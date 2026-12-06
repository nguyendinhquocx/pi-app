/**
 * Turn-start perf instrumentation (SPEC-2026-12-06-li-worker-turn-start-perf T1).
 *
 * Log-only: every line goes to `%APPDATA%\PI-Desktop\logs\main.log` through the
 * electron-log sink with a `[perf]` prefix. No behavior change, no prompt content.
 *
 * Landing correlation uses in-process clustering (spec T1.4): the same sessionKey,
 * arrivals within a 2s window, counted in the host process. A cluster missing any
 * of the four landing RPCs after a 5s timeout is reported separately so the
 * baseline script can exclude it from wall-time statistics.
 */
import log from 'electron-log'

export type LandingMethod = 'session.stats' | 'command.list' | 'model.list' | 'session.branches'

const LANDING_METHODS: LandingMethod[] = ['session.stats', 'command.list', 'model.list', 'session.branches']
const LANDING_WINDOW_MS = 2_000
const LANDING_TIMEOUT_MS = 5_000

/** One JSON line into main.log — the single sink for all [perf] evidence. */
export function perfLog(detail: Record<string, unknown>): void {
  try {
    log.info(`[perf] ${JSON.stringify({ t: Date.now(), ...detail })}`)
  } catch {
    /* logging must never break the host */
  }
}

type LandingCluster = {
  firstArrival: number
  lastArrival: number
  seen: Map<LandingMethod, { arrivedAt: number; durationMs: number }>
  timer: NodeJS.Timeout | null
}

const landingClusters = new Map<string, LandingCluster>()

function landingSessionKey(params: unknown): string | null {
  if (!params || typeof params !== 'object') return null
  const sk = (params as { sessionKey?: unknown }).sessionKey
  return typeof sk === 'string' && sk ? sk : null
}

function emitCluster(key: string, cluster: LandingCluster, complete: boolean): void {
  if (cluster.timer) {
    clearTimeout(cluster.timer)
    cluster.timer = null
  }
  landingClusters.delete(key)
  perfLog({
    stage: 'landing-cluster',
    sessionKey: key,
    complete,
    rpcCount: cluster.seen.size,
    wallMs: complete ? cluster.lastArrival - cluster.firstArrival : null,
    windowMs: LANDING_WINDOW_MS,
    rpcs: Object.fromEntries(
      [...cluster.seen.entries()].map(([method, row]) => [method, { ...row }]),
    ),
  })
}

/**
 * Wrap one remote RPC dispatch: measure duration and, for the four landing methods,
 * feed the in-process clustering correlation. Returns the handler result unchanged.
 */
export async function perfDispatch<T>(
  method: string,
  params: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const started = Date.now()
  try {
    return await run()
  } finally {
    const durationMs = Date.now() - started
    const sessionKey = landingSessionKey(params)
    if (sessionKey && (LANDING_METHODS as string[]).includes(method)) {
      perfLog({ stage: 'landing-rpc', method, sessionKey, durationMs })
      trackLandingArrival(sessionKey, method as LandingMethod, started, durationMs)
    } else if (method === 'turn.send') {
      perfLog({ stage: 'remote-turn-send', sessionKey, durationMs })
    }
  }
}

function trackLandingArrival(
  key: string,
  method: LandingMethod,
  arrival: number,
  durationMs: number,
): void {
  let cluster = landingClusters.get(key)
  const fresh = !cluster || arrival - cluster.firstArrival > LANDING_WINDOW_MS
  if (fresh) {
    if (cluster) emitCluster(key, cluster, false)
    const next: LandingCluster = { firstArrival: arrival, lastArrival: arrival, seen: new Map(), timer: null }
    landingClusters.set(key, next)
    cluster = next
    const timer = setTimeout(() => {
      const live = landingClusters.get(key)
      if (live) emitCluster(key, live, false)
    }, LANDING_TIMEOUT_MS)
    if (typeof timer === 'object' && timer && 'unref' in timer) {
      ;(timer as NodeJS.Timeout).unref?.()
    }
    cluster.timer = timer
  }
  const active = cluster as LandingCluster
  active.lastArrival = Math.max(active.lastArrival, arrival)
  if (!active.seen.has(method)) active.seen.set(method, { arrivedAt: arrival, durationMs })
  if (active.seen.size === LANDING_METHODS.length) {
    emitCluster(key, active, true)
  }
}
