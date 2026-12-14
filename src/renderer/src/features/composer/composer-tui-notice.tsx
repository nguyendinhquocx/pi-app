import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { normalizeSessionFileKey, sessionFilesEqual } from '@renderer/lib/session-file-key'
import { removeOptimisticTurnForRequest } from '@renderer/lib/optimistic-send'
import {
  assistantCompletionAfterIndex,
  attributeTuiConsumptions,
  hasUnfinishedToolCall,
  shouldWarnUnverified,
  timelineProgressSignature,
  TUI_STREAMING_STALE_MS,
  TUI_UNVERIFIED_WARN_MS,
} from '@renderer/lib/tui-send-notice'
import { clearOptimisticTuiSend, tuiOptimisticBindingForRequest } from '@renderer/lib/tui-optimistic-send'
import { renderRichFromSegments, serializeRichInput, type Segment, type StagedImage } from './attachments'
import {
  composerDraftContextKey,
  readTransientComposerDraft,
  readTransientComposerImages,
  rememberTransientComposerDraft,
  rememberTransientComposerImages,
} from './composer-transient-draft'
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
 * Latest visible TUI-send notice above the input (spec §D). Live tracking is independent
 * of notice visibility: dismissing the admission notice only hides it (no claim either
 * way) while tracking continues. The host ack proves admission only. A FIFO-attributed
 * prompt row plus a completed assistant reply after it HEURISTICALLY retires the waiting
 * notice — quietly, with no warning, no duplicate-resend guard, and never any
 * delivered/confirmed copy (a same-text foreign send could have produced that activity;
 * honestly ambiguous without a correlation id). Only when NO related activity appears
 * and the session is idle past the bounded 60s window (an actively streaming turn
 * defers, unless its progress goes stale) does the honest missing-activity warning fire;
 * dismissing that warning acknowledges the unknown outcome, ends the tracking, retains
 * any attributed row for timeline accounting, and arms the duplicate-resend guard.
 * Text only, no icon chrome.
 */
export interface ComposerTuiNoticeProps {
  /** Composer editor element, used to repaint a restored unknown-outcome draft in place. */
  editorRef?: RefObject<HTMLDivElement | null>
  /** Merge restored staged images back into the composer's staged-image state. */
  onRestoreStagedImages?: (images: StagedImage[]) => void
}

export function ComposerTuiNotice({ editorRef, onRestoreStagedImages }: ComposerTuiNoticeProps = {}) {
  const { t } = useTranslation()
  const trackings = useViewTrackings()
  const settleTracking = useTuiSendNoticeStore((s) => s.settleTracking)
  const claimPersistedUser = useTuiSendNoticeStore((s) => s.claimPersistedUser)
  const dismissNotice = useTuiSendNoticeStore((s) => s.dismissNotice)
  const markWarned = useTuiSendNoticeStore((s) => s.markWarned)
  const setUnknownResend = useTuiSendNoticeStore((s) => s.setUnknownResend)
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

  const visible = [...trackings].reverse().find((tr) => tr.noticeVisible)
  if (!visible || !sessionFile) return null

  const label = visible.warned
    ? t('composer:tuiNotice.followUpUnverified')
    : t(`composer:tuiNotice.${visible.kind}`)
  const showText = visible.kind !== 'handled' && visible.kind !== 'aborted_before_start' && visible.snapshot.text.trim()

  /**
   * Restore an acknowledged-unknown send's draft into ITS session's composer — merged
   * with whatever the user has typed since (never overwriting a newer draft), scoped
   * to the viewed session only, and never auto-resent (the unknown-resend guard still
   * gates the manual resend). The transient draft store is always updated so a later
   * switch-back remounts the merged draft; when mounted inside the Composer the editor
   * is repainted immediately and staged images are handed back to composer state.
   */
  const restoreUnknownDraft = (snapshot: TuiSendTracking['snapshot']) => {
    const state = useUIStore.getState()
    if (!sessionFile || !sessionFilesEqual(state.historySessionFile, sessionFile)) return
    const draftKey = composerDraftContextKey(state)
    const el = editorRef?.current ?? null
    const currentSegments: Segment[] = el
      ? serializeRichInput(el).segments
      : readTransientComposerDraft(draftKey) ?? []
    const snapshotSegments: Segment[] = snapshot.segments.length
      ? snapshot.segments
      : snapshot.text.trim()
        ? [{ type: 'text', text: snapshot.text }]
        : []
    if (!snapshotSegments.length && !snapshot.stagedImages.length) return
    const merged: Segment[] =
      snapshotSegments.length && currentSegments.length
        ? [...snapshotSegments, { type: 'text', text: '\n' }, ...currentSegments]
        : snapshotSegments.length
          ? snapshotSegments
          : currentSegments
    rememberTransientComposerDraft(draftKey, merged)
    if (snapshot.stagedImages.length) {
      const existing = readTransientComposerImages(draftKey) ?? []
      rememberTransientComposerImages(draftKey, [
        ...snapshot.stagedImages,
        ...existing.filter((img) => !snapshot.stagedImages.some((s) => s.path === img.path)),
      ])
      onRestoreStagedImages?.(snapshot.stagedImages)
    }
    if (el) {
      renderRichFromSegments(el, merged)
      // Let the Composer's onInput sync its React text state from the repainted editor.
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }

  const onDismiss = () => {
    if (visible.live && !visible.warned) {
      // Early dismiss only hides the admission notice — it makes no claim about the
      // outcome: no guard armed, tracking (and Stop) continue until heuristic activity
      // retires it or the missing-activity warning resurfaces it.
      dismissNotice(sessionFile, visible.requestId)
      return
    }
    if (visible.live && visible.warned) {
      // Acknowledging the missing-activity unknown — NOT a delivered confirmation and
      // NOT a not-delivered conclusion: end the tracking (no zombie Stop), retain any
      // FIFO-attributed row for timeline accounting only, and arm the unknown-resend
      // guard so the next same-text send must explicitly confirm the duplicate risk.
      // Never auto-retry.
      const claim = attributeTuiConsumptions(
        trackings,
        timelineItems,
        claimedPersistedUsersFor(sessionFile),
      ).get(visible.requestId)
      if (claim) claimPersistedUser(sessionFile, claim.itemKey)
      // Remove this request's optimistic placeholder (exact ids) BEFORE settling: after
      // settle the binding prunes itself, and leaving the turn behind would orphan the
      // placeholder + markers — suppressing external reloads forever, pinning Stop, and
      // losing the draft. Any persisted row stays; only the optimistic echo goes.
      const binding = tuiOptimisticBindingForRequest(sessionFile, visible.requestId)
      if (binding) {
        removeOptimisticTurnForRequest(sessionFile, binding.assistantId, binding.optUserId, {
          pendingText: visible.snapshot.text,
        })
        clearOptimisticTuiSend(binding, sessionFile)
      }
      restoreUnknownDraft(visible.snapshot)
      setUnknownResend(sessionFile, { requestId: visible.requestId, snapshot: visible.snapshot, at: Date.now() })
      settleTracking(sessionFile, visible.requestId)
      return
    }
    // Terminal notices (handled/aborted) end tracking on dismiss.
    settleTracking(sessionFile, visible.requestId)
  }

  return (
    <div
      className="mb-1.5 flex items-center gap-2 rounded-md border border-border bg-secondary/40 px-2.5 py-1.5 text-[11px] leading-snug text-foreground/80"
      role="status"
      aria-live="polite"
      data-composer-tui-notice=""
    >
      <span className="min-w-0 flex-1">
        {label}
        {showText && <span className="opacity-80"> — “{visible.snapshot.text.trim()}”</span>}
        {trackings.filter((tr) => tr.live).length > 1 && (
          <span className="opacity-60"> ({trackings.filter((tr) => tr.live).length})</span>
        )}
      </span>
      <button
        type="button"
        className="shrink-0 opacity-70 hover:opacity-100"
        aria-label={t('composer:tuiNotice.dismiss')}
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  )
}
