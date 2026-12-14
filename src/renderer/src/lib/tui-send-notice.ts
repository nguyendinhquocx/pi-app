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
 *
 * Balanced honesty rule (revision of the follow-up): the host ack proves ADMISSION only
 * (`scheduled` is the wire maximum — spec Phase 1), never delivery/execution, and no copy
 * may claim a timeline match "confirmed" this send ran. Transcript evidence has no
 * per-request correlation id, so a FIFO-attributed row plus a completed assistant reply
 * after it is a HEURISTIC activity signal: it retires the waiting notice quietly (no
 * warning, no duplicate-resend guard, no proof wording) because a fast normal reply must
 * not escalate into a blanket unverified warning. The same-text foreign-row case stays
 * honestly ambiguous — it may retire this notice without this send having produced the
 * reply; without a correlation id on the wire that is indistinguishable, and no UI text
 * may pretend otherwise. When NO related activity appears (no attributed row, or a row
 * with no following completion) and the session is idle past the bounded warn window, the
 * notice escalates to an honest missing-activity warning; dismissing THAT warning is the
 * user acknowledging the unknown outcome (arms the unknown-resend guard). An actively
 * streaming turn defers the warning, but not forever: a streaming status with no timeline
 * progress for `TUI_STREAMING_STALE_MS` is treated as stale so Stop/warning cannot hang
 * on a frozen status. Early dismissal of the admission notice makes no claim at all: it
 * only hides the notice (tracking continues until activity retires it or the missing-
 * activity warning resurfaces it). No auto-retry anywhere.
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

/** Live sends with no related timeline activity warn after this long (balanced honesty rule). */
export const TUI_UNVERIFIED_WARN_MS = TUI_FOLLOWUP_WARN_MS

/**
 * A streaming status with zero timeline progress for this long is stale: the deferral it
 * grants expires, so a frozen `streamingAssistantId` (TUI died mid-turn, watcher quiet)
 * cannot keep Stop alive or hide the missing-activity warning forever. Generous (10 min)
 * so a legitimately silent long tool call does not trip it under normal progress updates.
 * Progress is measured by `timelineProgressSignature`, which sees thinking text and
 * in-place tool status/output — not just assistant text. And a turn whose current tool
 * row is still in flight (`hasUnfinishedToolCall`) is NEVER stale: a silent long tool
 * produces no signature change, and no evidence of activity is not evidence it stopped.
 */
export const TUI_STREAMING_STALE_MS = 10 * 60_000

/** Structural subset of a timeline item needed for progress signatures. */
export interface TimelineProgressItemLike {
  id?: unknown
  type?: unknown
  text?: unknown
  thinkingText?: unknown
  toolPhase?: unknown
  toolStatusLine?: unknown
  toolOutput?: unknown
  toolCallId?: unknown
}

function progressPart(item: TimelineProgressItemLike): string {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const len = (v: unknown): number => (typeof v === 'string' ? v.length : 0)
  return [
    str(item.id),
    str(item.type),
    len(item.text),
    len(item.thinkingText),
    str(item.toolPhase),
    len(item.toolStatusLine),
    len(item.toolOutput),
    str(item.toolCallId),
  ].join(':')
}

/**
 * Signature of everything that counts as timeline progress for the stale bound: item
 * count, the streaming id, the streaming item itself (text AND thinking growth — a
 * long think with empty text is live progress), and the trailing items (a tool-call
 * progressing in place changes status/output/phase without new items). Any change
 * resets the stale clock; an unchanged signature alone never proves a tool stopped
 * (see `hasUnfinishedToolCall`).
 */
export function timelineProgressSignature(
  items: readonly TimelineProgressItemLike[],
  streamingAssistantId: string | null,
): string {
  const parts: string[] = [String(items.length), streamingAssistantId ?? '']
  const seen = new Set<number>()
  const push = (index: number): void => {
    if (index < 0 || index >= items.length || seen.has(index)) return
    seen.add(index)
    parts.push(progressPart(items[index]))
  }
  if (streamingAssistantId) {
    push(items.findIndex((item) => item?.id === streamingAssistantId))
  }
  let trailing = 0
  for (let i = items.length - 1; i >= 0 && trailing < 3; i -= 1) {
    const before = seen.size
    push(i)
    if (seen.size > before) trailing += 1
  }
  return parts.join('|')
}

/**
 * True while the current turn has a tool row still in flight (`toolPhase` start/update,
 * the same liveness the timeline UI uses). When the streaming item is located, only
 * tool rows at/after it count — an old unfinished row from an earlier turn must not
 * defer forever. A silent long tool keeps this true with zero signature change: that
 * is deliberately NOT treated as stopped.
 */
export function hasUnfinishedToolCall(
  items: readonly TimelineProgressItemLike[],
  streamingAssistantId?: string | null,
): boolean {
  let fromIndex = 0
  if (streamingAssistantId) {
    const streamingIndex = items.findIndex((item) => item?.id === streamingAssistantId)
    // Streaming item located: only tool rows at/after it belong to this turn. Ghost
    // streaming (not in the loaded window): only the trailing rows can belong to it,
    // so an ancient unfinished tool row deep in history cannot defer forever.
    fromIndex = streamingIndex >= 0 ? streamingIndex : Math.max(0, items.length - 5)
  }
  for (let i = items.length - 1; i >= fromIndex; i -= 1) {
    const item = items[i]
    if (item?.type !== 'tool-call') continue
    return item.toolPhase === 'start' || item.toolPhase === 'update'
  }
  return false
}

export interface TuiNoticeTimingInput {
  kind: TuiDisposition
  sentAt: number
  warned: boolean
  /**
   * A matching persisted row was FIFO-attributed to this tracking. A row alone is not
   * related-activity completion: `consumed` without any following assistant completion
   * must still warn after the window (zombie prompt) instead of suppressing forever.
   */
  consumed: boolean
  /**
   * A completed assistant item exists after the attributed row (`assistantCompletionAfterIndex`).
   * Claim + completion is the heuristic activity signal that RETIRES the tracking quietly;
   * it never proves THIS send executed and must never be described as delivered/confirmed.
   */
  completionAfterClaim?: boolean
  /** A turn is actively streaming in the timeline this tracking is waiting on. */
  turnInProgressAfterClaim?: boolean
  /** The streaming status has shown no timeline progress for `TUI_STREAMING_STALE_MS`. */
  streamingStale?: boolean
  now: number
}

/**
 * True once a `followUp-queued` notice must escalate to the missing-activity warning:
 * the bounded window elapsed with no claim+completion activity (claim+completion retires
 * the tracking instead — see `trackingSettled`), and no live (non-stale) turn is streaming.
 * A bare row (`consumed` without completion) does not suppress it, and the running turn
 * finishing must not mask a lost followUp.
 */
export function shouldWarnFollowUpUnverified(input: TuiNoticeTimingInput): boolean {
  return (
    input.kind === 'followUp-queued' &&
    !input.warned &&
    input.completionAfterClaim !== true &&
    (input.turnInProgressAfterClaim !== true || input.streamingStale === true) &&
    input.now - input.sentAt >= TUI_FOLLOWUP_WARN_MS
  )
}

const LIVE_WARN_KINDS = new Set<string>(['scheduled', 'steered', 'followUp-queued'])

/**
 * Any live send with no related timeline activity after the warn window warns honestly:
 * no attributed row at all, or a row with no following completion (zombie), while the
 * session is idle — or while the only "streaming" evidence is stale. Claim+completion
 * never reaches here (the tracking retires first, quietly and without proof wording).
 * The warning stays until the user dismisses it as an explicit acknowledgment of the
 * unknown outcome (which arms the unknown-resend guard); it must not claim the send did
 * or did not run — a same-text foreign row could equally have produced the activity.
 */
export function shouldWarnUnverified(input: TuiNoticeTimingInput): boolean {
  return (
    LIVE_WARN_KINDS.has(input.kind) &&
    !input.warned &&
    input.completionAfterClaim !== true &&
    (input.turnInProgressAfterClaim !== true || input.streamingStale === true) &&
    input.now - input.sentAt >= TUI_UNVERIFIED_WARN_MS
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
  /**
   * A completed assistant item exists AFTER this tracking's claimed row (positional
   * evidence via `assistantCompletionAfterIndex`). Bare completion identity change
   * (`lastAssistantIdNow`) is deliberately NOT sufficient anymore.
   */
  completionAfterClaim?: boolean
}

/**
 * Heuristic retire for `scheduled`: an attributed row AND a completed assistant reply
 * after it. This retires the waiting notice WITHOUT proof: no copy may call it
 * delivered/confirmed/executed (Phase 1 has no transcript correlation id; the row+reply
 * could be a foreign client's identical send — honestly ambiguous, accepted). Bare
 * completion identity change is NOT sufficient — the reply must follow THIS row.
 */
export function scheduledTurnSettled(input: TuiSettleInput): boolean {
  return (
    input.kind === 'scheduled' &&
    input.consumed &&
    input.completionAfterClaim === true
  )
}

/**
 * Retire a live tracking on heuristic timeline activity: attributed row (`consumed`)
 * plus a completed assistant reply after that row (`completionAfterClaim`). Applies to
 * every live kind (scheduled/steered/followUp-queued) — a fast normal reply retires
 * quietly with no warning and no duplicate-resend guard. Retiring claims NO proof about
 * this specific send (same-text foreign activity is indistinguishable); it only stops
 * the waiting notice/Stop from haunting a visibly answered turn. Terminal kinds never
 * auto-retire (their notices end on user dismiss). Missing activity does NOT retire
 * here — it escalates via `shouldWarnUnverified` instead.
 */
export function trackingSettled(input: TuiSettleInput): boolean {
  switch (input.kind) {
    case 'scheduled':
    case 'steered':
    case 'followUp-queued':
      return input.consumed && input.completionAfterClaim === true
    default:
      return false
  }
}

/**
 * Id of the first completed assistant item strictly after `claimIndex`, or null when
 * none exists yet or that first item is still the streaming one. Positional (not
 * identity-change) evidence: stable across passes without allocation state, and an
 * assistant reply that precedes a later send's row can never complete that later send.
 */
export function assistantCompletionAfterIndex(
  items: readonly { type?: unknown; id?: unknown }[],
  claimIndex: number,
  streamingAssistantId: string | null,
): string | null {
  for (let i = claimIndex + 1; i < items.length; i += 1) {
    const item = items[i]
    if (item?.type === 'assistant-message' && typeof item.id === 'string' && item.id) {
      return item.id === streamingAssistantId ? null : item.id
    }
  }
  return null
}

/** Canonical text whose persisted occurrence feeds FIFO attribution (payload when known). */
export function trackingConsumptionText(snapshot: { text: string; payloadText?: string }): string {
  return (snapshot.payloadText ?? snapshot.text).trim()
}

/** Count persisted (non-optimistic) user items whose trimmed text exactly matches `text`. */
export function countPersistedUserTextOccurrences(
  items: readonly { type?: unknown; id?: unknown; text?: unknown }[],
  text: string,
): number {
  const wanted = text.trim()
  if (!wanted) return 0
  return items.filter(
    (item) =>
      item?.type === 'user-message' &&
      !String(item.id ?? '').startsWith('opt-user-') &&
      typeof item.text === 'string' &&
      item.text.trim() === wanted,
  ).length
}

/** Structural subset of a send tracking needed for consumption attribution. */
export interface TuiConsumptionTrackingLike {
  requestId: string
  kind: TuiDisposition
  snapshot: { text: string; payloadText?: string }
  sentAt: number
  userTextCountAtSend: number
  lastEntryIdAtSend?: string | null
  live: boolean
}

/** Structural subset of a timeline item needed for consumption attribution. */
export interface TuiConsumptionItemLike {
  id?: unknown
  type?: unknown
  text?: unknown
  timestamp?: unknown
  sessionEntryId?: unknown
}

export interface TuiConsumptionClaim {
  /** Stable row key retained after a tracking leaves (timeline accounting) so later identical sends cannot re-claim it. */
  itemKey: string
  /** Index of the claimed row in the attributed item list. */
  index: number
}

function persistedUserItemKey(item: TuiConsumptionItemLike): string | null {
  if (typeof item.sessionEntryId === 'string' && item.sessionEntryId) return `entry:${item.sessionEntryId}`
  if (typeof item.id === 'string' && item.id) return `id:${item.id}`
  return null
}

/**
 * Attribute persisted user rows to concurrent trackings for TIMELINE RENDERING (F3) —
 * replacing an optimistic echo and keeping one row from being rendered as two sends'
 * placeholders. This attribution is NOT delivery evidence for any tracking (a row may
 * be a foreign client's). Raw count growth is NOT
 * proof: with two identical payloads in flight, the earlier send's row appearing
 * after the later send's baseline would falsely settle the later one. Instead rows
 * are claimed FIFO by `sentAt` (late acks insert out of order, so array order alone
 * is not trusted), each row to at most one tracking, and keys in `retainedItemKeys`
 * (rows already consumed for rendering by departed sends) are never re-claimed. A row is eligible
 * for a tracking only when it is a persisted exact-payload match that sits after the
 * send-time branch anchor (when the anchor is still in the timeline — then the anchor
 * is primary and the send-time ordinal baseline, counted over a possibly larger
 * window, does not veto), or whose ordinal is at/past the send-time baseline (anchor
 * scrolled out), and is not vetoed by a finite pre-send
 * timestamp. Missing timestamps/anchors fall back to ordinal evidence — the same
 * honesty rules as `findTuiPersistedPrompt`. Attribution decides which persisted row may
 * replace which optimistic echo, and (with a following completion) heuristically retire
 * the waiting notice — never as per-request delivery proof. Sends with no attributed
 * activity escalate to the bounded missing-activity warning instead.
 */
export function attributeTuiConsumptions(
  trackings: readonly TuiConsumptionTrackingLike[],
  items: readonly TuiConsumptionItemLike[],
  retainedItemKeys?: readonly string[],
): Map<string, TuiConsumptionClaim> {
  const claims = new Map<string, TuiConsumptionClaim>()
  const usedKeys = new Set<string>(retainedItemKeys ?? [])
  const usedIndices = new Set<number>()
  const ordered = trackings
    .map((tracking, order) => ({ tracking, order }))
    .filter(({ tracking }) => tracking.live)
    .sort((a, b) => (a.tracking.sentAt - b.tracking.sentAt) || (a.order - b.order))
  for (const { tracking } of ordered) {
    const payload = trackingConsumptionText(tracking.snapshot)
    if (!payload) continue
    let anchorIndex = -1
    if (tracking.lastEntryIdAtSend) {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i]?.sessionEntryId === tracking.lastEntryIdAtSend) {
          anchorIndex = i
          break
        }
      }
    }
    let ordinal = -1
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      if (
        item?.type !== 'user-message' ||
        String(item.id ?? '').startsWith('opt-user-') ||
        typeof item.text !== 'string' ||
        item.text.trim() !== payload
      ) {
        continue
      }
      ordinal += 1
      if (usedIndices.has(index)) continue
      const key = persistedUserItemKey(item)
      if (key && usedKeys.has(key)) continue
      if (anchorIndex >= 0 && index <= anchorIndex) continue
      // Ordinal baseline is only a fallback for when the anchor scrolled out of the
      // loaded window. When the anchor is still present it is the primary branch
      // evidence: the baseline was counted over the window loaded at send time, so
      // after a shrink (tail-page reload) a genuinely new row's ordinal in the
      // smaller window can fall below the baseline and must not be vetoed.
      if (anchorIndex < 0 && ordinal < tracking.userTextCountAtSend) continue
      if (Number.isFinite(item.timestamp) && (item.timestamp as number) < tracking.sentAt) continue
      claims.set(tracking.requestId, { itemKey: key ?? `index:${index}`, index })
      usedIndices.add(index)
      if (key) usedKeys.add(key)
      break
    }
  }
  return claims
}

/** Count timeline user items whose trimmed text exactly matches `text` (attribution baseline). */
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

