import { ipcClient } from '@renderer/lib/ipc-client'
import type { TimelineItem } from '@renderer/stores/ui-store-types'
import { useUIStore } from '@renderer/stores/ui-store'
import {
  isTimelineCatchUpComplete,
  planTimelineTailFetch,
  TIMELINE_FETCH_PAGE_SIZE,
  type TimelineSyncCursor,
} from '@shared/session-timeline-sync-plan'
import { projectTimelineItems } from '@shared/timeline-projection'
import { sanitizeHistoryTimeline } from '@renderer/lib/timeline-dedupe'
import { spliceFreshDiskTail } from '@renderer/lib/merge-live-history-timeline'
import { normalizeSessionFileKey, sessionFilesEqual } from '@renderer/lib/session-file-key'
import { getSessionNavigationToken, isSessionNavigationCurrent } from '@renderer/lib/session-navigation'
import { isTimelineNearBottom } from '@renderer/features/timeline/timeline-follow-scroll'
import { getTimelineScrollEl } from '@renderer/features/timeline/timeline-scroll-bridge'
import { requestTimelineBottomAnchor } from '@renderer/features/timeline/timeline-bottom-anchor'
import {
  clearOptimisticTuiSend,
  findTuiPersistedPrompt,
  liveTuiOptimisticSendFor,
} from '@renderer/lib/tui-optimistic-send'

export type HistoryPage = {
  items: TimelineItem[]
  sourceCount: number
  totalCount: number
  error?: string
}

export async function fetchTimelineHistoryPage(
  sessionFile: string,
  offset: number,
  limit: number = TIMELINE_FETCH_PAGE_SIZE,
): Promise<HistoryPage> {
  return fetchPage(sessionFile, offset, limit)
}

async function fetchPage(sessionFile: string, offset: number, limit: number): Promise<HistoryPage> {
  const workspaceId = useUIStore.getState().currentWorkspace || undefined
  const res = await ipcClient.invoke('session.getMessages', { sessionFile, workspaceId, offset, limit })
  const err = (res as { error?: string })?.error
  if (err) return { items: [], sourceCount: 0, totalCount: 0, error: err }
  const sourceItems = (res?.items || []) as TimelineItem[]
  const sourceCount =
    typeof (res as { sourceCount?: number })?.sourceCount === 'number'
      ? (res as { sourceCount: number }).sourceCount
      : sourceItems.length
  const items = sanitizeHistoryTimeline(sourceItems)
  const totalCount = typeof res?.totalCount === 'number' ? res.totalCount : sourceCount
  return {
    items: projectTimelineItems(items) as TimelineItem[],
    sourceCount,
    totalCount,
  }
}

export function lastSessionEntryId(items: TimelineItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const id = items[i].sessionEntryId
    if (id) return id
  }
  return null
}

export async function syncAuthoritativeTail(sessionFile: string, limit = TIMELINE_FETCH_PAGE_SIZE): Promise<{
  tail: TimelineItem[]
  cursor: TimelineSyncCursor
}> {
  const plan = planTimelineTailFetch(limit)
  const page = await fetchPage(sessionFile, 0, plan.limit)
  const tail = page.items
  const cursor: TimelineSyncCursor = {
    totalCount: page.totalCount,
    loadedOffsetFromEnd: Math.min(page.totalCount, page.sourceCount),
    loadedThroughEntryId: lastSessionEntryId(tail),
  }
  return { tail, cursor }
}

/** Prepend older JSONL pages until loadedOffsetFromEnd reaches totalCount. */
export async function catchUpAuthoritativeAfter(
  sessionFile: string,
  cursor: TimelineSyncCursor,
  limit = TIMELINE_FETCH_PAGE_SIZE,
  initialTail?: TimelineItem[],
): Promise<{ tail: TimelineItem[]; cursor: TimelineSyncCursor; error?: string }> {
  let totalCount = cursor.totalCount
  let loadedOffset = cursor.loadedOffsetFromEnd
  let tail: TimelineItem[] = initialTail ? [...initialTail] : []
  let error: string | undefined

  if (!initialTail) {
    const boot = await fetchPage(sessionFile, 0, Math.max(limit, loadedOffset || limit))
    if (boot.error) return { tail: [], cursor, error: boot.error }
    totalCount = boot.totalCount
    tail = boot.items
    loadedOffset = boot.sourceCount
  }

  for (let guard = 0; guard < 32; guard++) {
    if (isTimelineCatchUpComplete({ totalCount, loadedOffsetFromEnd: loadedOffset, error })) break
    const page = await fetchPage(sessionFile, loadedOffset, limit)
    if (page.error) {
      error = page.error
      break
    }
    totalCount = Math.max(totalCount, page.totalCount)
    if (page.sourceCount === 0) break
    tail = [...page.items, ...tail]
    loadedOffset += page.sourceCount
  }

  return {
    tail,
    cursor: {
      totalCount,
      loadedOffsetFromEnd: Math.min(totalCount, loadedOffset),
      loadedThroughEntryId: lastSessionEntryId(tail) ?? cursor.loadedThroughEntryId,
    },
    error,
  }
}

/** Tail page + older pages for open-session (totalCount > limit). */
export async function loadAuthoritativeForOpen(
  sessionFile: string,
  pageSize = TIMELINE_FETCH_PAGE_SIZE,
): Promise<{ items: TimelineItem[]; totalCount: number; cursor: TimelineSyncCursor; error?: string }> {
  const initial = await syncAuthoritativeTail(sessionFile, pageSize)
  if (isTimelineCatchUpComplete(initial.cursor)) {
    return { items: initial.tail, totalCount: initial.cursor.totalCount, cursor: initial.cursor }
  }
  const caught = await catchUpAuthoritativeAfter(
    sessionFile,
    initial.cursor,
    pageSize,
    initial.tail,
  )
  return {
    items: caught.tail,
    totalCount: caught.cursor.totalCount,
    cursor: caught.cursor,
    error: caught.error,
  }
}

// ── External session slim reload ─────────────────────────────────────────────

export type ExternalSlimReloadResult = {
  applied: boolean
  followed: boolean
  reason?: 'not-visible' | 'local-turn-active' | 'error'
  error?: string
}

/**
 * Local slot turns own the timeline tail; only an exact live TUI optimistic request may bypass it.
 */
function externalReloadSuppressed(store: {
  historySessionFile: string | null
  streamingAssistantId: string | null
  optimisticPendingUserText: string | null
  agentTurnBootstrapping: boolean
  sessionRuntimeRunning: Record<string, boolean>
  workerLiveSnapshot: { sessionFile: string | null; status: string }
}): boolean {
  const file = store.historySessionFile
  if (!file) return true
  // A local slot always wins, even if this session also has an old/live TUI notice.
  const snap = store.workerLiveSnapshot
  if (snap.sessionFile && snap.status === 'running' && sessionFilesEqual(snap.sessionFile, file)) return true

  const hasOptimisticLocalActivity =
    store.streamingAssistantId != null || store.optimisticPendingUserText != null || store.agentTurnBootstrapping
  // Only the exact optimistic assistant row tied to a live TUI request can be bypassed. A
  // notice for another request/session must not make a local optimistic send reloadable.
  return hasOptimisticLocalActivity && !liveTuiOptimisticSendFor(
    file,
    store.streamingAssistantId,
    store.optimisticPendingUserText,
  )
}

/**
 * External session update (file written outside the app): merge ONLY the fresh disk tail into
 * the loaded timeline by entry anchor. Pages already loaded stay; the scroll anchor holds
 * (near bottom → follow through the real anchor controller; mid-timeline → untouched); and
 * runState / sidebar / session tree / composer are never touched. Deliberately NOT
 * `reloadCurrentSessionData()` — that forces bottom, drops pages and resets runState.
 */
export async function slimReloadExternalUpdate(sessionFile: string): Promise<ExternalSlimReloadResult> {
  // Generation token: an overlapping reload (fetch #1 still in flight when #2 fires) must not
  // let the stale fetch win via last-finisher-wins ordering.
  const gen = ++externalReloadGeneration
  const store = useUIStore.getState()
  if (!store.historySessionFile || !sessionFilesEqual(store.historySessionFile, sessionFile)) {
    return { applied: false, followed: false, reason: 'not-visible' }
  }
  if (externalReloadSuppressed(store)) {
    return { applied: false, followed: false, reason: 'local-turn-active' }
  }
  const navToken = getSessionNavigationToken()
  try {
    const { tail, cursor } = await syncAuthoritativeTail(sessionFile)
    const now = useUIStore.getState()
    if (gen !== externalReloadGeneration) return { applied: false, followed: false }
    if (!isSessionNavigationCurrent(navToken) || !sessionFilesEqual(now.historySessionFile, sessionFile)) {
      return { applied: false, followed: false, reason: 'not-visible' }
    }
    // The user may start a real desktop worker while the disk read is in flight. Recheck before
    // applying so an external TUI snapshot cannot overwrite that worker's live timeline.
    if (externalReloadSuppressed(now)) return { applied: false, followed: false, reason: 'local-turn-active' }
    if (!tail.length) return { applied: false, followed: false }

    const scrollEl = getTimelineScrollEl()
    const nearBottom = scrollEl ? isTimelineNearBottom(scrollEl) : true
    const merged = spliceFreshDiskTail(now.timelineItems, tail)
    const tuiOptimisticSend = liveTuiOptimisticSendFor(
      sessionFile,
      now.streamingAssistantId,
      now.optimisticPendingUserText,
    )
    // Only this request's matched persisted prompt may clear/replace the placeholder. A
    // reply row alone is never attributed to this request (it may belong to another turn).
    const promptMatch = tuiOptimisticSend ? findTuiPersistedPrompt(merged.items, tuiOptimisticSend) : null
    let timelineItems = merged.items
    if (tuiOptimisticSend) {
      const assistantIndex = now.timelineItems.findIndex((item) => item.id === tuiOptimisticSend.assistantId)
      // Exact token user id first (F5): when hydrate remapped/replaced the assistant
      // row, adjacency to `assistantId` finds nothing and the orphan opt-user would
      // survive next to the persisted prompt as an exact duplicate.
      const exactOptimisticUser = tuiOptimisticSend.optUserId?.startsWith('opt-user-')
        ? now.timelineItems.find(
            (item) => item.id === tuiOptimisticSend.optUserId && item.type === 'user-message',
          )
        : undefined
      const optimisticUser =
        exactOptimisticUser ??
        (assistantIndex > 0 && now.timelineItems[assistantIndex - 1]?.type === 'user-message' &&
        now.timelineItems[assistantIndex - 1]?.id.startsWith('opt-user-')
          ? now.timelineItems[assistantIndex - 1]
          : undefined)
      const optimisticAssistant =
        assistantIndex >= 0 && now.timelineItems[assistantIndex]?.type === 'assistant-message'
          ? now.timelineItems[assistantIndex]
          : undefined
      if (promptMatch) {
        // The persisted prompt replaces the optimistic echo wherever splice kept it —
        // by exact token id even when that row is no longer adjacent to (or near) the
        // possibly-remapped assistant row in the pre-merge timeline.
        const exactOptUserId = tuiOptimisticSend.optUserId?.startsWith('opt-user-')
          ? tuiOptimisticSend.optUserId
          : null
        timelineItems = merged.items.filter(
          (item) =>
            item.id !== optimisticUser?.id &&
            item.id !== exactOptUserId &&
            item.id !== tuiOptimisticSend.assistantId,
        )
      } else {
        // Disk predates/corresponds to another turn: keep the responsive echo + shell at the
        // tail (append only rows splice dropped) and keep the placeholder pending.
        const missing = [optimisticUser, optimisticAssistant].filter(
          (item): item is TimelineItem =>
            item != null && !timelineItems.some((existing) => existing.id === item.id),
        )
        if (missing.length) timelineItems = [...timelineItems, ...missing]
      }
    }
    // A structural change (TUI rewind/branch switch) has no shared anchor: the merged list IS the
    // whole loaded history now — carrying the old loadedCount would make items.length diverge.
    const structural = merged.prefixCount === 0
    const delta = Math.max(0, cursor.totalCount - now.historyTotalCount)
    let clearedTuiPlaceholder = false
    useUIStore.setState((state) => {
      const foreignOptimisticStreaming =
        state.streamingAssistantId?.startsWith('opt-asst-') === true &&
        state.streamingAssistantId !== tuiOptimisticSend?.assistantId
      const clearTuiPlaceholder = promptMatch != null && tuiOptimisticSend != null &&
        sessionFilesEqual(state.historySessionFile, sessionFile) &&
        state.optimisticPendingUserText === tuiOptimisticSend.tracking.snapshot.text &&
        !foreignOptimisticStreaming
      clearedTuiPlaceholder = clearTuiPlaceholder
      return {
        timelineItems,
        historyTotalCount: Math.max(now.historyTotalCount, cursor.totalCount),
        historyLoadedCount: structural
          ? merged.items.length
          : Math.min(
            Math.max(now.historyTotalCount, cursor.totalCount),
            now.historyLoadedCount + delta,
          ),
        ...(clearTuiPlaceholder
          ? {
            streamingAssistantId: null,
            optimisticPendingUserText: null,
            agentTurnBootstrapping: false,
            pendingTurnStage: null,
          }
          : {}),
      }
    })
    if (clearedTuiPlaceholder && tuiOptimisticSend) {
      clearOptimisticTuiSend(tuiOptimisticSend, sessionFile)
    }
    if (nearBottom) requestTimelineBottomAnchor('resume-stream')
    return { applied: true, followed: nearBottom }
  } catch (e: unknown) {
    return { applied: false, followed: false, reason: 'error', error: e instanceof Error ? e.message : String(e) }
  }
}

const pendingExternalReloads = new Map<string, ReturnType<typeof setTimeout>>()
let externalReloadGeneration = 0

/** Coalesce bursts of external file events into one reload 1.5s after the last one. */
export function scheduleExternalSlimReload(sessionFile: string, delayMs = 1500): void {
  const key = normalizeSessionFileKey(sessionFile)
  const existing = pendingExternalReloads.get(key)
  if (existing) clearTimeout(existing)
  pendingExternalReloads.set(
    key,
    setTimeout(() => {
      pendingExternalReloads.delete(key)
      void slimReloadExternalUpdate(sessionFile)
    }, delayMs),
  )
}