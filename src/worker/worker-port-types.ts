/** Messages from Main → Worker utilityProcess. */
export type WorkerIncomingMessage = {
  type?: string
  requestId?: string
  cwd?: string
  sdkPath?: string | null
  /** Pool key the host assigned to this worker (perf instrumentation only). */
  poolKey?: string
  /** SPEC T3: bind this session file in the FIRST init runtime (single-init cold path). */
  sessionFile?: string
  /** Leaf tip applied with the loadSession/forceReload paths above (never on init bind). */
  leafOverride?: string | null
  /** SPEC T3: skip the same-file fast-path and re-read the canonical file from disk. */
  forceReload?: boolean
  text?: string
  options?: unknown
  offset?: number
  limit?: number
  targetId?: string
  summarize?: boolean
  customInstructions?: string
  replaceInstructions?: string
  label?: string
  provider?: string
  modelId?: string
  level?: string
  patch?: Record<string, unknown>
  commandName?: string
  argumentPrefix?: string
  [key: string]: unknown
}

export type WorkerCommandRow = {
  id: string
  name: string
  description: string
  category: string
  source?: unknown
}

export type WorkerModelRow = {
  id: string
  name: string
  provider: string
  contextWindow: number
  maxOutput: number
  available: boolean
}