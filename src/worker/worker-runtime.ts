import { refreshAgentContext } from './session-context-refresh.js'
import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionRuntime,
  CreateAgentSessionRuntimeFactory,
  EventBus,
  ExtensionFactory,
  InlineExtension,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent'
import type { AppEvent } from '@shared/app-events'
import { formatSessionModelKey, type SessionModelRef } from '@shared/worker-model'
import { createDesktopUIBridge, type DesktopUIBridge } from './desktop-ui-bridge.js'
import { createDesktopWidgetHost } from './desktop-widget-host.js'
import { applySkillsOverride } from './skill-override.js'
import { decorateQuestionnaireTools } from './questionnaire-tool-decorator.js'
import {
  handleSessionEvent as dispatchSessionEvent,
  resetCompletionTurnTracking,
  resetSessionEventTracking,
} from './worker-session-events.js'
import { errorMessage } from '@shared/error-message'
import { readFile, stat } from 'node:fs/promises'
import { sendToMain } from './worker-transport.js'
import { translateEventPaths } from './worker-path-bridge.js'
import { prepareAdapterCatalog, installAdapterCatalog } from '../extension-compat/adapter-loader.js'
import { capabilitiesExtension } from './worker-capabilities.js'
import { modelRoutersExtension } from './worker-model-routers.js'
import { browserToolsExtension } from './worker-browser-tools.js'



export type WorkerModelRuntime = Pick<
  ModelRuntime,
  'getModel' | 'getModels' | 'getAvailable' | 'refresh' | 'getProviderAuthStatus' | 'listCredentials'
>

export type WorkerMutableState = {
  sdk: typeof import('@earendil-works/pi-coding-agent') | null
  activeSdkPath: string | null
  sharedEventBus: EventBus | null
  /** Canonical model/auth runtime owned by the current AgentSessionRuntime services. */
  modelRuntime: WorkerModelRuntime | null
  /** Live AgentSession (always mirrors runtime.session when runtime is set). */
  session: AgentSession | null
  /** Owns session replacement: new / switch / fork / clone. */
  runtime: AgentSessionRuntime | null
  uiBridge: DesktopUIBridge | null
  widgetHost: ReturnType<typeof createDesktopWidgetHost> | null
  pendingAdapterCatalog: import('../extension-compat/adapter-schema').AdapterCatalog | null
  seq: number
  currentCwd: string
  currentSessionId: string
  currentRunId: string
  currentTurnId: string
  unsubscribe: (() => void) | null
  agentTurnActive: boolean
  promptPreflightActive: boolean
  /** Stop arrived while prompt() was still in preflight — there was no agent run to abort yet. */
  abortAfterPreflight: boolean
  /** Session deletion holds the worker admission gate while releasing its runtime file handles. */
  sessionDeleteInProgress: boolean
  promptSent: boolean
  /** How many AgentSessionRuntime instances this process has created (perf T1 + single-init test counter). */
  runtimeCount: number
  /**
   * Disk stamp captured when the session file was bound/verified (SPEC T3 fresh-check).
   * `trusted: false` = the stamp exists but the appended region was not verified as
   * ours-only (review P1-a) — the next send must resync from disk before prompting.
   */
  sessionFileStamp: { mtimeMs: number; size: number; trusted: boolean } | null
  /** Pre-send marker: the settled-turn heal must verify the appended region (review P1-a). */
  pendingVerify: boolean
}

export const st: WorkerMutableState = {
  sdk: null,
  activeSdkPath: null,
  sharedEventBus: null,
  modelRuntime: null,
  session: null,
  runtime: null,
  uiBridge: null,
  widgetHost: null,
  pendingAdapterCatalog: null,
  seq: 0,
  currentCwd: '',
  currentSessionId: '',
  currentRunId: '',
  currentTurnId: '',
  unsubscribe: null,
  agentTurnActive: false,
  promptPreflightActive: false,
  abortAfterPreflight: false,
  sessionDeleteInProgress: false,
  promptSent: false,
  runtimeCount: 0,
  sessionFileStamp: null,
  pendingVerify: false,
}

function nextSeq(): number {
  return ++st.seq
}

export function beginRunIdentity(): void {
  st.currentRunId = `run-${nextSeq()}`
  st.currentTurnId = `turn-${nextSeq()}`
}

export function emit(event: AppEvent): void {
  sendToMain({ type: 'app-event', event: translateEventPaths(event) })
}

function now(): number {
  return Date.now()
}

/**
 * Perf evidence line (SPEC T1): one JSON line via stdout; the host transport parses
 * the `[perf] ` prefix and routes it into logs/main.log through electron-log.
 * Never logs prompt content or session text.
 */
export function workerPerfLog(detail: Record<string, unknown>): void {
  try {
    console.log(`[perf] ${JSON.stringify({ t: Date.now(), pid: process.pid, ...detail })}`)
  } catch {
    /* logging must never break the worker */
  }
}

export function currentSessionModelKey(): string | undefined {
  return st.session ? formatSessionModelKey(st.session.model as SessionModelRef) : undefined
}

export function baseEvent() {
  return {
    seq: nextSeq(),
    workspaceId: st.currentCwd,
    sessionId: st.currentSessionId,
    sessionFile: st.session?.sessionFile,
    runId: st.currentRunId,
    turnId: st.currentTurnId,
    timestamp: now(),
  }
}

export function isSessionBusy(): boolean {
  return !!(st.agentTurnActive || st.session?.isStreaming)
}

function detachSessionSubscription(): void {
  if (st.unsubscribe) {
    st.unsubscribe()
    st.unsubscribe = null
  }
}

/** After Runtime replaces the AgentSession: resubscribe + rebind desktop extensions. */
export async function rebindAfterRuntimeReplace(session: AgentSession): Promise<void> {
  detachSessionSubscription()
  resetSessionEventTracking()
  resetCompletionTurnTracking()
  st.widgetHost?.dispose()
  st.widgetHost = null
  st.session = session
  st.modelRuntime = st.runtime?.services.modelRuntime ?? session.modelRuntime ?? null
  st.currentSessionId = session.sessionId
  st.currentRunId = ''
  st.currentTurnId = ''
  st.agentTurnActive = false
  st.promptPreflightActive = false
  st.abortAfterPreflight = false
  try {
    const cwd = session.sessionManager?.getCwd?.()
    if (typeof cwd === 'string' && cwd.length > 0) st.currentCwd = cwd
  } catch {
    /* ignore */
  }
  await prepareAdapterCatalog(st.currentCwd, { refresh: true })
  await bindDesktopExtensions(session)
  st.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    handleSessionEvent(event)
  })
  emitSessionModelState()
  // Every session replacement routes through here (init bind, switch, fork, clone, new):
  // refresh the fresh-check stamp so the bound file is always the comparison baseline
  // (self-review F3: a fork swapping sessionFile must not leave a stale stamp).
  // Awaited (review P1-b): fire-and-forget raced across session swaps and a failed stat
  // used to leave no baseline, which the send path then treated as "unchanged".
  await captureSessionFileStamp(true)
}

/** Thinking levels the current model supports (empty when the SDK cannot tell). */
export function availableThinkingLevels(): string[] | undefined {
  try {
    const levels = st.session?.getAvailableThinkingLevels?.()
    return Array.isArray(levels) && levels.length > 0 ? levels.map(String) : undefined
  } catch {
    return undefined
  }
}

/** Push current session model to renderer; optionally include SDK model restore fallback. */
export function emitSessionModelState(opts?: { modelFallbackMessage?: string | null }): void {
  if (!st.session) return
  const modelStr = currentSessionModelKey()
  const fallback = String(opts?.modelFallbackMessage || '').trim()
  emit({
    ...baseEvent(),
    type: 'run',
    phase: 'state',
    model: modelStr,
    thinkingLevel: st.session.thinkingLevel,
    availableThinkingLevels: availableThinkingLevels(),
    ...(fallback ? { modelFallbackMessage: fallback } : {}),
  })
}

function noteModelFallbackFromRuntime(): void {
  const fallback = String(st.runtime?.modelFallbackMessage || '').trim()
  if (!fallback) return
  console.warn('[Worker] Model fallback:', fallback)
  emitSessionModelState({ modelFallbackMessage: fallback })
}

/**
 * The CLI loads codemode, tool_search and MCP as built-in extensions; SDK sessions only get them
 * when the host adds them. They read `defaultTools`, `codemode.*` and `mcp.json` themselves, so the
 * settings pages drive them. Older SDKs without the factories simply run without them.
 */
function piBuiltinExtensions(sdk: unknown): InlineExtension[] {
  const s = sdk as Record<string, (() => ExtensionFactory) | undefined>
  const out: InlineExtension[] = []
  for (const [name, key] of [
    ['codemode', 'createCodemodeExtension'],
    ['tool-search', 'createToolSearchExtension'],
    ['mcp', 'createMcpExtension'],
  ] as const) {
    const create = s[key]
    if (typeof create !== 'function') continue
    try {
      // replaceable: an installed extension that registers the same tool/command (e.g. pi-mcp-adapter
      // registering /mcp) replaces it, exactly like the CLI's built-ins.
      out.push({ name, builtin: true, replaceable: true, hidden: true, factory: create() } as InlineExtension)
    } catch (e) {
      console.warn(`[Worker] ${key} failed:`, errorMessage(e))
    }
  }
  return out
}

function buildRuntimeFactory(): CreateAgentSessionRuntimeFactory {
  const sdk = st.sdk!
  return async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    await prepareAdapterCatalog(cwd, { refresh: true })
    const services = await sdk.createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: {
        eventBus: st.sharedEventBus!,
        extensionFactories: [...piBuiltinExtensions(sdk), capabilitiesExtension, browserToolsExtension, modelRoutersExtension(agentDir)],
        extensionsOverride: (result) => decorateQuestionnaireTools(result, cwd),
        skillsOverride: applySkillsOverride as never,
      },
    })
    const created = await sdk.createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
    })
    return {
      ...created,
      services,
      diagnostics: services.diagnostics ?? [],
    }
  }
}

function wireRuntimeCallbacks(runtime: AgentSessionRuntime): void {
  runtime.setBeforeSessionInvalidate(() => {
    detachSessionSubscription()
    st.session = null
    st.modelRuntime = null
    st.agentTurnActive = false
    st.promptPreflightActive = false
    st.abortAfterPreflight = false
  })
  runtime.setRebindSession(async (session) => {
    await rebindAfterRuntimeReplace(session)
  })
}

export async function disposeRuntimeOrSession(): Promise<void> {
  detachSessionSubscription()
  st.agentTurnActive = false
  st.promptPreflightActive = false
  st.abortAfterPreflight = false
  if (st.runtime) {
    try {
      st.runtime.setRebindSession(undefined)
      st.runtime.setBeforeSessionInvalidate(undefined)
      await st.runtime.dispose()
    } catch (e) {
      console.warn('[Worker] runtime.dispose failed:', errorMessage(e))
      try {
        st.session?.dispose()
      } catch {
        /* ignore */
      }
    }
    st.runtime = null
    st.modelRuntime = null
    st.session = null
    return
  }
  if (st.session) {
    try {
      st.session.dispose()
    } catch {
      /* ignore */
    }
    st.session = null
  }
  st.modelRuntime = null
}

export function applyPendingAdapterCatalog(): void {
  if (!st.pendingAdapterCatalog || isSessionBusy()) return
  installAdapterCatalog(st.currentCwd, st.pendingAdapterCatalog)
  st.pendingAdapterCatalog = null
}

export async function initSession(cwd: string, opts?: { sessionFile?: string; leafOverride?: string | null }): Promise<void> {
  st.promptSent = false
  await disposeRuntimeOrSession()

  st.currentCwd = cwd
  const sdk = st.sdk!
  const agentDir = sdk.getAgentDir()
  const createRuntime = buildRuntimeFactory()
  const bindFile = typeof opts?.sessionFile === 'string' && opts.sessionFile.length > 0 ? opts.sessionFile : null
  const sessionManager = bindFile
    ? await openRuntimeFromFile(bindFile, opts?.leafOverride)
    : sdk.SessionManager.create(cwd)
  const runtime = await sdk.createAgentSessionRuntime(createRuntime, {
    cwd: bindFile ? sessionManager.getCwd?.() || cwd : cwd,
    agentDir,
    sessionManager,
  })
  st.runtimeCount++
  st.runtime = runtime
  wireRuntimeCallbacks(runtime)
  await rebindAfterRuntimeReplace(runtime.session)
  noteModelFallbackFromRuntime()
  // Initial binding owns an existing file: later `newSession` calls must not keep appending
  // to the old file (SPEC T3 promptSent contract).
  st.promptSent = !!bindFile
  if (bindFile) await captureSessionFileStamp()
}

/**
 * Open a session file for the FIRST runtime of this cold path (SPEC T3 single-init):
 * leaf rules apply only after the host has noted the epoch of this open, so the
 * leafOverride here is used only by the loadSession non-fast-path and explicit null
 * reset (cached-override drop). Never called for the blank session.
 */
async function openRuntimeFromFile(
  sessionFile: string,
  leafOverride?: string | null,
): Promise<import('@earendil-works/pi-coding-agent').SessionManager> {
  const sdk = st.sdk!
  const sm = sdk.SessionManager.open(sessionFile)
  if (leafOverride === null) sm.resetLeaf?.()
  else if (typeof leafOverride === 'string' && leafOverride.length > 0) {
    try {
      sm.branch(leafOverride)
    } catch (e) {
      console.warn('[Worker] loadSession branch override failed:', e)
    }
  }
  return sm
}

/**
 * Capture the mtime+size stamp of the live session file (SPEC T3 fresh-check).
 * Best-effort: a failed stat only clears the stamp (next send stats again).
 */
export async function captureSessionFileStamp(trusted = true): Promise<void> {
  const file = st.session?.sessionFile
  if (!file) {
    st.sessionFileStamp = null
    return
  }
  try {
    const s = await stat(file)
    st.sessionFileStamp = { mtimeMs: s.mtimeMs, size: s.size, trusted }
  } catch {
    st.sessionFileStamp = null
  }
}

export class SessionFileMissingError extends Error {
  readonly code = 'session_file_missing'
  constructor(sessionFile: string) {
    super(`session file missing: ${sessionFile}`)
    this.name = 'SessionFileMissingError'
  }
}

export class SessionReloadFailedError extends Error {
  readonly code = 'session_reload_failed'
  constructor(detail: string) {
    super(`session reload failed: ${detail}`)
    this.name = 'SessionReloadFailedError'
  }
}

export type FreshCheckResult = 'unchanged' | 'reloaded' | 'skipped'

/**
 * Fresh-check at the send entry (SPEC T3 P1-1): a warm send must not stream from a stale
 * in-memory context when an external tool rewrote the JSONL on disk. Busy turns skip the
 * check entirely — never swap a runtime mid-stream; mismatches heal on the next send.
 * - unchanged: stamp matches disk (1 stat) → proceed.
 * - reloaded: disk changed → full non-fast-path reload BEFORE this prompt (fresh context).
 * - skipped: blank/unbound workspace session or busy turn (no file ownership yet).
 */
export async function ensureFreshSessionForSend(): Promise<FreshCheckResult> {
  const session = st.session
  const file = session?.sessionFile
  if (!session || !st.promptSent || !file) return 'skipped'
  if (isSessionBusy()) return 'skipped'
  let disk: { mtimeMs: number; size: number }
  try {
    const s = await stat(file)
    disk = { mtimeMs: s.mtimeMs, size: s.size }
  } catch (e) {
    // ENOENT between turns: typed failure, no blind continuation.
    const code = (e as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') throw new SessionFileMissingError(file)
    throw new SessionReloadFailedError(errorMessage(e))
  }
  const stamp = st.sessionFileStamp
  if (!stamp || !stamp.trusted) {
    // Review P1-b: a missing or unverified baseline never counts as "unchanged" —
    // cheap live-runtime resync from disk before prompting.
    await resyncSessionFromDisk(file)
    return 'reloaded'
  }
  if (stamp.mtimeMs === disk.mtimeMs && stamp.size === disk.size) {
    // Arm the settled-turn region verification (review P1-a).
    st.pendingVerify = true
    return 'unchanged'
  }
  // Disk changed since the stamp: external edit or anything else — cheap live-runtime
  // resync re-reads the file without disposing the runtime (extensions survive).
  await resyncSessionFromDisk(file)
  return 'reloaded'
}

/**
 * Own writes self-heal (SPEC T3, review P1-a): after a settled turn the disk tail is
 * verified against the runtime's own in-memory session before the stamp is trusted —
 * the last disk entry id must equal the runtime leaf id and the disk entry count must
 * equal the runtime entry count. An external append/edit inside the turn window breaks
 * one of the two invariants and leaves the stamp untrusted, so the next send resyncs
 * from disk instead of streaming a stale context. In-place edits of pre-existing lines
 * that preserve count and leaf are out of scope (owner-protocol mutations; residual
 * documented in the spec).
 */
export async function healSessionFileStampAfterTurn(): Promise<void> {
  if (isSessionBusy()) return
  const session = st.session
  const file = session?.sessionFile
  if (!session || !file) return
  const pending = st.pendingVerify
  st.pendingVerify = false
  if (!pending) {
    await captureSessionFileStamp(true)
    return
  }
  let disk: DiskFingerprint
  try {
    disk = await readDiskFingerprint(file)
  } catch {
    // ENOENT etc: no baseline → next send conservatively resyncs.
    st.sessionFileStamp = null
    return
  }
  let trusted = true
  try {
    const sm = session.sessionManager
    const expectedLeafId = sm.getLeafId()
    const expectedCount = sm.getEntryCount?.() ?? sm.getEntries().length
    if (disk.lastId === null || disk.lastId !== expectedLeafId) trusted = false
    // Disk lines include the header entry; getEntryCount() excludes it.
    if (disk.entryLines !== expectedCount) trusted = false
  } catch {
    trusted = false
  }
  st.sessionFileStamp = { mtimeMs: disk.mtimeMs, size: disk.size, trusted }
}

interface DiskFingerprint {
  mtimeMs: number
  size: number
  lastId: string | null
  entryLines: number
}

/** Full read of the session file for the settled-turn fingerprint (once per turn). */
async function readDiskFingerprint(file: string): Promise<DiskFingerprint> {
  const s = await stat(file)
  const raw = await readFile(file, 'utf8')
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
  let lastId: string | null = null
  const lastLine = lines.at(-1)
  if (lastLine) {
    try {
      const parsed = JSON.parse(lastLine) as { id?: unknown }
      if (typeof parsed?.id === 'string') lastId = parsed.id
    } catch {
      lastId = null
    }
  }
  // getEntryCount() excludes the header entry — align the disk count with it.
  let entryLines = lines.length
  if (lines.length > 0) {
    try {
      const first = JSON.parse(lines[0]) as { type?: unknown }
      if (first?.type === 'session') entryLines -= 1
    } catch {
      /* non-header first line: keep the full count */
    }
  }
  return { mtimeMs: s.mtimeMs, size: s.size, lastId, entryLines }
}

/**
 * Cheap disk resync for a live runtime (SPEC T3 fresh-check, review P1-1 final): re-reads
 * the session file through runtime.switchSession WITHOUT disposing the runtime —
 * extensions/adapters survive, so a stale-context repair never pays the full boot cost.
 * The expensive dispose+recreate path stays in reloadSessionFromDisk for callers that
 * genuinely need a brand-new runtime.
 */
async function resyncSessionFromDisk(sessionFile: string): Promise<void> {
  try {
    await switchOrLoadSession(sessionFile)
  } catch (e) {
    throw new SessionReloadFailedError(errorMessage(e))
  }
}

/**
 * Switch live runtime to an existing session file (or apply leaf tip if already bound).
 */
export async function switchOrLoadSession(
  sessionFile: string,
  leafOverride?: string | null,
): Promise<void> {
  const sdk = st.sdk!
  if (!st.runtime || !st.promptSent) {
    // Initial binding opens the file directly; the blank startup session has no switch to guard.
    await disposeRuntimeOrSession()
    const sm = await openRuntimeFromFile(sessionFile, leafOverride)
    const createRuntime = buildRuntimeFactory()
    const runtime = await sdk.createAgentSessionRuntime(createRuntime, {
      cwd: sm.getCwd?.() || st.currentCwd || process.cwd(),
      agentDir: sdk.getAgentDir(),
      sessionManager: sm,
    })
    st.runtimeCount++
    workerPerfLog({ stage: 'worker-runtime-created', bindPath: 'loadSession', runtimeCount: st.runtimeCount })
    st.runtime = runtime
    wireRuntimeCallbacks(runtime)
    await rebindAfterRuntimeReplace(runtime.session)
    noteModelFallbackFromRuntime()
    // The worker now owns an existing file — subsequent newSession must not append to it.
    st.promptSent = true
    await captureSessionFileStamp()
    return
  }

  const result = await st.runtime.switchSession(sessionFile)
  if (result.cancelled) {
    throw new Error('SESSION_SWITCH_CANCELLED')
  }
  // rebindSession already ran; apply leaf tip if requested
  if (leafOverride !== undefined && st.session) {
    try {
      const sm = st.session.sessionManager
      if (leafOverride === null) sm.resetLeaf?.()
      else if (leafOverride.length > 0) sm.branch(leafOverride)
      const ctx = sm.buildSessionContext?.()
      if (ctx?.messages) refreshAgentContext(st.session as never, ctx.messages)
    } catch (e) {
      console.warn('[Worker] leaf override after switchSession failed:', e)
    }
  }
  noteModelFallbackFromRuntime()
  await captureSessionFileStamp()
}

/**
 * Non-fast-path disk reload of the live session (SPEC T3 fresh-check / forceReload):
 * dispose the current runtime and re-open the file exactly like the initial binding.
 * Resetting promptSent routes switchOrLoadSession into the initial-binding branch, which
 * always reads the file from disk. Fails typed — callers must not continue a prompt with
 * stale or unknown context.
 */
export async function reloadSessionFromDisk(sessionFile: string): Promise<void> {
  st.promptSent = false
  try {
    await switchOrLoadSession(sessionFile)
  } catch (e) {
    throw new SessionReloadFailedError(errorMessage(e))
  }
  await captureSessionFileStamp()
}

export async function runtimeNewSession(): Promise<{ cancelled: boolean }> {
  if (!st.runtime) {
    await initSession(st.currentCwd || process.cwd())
    return { cancelled: false }
  }
  const result = await st.runtime.newSession()
  return { cancelled: result.cancelled }
}

/**
 * TUI /fork: position defaults to "before" (user message text → selectedText).
 * TUI /clone: fork(leafId, { position: "at" }) with empty editor.
 */
export async function runtimeFork(
  entryId: string,
  options?: { position?: 'before' | 'at' },
): Promise<{ cancelled: boolean; selectedText?: string }> {
  if (!st.runtime) throw new Error('No runtime')
  return st.runtime.fork(entryId, { position: options?.position ?? 'before' })
}

function buildCommandContextActions(sess: AgentSession) {
  return {
    waitForIdle: () => sess.waitForIdle(),
    // Extension session replacement deferred (PRD: extension parity out of scope).
    newSession: async () => ({ cancelled: true }),
    fork: async () => ({ cancelled: true }),
    navigateTree: async (
      targetId: string,
      options?: {
        summarize?: boolean
        customInstructions?: string
        replaceInstructions?: boolean
        label?: string
      },
    ) => {
      const result = await sess.navigateTree(targetId, {
        summarize: options?.summarize ?? false,
        customInstructions: options?.customInstructions,
        replaceInstructions: options?.replaceInstructions,
        label: options?.label,
      })
      return { cancelled: result.cancelled }
    },
    switchSession: async () => ({ cancelled: true }),
    reload: async () => {
      await prepareAdapterCatalog(st.currentCwd, { refresh: true })
      await sess.reload()
    },
  }
}

function workerTraceOn(): boolean {
  return (
    process.env.PI_AUDIO_TRACE === '1' ||
    process.env.PI_AUDIO_TRACE === 'true' ||
    process.env.PI_ALERT_TRACE === '1'
  )
}

function traceWorkerUi(
  req: import('./desktop-ui-bridge.js').ExtensionUIRequest,
  forwarded: boolean,
): void {
  if (!workerTraceOn()) return
  const detail =
    req.method === 'notify'
      ? { method: 'notify', notifyType: req.notifyType, msg: String(req.message || '').slice(0, 100) }
      : { method: req.method, kind: (req as { kind?: string }).kind }
  console.log('[audio-trace] worker.postExtensionUi', {
    forwarded,
    agentTurnActive: st.agentTurnActive,
    ...detail,
  })
}

function postExtensionUiToDesktop(req: import('./desktop-ui-bridge.js').ExtensionUIRequest): void {
  if (req.method === 'notify') {
    if (!st.agentTurnActive) {
      if (req.notifyType === 'error') {
        traceWorkerUi(req, true)
        sendToMain({ type: 'extension-ui-request', request: req })
      } else {
        traceWorkerUi(req, false)
      }
      return
    }
  }
  traceWorkerUi(req, true)
  sendToMain({ type: 'extension-ui-request', request: req })
}

function postExtensionUiDismiss(id: string, reason: 'timeout' | 'abort'): void {
  sendToMain({ type: 'extension-ui-dismiss', id, reason })
}

export async function bindDesktopExtensions(sess: AgentSession): Promise<void> {
  if (!st.uiBridge) {
    st.uiBridge = createDesktopUIBridge(
      st.sharedEventBus!,
      postExtensionUiToDesktop,
      postExtensionUiDismiss,
    )
  }
  // The host must exist before binding: bindExtensions fires session_start, where extensions
  // register their widgets (often once, refreshing them later only via requestRender).
  st.widgetHost?.dispose()
  st.widgetHost = createDesktopWidgetHost({
    emit,
    baseEvent,
    projectDir: st.currentCwd,
    theme: (st.uiBridge.uiContext as { theme?: unknown }).theme ?? {},
  })
  st.uiBridge.attachWidgetHost(st.widgetHost)
  await sess.bindExtensions({
    uiContext: st.uiBridge.uiContext as never,
    mode: 'rpc',
    commandContextActions: buildCommandContextActions(sess),
  })
  try {
    const entries = sess.sessionManager?.getBranch?.() ?? sess.messages ?? []
    st.widgetHost.reconstructFromBranch(Array.isArray(entries) ? entries : [])
  } catch {
    /* history reconstruction is best-effort */
  }
}

function sessionEventDeps() {
  return {
    baseEvent,
    emit,
    getSession: () => st.session,
    getSessionModelKey: currentSessionModelKey,
    getUiBridge: () => st.uiBridge,
    captureAdapterTool: (toolName: string, payload: unknown) => st.widgetHost?.captureTool(toolName, payload),
    isAgentTurnActive: () => st.agentTurnActive,
    setAgentTurnActive: (v: boolean) => {
      st.agentTurnActive = v
    },
    setPromptPreflightActive: (value: boolean) => {
      st.promptPreflightActive = value
    },
    setCurrentRunId: (id: string) => {
      st.currentRunId = id
    },
    setCurrentTurnId: (id: string) => {
      st.currentTurnId = id
    },
    nextSeq,
  }
}

export function handleSessionEvent(event: AgentSessionEvent): void {
  if (event.type === 'agent_start' && st.abortAfterPreflight) {
    // The run the user already stopped has just begun: abort it now instead of letting it stream.
    st.abortAfterPreflight = false
    const session = st.session
    if (session) {
      queueMicrotask(() => {
        session.abort().catch((e: unknown) => console.error('[Worker] deferred abort failed:', e))
      })
    }
  }
  dispatchSessionEvent(event, sessionEventDeps())
  applyPendingAdapterCatalog()
}

export async function listSessions(cwd: string): Promise<unknown[]> {
  if (!st.sdk) return []
  try {
    return await st.sdk.SessionManager.list(cwd)
  } catch (e) {
    console.error('[Worker] listSessions failed:', e)
    return []
  }
}
