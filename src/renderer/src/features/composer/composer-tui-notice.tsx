import { useEffect, useRef, useState } from 'react'
import { normalizeSessionFileKey } from '@renderer/lib/session-file-key'
import {
  assistantCompletionAfterIndex,
  attributeTuiConsumptions,
  hasUnfinishedToolCall,
  shouldWarnUnverified,
  timelineProgressSignature,
  TUI_STREAMING_STALE_MS,
  TUI_UNVERIFIED_WARN_MS,
} from '@renderer/lib/tui-send-notice'
import {
  claimedPersistedUsersFor,
  useTuiSendNoticeStore,
  type TuiSendTracking,
} from '@renderer/stores/tui-send-notice-store'
import { useUIStore } from '@renderer/stores/ui-store'

/**
 * Trackings of the session being viewed (spec §D). Subscribes to the whole trackings record
 * (sends are rare) plus the viewed file so a session switch re-derives immediately instead
 * of showing the previous session's sends.
 */
export function useViewTrackings(): TuiSendTracking[] {
  const trackings = useTuiSendNoticeStore((s) => s.trackings)
  const file = useUIStore((s) => s.historySessionFile)
  if (!file) return []
  return trackings[normalizeSessionFileKey(file) || file] ?? []
}

/**
 * Stop presence for the TUI lane: reflects plausible SESSION ACTIVITY, not mere tracking
 * retention. A live, unwarned tracking shows Stop while (a) it is fresh (admission /
 * preflight / early run — abort must stay reachable before any timeline activity lands),
 * (b) the viewed session shows activity (streaming / optimistic / bootstrapping), or
 * (c) a partial assistant reply already follows this tracking's attributed row. Once the
 * tracking retires on heuristic activity, or escalates to the missing-activity warning
 * (session idle past the bounded window, or streaming evidence gone stale), Stop drops —
 * it is never kept alive indefinitely by a retained tracking alone. The hub's `running`
 * heuristic is deliberately NOT consulted here: timeline activity in this view is the
 * authority available to the renderer; worker-local Stop still comes from session chrome.
 * Session chrome runtime (`sessionRuntimeRunning` from the file watcher) independently
 * drives Stop once external reloads observe the turn.
 */
export function useHasLiveViewTracking(): boolean {
  const trackings = useViewTrackings()
  const timelineItems = useUIStore((s) => s.timelineItems)
  const streamingAssistantId = useUIStore((s) => s.streamingAssistantId)
  const optimisticPendingUserText = useUIStore((s) => s.optimisticPendingUserText)
  const agentTurnBootstrapping = useUIStore((s) => s.agentTurnBootstrapping)
  const sessionFile = useUIStore((s) => s.historySessionFile)
  const live = trackings.filter((t) => t.live && !t.warned)
  if (!live.length) return false
  const nowMs = Date.now()
  // Freshness is per-tracking: ANY fresh live send keeps Stop reachable right after
  // admission, even when an older idle tracking is still being evaluated.
  if (live.some((t) => nowMs - t.sentAt < TUI_UNVERIFIED_WARN_MS)) return true
  if (streamingAssistantId != null || optimisticPendingUserText != null || agentTurnBootstrapping) return true
  if (!sessionFile) return false
  const attributions = attributeTuiConsumptions(trackings, timelineItems, claimedPersistedUsersFor(sessionFile))
  return live.some((tr) => {
    const claim = attributions.get(tr.requestId)
    if (!claim) return false
    return timelineItems
      .slice(claim.index + 1)
      .some((item) => item.type === 'assistant-message')
  })
}

/**
 * Headless TUI-send tracking lifecycle (owner UAT 2026-12-14: the notice banner above
 * the composer — scheduled AND warning states — is unwanted chrome and was removed;
 * this component renders NOTHING). Only the internal bookkeeping that correctness
 * depends on remains: a FIFO-attributed prompt row plus a completed assistant reply
 * after it HEURISTICALLY retires a live tracking (quietly, retaining the claimed row
 * key for timeline accounting so concurrent/later identical sends cannot re-claim it),
 * and a live send with no related activity past the bounded window is marked warned
 * internally (which drops the tracking-driven Stop). There is no banner to dismiss,
 * so the former dismiss-driven unknown-outcome path (draft restore + resend guard
 * arming) no longer exists here; the unknown-resend guard is still armed by the
 * `unknown_state` exception path in the send lane. Tracking/binding state itself is
 * unchanged — slim external reload reconciliation reads it directly.
 */
export function ComposerTuiNotice() {
  const trackings = useViewTrackings()
  const settleTracking = useTuiSendNoticeStore((s) => s.settleTracking)
  const claimPersistedUser = useTuiSendNoticeStore((s) => s.claimPersistedUser)
  const markWarned = useTuiSendNoticeStore((s) => s.markWarned)
  const sessionFile = useUIStore((s) => s.historySessionFile)
  const timelineItems = useUIStore((s) => s.timelineItems)
  const streamingAssistantId = useUIStore((s) => s.streamingAssistantId)
  const runState = useUIStore((s) => s.runState)
  const [now, setNow] = useState(() => Date.now())
  // Last timeline-progress signature + wall-clock time it was first seen. A streaming
  // status whose signature never changes for TUI_STREAMING_STALE_MS is stale evidence:
  // it stops deferring the missing-activity warning (and Stop drops via `warned`).
  const progressRef = useRef<{ sig: string; at: number } | null>(null)

  useEffect(() => {
    // Progress includes thinking growth and in-place tool status/output, so a turn
    // that is visibly working (but text-silent) never looks stale.
    const sig = timelineProgressSignature(timelineItems, streamingAssistantId)
    if (progressRef.current?.sig !== sig) progressRef.current = { sig, at: Date.now() }
  }, [timelineItems, streamingAssistantId])

  // Tick while any live tracking could retire/warn, so the bounded window and the stale
  // bound fire on time even when the timeline goes quiet (e.g. the TUI died mid-queue).
  useEffect(() => {
    if (!trackings.some((tr) => tr.live && !tr.warned)) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [trackings])

  // Retire/warn evaluation over every tracking of the viewed session (effects, never render).
  // FIFO attribution is computed once per pass so retiring one send cannot hand its row to
  // a concurrent identical send in the same pass; the row key is then retained so later
  // passes/persisted sends cannot re-claim it.
  useEffect(() => {
    if (!sessionFile) return
    const nowMs = Date.now()
    const items = timelineItems
    const attributions = attributeTuiConsumptions(trackings, items, claimedPersistedUsersFor(sessionFile))
    const streamingIndex = streamingAssistantId
      ? items.findIndex((item) => item.type === 'assistant-message' && item.id === streamingAssistantId)
      : -1
    // Stale = streaming evidence frozen for the whole bound AND nothing structurally
    // in flight. An unfinished tool row (silent long tool) or a local worker tool
    // means activity may legitimately be invisible in the signature — absence of
    // progress is not evidence the turn stopped, so the warning keeps deferring.
    const streamingStale =
      streamingAssistantId != null &&
      progressRef.current != null &&
      nowMs - progressRef.current.at >= TUI_STREAMING_STALE_MS &&
      !hasUnfinishedToolCall(items, streamingAssistantId) &&
      !(runState.status === 'running' && runState.activeTool)
    for (const tr of trackings) {
      if (!tr.live) continue
      const claim = attributions.get(tr.requestId)
      const completion =
        claim != null ? assistantCompletionAfterIndex(items, claim.index, streamingAssistantId) : null
      if (claim != null && completion != null) {
        // Heuristic activity retire: silent, no guard, no proof wording. Retain the row
        // key for timeline accounting so a concurrent/later identical send cannot
        // re-claim this row as its own activity.
        claimPersistedUser(sessionFile, claim.itemKey)
        settleTracking(sessionFile, tr.requestId)
        continue
      }
      // Defer while a turn streams after this tracking's row (or the running turn itself
      // for rowless steer/followUp sends; unpositioned while pagination hides it) —
      // unless that streaming evidence has gone stale.
      const turnInProgressAfterClaim =
        streamingAssistantId != null &&
        (streamingIndex < 0 || claim == null || streamingIndex > claim.index)
      if (
        shouldWarnUnverified({
          kind: tr.kind,
          sentAt: tr.sentAt,
          warned: tr.warned,
          consumed: claim != null,
          completionAfterClaim: false,
          turnInProgressAfterClaim,
          streamingStale,
          now: nowMs,
        })
      ) {
        markWarned(sessionFile, tr.requestId)
      }
    }
  }, [trackings, timelineItems, sessionFile, streamingAssistantId, runState, now, settleTracking, claimPersistedUser, markWarned])

  return null
}
