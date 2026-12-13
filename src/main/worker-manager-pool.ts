import { utilityProcess, app, type BrowserWindow } from 'electron'
import log from 'electron-log'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AppEvent } from '@shared/app-events'
import { remoteTap } from './remote/tap'
import type { WorkerResponsePayload } from '@shared/worker-rpc-types'
import { windowsPathToWsl } from '@shared/wsl-path'
import { resolveActiveSdk } from './sdk-loader'
import { uiText } from './ui-language'
import type { WorkerInitResult, WorkerSlot } from './worker-manager-types'
import { readMaxSessionWorkers, minutesToIdleDelayMs, readSessionWorkerIdleTimeoutMinutes } from './worker-pool-config'
import { normalizeSessionKey, workspacePoolKey } from './worker-session-key'
import { isWorkerOwnerConflict, workerOwnerConflictFromReply } from './worker-owner-conflict'
import {
  createUtilityProcessTransport,
  createWslWorkerTransport,
  type WorkerTransport,
} from './worker-transport'
import { getAgentRuntimeConfig } from './wsl/runtime-config'
import { resolveWslActiveSdk } from './wsl/sdk-resolve'
import { syncWorkerBundleToWsl } from './wsl/worker-host'
import { resolveUtilityEntry } from './utility-entry-path'

export const extensionUiDialogSource = new Map<string, WorkerSlot>()

const WORKER_REQUEST_TIMEOUT_MS = 120_000
/** Stop-time abort deadline: a responsive worker answers in ms; a hung one must not hold quit/eviction for 2 minutes. */
export const WORKER_STOP_ABORT_TIMEOUT_MS = 2_000

export function dismissExtensionUiRequestsForSlot(
  slot: WorkerSlot,
  send: (payload: { type: 'extension-ui-dismiss'; id: string; reason?: string }) => void,
  reason?: string,
): void {
  for (const [id, source] of extensionUiDialogSource) {
    if (source !== slot) continue
    extensionUiDialogSource.delete(id)
    send({ type: 'extension-ui-dismiss', id, reason })
  }
}

function clearExtensionUiSourcesForSlot(
  slot: WorkerSlot,
  win?: BrowserWindow | null,
): void {
  dismissExtensionUiRequestsForSlot(
    slot,
    (payload) => {
      remoteTap.uiResolved(payload.id, 'system')
      if (win && !win.isDestroyed()) win.webContents.send('ipc:extension-ui-dismiss', payload)
    },
    'worker-stopped',
  )
}

function createSlot(
  poolKey: string,
  cwd: string,
  runtime: { mode: 'host' | 'wsl'; distro: string | null },
  worker: WorkerTransport,
  sessionFile: string | null = null,
): WorkerSlot {
  const now = Date.now()
  return {
    poolKey,
    cwd,
    runtime,
    sessionFile,
    worker,
    pendingRequests: new Map(),
    requestCounter: 0,
    initResolver: null,
    initRejecter: null,
    initPromise: null,
    agentTurnActive: false,
    lastIdleAt: now,
    lastForegroundAt: now,
    sdkFallback: false,
    autoRestartEnabled: true,
    stopping: false,
  }
}

function safeWrite(msg: string): void {
  try {
    process.stderr.write(msg + '\n')
  } catch {
    /* ignore */
  }
}

/**
 * V8 compile-cache dir for worker forks (SPEC T4). The env goes ONLY into the forked
 * utility process — the main process env is never mutated (preview.mjs/PTY/bash stay clean).
 * Kill-switch: LIX_DISABLE_COMPILE_CACHE=1. mkdir once, lazily, before the first fork.
 */
let compileCacheDirEnsured = false
function resolveWorkerCompileCacheDir(): string | null {
  if (process.env.LIX_DISABLE_COMPILE_CACHE === '1') return null
  const dir = join(app.getPath('userData'), 'v8-compile-cache')
  if (!compileCacheDirEnsured) {
    try {
      mkdirSync(dir, { recursive: true })
      compileCacheDirEnsured = true
    } catch {
      return null
    }
  }
  return dir
}

export function rejectPendingWorkerRequests(slot: WorkerSlot, reason: Error): void {
  for (const pending of slot.pendingRequests.values()) {
    clearTimeout(pending.timer)
    pending.reject(reason)
  }
  slot.pendingRequests.clear()
}

export async function remapSessionWorkerSlot(
  pool: Map<string, WorkerSlot>,
  sourceKey: string,
  sessionFile: string,
  dispose: (slot: WorkerSlot) => Promise<void> = disposeWorkerSlot,
): Promise<string> {
  const targetKey = normalizeSessionKey(sessionFile)
  if (!targetKey) return sourceKey
  const source = pool.get(sourceKey)
  if (!source || source.stopping) return sourceKey
  if (sourceKey === targetKey) {
    source.sessionFile = targetKey
    return targetKey
  }

  const conflict = pool.get(targetKey)
  if (conflict && conflict !== source) {
    if (conflict.agentTurnActive) throw new Error('SESSION_WORKER_TARGET_BUSY')
    rejectPendingWorkerRequests(conflict, new Error('Worker slot replaced'))
    await dispose(conflict)
    if (pool.get(targetKey) === conflict) pool.delete(targetKey)
  }

  if (pool.get(sourceKey) === source) pool.delete(sourceKey)
  source.poolKey = targetKey
  source.sessionFile = targetKey
  pool.set(targetKey, source)
  return targetKey
}

export function attachWorkerHandlers(
  slot: WorkerSlot,
  transport: WorkerTransport,
  opts: {
    mainWindow: BrowserWindow | null
    onAppEvent: (payload: {
      event: AppEvent
      fromCwd: string
      fromPoolKey: string
      sessionFile: string | null
      agentTurnActive: boolean
    }) => void
    onSlotExit: (slot: WorkerSlot, code: number) => void
    /** When set, only forward extension UI from this pool key (X1). */
    getForegroundPoolKey?: () => string | null
  },
): void {
  const onStderrChunk = (chunk: string): void => {
    for (const line of chunk.split('\n')) {
      if (line.trim()) safeWrite(`[Worker:stderr] ${line}`)
    }
  }
  // Stdout chunks are not guaranteed line-aligned (perf evidence lines would split mid-JSON).
  // Buffer until a newline, route complete lines, flush the remainder on exit.
  let stdoutBuffer = ''
  const handleStdoutLine = (line: string): void => {
    if (!line.trim()) return
    // Perf evidence (SPEC T1): worker stdout lines starting with `[perf] ` are routed into
    // logs/main.log through the electron-log sink (still echoed to stderr below).
    if (line.startsWith('[perf] ')) {
      try {
        log.info(`[perf] worker ${line.slice('[perf] '.length)}`)
      } catch {
        /* logging must never break the pool */
      }
    }
    safeWrite(`[Worker:stdout] ${line}`)
  }
  const onStdoutChunk = (chunk: string): void => {
    stdoutBuffer += chunk
    let idx = stdoutBuffer.indexOf('\n')
    while (idx >= 0) {
      handleStdoutLine(stdoutBuffer.slice(0, idx))
      stdoutBuffer = stdoutBuffer.slice(idx + 1)
      idx = stdoutBuffer.indexOf('\n')
    }
  }
  const flushStdoutBuffer = (): void => {
    if (stdoutBuffer) {
      handleStdoutLine(stdoutBuffer)
      stdoutBuffer = ''
    }
  }
  transport.onStderr(onStderrChunk)
  transport.onStdout(onStdoutChunk)

  transport.onMessage((data) => {
    if (slot.worker !== transport) return
    if (!data || typeof data !== 'object') return

    if (data.type === 'app-event') {
      const ev = data.event as AppEvent
      if (ev?.type === 'run') {
        if (ev.phase === 'running' || ev.phase === 'started') {
          slot.agentTurnActive = true
        } else if (ev.phase === 'idle' || ev.phase === 'failed' || ev.phase === 'cancelled') {
          slot.agentTurnActive = false
          slot.lastIdleAt = Date.now()
        }
      }
      opts.onAppEvent({
        event: ev,
        fromCwd: slot.cwd,
        fromPoolKey: slot.poolKey,
        sessionFile: slot.sessionFile,
        agentTurnActive: slot.agentTurnActive,
      })
    }

    const win = opts.mainWindow
    if (data.type === 'extension-ui-dismiss' || data.type === 'extension-ui-dismiss-all') {
      const winAlive = !!win && !win.isDestroyed()
      if (data.type === 'extension-ui-dismiss-all') {
        // Without a window the sources are kept as before; the remote side still learns of them.
        if (winAlive) {
          dismissExtensionUiRequestsForSlot(
            slot,
            (payload) => {
              remoteTap.uiResolved(payload.id, 'system')
              win.webContents.send('ipc:extension-ui-dismiss', payload)
            },
            typeof data.reason === 'string' ? data.reason : undefined,
          )
        } else {
          for (const [id, source] of extensionUiDialogSource) if (source === slot) remoteTap.uiResolved(id, 'system')
        }
      } else {
        if (data.id) remoteTap.uiResolved(String(data.id), 'system')
        if (winAlive) {
          if (data.id) extensionUiDialogSource.delete(String(data.id))
          win.webContents.send('ipc:extension-ui-dismiss', {
            type: data.type,
            id: data.id,
            reason: data.reason,
          })
        }
      }
    }

    if (data.type === 'extension-ui-request' && ((win && !win.isDestroyed()) || remoteTap.active)) {
      const req = data.request as {
        id?: string
        method?: string
        notifyType?: string
        message?: string
      }
      const method = req?.method || ''
      const fg = opts.getForegroundPoolKey?.() ?? null
      const isForeground = !fg || fg === slot.poolKey
      const allow =
        method !== 'notify' || slot.agentTurnActive || req.notifyType === 'error'
      if (!allow) return
      if (method === 'notify' && !isForeground && req.notifyType !== 'error') return
      if (req.id && method !== 'notify') extensionUiDialogSource.set(req.id, slot)
      const request =
        method === 'notify' || !data.request || typeof data.request !== 'object'
          ? data.request
          : { ...(data.request as Record<string, unknown>), sessionFile: slot.sessionFile || slot.poolKey }
      remoteTap.uiRequest(request)
      if (win && !win.isDestroyed()) win.webContents.send('ipc:extension-ui-request', request)
    }

    if (data.type === 'browser-tool-request') {
      // Loaded on first use: the bridge pulls in Electron views and the config store.
      void import('./browser/browser-tool-bridge')
        .then(({ handleBrowserToolRequest }) =>
          handleBrowserToolRequest(data, slot, (message) => {
            if (slot.worker === transport) transport.postMessage(message)
          }),
        )
        .catch((error) => safeWrite(`[WorkerManager] browser tool failed: ${String(error)}`))
    }

    if (data.type === 'browser-tool-cancel') {
      void import('./browser/browser-tool-bridge')
        .then(({ cancelBrowserToolRequest }) => cancelBrowserToolRequest(String(data.callId ?? '')))
        .catch(() => undefined)
    }

    if (data.type === 'init-done' && slot.initResolver) {
      slot.sdkFallback = !!data.sdkFallback
      if (slot.sdkFallback) safeWrite('[WorkerManager] Target SDK import failed, worker fell back to builtin')
      slot.initResolver({
        sessionId: String(data.sessionId ?? ''),
        model: data.model as string | undefined,
        thinkingLevel: data.thinkingLevel as string | undefined,
        ownerEpoch: typeof data.ownerEpoch === 'number' ? data.ownerEpoch : undefined,
        leafId: data.leafId === null || typeof data.leafId === 'string' ? (data.leafId as string | null) : undefined,
      })
      slot.initResolver = null
      slot.initRejecter = null
    }
    if (data.type === 'error' && slot.initRejecter) {
      // SPEC T3 typed owner-conflict: a cold fork into a session owned by another process must
      // surface the same banner as the loadSession path, not a generic init failure.
      slot.initRejecter(
        isWorkerOwnerConflict(data) ? workerOwnerConflictFromReply(data) : new Error(String(data.error ?? 'Worker error')),
      )
      slot.initResolver = null
      slot.initRejecter = null
      slot.initPromise = null
    }

    const requestId = typeof data.requestId === 'string' ? data.requestId : ''
    if (requestId && slot.pendingRequests.has(requestId)) {
      const pending = slot.pendingRequests.get(requestId)!
      clearTimeout(pending.timer)
      slot.pendingRequests.delete(requestId)
      if (data.type === 'error') pending.reject(new Error(String(data.error ?? 'Worker error')))
      else pending.resolve(data)
    }
  })

  transport.onExit((code) => {
    flushStdoutBuffer()
    if (slot.worker !== transport) {
      safeWrite(`[WorkerManager] Ignoring stale worker exit (code ${code})`)
      return
    }
    rejectPendingWorkerRequests(slot, new Error(`Worker exited with code ${code}`))
    clearExtensionUiSourcesForSlot(slot, opts.mainWindow)
    opts.onSlotExit(slot, code)
  })
}

export async function disposeWorkerSlot(
  slot: WorkerSlot,
  mainWindow?: BrowserWindow | null,
): Promise<void> {
  slot.stopping = true
  clearExtensionUiSourcesForSlot(slot, mainWindow)
  if (slot.initRejecter) {
    slot.initRejecter(new Error('Worker stopped'))
    slot.initResolver = null
    slot.initRejecter = null
  }
  slot.initPromise = null
  const proc = slot.worker
  const wasActive = !!slot.agentTurnActive
  // Always try abort on dispose when we have a session file — agentTurnActive can lag
  // behind true streaming if events were missed, and force-quit needs a terminal leaf.
  if (wasActive || slot.sessionFile) {
    try {
      await slotRequest(slot, 'abort', slot.sessionFile ? { sessionFile: slot.sessionFile } : {}, {
        timeoutMs: WORKER_STOP_ABORT_TIMEOUT_MS,
      }).catch(() => null)
    } catch {
      /* ignore */
    }
    // Give pi SessionManager time to persist aborted assistant entry
    await new Promise((r) => setTimeout(r, wasActive ? 200 : 80))
  }
  try {
    proc.postMessage({ type: 'dispose' })
  } catch {
    /* ignore */
  }
  // Allow worker to flush session JSONL after abort+dispose
  await new Promise((r) => setTimeout(r, wasActive ? 500 : 250))
  try {
    proc.kill()
  } catch {
    /* ignore */
  }
  for (const [, pending] of slot.pendingRequests) {
    clearTimeout(pending.timer)
    pending.reject(new Error('Worker stopped'))
  }
  slot.pendingRequests.clear()
}

export function slotRequest(
  slot: WorkerSlot,
  type: string,
  data?: Record<string, unknown>,
  opts?: { timeoutMs?: number },
): Promise<WorkerResponsePayload> {
  const proc = slot.worker
  const requestId = `req-${++slot.requestCounter}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (slot.pendingRequests.has(requestId)) {
        slot.pendingRequests.delete(requestId)
        reject(new Error(`Worker request ${type} timed out`))
      }
    }, opts?.timeoutMs ?? WORKER_REQUEST_TIMEOUT_MS)
    slot.pendingRequests.set(requestId, { resolve, reject, timer })
    try {
      proc.postMessage({ type, requestId, ...data })
    } catch (e) {
      clearTimeout(timer)
      slot.pendingRequests.delete(requestId)
      reject(e)
    }
  })
}

export async function forkWorkerForCwd(
  cwd: string,
  opts?: { poolKey?: string; sessionFile?: string | null },
): Promise<{ slot: WorkerSlot; init: Promise<WorkerInitResult> }> {
  const poolKey = opts?.poolKey || workspacePoolKey(cwd)
  const runtime = getAgentRuntimeConfig()
  let transport: WorkerTransport
  let sdkPath: string | null
  let workerCwd = cwd
  if (runtime.mode === 'wsl' && runtime.distro) {
    const sdk = await resolveWslActiveSdk(runtime.distro)
    if (!sdk) {
      throw new Error(uiText({
        vi: `[WSL] Không tìm thấy pi-coding-agent trong distro ${runtime.distro}; hãy chạy npm i -g @earendil-works/pi-coding-agent trong WSL`,
        en: `[WSL] pi-coding-agent not found in distro ${runtime.distro}; run npm i -g @earendil-works/pi-coding-agent in WSL`,
        zh: `[WSL] 发行版 ${runtime.distro} 内未找到 pi-coding-agent，请在 WSL 中执行 npm i -g @earendil-works/pi-coding-agent`,
      }))
    }
    const workerWslPath = await syncWorkerBundleToWsl(runtime.distro)
    if (!workerWslPath) {
      throw new Error(uiText({ vi: '[WSL] Không đồng bộ được worker vào distro WSL (kiểm tra out/main/worker.mjs)', en: '[WSL] Could not sync the worker into the WSL distro (check out/main/worker.mjs)', zh: '[WSL] 无法将 worker 同步到 WSL 发行版（检查 out/main/worker.mjs）' }))
    }
    const wslCwd = windowsPathToWsl(runtime.distro, cwd)
    workerCwd = wslCwd
    transport = createWslWorkerTransport({
      distro: runtime.distro,
      wslCwd,
      workerWslPath,
    })
    sdkPath = sdk.entryPath
  } else {
    const compileCacheDir = resolveWorkerCompileCacheDir()
    const forked = utilityProcess.fork(
      resolveUtilityEntry('worker.mjs'),
      [],
      {
        stdio: 'pipe',
        // SPEC T4: NODE_COMPILE_CACHE only reaches the worker process.
        ...(compileCacheDir ? { env: { ...process.env, NODE_COMPILE_CACHE: compileCacheDir } } : {}),
      },
    )
    transport = createUtilityProcessTransport(forked)
    const activeSdk = resolveActiveSdk(app.getPath('userData'))
    sdkPath = activeSdk.kind === 'builtin' ? null : activeSdk.entryPath
  }
  const slot = createSlot(poolKey, cwd, runtime, transport, opts?.sessionFile ?? null)
  const initPromise = new Promise<WorkerInitResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (slot.worker !== transport) return
      slot.initResolver = null
      slot.initRejecter = null
      slot.initPromise = null
      reject(new Error('Worker init timeout (60s)'))
    }, 60000)
    slot.initResolver = (r) => {
      clearTimeout(timer)
      resolve(r)
    }
    slot.initRejecter = (e) => {
      clearTimeout(timer)
      reject(e)
    }
  })
  slot.initPromise = initPromise
  // SPEC T3 single-init: the init payload carries the session file so the worker opens it in
  // its FIRST runtime (translateIncomingPaths maps WSL paths worker-side). No leaf here —
  // leaf overrides apply only after the host has noted the epoch of this open.
  transport.postMessage({
    type: 'init',
    cwd: workerCwd,
    sdkPath,
    poolKey,
    ...(opts?.sessionFile ? { sessionFile: opts.sessionFile } : {}),
  })
  return { slot, init: initPromise }
}

/**
 * Evict idle workers to free capacity. Never disposes agentTurnActive slots.
 * @deprecated Prefer evictIdleWorkers with maxWorkers from settings.
 */
export function evictBackgroundWorkers(
  pool: Map<string, WorkerSlot>,
  foregroundKey: string,
  _keepKey?: string | null,
): void {
  void evictIdleWorkers(pool, {
    foregroundKey,
    maxWorkers: readMaxSessionWorkers(),
  })
}

export async function evictIdleWorkers(
  pool: Map<string, WorkerSlot>,
  opts: {
    foregroundKey: string | null
    maxWorkers?: number
    mainWindow?: BrowserWindow | null
  },
): Promise<void> {
  const maxWorkers = opts.maxWorkers ?? readMaxSessionWorkers()
  // Hard capacity: dispose the least-recently-USED idle slot first (SPEC T2 LRU):
  // victim = oldest max(lastIdleAt, lastForegroundAt) — a slot touched for a turn or by
  // UI focus recently survives over one untouched longer. agentTurnActive and the
  // foreground slot are never victims; UI focus changes alone never dispose idle workers;
  // TTL cleanup is owned by pruneIdleWorkersByTimeout.
  while (pool.size > maxWorkers) {
    let victimKey: string | null = null
    let oldestUsed = Number.POSITIVE_INFINITY
    for (const [key, slot] of pool) {
      if (key === opts.foregroundKey || slot.agentTurnActive) continue
      const lastUsed = Math.max(slot.lastIdleAt, slot.lastForegroundAt)
      if (lastUsed < oldestUsed) {
        oldestUsed = lastUsed
        victimKey = key
      }
    }
    if (!victimKey) break
    const s = pool.get(victimKey)!
    pool.delete(victimKey)
    await disposeWorkerSlot(s, opts.mainWindow)
  }
}

/** Dispose idle slots past TTL. Returns number of slots disposed. */
export function pruneIdleWorkersByTimeout(
  pool: Map<string, WorkerSlot>,
  foregroundKey: string | null,
  nowMs = Date.now(),
  mainWindow?: BrowserWindow | null,
): number {
  const delay = minutesToIdleDelayMs(readSessionWorkerIdleTimeoutMinutes())
  if (delay == null) return 0
  let removed = 0
  for (const [key, slot] of [...pool.entries()]) {
    if (key === foregroundKey) continue
    if (slot.agentTurnActive) continue
    if (nowMs - slot.lastIdleAt < delay) continue
    void disposeWorkerSlot(slot, mainWindow)
    pool.delete(key)
    removed++
  }
  return removed
}

export async function getBackgroundWorkerState(
  pool: Map<string, WorkerSlot>,
  poolKey: string,
): Promise<{ cwd: string; poolKey: string; state: Record<string, unknown> } | null> {
  const slot = pool.get(poolKey)
  if (!slot || slot.stopping) return null
  try {
    const r = await slotRequest(slot, 'getState')
    const state = (r.state as Record<string, unknown>) || {}
    return { cwd: slot.cwd, poolKey, state }
  } catch {
    return null
  }
}

export function canAcquireNewWorker(
  pool: Map<string, WorkerSlot>,
  maxWorkers?: number,
): { ok: true } | { ok: false; reason: string } {
  const max = maxWorkers ?? readMaxSessionWorkers()
  if (pool.size < max) return { ok: true }
  for (const slot of pool.values()) {
    if (!slot.agentTurnActive) return { ok: true }
  }
  return {
    ok: false,
    reason: `Worker pool full (${max} running sessions). Stop a turn or raise maxSessionWorkers.`,
  }
}
