import i18n from '@renderer/lib/i18n'
import { ipcClient } from '@renderer/lib/ipc-client'
import { useUIStore } from '@renderer/stores/ui-store'
import type { SessionItem } from '@renderer/stores/ui-store-types'
import { titleFromFirstMessage } from '@renderer/lib/ephemeral-sandbox'
import { enterBlankSession } from '@renderer/lib/blank-session-transition'
import { workspacePathsEqual } from '@shared/workspace-path'
import { sessionKeyOf, viewSessionKeyOf } from '@renderer/stores/session-state'
import { getSessionNavigationToken, isSessionNavigationCurrent } from '@renderer/lib/session-navigation'
import { sessionFilesEqual } from '@renderer/lib/session-file-key'
import { reportVisibleSession } from '@renderer/lib/visible-session-report'

/** 侧栏「新会话」：仅占位，不碰 Worker */
export function enterNewSessionPlaceholder(): void {
  enterBlankSession('pending-project')
}

/**
 * A draft create ended with an ambiguous outcome: the host may already have
 * created the session. The draft stays locked (no second create, no send into
 * a guessed session) until the user leaves it — leaving bumps the navigation
 * generation, which is part of the record key. Mirrors the web/Android draft
 * lanes' unknown-outcome lock.
 */
export class DraftCreateUnknownError extends Error {
  readonly code = 'draft_create_unknown'
  constructor(cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : cause ? String(cause) : ''
    super(
      'Draft session creation outcome is unknown — the session may already exist, so sending is blocked instead of risking a second session.' +
        (detail ? ` (${detail})` : ''),
    )
    this.name = 'DraftCreateUnknownError'
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
  }
}

/**
 * Definite pre-create failures never reached the host handler (registry schema
 * validation), so a retry may safely create again. Desktop IPC drops custom
 * error properties across the boundary, so every other rejection from a create
 * invoke is treated as ambiguous. A host-side coded 'definite' envelope here
 * would widen this seam without touching callers.
 *
 * Electron wraps handler errors as `Error invoking remote method '<channel>':
 * Error: <original>`, so the schema marker is matched anywhere in the message
 * (still the only marker that proves the handler never ran).
 */
export function isDefinitePreCreateRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.includes('Invalid IPC input')
}

type CreatedDraftSession = { sessionId: string; sessionFile: string }
type DraftCreateRecord = {
  state: 'pending' | 'resolved' | 'unknown'
  promise: Promise<CreatedDraftSession> | null
  created: CreatedDraftSession | null
}

// One create record per draft generation (view key + navigation token): concurrent
// first sends share the in-flight create, a resolved record is reused on retry
// (e.g. after a model-selection failure), and an unknown record locks the draft.
const draftCreateRecords = new Map<string, DraftCreateRecord>()

// Bound resolved records across view-keys: each workspace's draft generation
// leaves one resolved record, and the same-prefix sweep only cleans a single
// view-key. Pending/unknown records are never evicted here (they still guard
// an in-flight or ambiguous create). Pruned on new record creation (and on
// resolve); reuse refreshes a record's LRU position.
const MAX_RESOLVED_DRAFT_CREATE_RECORDS = 32

function pruneResolvedDraftCreateRecords(): void {
  let resolvedCount = 0
  for (const record of draftCreateRecords.values()) {
    if (record.state === 'resolved') resolvedCount += 1
  }
  let excess = resolvedCount - MAX_RESOLVED_DRAFT_CREATE_RECORDS
  if (excess <= 0) return
  for (const [key, record] of draftCreateRecords) {
    if (excess <= 0) break
    if (record.state !== 'resolved') continue
    draftCreateRecords.delete(key)
    excess -= 1
  }
}

function touchDraftCreateRecord(key: string, record: DraftCreateRecord): void {
  if (draftCreateRecords.get(key) !== record) return
  draftCreateRecords.delete(key)
  draftCreateRecords.set(key, record)
}

// --- Pending model/thinking apply -------------------------------------------
// Materialize promotes the draft to a real session BEFORE applying the user's
// picked model/thinking. If that apply fails, the next composer send sees a
// real session (no pending placeholder) and would skip materialize entirely,
// silently sending with the default model. The un-applied selection is kept
// here, keyed by the created session file (stable across the promotion), so
// the next UI send can re-run the apply before its prompt. Concurrent
// applies for the same session share one in-flight promise; a failed apply
// stays pending for the next retry, a successful one is dropped.
type PendingDraftApply = {
  sessionId: string
  sessionFile: string
  model: string | null
  thinkingLevel: string | null
}
type PendingDraftApplyRecord = {
  apply: PendingDraftApply
  promise: Promise<void> | null
}
const pendingDraftApplies = new Map<string, PendingDraftApplyRecord>()

async function applyDraftModelSelection(
  sessionFile: string,
  apply: { model: string | null; thinkingLevel: string | null },
): Promise<void> {
  // Sequential on purpose: the thinking level is clamped against the model's
  // supported levels, so it must follow a confirmed model switch (and is
  // skipped when the switch is rejected).
  if (apply.model && apply.model.includes('/')) {
    const [provider, ...modelIdParts] = apply.model.split('/')
    const modelId = modelIdParts.join('/')
    const modelResult = await ipcClient.invoke('model.set', {
      sessionId: '',
      sessionFile,
      provider,
      modelId,
    })
    const requestedModel = `${provider}/${modelId}`
    if (modelResult.modelId !== requestedModel) {
      throw new Error(`Model selection was not confirmed: ${modelResult.modelId || 'unknown'}`)
    }
  }
  if (apply.thinkingLevel) {
    await ipcClient.invoke('thinkingLevel.set', {
      sessionId: '',
      sessionFile,
      level: apply.thinkingLevel,
    })
  }
}

function runPendingDraftApply(key: string, record: PendingDraftApplyRecord): Promise<void> {
  if (record.promise) return record.promise
  const promise = (async () => {
    await applyDraftModelSelection(record.apply.sessionFile, record.apply)
    if (pendingDraftApplies.get(key) === record) pendingDraftApplies.delete(key)
  })()
  record.promise = promise
  // A failed apply clears only the in-flight slot, so the next send retries it.
  promise.catch(() => {
    if (record.promise === promise) record.promise = null
  })
  return promise
}

/**
 * Re-run a draft's not-yet-applied model/thinking selection for a session that
 * materialize already promoted. Returns false when nothing is pending.
 * Throws when the apply fails again (the pending state is kept for retry).
 */
export async function applyPendingDraftModel(sessionFile: string | null | undefined): Promise<boolean> {
  if (!sessionFile) return false
  const key = sessionKeyOf(sessionFile)
  if (!key) return false
  const record = pendingDraftApplies.get(key)
  if (!record) return false
  await runPendingDraftApply(key, record)
  return true
}

function registerPendingDraftApply(
  created: CreatedDraftSession,
  runState: { model?: string; thinkingLevel?: string },
): PendingDraftApplyRecord | null {
  const model = runState.model ?? null
  const thinkingLevel = runState.thinkingLevel ?? null
  if (!thinkingLevel && !(model && model.includes('/'))) return null
  const key = sessionKeyOf(created.sessionFile)
  if (!key) return null
  const existing = pendingDraftApplies.get(key)
  if (existing) {
    // A settled (failed) pending apply re-registered by a fresh materialize
    // takes the newest draft snapshot; an in-flight apply is shared as-is.
    if (!existing.promise) {
      existing.apply = { sessionId: created.sessionId, sessionFile: created.sessionFile, model, thinkingLevel }
    }
    return existing
  }
  const record: PendingDraftApplyRecord = {
    apply: { sessionId: created.sessionId, sessionFile: created.sessionFile, model, thinkingLevel },
    promise: null,
  }
  pendingDraftApplies.set(key, record)
  return record
}

function draftCreateKey(origin: { state: { historySessionFile: string | null; ephemeralSandboxDraft: boolean; pendingNewSessionPlaceholder: boolean; currentWorkspace: string | null; currentSessionId: string | null }; navigationToken: number }): string {
  return `${viewSessionKeyOf(origin.state)}#${origin.navigationToken}`
}

async function createDraftSessionOnce(key: string, workspaceId: string): Promise<CreatedDraftSession> {
  let record = draftCreateRecords.get(key)
  if (record?.state === 'resolved') {
    touchDraftCreateRecord(key, record)
    return record.created!
  }
  if (record?.state === 'unknown') throw new DraftCreateUnknownError()
  if (!record) {
    const prefix = key.slice(0, key.lastIndexOf('#') + 1)
    for (const stale of draftCreateRecords.keys()) {
      if (stale.startsWith(prefix) && stale !== key) draftCreateRecords.delete(stale)
    }
    pruneResolvedDraftCreateRecords()
    record = {
      state: 'pending',
      created: null,
      promise: (async () => {
        const res = await ipcClient.invoke('session.new', { workspaceId })
        const sessionId = res?.session?.sessionId
        if (!sessionId) throw new Error('session.new returned no sessionId')
        const sessionFile = res?.session?.sessionFile as string | undefined
        if (!sessionFile) throw new Error('session.new returned no sessionFile')
        return { sessionId, sessionFile }
      })(),
    }
    draftCreateRecords.set(key, record)
  }
  try {
    const created = await record.promise!
    record.state = 'resolved'
    record.created = created
    record.promise = null
    touchDraftCreateRecord(key, record)
    pruneResolvedDraftCreateRecords()
    return created
  } catch (e) {
    record.promise = null
    if (isDefinitePreCreateRejection(e)) {
      if (draftCreateRecords.get(key) === record) draftCreateRecords.delete(key)
      throw e
    }
    record.state = 'unknown'
    throw new DraftCreateUnknownError(e)
  }
}

type MaterializeOrigin = {
  state: {
    historySessionFile: string | null
    ephemeralSandboxDraft: boolean
    pendingNewSessionPlaceholder: boolean
    currentWorkspace: string | null
    currentSessionId: string | null
    runState: { model?: string; thinkingLevel?: string }
    promoteViewSession: (target: { sessionId: string; sessionFile: string }) => void
    clearFileChanges: () => void
  }
  navigationToken: number
  /**
   * Explicit create-record key overriding the origin-derived one. Only for
   * callers whose origin does NOT transition mid-chain (the key then equals
   * the derived one and concurrent callers share one record). A caller that
   * transitions itself (ephemeral sandbox -> workspace switch) must NOT pass
   * its pre-transition key: a sequential retry derives its key from the
   * post-transition origin, and a mismatched first-attempt key would miss
   * the unknown-outcome lock and mint a second session.
   */
  draftCreateKey?: string
}

/** 首条消息：创建真实 session，立即回调 sessionFile，配置完成后返回发送目标。 */
export async function materializePendingNewSession(
  workspaceId: string,
  firstMessage: string,
  onSessionCreated?: (sessionFile: string) => void,
  origin: MaterializeOrigin = { state: useUIStore.getState(), navigationToken: getSessionNavigationToken() },
): Promise<string> {
  if (!workspaceId) throw new Error('A workspace is required to create a session')
  const store = origin.state

  const title = titleFromFirstMessage(firstMessage, 48) || i18n.t('common:sidebar.newSessionDraft')

  const created = await createDraftSessionOnce(origin.draftCreateKey ?? draftCreateKey(origin), workspaceId)
  const { sessionId, sessionFile } = created
  // Register the not-yet-applied model/thinking selection BEFORE promoting or
  // applying, keyed by the created session file: if the apply below fails,
  // the next composer send (which sees a promoted session, not a draft)
  // re-runs it via applyPendingDraftModel instead of skipping to prompt.send.
  // `store` is the snapshot taken when the user sent, while the view was the
  // draft: these are the draft's own choices, not whatever is visible now.
  const pendingApply = registerPendingDraftApply(created, store.runState ?? {})

  const current = useUIStore.getState()
  const ownsView = isSessionNavigationCurrent(origin.navigationToken) &&
    current.currentWorkspace === store.currentWorkspace &&
    current.currentSessionId === store.currentSessionId &&
    current.historySessionFile === store.historySessionFile
  if (ownsView) {
    // The draft the first turn was typed in becomes this session (optimistic turn included);
    // a view that moved on keeps its own state.
    store.promoteViewSession({ sessionId, sessionFile })
    store.clearFileChanges()
    // The draft was reported as "no session on screen"; completion alerts and inbox read state
    // must see this conversation as the visible one.
    reportVisibleSession(sessionFile)
  }
  insertSessionRowOptimistically(workspaceId, { sessionId, sessionFile, title })
  // The caller still needs the file when creation finishes in the background.
  onSessionCreated?.(sessionFile)
  if (ownsView) {
    await ipcClient.invoke('session.setPendingBind', { sessionFile: null }).catch(() => {})
  }

  // Apply the user's pre-selected model/thinking level to the new session.
  // Concurrent materialize calls for the same created session share this apply.
  if (sessionFile) {
    if (pendingApply) {
      await runPendingDraftApply(sessionKeyOf(sessionFile), pendingApply)
    } else {
      await applyDraftModelSelection(sessionFile, {
        model: store.runState?.model ?? null,
        thinkingLevel: store.runState?.thinkingLevel ?? null,
      })
    }
  }

  if (isSessionNavigationCurrent(origin.navigationToken) &&
      sessionFilesEqual(useUIStore.getState().historySessionFile, sessionFile)) {
    const { refreshComposerRunDisplay } = await import('@renderer/lib/composer-run-display')
    void refreshComposerRunDisplay()
  }

  // The sidebar list only needs to show the new row; never hold the first prompt for it.
  void refreshNewSessionInList(workspaceId, { sessionId, sessionFile, title })
  return sessionFile
}

function insertSessionRowOptimistically(
  workspaceId: string,
  created: { sessionId: string; sessionFile?: string; title: string },
): void {
  const store = useUIStore.getState()
  if (store.sessionsWorkspace && !workspacePathsEqual(store.sessionsWorkspace, workspaceId)) return
  const current = store.sessions ?? []
  if (current.some((s) => s.sessionId === created.sessionId)) return
  const row = {
    sessionId: created.sessionId,
    sessionFile: created.sessionFile,
    title: created.title,
    updatedAt: Date.now(),
    messageCount: 0,
    modelId: '',
  }
  store.setSessions([row as SessionItem, ...current], workspaceId)
}

async function refreshNewSessionInList(
  workspaceId: string,
  created: { sessionId: string; sessionFile?: string; title: string },
): Promise<void> {
  const store = useUIStore.getState()
  const { sessionId, sessionFile, title } = created
  const listRes = await ipcClient.invoke('session.list', { workspaceId }).catch(() => null)
  let sessions = (listRes?.sessions || []) as Array<{
    sessionId: string
    sessionFile?: string
    title?: string
    updatedAt?: number
  }>
  const row = {
    sessionId,
    sessionFile,
    title,
    updatedAt: Date.now(),
    messageCount: 0,
    modelId: '',
  }
  const inList = sessions.some((s) => s.sessionId === sessionId)
  if (!inList) {
    sessions = [row as SessionItem, ...sessions]
  } else {
    sessions = sessions.map((s) =>
      s.sessionId === sessionId ? { ...s, sessionFile: sessionFile ?? s.sessionFile, title } : s,
    )
  }
  store.setSessions(sessions as SessionItem[], workspaceId)
}
