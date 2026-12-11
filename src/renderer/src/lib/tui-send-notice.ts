/**
 * Pure helpers for the TUI-inject send-notice state machine (SPEC-2026-12-07 §D, T7).
 *
 * The host routes a send into the Li TUI when the session is TUI-owned and answers with a
 * disposition (`scheduled`/`steered`/`followUp-queued`/`handled`/`aborted_before_start`)
 * or throws a coded error (busy/unknown_state/slash_not_supported/...). This module maps
 * those wire facts to notice/timer decisions; the zustand store
 * (`stores/tui-send-notice-store.ts`) and the banner component own the live state.
 *
 * Limitations (documented, accepted by spec §D): notices and the originalText snapshot live
 * in renderer memory only — restarting the app loses the notice (and any draft that was
 * only held there), while the turn may already be running inside the TUI. The client
 * cannot know; that is the accepted Phase-1 tradeoff, not a silent success claim.
 */

export type TuiDisposition = 'scheduled' | 'steered' | 'followUp-queued' | 'handled' | 'aborted_before_start'

export interface TuiBindLike {
  tuiOwned?: unknown
  disposition?: unknown
}

const DISPOSITIONS = new Set<string>(['scheduled', 'steered', 'followUp-queued', 'handled', 'aborted_before_start'])

/** A routed bind is only trusted when the host explicitly marks the session TUI-owned. */
export function tuiDispositionOf(bind: unknown): TuiDisposition | null {
  if (!bind || typeof bind !== 'object') return null
  const b = bind as TuiBindLike
  if (b.tuiOwned !== true) return null
  return typeof b.disposition === 'string' && DISPOSITIONS.has(b.disposition) ? (b.disposition as TuiDisposition) : null
}

/** followUp-queued warns after 60s with no new assistant reply in the timeline (spec §D). */
export const TUI_FOLLOWUP_WARN_MS = 60_000

export interface TuiNoticeTimingInput {
  kind: TuiDisposition
  sentAt: number
  warned: boolean
  /** The queued text has been consumed (appears as a new user item) — proven delivery. */
  consumed: boolean
  now: number
}

/**
 * True once a `followUp-queued` notice must escalate to the unverified warning. Delivery
 * proof is the queued text appearing as a NEW user item in the timeline (consumed), not
 * merely "some reply happened" — the running turn finishing must not mask a lost followUp.
 */
export function shouldWarnFollowUpUnverified(input: TuiNoticeTimingInput): boolean {
  return (
    input.kind === 'followUp-queued' &&
    !input.warned &&
    !input.consumed &&
    input.now - input.sentAt >= TUI_FOLLOWUP_WARN_MS
  )
}

/** Id of the most recent assistant item (identity anchor; counts break under pagination). */
export function lastAssistantId(items: readonly { type?: unknown; id?: unknown }[]): string | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item?.type === 'assistant-message' && typeof item.id === 'string' && item.id) return item.id
  }
  return null
}

export interface TuiSettleInput {
  kind: TuiDisposition
  lastAssistantIdNow: string | null
  lastAssistantIdAtSend: string | null
  streaming: boolean
  consumed: boolean
}

/**
 * `scheduled` settles only when its turn COMPLETES: a new assistant item (identity change)
 * that is no longer streaming. First streamed text alone never settles (Stop must stay).
 */
export function scheduledTurnSettled(input: TuiSettleInput): boolean {
  return (
    input.kind === 'scheduled' &&
    !input.streaming &&
    input.lastAssistantIdNow != null &&
    input.lastAssistantIdNow !== input.lastAssistantIdAtSend
  )
}

/**
 * Live-tracking settle per disposition: scheduled on turn completion; steered on
 * consumption or turn completion; followUp on consumption. Terminal kinds never auto-settle.
 */
export function trackingSettled(input: TuiSettleInput): boolean {
  switch (input.kind) {
    case 'scheduled':
      return scheduledTurnSettled(input)
    case 'steered':
      return input.consumed || scheduledTurnSettled({ ...input, kind: 'scheduled' })
    case 'followUp-queued':
      return input.consumed
    default:
      return false
  }
}

/** Count timeline user items whose trimmed text exactly matches `text` (consumption proof). */
export function countUserTextOccurrences(
  items: readonly { type?: unknown; text?: unknown }[],
  text: string,
): number {
  const wanted = text.trim()
  if (!wanted) return 0
  let n = 0
  for (const item of items) {
    if (item?.type === 'user-message' && typeof item.text === 'string' && item.text.trim() === wanted) n += 1
  }
  return n
}


/**
 * i18n key for the send-failure toast per routed error code, or null for the generic
 * send-failed copy. Draft retention is handled by the caller (restore on any throw);
 * `unknown_state` copy must warn about possible duplication before a manual resend.
 */
export function tuiErrorToastKey(code: unknown): string | null {
  switch (code) {
    case 'busy':
      return 'composer:toast.tuiBusy'
    case 'unknown_state':
      return 'composer:toast.tuiUnknownState'
    case 'slash_not_supported':
      return 'composer:toast.tuiSlashNotSupported'
    case 'generation_stale':
    case 'not_owner':
      return 'composer:toast.tuiStaleOwner'
    case 'not_supported':
      return 'composer:toast.tuiNotSupported'
    case 'aborted_before_start':
      return 'composer:toast.tuiAbortedBeforeStart'
    default:
      return null
  }
}

