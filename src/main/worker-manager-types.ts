import type { AppEvent } from '@shared/app-events'
import type { WorkerResponsePayload } from '@shared/worker-rpc-types'
import type { WorkerTransport } from './worker-transport'

export type WorkerInitResult = {
  sessionId: string
  model?: string
  thinkingLevel?: string
  /** Owner epoch reported at bind time (SPEC T3). */
  ownerEpoch?: number
  /** Leaf tip of the bound session at bind time (SPEC T3). */
  leafId?: string | null
}

/** Extended ensure result: how the slot got bound + whether an epoch handoff happened. */
export type EnsureSessionBindResult = WorkerInitResult & {
  /** True when the session opened with a file in the init runtime (single-init cold path). */
  coldBound?: boolean
  /** True when noteSessionOwnerEpoch detected a newer epoch during the bind (host must reload canonical). */
  epochChanged?: boolean
}

export type WorkerSlot = {
  /** Pool map key: sessionFile abs path or `ws:${cwd}` */
  poolKey: string
  cwd: string
  /** Runtime identity captured when this worker was created. */
  runtime: { mode: 'host' | 'wsl'; distro: string | null }
  /** Bound session file when known; null for workspace-only slots */
  sessionFile: string | null
  worker: WorkerTransport
  pendingRequests: Map<
    string,
    { resolve: (v: WorkerResponsePayload) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >
  requestCounter: number
  initResolver: ((r: WorkerInitResult) => void) | null
  initRejecter: ((e: Error) => void) | null
  initPromise: Promise<WorkerInitResult> | null
  agentTurnActive: boolean
  /** Last time turn became idle (ms); used for idle TTL eviction */
  lastIdleAt: number
  /** Last time this slot was foreground (ms) */
  lastForegroundAt: number
  sdkFallback: boolean
  autoRestartEnabled: boolean
  stopping: boolean
  /** Fork/clone RPCs awaiting a session switch; such slots are not reused for other sessions. */
  identityOpsInFlight?: number
}

export type WorkerAppEventForward = {
  event: AppEvent
  fromCwd: string
  fromPoolKey: string
  sessionFile: string | null
  agentTurnActive: boolean
}
