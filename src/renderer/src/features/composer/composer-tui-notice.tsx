import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { normalizeSessionFileKey } from '@renderer/lib/session-file-key'
import {
  countUserTextOccurrences,
  lastAssistantId,
  trackingSettled,
} from '@renderer/lib/tui-send-notice'
import { useTuiSendNoticeStore, type TuiSendTracking } from '@renderer/stores/tui-send-notice-store'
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

/** True while any viewed-session send may still be running inside the TUI (Stop presence). */
export function useHasLiveViewTracking(): boolean {
  return useViewTrackings().some((t) => t.live)
}

/**
 * Latest visible TUI-send notice above the input (spec §D). Live tracking is independent
 * of notice visibility: dismiss hides the notice but Stop stays while the turn runs;
 * scheduled settles on turn completion, steered/followUp on consumption. followUp-queued
 * escalates to the unverified warning after 60s unconsumed. Text only, no icon chrome.
 */
export function ComposerTuiNotice() {
  const { t } = useTranslation()
  const trackings = useViewTrackings()
  const settleTracking = useTuiSendNoticeStore((s) => s.settleTracking)
  const dismissNotice = useTuiSendNoticeStore((s) => s.dismissNotice)
  const markWarned = useTuiSendNoticeStore((s) => s.markWarned)
  const sessionFile = useUIStore((s) => s.historySessionFile)
  const lastAssistantIdNow = useUIStore((s) => lastAssistantId(s.timelineItems))
  const streaming = useUIStore((s) => s.streamingAssistantId != null)
  const [now, setNow] = useState(() => Date.now())

  // Tick while any followUp tracking could turn unverified, so the 60s warning fires on
  // time even when the timeline goes quiet (e.g. the TUI died mid-queue).
  useEffect(() => {
    if (!trackings.some((tr) => tr.kind === 'followUp-queued' && tr.live && !tr.warned)) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [trackings])

  // Settle/warn evaluation over every tracking of the viewed session (effects, never render).
  useEffect(() => {
    if (!sessionFile) return
    const nowMs = Date.now()
    for (const tr of trackings) {
      const userTextCountNow = countUserTextOccurrences(useUIStore.getState().timelineItems, tr.snapshot.text)
      const consumed = userTextCountNow > tr.userTextCountAtSend
      if (
        tr.live &&
        trackingSettled({
          kind: tr.kind,
          lastAssistantIdNow,
          lastAssistantIdAtSend: tr.lastAssistantIdAtSend,
          streaming,
          consumed,
        })
      ) {
        settleTracking(sessionFile, tr.requestId)
        continue
      }
      if (
        tr.kind === 'followUp-queued' &&
        !tr.warned &&
        !consumed &&
        nowMs - tr.sentAt >= 60_000
      ) {
        markWarned(sessionFile, tr.requestId)
      }
    }
  }, [trackings, sessionFile, lastAssistantIdNow, streaming, now, settleTracking, markWarned])

  const visible = [...trackings].reverse().find((tr) => tr.noticeVisible)
  if (!visible || !sessionFile) return null

  const label = visible.warned && visible.kind === 'followUp-queued'
    ? t('composer:tuiNotice.followUpUnverified')
    : t(`composer:tuiNotice.${visible.kind}`)
  const showText = visible.kind !== 'handled' && visible.kind !== 'aborted_before_start' && visible.snapshot.text.trim()

  const onDismiss = () => {
    // Terminal notices (handled/aborted) end tracking on dismiss; live sends stay tracked
    // (Stop unaffected) — only the notice hides.
    if (visible.live) dismissNotice(sessionFile, visible.requestId)
    else settleTracking(sessionFile, visible.requestId)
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
