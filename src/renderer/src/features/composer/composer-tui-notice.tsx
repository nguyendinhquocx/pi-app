import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { normalizeSessionFileKey } from '@renderer/lib/session-file-key'
import { countAssistantReplies, countUserTextOccurrences, scheduledReplyArrived, shouldWarnFollowUpUnverified } from '@renderer/lib/tui-send-notice'
import { useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'
import { useUIStore } from '@renderer/stores/ui-store'

/**
 * Notice of the session being viewed, if the last send went into the TUI (spec §D).
 * Subscribes to the whole notices record (notices are rare) plus the viewed file so a
 * session switch re-derives immediately instead of showing the previous session's notice.
 */
export function useViewTuiNotice() {
  const notices = useTuiSendNoticeStore((s) => s.notices)
  const file = useUIStore((s) => s.historySessionFile)
  if (!file) return null
  return notices[normalizeSessionFileKey(file) || file] ?? null
}

/**
 * Persistent per-disposition notice above the input (spec §D): scheduled clears when the
 * assistant reply lands, followUp-queued escalates to an unverified warning after 60s
 * without a new reply, everything else stays until dismissed. No icon chrome — text only.
 */
export function ComposerTuiNotice() {
  const { t } = useTranslation()
  const notice = useViewTuiNotice()
  const clearNotice = useTuiSendNoticeStore((s) => s.clearNotice)
  const markWarned = useTuiSendNoticeStore((s) => s.markWarned)
  const sessionFile = useUIStore((s) => s.historySessionFile)
  const assistantCount = useUIStore((s) => countAssistantReplies(s.timelineItems))
  const noticeText = notice?.text ?? ''
  const userTextCount = useUIStore((s) => countUserTextOccurrences(s.timelineItems, noticeText))
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!notice || notice.kind !== 'followUp-queued' || notice.warned) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [notice])

  // State transitions live in an effect, never during render (scheduled reply-arrival
  // clear + followUp 60s unverified escalation, spec §D).
  useEffect(() => {
    if (!notice || !sessionFile) return
    const timing = {
      kind: notice.kind,
      sentAt: notice.sentAt,
      warned: notice.warned,
      assistantCount,
      assistantCountAtSend: notice.assistantCountAtSend,
      consumed: userTextCount > notice.userTextCountAtSend,
      now: Date.now(),
    }
    if (scheduledReplyArrived(timing)) clearNotice(sessionFile)
    else if (shouldWarnFollowUpUnverified(timing)) markWarned(sessionFile)
  }, [notice, sessionFile, assistantCount, userTextCount, now, clearNotice, markWarned])

  if (!notice || !sessionFile) return null

  const warned = notice.warned
  // Original text stays visible in the notice until reply/dismiss (spec §D draft column).
  const showText = notice.kind !== 'handled' && notice.kind !== 'aborted_before_start' && notice.text.trim()
  const label = warned && notice.kind === 'followUp-queued'
    ? t('composer:tuiNotice.followUpUnverified')
    : t(`composer:tuiNotice.${notice.kind}`)

  return (
    <div
      className="mb-1.5 flex items-center gap-2 rounded-md border border-border bg-secondary/40 px-2.5 py-1.5 text-[11px] leading-snug text-foreground/80"
      role="status"
      aria-live="polite"
      data-composer-tui-notice=""
    >
      <span className="min-w-0 flex-1">
        {label}
        {showText && <span className="opacity-80"> — “{notice.text.trim()}”</span>}
      </span>
      <button
        type="button"
        className="shrink-0 opacity-70 hover:opacity-100"
        aria-label={t('composer:tuiNotice.dismiss')}
        onClick={() => clearNotice(sessionFile)}
      >
        ×
      </button>
    </div>
  )
}
