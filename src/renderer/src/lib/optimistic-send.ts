import { useUIStore } from '@renderer/stores/ui-store'
import { clearAbortQueueIgnore, clearAbortUiHold } from '@renderer/lib/abort-ui-hold'
import { patchSessionState } from '@renderer/stores/session-scope'
import { sessionKeyOf } from '@renderer/stores/session-state'
import { sessionFilesEqual } from '@renderer/lib/session-file-key'
import { requestTimelineBottomAnchor } from '@renderer/features/timeline/timeline-bottom-anchor'
import type { TimelineItem } from '@renderer/stores/ui-store-types'

let optSeq = 0

export type OptimisticSendOpts = {
  /** 仅冷启动/首条绑定 Worker 时为 true，同会话后续消息应 false（显示「等待回复」） */
  bootstrap?: boolean
  /** 文件附件元数据（旧字段，兼容） */
  attachments?: { path: string; name: string; kind: string }[]
  /** 文中分段（文本+附件位置），时间线按此渲染 */
  segments?: TimelineItem['segments']
}

export type OptimisticSendToken = {
  sessionFile: string | null
  assistantId: string
  /** Exact `opt-user-*` id created alongside `assistantId` (same sequence). Lets
   *  TUI reconciliation remove the optimistic user echo by identity even when the
   *  assistant row was remapped/replaced and adjacency no longer identifies it (F5). */
  userId?: string
}

function markOptimisticSessionRunning(sessionFile: string): void {
  clearAbortUiHold(sessionFile)
  clearAbortQueueIgnore(sessionFile)
  useUIStore.getState().setSessionRuntimeRunning(sessionFile, true)
}

export function bindOptimisticOutgoingToSession(
  token: OptimisticSendToken | null,
  sessionFile: string | null,
): void {
  if (!token || !sessionFile) return
  token.sessionFile = sessionFile
  markOptimisticSessionRunning(sessionFile)
}

/** 发送后立即在 Timeline 展示用户消息 + 助手等待占位 */
export function appendOptimisticOutgoingMessage(
  text: string,
  opts?: OptimisticSendOpts,
): OptimisticSendToken | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const store = useUIStore.getState()
  const ts = Date.now()
  const userId = `opt-user-${++optSeq}`
  const assistantId = `opt-asst-${optSeq}`

  store.appendTimeline({
    id: userId,
    type: 'user-message',
    text: trimmed,
    attachments: opts?.attachments,
    segments: opts?.segments,
    timestamp: ts,
  })
  store.appendTimeline({
    id: assistantId,
    type: 'assistant-message',
    text: '',
    thinkingText: '',
    timestamp: ts + 1,
  })
  useUIStore.setState({
    optimisticPendingUserText: trimmed,
    // Always show optimistic thinking wait chrome until first token / tool / idle.
    agentTurnBootstrapping: true,
    // First-message flows switch this to 'starting' while they create the session.
    pendingTurnStage: 'sending',
    streamingAssistantId: assistantId,
  })
  // Mark this session running immediately so switch-away/back keeps chrome/sidebar alive
  // before the first worker `run` event arrives.
  // The rows above already live in this session's own state.
  if (store.historySessionFile) markOptimisticSessionRunning(store.historySessionFile)
  requestTimelineBottomAnchor('message-sent')
  if (store.runState.status !== 'running') {
    store.setRunState({ status: 'running', startTime: ts })
  }
  return { sessionFile: store.historySessionFile, assistantId, userId }
}

function removeOptimisticTurn(items: TimelineItem[], assistantId: string, userId?: string): TimelineItem[] {
  const assistantIndex = items.findIndex((item) => item.id === assistantId)
  // Exact token user id wins over adjacency: the assistant row may be gone/remapped
  // while its paired opt-user echo survives as an orphan.
  const exactUserIndex = userId ? items.findIndex((item) => item.id === userId) : -1
  if (assistantIndex < 0) {
    return exactUserIndex >= 0 ? items.filter((_, index) => index !== exactUserIndex) : items
  }
  const adjacentUserIndex =
    assistantIndex > 0 && items[assistantIndex - 1]?.id.startsWith('opt-user-')
      ? assistantIndex - 1
      : -1
  const userIndex = exactUserIndex >= 0 ? exactUserIndex : adjacentUserIndex
  return items.filter(
    (_, index) => index !== assistantIndex && (userIndex < 0 || index !== userIndex),
  )
}

/** Drop the failed send from the session it was made in, even after the view left it. */
function clearOptimisticSessionState(token: OptimisticSendToken): void {
  if (!token.sessionFile) return
  const key = sessionKeyOf(token.sessionFile)
  const entry = key ? useUIStore.getState().sessionStates[key] : undefined
  if (!entry) return
  patchSessionState(key, {
    timelineItems: removeOptimisticTurn(entry.timelineItems, token.assistantId, token.userId),
    streamingAssistantId: entry.streamingAssistantId === token.assistantId ? null : entry.streamingAssistantId,
    runState: { ...entry.runState, status: 'idle' },
    optimisticPendingUserText: null,
    agentTurnBootstrapping: false,
  })
}

/**
 * Remove ONE request's optimistic turn (exact assistant/user ids) from its own session —
 * used when the user acknowledges an unknown TUI outcome, where the placeholder must not
 * outlive the tracking that justified suppressing external reloads. Unlike
 * `clearOptimisticOutgoing` (failed-send rollback), turn markers (streaming id, pending
 * text, bootstrapping, run state, session runtime) are cleared ONLY when they still
 * belong to this turn — a newer optimistic turn or a local worker turn owning the
 * session keeps its markers, its running state, and its items. Returns true when the
 * markers belonged to this turn and were cleared.
 */
export function removeOptimisticTurnForRequest(
  sessionFile: string,
  assistantId: string,
  userId: string | null | undefined,
  opts?: { pendingText?: string | null },
): boolean {
  const store = useUIStore.getState()
  const sameView = sessionFilesEqual(store.historySessionFile, sessionFile)
  const key = sessionKeyOf(sessionFile)
  const entry = key ? store.sessionStates[key] : undefined
  const snap = store.workerLiveSnapshot
  const workerRunning = !!(
    snap.sessionFile && snap.status === 'running' && sessionFilesEqual(snap.sessionFile, sessionFile)
  )
  const activeStreamingId = sameView ? store.streamingAssistantId : entry?.streamingAssistantId ?? null
  const activePendingText = sameView ? store.optimisticPendingUserText : entry?.optimisticPendingUserText ?? null
  const ownsMarkers =
    activeStreamingId === assistantId ||
    (activeStreamingId == null && opts?.pendingText != null && activePendingText === opts.pendingText)
  const clearMarkers = ownsMarkers && !workerRunning

  if (entry) {
    patchSessionState(key, {
      timelineItems: removeOptimisticTurn(entry.timelineItems, assistantId, userId ?? undefined),
      ...(clearMarkers
        ? {
            streamingAssistantId: null,
            optimisticPendingUserText: null,
            agentTurnBootstrapping: false,
            pendingTurnStage: null,
            runState: { ...entry.runState, status: 'idle' as const, activeTool: undefined, activeToolStatus: undefined },
          }
        : {}),
    })
  }
  if (sameView) {
    useUIStore.setState((state) => ({
      timelineItems: removeOptimisticTurn(state.timelineItems, assistantId, userId ?? undefined),
      ...(clearMarkers
        ? {
            streamingAssistantId: null,
            optimisticPendingUserText: null,
            agentTurnBootstrapping: false,
            pendingTurnStage: null,
          }
        : {}),
    }))
  }
  if (clearMarkers) useUIStore.getState().setSessionRuntimeRunning(sessionFile, false)
  return clearMarkers
}

export function clearOptimisticOutgoing(token: OptimisticSendToken | null): boolean {
  if (!token) return false
  const store = useUIStore.getState()
  const ownsAssistant = store.streamingAssistantId === token.assistantId
  const sameView = token.sessionFile
    ? sessionFilesEqual(store.historySessionFile, token.sessionFile)
    : ownsAssistant
  const ownsVisibleTurn = sameView && ownsAssistant
  const targetFile = token.sessionFile ?? (ownsVisibleTurn ? store.historySessionFile : null)

  if (targetFile && (!sameView || ownsVisibleTurn)) {
    store.setSessionRuntimeRunning(targetFile, false)
  }
  clearOptimisticSessionState(token)
  if (!ownsVisibleTurn) return false

  useUIStore.setState((state) => ({
    timelineItems: removeOptimisticTurn(state.timelineItems, token.assistantId, token.userId),
    optimisticPendingUserText: null,
    agentTurnBootstrapping: false,
    streamingAssistantId: null,
  }))
  return true
}
