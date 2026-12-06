// Worker Manager - multi-session utility process pool (sessionKey + workspace keys)

import { type BrowserWindow } from 'electron'
import type { AdapterCatalog } from '../extension-compat/adapter-schema'
import type { AppEvent } from '@shared/app-events'
import type {
  WorkerCommandInfo,
  WorkerCompletionItem,
  WorkerContextPreview,
  WorkerMessagesPage,
  WorkerModelRow,
  WorkerPromptTemplate,
  WorkerRequestPayload,
  WorkerResponsePayload,
  WorkerSessionOnDisk,
  WorkerSessionTreeNode,
  WorkerSkillInfo,
  WorkerState,
} from '@shared/worker-rpc-types'
import {
  attachWorkerHandlers,
  canAcquireNewWorker,
  disposeWorkerSlot,
  evictIdleWorkers,
  extensionUiDialogSource,
  forkWorkerForCwd,
  getBackgroundWorkerState,
  pruneIdleWorkersByTimeout,
  remapSessionWorkerSlot,
  slotRequest,
} from './worker-manager-pool'
import type { EnsureSessionBindResult, WorkerInitResult, WorkerSlot } from './worker-manager-types'
import { normalizeSessionKey, workspacePoolKey } from './worker-session-key'
import { isWslWindowsPath } from '@shared/wsl-path'
import { getAgentRuntimeConfig, isWslRuntimeActive } from './wsl/runtime-config'
import { normalizeWorkspaceCwd } from './wsl/workspace-path'
import { readMaxSessionWorkers } from './worker-pool-config'
import { configStore } from './config-store'
import { perfLog } from './perf-trace'
import { unlink } from 'node:fs/promises'
import { createNewSessionInPool, nextWorkspacePoolKey } from './worker-manager-new-session'
import { readSessionMetaFromFile, sessionFilePathForFs } from './session-file-meta'
import {
  applySessionEventToSessionLeafOverride,
  clearSessionLeafOverride,
  getSessionLeafOverride,
  getSessionOwnerEpoch,
  noteSessionOwnerEpoch,
  setSessionLeafOverride,
} from './session-leaf-override'
import { observeAppEventForCompletion, observeWorkerExitForCompletion } from './completion-notification-events'
import { remoteTap } from './remote/tap'
import { uiText } from './ui-language'
import { isWorkerOwnerConflict, throwIfWorkerReplyError, workerOwnerConflictFromReply } from './worker-owner-conflict'

interface InitResult extends WorkerInitResult {}

/** RPC types that start/queue agent work — they count as fresh interaction for idle-TTL pruning. */
const TURN_INITIATING_REQUEST_TYPES = new Set(['prompt', 'steer', 'followUp'])

export class WorkerManager {
  private mainWindow: BrowserWindow | null = null
  /** Key: session abs path or `ws:${cwd}` */
  private pool = new Map<string, WorkerSlot>()
  private foregroundPoolKey: string | null = null
  private lifecycleChain: Promise<unknown> = Promise.resolve()
  private idleTimer: ReturnType<typeof setInterval> | null = null

  setMainWindow(win: BrowserWindow): void {
    this.mainWindow = win
    this.ensureIdleTimer()
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer) return
    this.idleTimer = setInterval(() => {
      try {
        pruneIdleWorkersByTimeout(this.pool, this.foregroundPoolKey, Date.now(), this.mainWindow)
      } catch {
        /* ignore */
      }
    }, 60_000)
    if (typeof this.idleTimer === 'object' && this.idleTimer && 'unref' in this.idleTimer) {
      ;(this.idleTimer as NodeJS.Timeout).unref?.()
    }
  }

  async start(cwd: string): Promise<InitResult> {
    const run = this.lifecycleChain.then(() => this.startWorkspaceUnlocked(cwd))
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Acquire or create a worker bound to sessionFile without changing UI foreground. */
  async ensureSessionWorker(sessionFile: string, cwd: string, opts?: { leafId?: string | null }): Promise<EnsureSessionBindResult> {
    const run = this.lifecycleChain.then(() => this.ensureSessionWorkerUnlocked(sessionFile, cwd, opts))
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Bind a session worker and make it the UI foreground authority. */
  async focusSessionWorker(sessionFile: string, cwd: string, opts?: { leafId?: string | null }): Promise<EnsureSessionBindResult> {
    const run = this.lifecycleChain.then(async () => {
      const result = await this.ensureSessionWorkerUnlocked(sessionFile, cwd, opts)
      const slot = this.pool.get(normalizeSessionKey(sessionFile))
      if (slot && !slot.stopping) this.setForeground(slot)
      return result
    })
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(task)
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private foregroundSlot(): WorkerSlot | null {
    if (!this.foregroundPoolKey) return null
    return this.pool.get(this.foregroundPoolKey) ?? null
  }

  private setForeground(slot: WorkerSlot): void {
    this.foregroundPoolKey = slot.poolKey
    slot.lastForegroundAt = Date.now()
  }

  private slotMatchesCurrentRuntime(slot: WorkerSlot): boolean {
    const runtime = getAgentRuntimeConfig()
    return slot.runtime.mode === runtime.mode && slot.runtime.distro === runtime.distro
  }

  /** Update view/extension UI authority without creating or binding a worker. */
  focusExistingSession(sessionFile: string): boolean {
    const sk = normalizeSessionKey(sessionFile)
    if (!sk) return false
    const slot = this.pool.get(sk)
    if (slot?.stopping) return false
    this.foregroundPoolKey = sk
    if (slot) slot.lastForegroundAt = Date.now()
    return slot != null
  }

  private async startWorkspaceUnlocked(cwd: string): Promise<InitResult> {
    const key = workspacePoolKey(cwd)
    const existing = this.pool.get(key)
    if (existing && !existing.stopping && this.slotMatchesCurrentRuntime(existing)) {
      this.setForeground(existing)
      evictIdleWorkers(this.pool, {
        foregroundKey: key,
        maxWorkers: readMaxSessionWorkers(),
        mainWindow: this.mainWindow,
      })
      if (existing.initPromise) return existing.initPromise
      const live = await this.requestOnSlot(existing, 'getState').catch(() => null)
      return {
        sessionId: String((live?.state as WorkerState)?.sessionId ?? ''),
        model: (live?.state as WorkerState)?.model as string | undefined,
        thinkingLevel: (live?.state as WorkerState)?.thinkingLevel as string | undefined,
      }
    }

    // Prefer reusing any session slot already on this cwd as workspace foreground
    for (const slot of this.pool.values()) {
      if (slot.cwd === cwd && !slot.stopping && this.slotMatchesCurrentRuntime(slot)) {
        this.setForeground(slot)
        return this.initResultFromSlot(slot)
      }
    }

    const maxWorkers = readMaxSessionWorkers()
    if (this.pool.size >= maxWorkers) {
      await evictIdleWorkers(this.pool, {
        foregroundKey: this.foregroundPoolKey,
        maxWorkers: maxWorkers - 1,
        mainWindow: this.mainWindow,
      })
    }
    const cap = canAcquireNewWorker(this.pool)
    if (!cap.ok) throw new Error(cap.reason)

    const { slot, init } = await forkWorkerForCwd(cwd, { poolKey: key, sessionFile: null })
    this.pool.set(key, slot)
    this.setForeground(slot)

    attachWorkerHandlers(slot, slot.worker, {
      mainWindow: this.mainWindow,
      getForegroundPoolKey: () => this.foregroundPoolKey,
      onAppEvent: (p) => this.forwardAppEvent(p),
      onSlotExit: (s, code) => this.handleSlotExit(s, code),
    })

    evictIdleWorkers(this.pool, {
      foregroundKey: key,
      maxWorkers: readMaxSessionWorkers(),
      mainWindow: this.mainWindow,
    })

    return init
  }

  /** Reuse an unbound workspace worker; workers already bound to another session stay isolated. */
  private findReusableSlotForSession(sessionFile: string, cwd: string): WorkerSlot | null {
    const sk = normalizeSessionKey(sessionFile)
    const wsKey = workspacePoolKey(cwd)
    const wsSlot = this.pool.get(wsKey)
    if (
      wsSlot &&
      !wsSlot.stopping &&
      !wsSlot.agentTurnActive &&
      !wsSlot.identityOpsInFlight &&
      this.slotMatchesCurrentRuntime(wsSlot) &&
      (!wsSlot.sessionFile || wsSlot.sessionFile === sk)
    ) {
      return wsSlot
    }
    return null
  }

  private async ensureSessionWorkerUnlocked(sessionFile: string, cwd: string, opts?: { leafId?: string | null }): Promise<EnsureSessionBindResult> {
    const sk = normalizeSessionKey(sessionFile)
    if (!sk) throw new Error('sessionFile required')

    const existing = this.pool.get(sk)
    if (existing && !existing.stopping && this.slotMatchesCurrentRuntime(existing)) {
      evictIdleWorkers(this.pool, {
        foregroundKey: this.foregroundPoolKey,
        maxWorkers: readMaxSessionWorkers(),
        mainWindow: this.mainWindow,
      })
      if (existing.initPromise) await existing.initPromise
      // SPEC T3: the slot is already bound to this exact file — ensure must NOT load again.
      // Public loadSession drives leaf/force changes explicitly.
      existing.sessionFile = sk
      return { ...this.initResultFromSlot(existing), coldBound: false, epochChanged: false }
    }

    // A prewarmed workspace worker has no session to switch away from.
    const reusable = this.findReusableSlotForSession(sessionFile, cwd)
    if (reusable) {
      if (reusable.initPromise) await reusable.initPromise
      // Commit point: the worker may cancel or fail the switch and keep its old
      // session, so the pool identity only moves after loadSession succeeds.
      const payload: Record<string, unknown> = { sessionFile: sk }
      if (opts?.leafId !== undefined) payload.leafId = opts.leafId
      await this.requestOnSlot(reusable, 'loadSession', payload)
      if (reusable.stopping) throw new Error('Worker stopped')
      const oldKey = reusable.poolKey
      const wasForeground = this.foregroundPoolKey === oldKey
      if (this.pool.get(oldKey) === reusable) this.pool.delete(oldKey)
      reusable.poolKey = sk
      reusable.sessionFile = sk
      this.pool.set(sk, reusable)
      if (wasForeground) this.foregroundPoolKey = sk
      return { ...this.initResultFromSlot(reusable), coldBound: false, epochChanged: false }
    }

    const maxWorkers = readMaxSessionWorkers()
    if (this.pool.size >= maxWorkers) {
      await evictIdleWorkers(this.pool, {
        foregroundKey: this.foregroundPoolKey,
        maxWorkers: maxWorkers - 1,
        mainWindow: this.mainWindow,
      })
    }
    const cap = canAcquireNewWorker(this.pool)
    if (!cap.ok) throw new Error(cap.reason)

    // SPEC T3 sequence contract (cold): prevEpoch cached BEFORE the fork; the init payload
    // carries the sessionFile so the worker opens it in its first runtime (single init).
    // A typed owner conflict during init rejects `init` as WorkerOwnerConflictError.
    const prevEpoch = getSessionOwnerEpoch(sk)
    const { slot, init } = await forkWorkerForCwd(cwd, { poolKey: sk, sessionFile: sk })
    this.pool.set(sk, slot)

    attachWorkerHandlers(slot, slot.worker, {
      mainWindow: this.mainWindow,
      getForegroundPoolKey: () => this.foregroundPoolKey,
      onAppEvent: (p) => this.forwardAppEvent(p),
      onSlotExit: (s, code) => this.handleSlotExit(s, code),
    })

    const coldStarted = Date.now()
    try {
      const initResult = await init
      perfLog({
        stage: 'cold-init',
        sessionFile: sk,
        t_fork_to_init_done_ms: Date.now() - coldStarted,
        pid: slot.worker.pid ?? null,
      })
      // Leaf rules apply only AFTER the epoch of this open is noted: a changed epoch means
      // a handoff happened inside the fork window — drop the cached leaf (noteSessionOwnerEpoch
      // does) and reload the canonical disk leaf WITHOUT a leaf override.
      const epochChanged = noteSessionOwnerEpoch(sk, initResult.ownerEpoch ?? prevEpoch)
      let result: EnsureSessionBindResult = { ...initResult, coldBound: true, epochChanged }
      if (epochChanged) {
        const loadStarted = Date.now()
        const r = await this.requestOnSlot(slot, 'loadSession', { sessionFile: sk, force: true, forceReload: true })
        throwIfWorkerReplyError(r, 'loadSession failed')
        perfLog({
          stage: 'cold-load-session',
          sessionFile: sk,
          t_load_session_ms: Date.now() - loadStarted,
          reason: 'epoch-changed',
        })
        result = {
          sessionId: String(r.sessionId ?? initResult.sessionId),
          model: (r.model as string | undefined) ?? initResult.model,
          thinkingLevel: (r.thinkingLevel as string | undefined) ?? initResult.thinkingLevel,
          leafId: (r.leafId as string | null | undefined) ?? null,
          ownerEpoch: typeof r.ownerEpoch === 'number' ? r.ownerEpoch : initResult.ownerEpoch,
          coldBound: true,
          epochChanged: true,
        }
      } else if (opts?.leafId !== undefined) {
        // Exactly ONE loadSession carrying the caller leaf; same-file fast-path applies it
        // without creating a second runtime.
        const loadStarted = Date.now()
        const r = await this.requestOnSlot(slot, 'loadSession', { sessionFile: sk, leafId: opts.leafId })
        throwIfWorkerReplyError(r, 'loadSession failed')
        perfLog({
          stage: 'cold-load-session',
          sessionFile: sk,
          t_load_session_ms: Date.now() - loadStarted,
          reason: 'leaf',
        })
        const leafEpochChanged = noteSessionOwnerEpoch(sk, typeof r.ownerEpoch === 'number' ? r.ownerEpoch : initResult.ownerEpoch)
        result = {
          sessionId: String(r.sessionId ?? initResult.sessionId),
          model: (r.model as string | undefined) ?? initResult.model,
          thinkingLevel: (r.thinkingLevel as string | undefined) ?? initResult.thinkingLevel,
          leafId: (r.leafId as string | null | undefined) ?? null,
          ownerEpoch: typeof r.ownerEpoch === 'number' ? r.ownerEpoch : initResult.ownerEpoch,
          coldBound: true,
          epochChanged: leafEpochChanged,
        }
        if (leafEpochChanged) {
          const again = await this.requestOnSlot(slot, 'loadSession', { sessionFile: sk, force: true, forceReload: true })
          throwIfWorkerReplyError(again, 'loadSession failed')
          result = {
            ...result,
            leafId: (again.leafId as string | null | undefined) ?? null,
            ownerEpoch: typeof again.ownerEpoch === 'number' ? again.ownerEpoch : result.ownerEpoch,
            epochChanged: true,
          }
        }
      } else {
        noteSessionOwnerEpoch(sk, initResult.ownerEpoch)
        perfLog({
          stage: 'cold-load-session',
          sessionFile: sk,
          reason: 'none-single-init',
        })
      }

      evictIdleWorkers(this.pool, {
        foregroundKey: this.foregroundPoolKey,
        maxWorkers: readMaxSessionWorkers(),
        mainWindow: this.mainWindow,
      })

      return result
    } catch (error) {
      if (this.pool.get(sk) === slot) this.pool.delete(sk)
      await disposeWorkerSlot(slot, this.mainWindow)
      throw error
    }
  }

  private async initResultFromSlot(slot: WorkerSlot): Promise<InitResult> {
    if (slot.initPromise) {
      try {
        return await slot.initPromise
      } catch {
        /* fall through */
      }
    }
    const live = await this.requestOnSlot(slot, 'getState').catch(() => null)
    return {
      sessionId: String((live?.state as WorkerState)?.sessionId ?? ''),
      model: (live?.state as WorkerState)?.model as string | undefined,
      thinkingLevel: (live?.state as WorkerState)?.thinkingLevel as string | undefined,
    }
  }

  private forwardAppEvent(payload: {
    event: AppEvent
    fromCwd: string
    fromPoolKey: string
    sessionFile: string | null
    agentTurnActive: boolean
  }): void {
    const { event, fromCwd, sessionFile, agentTurnActive } = payload
    let enriched = event
    if (event && typeof event === 'object') {
      const base = { ...(event as object) } as Record<string, unknown>
      if ('workspaceId' in event) {
        base.workspaceId = (event as { workspaceId?: string }).workspaceId || fromCwd
      }
      if (sessionFile && !base.sessionFile) base.sessionFile = sessionFile
      enriched = base as unknown as AppEvent
    }
    applySessionEventToSessionLeafOverride(enriched)
    observeAppEventForCompletion(enriched)
    // Perf evidence (SPEC T1): first 'started' of a run marks t_run_started for the turn.
    const ev = event as { type?: unknown; phase?: unknown }
    if (ev?.type === 'run' && (ev.phase === 'started' || ev.phase === 'running')) {
      perfLog({
        stage: 'run-started',
        sessionFile: sessionFile ?? null,
        phase: ev.phase,
      })
    }
    remoteTap.appEvent(enriched)
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    this.mainWindow.webContents.send('ipc:events', enriched)
    void agentTurnActive
  }

  private handleSlotExit(slot: WorkerSlot, code: number): void {
    const key = slot.poolKey
    if (this.pool.get(key) === slot) this.pool.delete(key)
    if (this.foregroundPoolKey === key) this.foregroundPoolKey = null
    slot.initPromise = null
    if (slot.initRejecter) {
      slot.initRejecter(new Error(`Worker exited during init with code ${code}`))
      slot.initResolver = null
      slot.initRejecter = null
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('ipc:worker-exit', {
        code,
        cwd: slot.cwd,
        sessionFile: slot.sessionFile,
        poolKey: key,
      })
    }
    if (code !== 0 && !slot.stopping) {
      observeWorkerExitForCompletion({ cwd: slot.cwd, sessionFile: slot.sessionFile })
    }

    if (slot.stopping || code === 0 || !slot.autoRestartEnabled) return

    try {
      process.stderr.write(
        '[WorkerManager] Worker crashed; auto-restart is disabled — not spawning another worker\n',
      )
    } catch {
      /* ignore */
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('ipc:worker-fatal', {
        code,
        cwd: slot.cwd,
        sessionFile: slot.sessionFile,
        message: uiText({
          vi: 'Worker đã thoát. Vui lòng mở lại workspace; nếu giao diện trắng, hãy tắt các tiến trình LiX dư thừa trong Task Manager trước.',
          en: 'Worker exited. Reopen the workspace; if the UI is blank, close extra LiX processes in Task Manager first.',
          zh: 'Worker 已退出。请重新打开工作区；若界面空白请先结束任务管理器里多余的 LiX 进程。',
        }),
      })
    }
  }

  async stop(): Promise<void> {
    const run = this.lifecycleChain.then(() => this.stopUnlocked())
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async stopUnlocked(): Promise<void> {
    const slots = [...this.pool.values()]
    this.pool.clear()
    this.foregroundPoolKey = null
    await Promise.all(slots.map((s) => disposeWorkerSlot(s, this.mainWindow)))
  }

  private requestOnSlot(
    slot: WorkerSlot,
    type: string,
    data?: WorkerRequestPayload,
  ): Promise<WorkerResponsePayload> {
    return slotRequest(slot, type, data as Record<string, unknown> | undefined)
  }

  /**
   * Workspace cwd for lazy Worker creation.
   * After cold start without ensureWorker, foreground may be empty — fall back to
   * persisted currentProject so rewind/prompt can still spawn a session Worker.
   */
  resolveWorkspaceCwd(preferred?: string | null): string | null {
    const fromPreferred = preferred?.trim()
    if (fromPreferred) return normalizeWorkspaceCwd(fromPreferred)
    if (this.cwd) return normalizeWorkspaceCwd(this.cwd)
    const fromConfig = configStore.get('currentProject')
    if (typeof fromConfig === 'string' && fromConfig.trim()) return normalizeWorkspaceCwd(fromConfig)
    return null
  }

  private async resolveSlotForRpc(sessionFile?: string | null): Promise<WorkerSlot> {
    if (sessionFile) {
      const sk = normalizeSessionKey(sessionFile)
      const bySession = this.pool.get(sk)
      if (bySession && !bySession.stopping) return bySession
      const sessionCwd = (await readSessionMetaFromFile(sessionFile))?.cwd
      const cwd = this.resolveWorkspaceCwd(sessionCwd)
      if (!cwd) throw new Error('Worker not started for session')
      // Concurrent cold RPCs share the lifecycle queue; re-check inside it so
      // only the first one creates the worker.
      await this.enqueueLifecycle(async () => {
        const live = this.pool.get(sk)
        if (live && !live.stopping) return
        await this.ensureSessionWorkerUnlocked(sessionFile, cwd)
      })
      const slot = this.pool.get(sk)
      if (!slot) throw new Error('Worker not started for session')
      return slot
    }
    const slot = this.foregroundSlot()
    if (!slot) throw new Error('Worker not started')
    return slot
  }

  private request(type: string, data?: WorkerRequestPayload): Promise<WorkerResponsePayload> {
    const sessionFile =
      data && typeof data === 'object' && 'sessionFile' in data
        ? (data as { sessionFile?: string }).sessionFile
        : undefined
    return this.resolveSlotForRpc(sessionFile).then((slot) => {
      if (TURN_INITIATING_REQUEST_TYPES.has(type)) {
        // Web/remote sends never set foreground (remote-host send deliberately skips it),
        // so the idle-TTL pruner would dispose a Web session's worker after the idle
        // timeout and force a full worker boot (measured 16–30s) on the next send.
        // Treat a turn-initiating RPC as fresh interaction instead.
        slot.lastIdleAt = Date.now()
      }
      return this.requestOnSlot(slot, type, data)
    })
  }

  async getBackgroundRuntimeState(poolKeyOrCwd: string): Promise<WorkerState | null> {
    // Accept session key or legacy cwd
    let key = poolKeyOrCwd
    if (!this.pool.has(key) && !key.startsWith('ws:')) {
      key = workspacePoolKey(poolKeyOrCwd)
    }
    const row = await getBackgroundWorkerState(this.pool, key)
    if (!row) return null
    return (row.state as WorkerState) || null
  }

  /** Snapshot of running flags for renderer sessionRuntime */
  listSessionRuntime(): Array<{ sessionFile: string; running: boolean; cwd: string }> {
    const out: Array<{ sessionFile: string; running: boolean; cwd: string }> = []
    for (const slot of this.pool.values()) {
      if (!slot.sessionFile) continue
      out.push({
        sessionFile: slot.sessionFile,
        running: slot.agentTurnActive,
        cwd: slot.cwd,
      })
    }
    return out
  }

  /** Prompt text of the enabled session capabilities, applied from the next agent turn on. */
  async setCapabilities(sections: Record<string, string>, tools: string[], sessionFile?: string): Promise<void> {
    await this.request('setCapabilities', { sections, tools, sessionFile })
  }

  async sendPrompt(text: string, sessionFile?: string): Promise<void> {
    const r = await this.request('prompt', { text, sessionFile })
    throwIfWorkerReplyError(r, 'prompt failed')
  }
  /**
   * Abort agent turn on the session's existing worker only.
   * Never ensure/create a worker just to abort (would race F1 / wrong cwd).
   * Truthful result: `aborted` is only true when a run was running and actually stopped.
   */
  async abort(sessionFile: string): Promise<{ wasRunning: boolean; stopped: boolean }> {
    const sk = normalizeSessionKey(sessionFile)
    const slot = this.pool.get(sk)
    if (!slot || slot.stopping) {
      // No live worker for this session — already idle from UI's perspective.
      return { wasRunning: false, stopped: true }
    }
    const r = await this.requestOnSlot(slot, 'abort', { sessionFile: sk })
    throwIfWorkerReplyError(r, 'abort failed')
    return {
      wasRunning: r.wasRunning === true,
      stopped: r.stopped !== false,
    }
  }
  async steer(text: string, sessionFile?: string): Promise<{ disposition: 'handled' | 'queued' }> {
    const r = await this.request('steer', { text, sessionFile })
    throwIfWorkerReplyError(r, 'steer failed')
    return { disposition: r.disposition === 'handled' ? 'handled' : 'queued' }
  }
  async followUp(text: string, sessionFile?: string): Promise<{ disposition: 'handled' | 'queued' }> {
    const r = await this.request('followUp', { text, sessionFile })
    throwIfWorkerReplyError(r, 'followUp failed')
    return { disposition: r.disposition === 'handled' ? 'handled' : 'queued' }
  }
  async clearPromptQueue(sessionFile?: string): Promise<{ steering: string[]; followUp: string[] }> {
    const r = await this.request('clearQueue', sessionFile ? { sessionFile } : {})
    return { steering: (r.steering as string[]) || [], followUp: (r.followUp as string[]) || [] }
  }
  async setModel(provider: string, modelId: string, sessionFile?: string): Promise<string> {
    const response = await this.request('setModel', { provider, modelId, sessionFile })
    if (sessionFile && response.leafId !== undefined) {
      setSessionLeafOverride(sessionFile, response.leafId as string | null)
    }
    return String(response.modelId || '')
  }
  async setThinkingLevel(level: string, sessionFile?: string): Promise<void> {
    const response = await this.request('setThinkingLevel', { level, sessionFile })
    if (sessionFile && response.leafId !== undefined) {
      setSessionLeafOverride(sessionFile, response.leafId as string | null)
    }
  }
  /**
   * New session for a remote client: never reuses the desktop's foreground worker, never moves
   * the foreground, and protects it from capacity eviction.
   */
  async newSessionInBackground(cwd: string): Promise<{ sessionId: string; sessionFile?: string }> {
    return this.enqueueLifecycle(() =>
      createNewSessionInPool({
        cwd,
        pool: this.pool,
        mainWindow: this.mainWindow,
        foregroundPoolKey: () => this.foregroundPoolKey,
        slotMatchesCurrentRuntime: (slot) => this.slotMatchesCurrentRuntime(slot),
        setForeground: (slot) => {
          slot.lastForegroundAt = Date.now()
        },
        onAppEvent: (payload) => this.forwardAppEvent(payload),
        onSlotExit: (slot, code) => this.handleSlotExit(slot, code),
        background: true,
      }),
    )
  }

  async newSession(cwd: string): Promise<{ sessionId: string; sessionFile?: string }> {
    const run = this.lifecycleChain.then(() =>
      createNewSessionInPool({
        cwd,
        pool: this.pool,
        mainWindow: this.mainWindow,
        foregroundPoolKey: () => this.foregroundPoolKey,
        slotMatchesCurrentRuntime: (slot) => this.slotMatchesCurrentRuntime(slot),
        setForeground: (slot) => this.setForeground(slot),
        onAppEvent: (payload) => this.forwardAppEvent(payload),
        onSlotExit: (slot, code) => this.handleSlotExit(slot, code),
      }),
    )
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * After the source worker switches to a new session file (fork/clone), re-key
   * that slot. Foreground follows only when it still points at the source, so a
   * session the user selected meanwhile keeps both its identity and focus.
   */
  private remapSourceSlotToSessionFile(source: WorkerSlot, sessionFile: string): Promise<void> {
    return this.enqueueLifecycle(async () => {
      const sourceKey = source.poolKey
      if (source.stopping || this.pool.get(sourceKey) !== source) return
      const targetKey = await remapSessionWorkerSlot(this.pool, sourceKey, sessionFile)
      if (this.foregroundPoolKey === sourceKey) this.foregroundPoolKey = targetKey
    })
  }

  /** Run a session-replacing RPC on the bound source worker and re-key only that slot. */
  private async runSourceSessionReplacement(
    sessionFile: string,
    cwd: string,
    type: 'fork' | 'clone',
    data: WorkerRequestPayload,
  ): Promise<WorkerResponsePayload> {
    await this.focusSessionWorker(sessionFile, cwd)
    const source = this.pool.get(normalizeSessionKey(sessionFile))
    if (!source || source.stopping) throw new Error('Worker not started for session')
    source.identityOpsInFlight = (source.identityOpsInFlight ?? 0) + 1
    try {
      const r = await this.requestOnSlot(source, type, data)
      if (r.type !== 'error' && r.sessionFile) {
        await this.remapSourceSlotToSessionFile(source, String(r.sessionFile))
      }
      return r
    } finally {
      source.identityOpsInFlight = Math.max(0, (source.identityOpsInFlight ?? 1) - 1)
    }
  }

  async forkSession(opts: {
    sessionFile: string
    entryId: string
    position?: 'before' | 'at'
  }): Promise<{
    cancelled?: boolean
    error?: string
    sessionId?: string
    sessionFile?: string
    editorText?: string
    model?: string
    thinkingLevel?: string
  }> {
    const sessionCwd = (await readSessionMetaFromFile(opts.sessionFile))?.cwd
    const cwd = this.resolveWorkspaceCwd(sessionCwd)
    if (!cwd) return { error: 'worker_not_ready' }
    const r = await this.runSourceSessionReplacement(opts.sessionFile, cwd, 'fork', {
      sessionFile: opts.sessionFile,
      entryId: opts.entryId,
      position: opts.position,
    })
    if (r.type === 'error') {
      return { error: String((r as { error?: string }).error || 'fork failed') }
    }
    const sessionFile = r.sessionFile ? String(r.sessionFile) : undefined
    return {
      cancelled: !!r.cancelled,
      sessionId: r.sessionId ? String(r.sessionId) : undefined,
      sessionFile,
      editorText: r.editorText as string | undefined,
      model: r.model as string | undefined,
      thinkingLevel: r.thinkingLevel as string | undefined,
    }
  }

  async cloneSession(opts: { sessionFile: string }): Promise<{
    cancelled?: boolean
    error?: string
    sessionId?: string
    sessionFile?: string
    model?: string
    thinkingLevel?: string
  }> {
    const sessionCwd = (await readSessionMetaFromFile(opts.sessionFile))?.cwd
    const cwd = this.resolveWorkspaceCwd(sessionCwd)
    if (!cwd) return { error: 'worker_not_ready' }
    const r = await this.runSourceSessionReplacement(opts.sessionFile, cwd, 'clone', {
      sessionFile: opts.sessionFile,
    })
    if (r.type === 'error') {
      return { error: String((r as { error?: string }).error || 'clone failed') }
    }
    const sessionFile = r.sessionFile ? String(r.sessionFile) : undefined
    return {
      cancelled: !!r.cancelled,
      sessionId: r.sessionId ? String(r.sessionId) : undefined,
      sessionFile,
      model: r.model as string | undefined,
      thinkingLevel: r.thinkingLevel as string | undefined,
    }
  }

  async getForkMessages(sessionFile?: string): Promise<Array<{ entryId: string; text: string }>> {
    const r = await this.request('getForkMessages', sessionFile ? { sessionFile } : {})
    if (r.type === 'error') return []
    return (r.messages as Array<{ entryId: string; text: string }>) || []
  }

  async listSessions(cwd?: string): Promise<WorkerSessionOnDisk[]> {
    const target = (cwd || '').trim()
    const slot = await this.ensureListSlotForCwd(target)
    if (!slot) return []
    const r = await this.requestOnSlot(slot, 'listSessions', { cwd: target })
    return (r.sessions as WorkerSessionOnDisk[]) || []
  }

  /**
   * Resolve a worker slot able to list sessions for `cwd`. Prefers a live slot
   * bound to the same cwd; falls back to an environment-compatible slot (WSL
   * targets only ever use WSL workers — a host worker's SDK cannot see WSL
   * session dirs). When the target is a WSL path and no WSL worker is alive,
   * forks a WSL workspace worker so the list is not spuriously empty.
   */
  private async ensureListSlotForCwd(cwd: string): Promise<WorkerSlot | null> {
    const target = (cwd || '').trim()
    const targetIsWsl = this.isWslTargetPath(target)
    if (target) {
      const wsKey = workspacePoolKey(target)
      const byWs = this.pool.get(wsKey)
      if (byWs && !byWs.stopping && this.slotMatchesCurrentRuntime(byWs)) return byWs
      for (const slot of this.pool.values()) {
        if (!slot.stopping && slot.cwd === target && this.slotMatchesCurrentRuntime(slot)) return slot
      }
    }
    const foreground = this.foregroundSlot()
    if (foreground && !foreground.stopping && !targetIsWsl) return foreground
    for (const slot of this.pool.values()) {
      if (slot.stopping) continue
      if (targetIsWsl && !this.isWslSlot(slot)) continue
      if (!targetIsWsl && this.isWslSlot(slot)) continue
      return slot
    }
    if (targetIsWsl) return this.forkListWorkerForWsl(target)
    return null
  }

  private isWslTargetPath(cwd: string): boolean {
    // WSL 模式下 worker 一律 fork 进 WSL（forkWorkerForCwd 按 runtime 决定），
    // 宿主路径（含 sandbox 的 C:\...）也会被 windowsPathToWsl 转成 /mnt/c/...，
    // 会话同样写在 WSL 内，因此 WSL 运行时下任意路径都按 WSL 目标处理。
    // 不能再用 cwd.startsWith('/') 判 WSL：Linux/macOS 宿主下所有 POSIX 路径
    // 都会命中，导致 listSessions 误选 slot / 误 fork。宿主下只认显式 WSL UNC 路径。
    return isWslRuntimeActive() || isWslWindowsPath(cwd)
  }

  private isWslSlot(slot: WorkerSlot): boolean {
    return slot.runtime.mode === 'wsl'
  }

  /** Fork a WSL workspace worker (not foreground) purely to serve listSessions. */
  private async forkListWorkerForWsl(cwd: string): Promise<WorkerSlot | null> {
    const key = workspacePoolKey(cwd)
    const maxWorkers = readMaxSessionWorkers()
    if (this.pool.size >= maxWorkers) {
      await evictIdleWorkers(this.pool, {
        foregroundKey: this.foregroundPoolKey,
        maxWorkers: maxWorkers - 1,
        mainWindow: this.mainWindow,
      })
    }
    if (!canAcquireNewWorker(this.pool).ok) return null
    try {
      const { slot, init } = await forkWorkerForCwd(cwd, { poolKey: key, sessionFile: null })
      this.pool.set(key, slot)
      attachWorkerHandlers(slot, slot.worker, {
        mainWindow: this.mainWindow,
        getForegroundPoolKey: () => this.foregroundPoolKey,
        onAppEvent: (p) => this.forwardAppEvent(p),
        onSlotExit: (s, code) => this.handleSlotExit(s, code),
      })
      await init
      return slot
    } catch (e) {
      console.warn('[workerManager] list worker fork failed:', e)
      return null
    }
  }
  /**
   * Read-only runtime snapshot.
   * When sessionFile is set: ONLY query an existing pool slot for that session.
   * Never fall back to another session's foreground worker (would mis-report isStreaming),
   * and never ensure/create a worker just for a status poll.
   */
  async getState(sessionFile?: string, opts?: { includeTools?: boolean }): Promise<WorkerState> {
    const payload = opts?.includeTools ? { includeTools: true } : undefined
    if (sessionFile) {
      const sk = normalizeSessionKey(sessionFile)
      const slot = this.pool.get(sk)
      if (!slot || slot.stopping) {
        return {
          sessionFile: sk || sessionFile,
          isStreaming: false,
          bound: false,
        } as WorkerState
      }
      try {
        const r = await this.requestOnSlot(slot, 'getState', payload)
        const state = ((r.state as WorkerState) || {}) as WorkerState
        // Always stamp the pool identity so renderer cannot mis-attribute streaming.
        return {
          ...state,
          sessionFile: slot.sessionFile || sk,
          isStreaming: !!(state as { isStreaming?: boolean }).isStreaming || slot.agentTurnActive,
          bound: true,
        }
      } catch {
        return {
          sessionFile: slot.sessionFile || sk,
          isStreaming: slot.agentTurnActive,
          bound: true,
        } as WorkerState
      }
    }
    return ((await this.request('getState', payload ?? {})).state as WorkerState) || {}
  }
  async getCommands(): Promise<{ commands: WorkerCommandInfo[]; hasSession: boolean }> {
    const r = await this.request('getCommands')
    return { commands: (r.commands as WorkerCommandInfo[]) || [], hasSession: !!r.hasSession }
  }
  async getSessionContextPreview(sessionFile: string): Promise<WorkerContextPreview> {
    const sk = normalizeSessionKey(sessionFile)
    if (!sk) return null
    const slot = this.pool.get(sk)
    if (!slot || slot.stopping) return null
    const r = await this.requestOnSlot(slot, 'getSessionContextPreview', { sessionFile: sk })
    const preview = (r.preview as WorkerContextPreview) || null
    if (!preview) return null
    return { ...preview, sessionFile: slot.sessionFile || sk }
  }
  async getSkillsList(): Promise<WorkerSkillInfo> {
    const r = await this.request('getSkillsList')
    return (r.catalog as WorkerSkillInfo) || {
      complete: false,
      projectTrusted: false,
      effectiveSkills: [],
      candidates: [],
    }
  }
  async applySkillOverrides(changes: Array<{ key: string; enabled: boolean }>): Promise<number> {
    const r = await this.request('applySkillOverrides', { changes })
    return Number(r.count || 0)
  }
  async writeSkillDescription(key: string, description: string): Promise<string> {
    const r = await this.request('writeSkillDescription', { key, description })
    return String(r.description || '')
  }
  async transferSkill(
    key: string,
    target: 'user' | 'project',
    mode: 'copy' | 'move',
  ): Promise<{ ok: boolean; target?: string; name?: string }> {
    const r = await this.request('transferSkill', { key, target, mode })
    return { ok: r.ok === true, target: r.target as string | undefined, name: r.name as string | undefined }
  }
  async getPromptTemplatesList(): Promise<WorkerPromptTemplate[]> {
    const r = await this.request('getPromptTemplatesList')
    return (r.prompts as WorkerPromptTemplate[]) || []
  }
  async getContextPrompts(): Promise<WorkerResponsePayload> {
    return this.request('getContextPrompts')
  }
  async getExtensionCapabilities(workspaceId: string): Promise<import('./adapter-resource-inventory').RuntimeExtensionCapabilities | null> {
    const foreground = this.foregroundSlot()
    const slot = foreground?.cwd === workspaceId && this.slotMatchesCurrentRuntime(foreground) ? foreground : [...this.pool.values()].find((entry) => !entry.stopping && entry.cwd === workspaceId && this.slotMatchesCurrentRuntime(entry))
    if (!slot || slot.stopping || slot.initResolver) return null
    const response = await this.requestOnSlot(slot, 'getExtensionCapabilities')
    if (response.type === 'error') throw new Error(String(response.error))
    return { extensions: response.extensions as import('./adapter-resource-inventory').RuntimeExtensionCapabilities['extensions'] || [], errors: response.errors as import('./adapter-resource-inventory').RuntimeExtensionCapabilities['errors'] || [] }
  }
  async refreshAdapters(workspaceId: string, catalog: AdapterCatalog): Promise<void> {
    await Promise.all([...this.pool.values()]
      .filter((slot) => !slot.stopping && slot.cwd === workspaceId && this.slotMatchesCurrentRuntime(slot))
      .map((slot) => this.requestOnSlot(slot, 'refreshAdapters', { catalog })))
  }
  async reloadResources(workspaceId?: string): Promise<void> {
    const slots = [...this.pool.values()].filter((slot) => !slot.stopping && this.slotMatchesCurrentRuntime(slot) && (workspaceId === undefined || slot.cwd === workspaceId))
    if (slots.some((slot) => slot.agentTurnActive)) throw new Error('SESSION_BUSY')
    await Promise.all(slots.map(async (slot) => {
      const result = await this.requestOnSlot(slot, 'reloadResources')
      if (result.type === 'error' || result.ok !== true) throw new Error(String(result.error || 'resource reload failed'))
    }))
  }
  async getCommandCompletions(commandName: string, argumentPrefix: string): Promise<WorkerCompletionItem[]> {
    const r = await this.request('getCommandCompletions', { commandName, argumentPrefix })
    return (r.items as WorkerCompletionItem[]) || []
  }
  async getModelSettingsSnapshot(): Promise<WorkerModelRow[]> {
    const r = await this.request('getModelSettingsSnapshot')
    return (r.models as WorkerModelRow[]) || []
  }
  async getClassifierModels(): Promise<{ id: string; name: string; provider: string; available: boolean }[]> {
    const r = await this.request('getClassifierModels')
    return (r.models as { id: string; name: string; provider: string; available: boolean }[]) || []
  }
  async getModels(): Promise<WorkerModelRow[]> {
    const r = await this.request('getModels')
    return (r.models as WorkerModelRow[]) || []
  }
  /** Send one message to every live worker (e.g. settings that each session reads itself). */
  async broadcast(type: string, data?: WorkerRequestPayload): Promise<void> {
    const slots = [...this.pool.values()].filter((slot) => !slot.stopping)
    await Promise.allSettled(slots.map((slot) => this.requestOnSlot(slot, type, data)))
  }
  async reloadModels(): Promise<void> {
    if (!this.isRunning) return
    await this.request('reloadModels')
  }
  async getPiSettings(): Promise<Record<string, unknown>> {
    return ((await this.request('getPiSettings')).settings as Record<string, unknown>) || {}
  }
  async setPiSettings(patch: Record<string, unknown>): Promise<void> {
    await this.request('setPiSettings', { patch })
    // One worker wrote the file; each live worker holds its own dispatcher. Not awaited so a stuck
    // worker cannot stall the save. Workers started later read the saved value during init.
    if (patch.httpConnectTimeoutMs !== undefined) {
      void this.broadcast('applyHttpConnectTimeout', { timeoutMs: patch.httpConnectTimeoutMs })
    }
  }
  async getMessages(
    sessionFile: string,
    offset?: number,
    limit?: number,
    leafId?: string | null,
  ): Promise<WorkerMessagesPage> {
    const payload: Record<string, unknown> = { sessionFile, offset, limit }
    if (leafId !== undefined) payload.leafId = leafId
    const r = await this.request('getMessages', payload)
    const items = (r.items as WorkerMessagesPage['items']) || []
    return {
      items,
      sourceCount: typeof r.sourceCount === 'number' ? r.sourceCount : items.length,
      totalCount:
        typeof r.totalCount === 'number'
          ? r.totalCount
          : Array.isArray(r.items)
            ? r.items.length
            : 0,
      sessionMeta: r.sessionMeta as WorkerMessagesPage['sessionMeta'],
    }
  }
  async loadSession(
    sessionFile: string,
    opts?: { force?: boolean; cwd?: string; leafId?: string | null },
  ): Promise<{
    sessionId: string
    model?: string
    leafId?: string | null
    thinkingLevel?: string
    modelFallbackMessage?: string
  }> {
    // A session header owns its workspace identity. Foreground/config cwd is only a
    // fallback for legacy or incomplete files without a header cwd.
    const sessionCwd = (await readSessionMetaFromFile(sessionFile))?.cwd
    const cwd = this.resolveWorkspaceCwd(sessionCwd || opts?.cwd)
    if (!cwd) throw new Error('Worker not started for session')
    // Leaf for the bind: explicit caller leaf wins, else the host cached rewind tip.
    const leafId = opts?.leafId !== undefined ? opts.leafId : getSessionLeafOverride(sessionFile)
    // SPEC T3 sequence contract: the ensure call performs the single-init cold bind (init
    // opens the file in the first runtime) plus at most ONE loadSession — forceReload
    // without a leaf after an epoch change, or with the caller leaf otherwise.
    const bind = await this.ensureSessionWorker(sessionFile, cwd, leafId !== undefined ? { leafId } : undefined)
    if (bind.epochChanged) {
      // Handoff happened during the bind window: ensure already force-reloaded the canonical
      // disk leaf WITHOUT the (dropped) cached override — nothing left to re-request.
      return {
        sessionId: bind.sessionId,
        model: bind.model,
        leafId: bind.leafId ?? null,
        thinkingLevel: bind.thinkingLevel,
      }
    }
    if (bind.coldBound && leafId === undefined && opts?.force !== true) {
      // Cold single-init bound the file and there is no leaf to apply: zero extra RPC.
      return {
        sessionId: bind.sessionId,
        model: bind.model,
        leafId: bind.leafId ?? null,
        thinkingLevel: bind.thinkingLevel,
      }
    }
    // Existing/reusable slot or a leaf to apply: exactly one loadSession on that slot.
    const payload: Record<string, unknown> = {
      sessionFile,
      force: opts?.force === true,
      // A forced desktop reload must actually re-read the disk, not hit the fast-path.
      ...(opts?.force === true ? { forceReload: true } : {}),
    }
    if (leafId !== undefined) payload.leafId = leafId
    const r = await this.request('loadSession', payload)
    // Strict open refused (another live writer owns the file, or the lease registry is
    // unavailable): surface the typed owner conflict instead of a generic load error.
    if (isWorkerOwnerConflict(r)) throw workerOwnerConflictFromReply(r)
    throwIfWorkerReplyError(r, 'loadSession failed')
    // Handoff tracking: a NEWER owner epoch means another process claimed the session through
    // the T1 handoff — this host's in-memory leaf tip belongs to the previous writer's view,
    // so drop it and force-reload the canonical disk leaf instead of trusting the stale override.
    const ownerEpoch = typeof r.ownerEpoch === 'number' ? r.ownerEpoch : undefined
    if (noteSessionOwnerEpoch(sessionFile, ownerEpoch)) {
      const again = await this.request('loadSession', { sessionFile, force: true, forceReload: true })
      if (isWorkerOwnerConflict(again)) throw workerOwnerConflictFromReply(again)
      throwIfWorkerReplyError(again, 'loadSession failed')
      return {
        sessionId: String(again.sessionId ?? ''),
        model: again.model as string | undefined,
        leafId: (again.leafId as string | null | undefined) ?? null,
        thinkingLevel: again.thinkingLevel as string | undefined,
        modelFallbackMessage: again.modelFallbackMessage as string | undefined,
      }
    }
    const sk = normalizeSessionKey(sessionFile)
    const slot = this.pool.get(sk)
    if (slot) slot.sessionFile = sk
    return {
      sessionId: String(r.sessionId ?? ''),
      model: r.model as string | undefined,
      leafId: (r.leafId as string | null | undefined) ?? null,
      thinkingLevel: r.thinkingLevel as string | undefined,
      modelFallbackMessage: r.modelFallbackMessage as string | undefined,
    }
  }
  async renameSessionFile(sessionFile: string, title: string): Promise<{ ok: boolean; title?: string; error?: string }> {
    const r = await this.request('sessionRenameFile', { sessionFile, title })
    return { ok: !!r.ok, title: r.title as string | undefined, error: r.error as string | undefined }
  }
  async deleteSessionFile(sessionFile: string): Promise<{ ok: boolean; error?: string }> {
    return this.enqueueLifecycle(() => this.deleteSessionFileUnlocked(sessionFile))
  }

  private async deleteSessionFileUnlocked(sessionFile: string): Promise<{ ok: boolean; error?: string }> {
    const sk = normalizeSessionKey(sessionFile)
    const slot = this.pool.get(sk)
    // Offline file: no live AgentSession owns it, so never start one just to unlink.
    if (!slot || slot.stopping) return deleteOfflineSessionFile(sessionFile)
    const r = await this.requestOnSlot(slot, 'sessionDeleteFile', { sessionFile })
    const workerChangedSession = Object.prototype.hasOwnProperty.call(r, 'sessionFile')
    if ((r.ok || workerChangedSession) && this.pool.get(sk) === slot && !slot.stopping) {
      const wasForeground = this.foregroundPoolKey === sk
      const replacement = typeof r.sessionFile === 'string' ? normalizeSessionKey(r.sessionFile) : ''
      let nextKey: string
      if (replacement && replacement !== sk) {
        nextKey = await remapSessionWorkerSlot(this.pool, sk, replacement)
      } else if (r.ok || r.sessionFile === null) {
        // Worker reports no live replacement: keep the process as an unbound workspace slot.
        this.pool.delete(sk)
        slot.sessionFile = null
        slot.poolKey = nextWorkspacePoolKey(this.pool, slot.cwd)
        this.pool.set(slot.poolKey, slot)
        nextKey = slot.poolKey
      } else {
        nextKey = sk // The original session was restored after the failed unlink.
      }
      if (wasForeground) this.foregroundPoolKey = nextKey
    }
    if (r.ok) clearSessionLeafOverride(sessionFile)
    return { ok: !!r.ok, error: r.error ? formatSessionDeleteError(r.error) : undefined }
  }
  async getSessionTree(sessionFile?: string): Promise<{ nodes: WorkerSessionTreeNode[]; leafId: string | null; error?: string }> {
    const r = await this.request('getSessionTree', sessionFile ? { sessionFile } : {})
    return {
      nodes: (r.nodes as WorkerSessionTreeNode[]) || [],
      leafId: (r.leafId as string | null) ?? null,
      error: r.error as string | undefined,
    }
  }
  async navigateTree(
    targetId: string,
    options?: { summarize?: boolean; label?: string; sessionFile?: string },
  ): Promise<{
    cancelled: boolean
    editorText?: string
    leafId?: string | null
    sessionMeta?: { model?: string; thinkingLevel?: string }
    error?: string
  }> {
    const sessionFile = options?.sessionFile
    const r = await this.request('navigateTree', {
      targetId,
      summarize: options?.summarize,
      label: options?.label,
      ...(sessionFile ? { sessionFile } : {}),
    })
    if (r.type === 'error') {
      return {
        cancelled: true,
        error: String((r as { error?: string }).error || 'navigateTree failed'),
      }
    }
    return {
      cancelled: !!r.cancelled,
      editorText: r.editorText as string | undefined,
      leafId: (r.leafId as string | null) ?? null,
      sessionMeta: r.sessionMeta as { model?: string; thinkingLevel?: string } | undefined,
    }
  }
  async compactSession(sessionFile: string, customInstructions?: string): Promise<{ sessionId: string; tokensSaved: number }> {
    const r = await this.request('compact', { sessionFile, customInstructions })
    return { sessionId: String(r.sessionId ?? ''), tokensSaved: Number(r.tokensSaved ?? 0) }
  }

  async runExtensionCommand(text: string): Promise<void> {
    await this.request('runExtensionCommand', { text })
  }

  respondExtensionUI(response: {
    id: string
    value?: string
    confirmed?: boolean
    cancelled?: boolean
    result?: unknown
  }): void {
    const slot = extensionUiDialogSource.get(response.id)
    extensionUiDialogSource.delete(response.id)
    remoteTap.uiResolved(response.id, 'desktop')
    if (!slot) return
    const existing = this.pool.get(slot.poolKey)
    if (!existing || existing.worker !== slot.worker || existing.stopping) return
    slot.worker.postMessage({ type: 'extension-ui-response', response })
  }

  cancelExtensionUI(id: string | undefined, reason: string): void {
    if (!id) return
    const slot = extensionUiDialogSource.get(id)
    extensionUiDialogSource.delete(id)
    remoteTap.uiResolved(id, 'desktop')
    if (!slot) return
    const existing = this.pool.get(slot.poolKey)
    if (!existing || existing.worker !== slot.worker || existing.stopping) return
    slot.worker.postMessage({ type: 'extension-ui-cancel', cancel: { id, reason } })
  }

  get isRunning(): boolean {
    return this.foregroundSlot() != null
  }

  get hasActiveTurns(): boolean {
    for (const slot of this.pool.values()) {
      if (slot.agentTurnActive) return true
    }
    return false
  }

  async awaitReady(): Promise<void> {
    const slot = this.foregroundSlot()
    if (slot?.initPromise) await slot.initPromise.catch(() => {})
  }

  /** True when a live worker is already bound to this session (e.g. one just created in the background). */
  hasLiveSessionWorker(sessionFile: string): boolean {
    const slot = this.pool.get(normalizeSessionKey(sessionFile))
    return !!slot && !slot.stopping
  }

  get cwd(): string | null {
    return this.foregroundSlot()?.cwd ?? null
  }

  get lastSdkFallback(): boolean {
    return this.foregroundSlot()?.sdkFallback ?? false
  }

  get foregroundSessionFile(): string | null {
    return this.foregroundSlot()?.sessionFile ?? null
  }
}

function formatSessionDeleteError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (code === 'SESSION_BUSY' || message === 'SESSION_BUSY') {
    return 'Phiên đang chạy. Dừng lượt trước khi xoá phiên.'
  }
  if (code === 'SESSION_DELETE_IN_PROGRESS' || message === 'SESSION_DELETE_IN_PROGRESS') {
    return 'Đang xoá phiên này. Chờ một chút rồi thử lại.'
  }
  if (code === 'EBUSY' || code === 'EPERM' || /^(?:EBUSY|EPERM|EACCES):/i.test(message)) {
    return 'Không xoá được vì file phiên đang được LiX/Pi hoặc Windows sử dụng. Đóng phiên trong cửa sổ khác rồi thử lại.'
  }
  return message || 'Không thể xoá phiên.'
}

async function deleteOfflineSessionFile(sessionFile: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await unlink(sessionFilePathForFs(sessionFile))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, error: formatSessionDeleteError(error) }
    }
  }
  clearSessionLeafOverride(sessionFile)
  return { ok: true }
}

export const workerManager = new WorkerManager()
