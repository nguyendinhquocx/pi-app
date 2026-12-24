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
  tuiOptimisticBindingForRequest,
} from '@renderer/lib/tui-optimistic-send'
import { trackingsFor, type TuiSendTracking } from '@renderer/stores/tui-send-notice-store'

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
 * A local desktop slot turn owns the timeline tail and always wins over an external
 * snapshot, even if this session also has an old/live TUI tracking. This gates APPLY
 * only — never the fetch (see `slimReloadExternalUpdate`): observation must not be
 * deadlocked by suppression, because TUI attribution/retire can only observe the
 * persisted rows by fetching them (owner UAT 2026-12-14 deadlock).
 */
function localWorkerRunningFor(
  store: { workerLiveSnapshot: { sessionFile: string | null; status: string; bound?: boolean } },
  sessionFile: string,
): boolean {
  const snap = store.workerLiveSnapshot
  return snap.bound !== false && snap.sessionFile != null && snap.status === 'running' && sessionFilesEqual(snap.sessionFile, sessionFile)
}

/**
 * Deadlock breaker for a live TUI tracking whose optimistic echo lost its binding
 * (steer/followUp-branch sends mint no optimistic token, and id/text binding lookup
 * can miss after hydrate remaps): attribute a persisted prompt from the FETCHED
 * merged items via the same FIFO attribution the binding path uses. Returns the
 * attributing tracking, or null when no live tracking claims a row in `items`.
 */
function attributedLiveTrackingPrompt(
  sessionFile: string,
  items: readonly TimelineItem[],
): { tracking: TuiSendTracking; payloadText: string } | null {
  for (const tracking of trackingsFor(sessionFile)) {
    if (!tracking.live) continue
    const match = findTuiPersistedPrompt(items, {
      payloadText: tracking.snapshot.payloadText ?? tracking.snapshot.text,
      lastEntryIdAtSend: tracking.lastEntryIdAtSend ?? null,
      userPayloadCountAtSend: tracking.userTextCountAtSend,
      tracking,
      sessionFile,
    })
    if (match) {
      return { tracking, payloadText: match.item.text?.trim() ?? '' }
    }
  }
  return null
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
  // Fetch FIRST, gate APPLY below (owner UAT 2026-12-14): suppression used to return
  // before the fetch whenever optimistic markers were present and no TUI binding
  // resolved, so the persisted user+assistant rows could never be observed, never
  // attributed, and the tracking never retired — a circular deadlock. Observation
  // (the read-only disk fetch) is now unconditional for the visible session;
  // suppression only decides whether the merged snapshot may be applied.
  const navToken = getSessionNavigationToken()
  try {
    const { tail, cursor } = await syncAuthoritativeTail(sessionFile)
    const now = useUIStore.getState()
    if (gen !== externalReloadGeneration) return { applied: false, followed: false }
    if (!isSessionNavigationCurrent(navToken) || !sessionFilesEqual(now.historySessionFile, sessionFile)) {
      return { applied: false, followed: false, reason: 'not-visible' }
    }
    // Local-worker precedence at APPLY time (also covers a desktop worker started
    // while the disk read was in flight): an external TUI snapshot must never
    // overwrite that worker's live timeline.
    if (localWorkerRunningFor(now, sessionFile)) {
      return { applied: false, followed: false, reason: 'local-turn-active' }
    }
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
    // Apply gate for optimistic activity WITHOUT a resolvable binding: a genuine
    // local turn (no live TUI tracking claims a fetched row) still wins and the
    // snapshot is not applied. But a live TUI tracking that DOES attribute its
    // persisted prompt in the fetched items must be allowed to apply — otherwise
    // the observation above is discarded and the send deadlocks again. Attribution
    // alone only authorizes MERGING the disk rows: replacing/removing the current
    // optimistic echo additionally requires identity proof (an exact binding id
    // match to the attributed request, computed below).
    const hasOptimisticLocalActivity =
      now.streamingAssistantId != null || now.optimisticPendingUserText != null || now.agentTurnBootstrapping
    const attributed =
      !tuiOptimisticSend && hasOptimisticLocalActivity
        ? attributedLiveTrackingPrompt(sessionFile, merged.items)
        : null
    if (!tuiOptimisticSend && hasOptimisticLocalActivity && !attributed) {
      return { applied: false, followed: false, reason: 'local-turn-active' }
    }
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
    // Identity proof for the attributed (binding-less) breaker: only opt rows
    // carrying the EXACT binding ids minted for the attributed request may be
    // removed. Text/prefix matching never proves ownership — a newer local turn
    // can carry identical text — so unproven opt rows dropped by the splice are
    // preserved (re-appended) instead of deleted.
    let attributedAssistantId: string | null = null
    let attributedOptUserId: string | null = null
    const attributedProvenRowIds = new Set<string>()
    if (!tuiOptimisticSend && attributed) {
      const bindingInfo = tuiOptimisticBindingForRequest(sessionFile, attributed.tracking.requestId)
      attributedAssistantId = bindingInfo?.assistantId?.startsWith('opt-asst-')
        ? bindingInfo.assistantId
        : null
      attributedOptUserId = bindingInfo?.optUserId?.startsWith('opt-user-')
        ? bindingInfo.optUserId
        : null
      if (
        attributedOptUserId &&
        now.timelineItems.some((item) => item.id === attributedOptUserId)
      ) {
        attributedProvenRowIds.add(attributedOptUserId)
      }
      if (
        attributedAssistantId &&
        now.timelineItems.some((item) => item.id === attributedAssistantId)
      ) {
        attributedProvenRowIds.add(attributedAssistantId)
      }
      timelineItems = merged.items.filter((item) => !attributedProvenRowIds.has(item.id))
      const missingLocalOptRows = now.timelineItems.filter(
        (item) =>
          (item.id.startsWith('opt-user-') || item.id.startsWith('opt-asst-')) &&
          !attributedProvenRowIds.has(item.id) &&
          !timelineItems.some((existing) => existing.id === item.id),
      )
      if (missingLocalOptRows.length) timelineItems = [...timelineItems, ...missingLocalOptRows]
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
      // Attributed (binding-less) replacement clears only markers PROVEN to belong
      // to the attributed request: the exact binding assistant id, or — after a
      // hydrate remap (null/non-opt streaming id) — a proven exact-id echo row
      // plus pending text equal to the tracking snapshot. A foreign opt-asst
      // streaming id (a different/local turn) keeps ALL of its markers, including
      // bootstrapping, even when its pending text is identical. Bootstrapping
      // clears whenever the attributed merge applied and no optimistic echo
      // survives in the final timeline (covers bootstrapping-only markers), so a
      // retired tracking cannot re-block later reloads.
      const attributedOwnsSession =
        attributed != null && sessionFilesEqual(state.historySessionFile, sessionFile)
      const attributedForeignStreaming =
        attributedOwnsSession &&
        state.streamingAssistantId?.startsWith('opt-asst-') === true &&
        state.streamingAssistantId !== attributedAssistantId
      const attributedStreaming =
        attributedOwnsSession &&
        attributedAssistantId != null &&
        state.streamingAssistantId === attributedAssistantId
      const attributedRemappedBelongs =
        attributedOwnsSession &&
        attributedProvenRowIds.size > 0 &&
        !attributedForeignStreaming &&
        (state.streamingAssistantId == null || !state.streamingAssistantId.startsWith('opt-')) &&
        state.optimisticPendingUserText != null &&
        state.optimisticPendingUserText === attributed?.tracking.snapshot.text
      const attributedPending =
        attributedOwnsSession &&
        !attributedForeignStreaming &&
        (attributedStreaming || attributedRemappedBelongs) &&
        state.optimisticPendingUserText === attributed?.tracking.snapshot.text
      const attributedSurvivingOptEcho = timelineItems.some(
        (item) => item.id.startsWith('opt-user-') || item.id.startsWith('opt-asst-'),
      )
      const clearAttributedBootstrapping =
        attributedOwnsSession && !attributedForeignStreaming && !attributedSurvivingOptEcho
      const clearAttributedEcho =
        attributedOwnsSession &&
        (attributedStreaming || attributedPending || clearAttributedBootstrapping)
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
          : clearAttributedEcho
            ? {
              ...(attributedStreaming ? { streamingAssistantId: null } : {}),
              ...(attributedPending ? { optimisticPendingUserText: null } : {}),
              ...(clearAttributedBootstrapping
                ? { agentTurnBootstrapping: false, pendingTurnStage: null }
                : {}),
            }
            : {}),
      }
    })
    if (clearedTuiPlaceholder && tuiOptimisticSend) {
      clearOptimisticTuiSend(tuiOptimisticSend, sessionFile)
    }
    if (attributed) {
      // Retire any stale binding minted for this request under an id the lookup
      // could not resolve, so it cannot exempt/suppress later reloads.
      const staleBinding = tuiOptimisticBindingForRequest(sessionFile, attributed.tracking.requestId)
      if (staleBinding) clearOptimisticTuiSend(staleBinding, sessionFile)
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