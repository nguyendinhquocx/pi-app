import { normalizeSessionFileKey } from '@renderer/lib/session-file-key'
import type { TimelineItem } from '@renderer/stores/ui-store-types'
import type { TuiSendTracking } from '@renderer/stores/tui-send-notice-store'
import { claimedPersistedUsersFor, trackingsFor } from '@renderer/stores/tui-send-notice-store'
import { attributeTuiConsumptions } from '@renderer/lib/tui-send-notice'

/** Baseline captured at send time for exact persisted-prompt matching. */
export interface TuiOptimisticSendInit {
  /** Canonical prompt payload (attachment refs included), as persisted by the TUI. */
  payloadText: string
  /** sessionEntryId of the last assistant item at send time (reply identity anchor). */
  lastAssistantEntryIdAtSend?: string | null
  /** sessionEntryId of the very last timeline item at send time (branch-order anchor). */
  lastEntryIdAtSend?: string | null
  /** Persisted occurrences of `payloadText` already in the timeline at send time. */
  userPayloadCountAtSend?: number
  /** Exact `opt-user-*` id of this send's optimistic echo (F5 orphan removal). */
  optUserId?: string | null
}

/** Exact session/request association for the local optimistic turn awaiting a TUI-owned send. */
export interface TuiOptimisticSendBinding extends Required<Omit<TuiOptimisticSendInit, 'payloadText'>> {
  requestId: string
  assistantId: string
  payloadText: string
  tracking: TuiSendTracking
  /** Session this binding belongs to (attribution scope); set by `liveTuiOptimisticSendFor`. */
  sessionFile?: string
}

type StoredTuiOptimisticRequest = Omit<TuiOptimisticSendBinding, 'requestId' | 'assistantId' | 'tracking' | 'sessionFile'>

const optimisticTuiRequests = new Map<string, Map<string, StoredTuiOptimisticRequest & { requestId: string }>>()

export function bindOptimisticSendToTui(
  sessionFile: string,
  requestId: string,
  assistantId: string,
  init: TuiOptimisticSendInit,
): void {
  const key = normalizeSessionFileKey(sessionFile) || sessionFile
  const byAssistant = optimisticTuiRequests.get(key) ?? new Map()
  byAssistant.set(assistantId, {
    requestId,
    payloadText: init.payloadText,
    lastAssistantEntryIdAtSend: init.lastAssistantEntryIdAtSend ?? null,
    lastEntryIdAtSend: init.lastEntryIdAtSend ?? null,
    userPayloadCountAtSend: init.userPayloadCountAtSend ?? 0,
    optUserId: init.optUserId ?? null,
  })
  optimisticTuiRequests.set(key, byAssistant)
}

/**
 * Resolve the live TUI binding for the session's current optimistic turn.
 * Direct by assistant id first; after a switch-away/back hydrate the streaming id may have
 * been remapped to the persisted assistant id, so fall back to the unique live request whose
 * display/payload text matches the pending optimistic text. A *different* optimistic
 * assistant id (a newer local send) never falls back by text.
 */
export function liveTuiOptimisticSendFor(
  sessionFile: string | null | undefined,
  assistantId: string | null | undefined,
  pendingText?: string | null,
): TuiOptimisticSendBinding | null {
  if (!sessionFile) return null
  const key = normalizeSessionFileKey(sessionFile) || sessionFile
  const byAssistant = optimisticTuiRequests.get(key)
  if (!byAssistant) return null
  const trackings = trackingsFor(sessionFile)
  const liveTrackingFor = (requestId: string): TuiSendTracking | undefined =>
    trackings.find((item) => item.requestId === requestId && item.live)
  for (const [id, stored] of byAssistant) {
    if (!liveTrackingFor(stored.requestId)) byAssistant.delete(id)
  }
  if (byAssistant.size === 0) {
    optimisticTuiRequests.delete(key)
    return null
  }

  let match: { assistantId: string; stored: StoredTuiOptimisticRequest & { requestId: string } } | undefined
  if (assistantId) {
    const stored = byAssistant.get(assistantId)
    if (stored) {
      match = { assistantId, stored }
    } else if (assistantId.startsWith('opt-asst-')) {
      return null
    }
  }
  if (!match && pendingText != null) {
    const matches = [...byAssistant].filter(([, stored]) => {
      const tracking = liveTrackingFor(stored.requestId)
      return (
        tracking != null &&
        (tracking.snapshot.text === pendingText || stored.payloadText === pendingText)
      )
    })
    if (matches.length === 1) match = { assistantId: matches[0][0], stored: matches[0][1] }
  }
  if (!match) return null

  const tracking = liveTrackingFor(match.stored.requestId)
  if (!tracking) return null
  return {
    requestId: match.stored.requestId,
    sessionFile,
    assistantId: match.assistantId,
    payloadText: match.stored.payloadText,
    lastAssistantEntryIdAtSend: match.stored.lastAssistantEntryIdAtSend,
    lastEntryIdAtSend: match.stored.lastEntryIdAtSend,
    userPayloadCountAtSend: match.stored.userPayloadCountAtSend,
    optUserId: match.stored.optUserId ?? null,
    tracking,
  }
}

export interface TuiOptimisticBindingInfo {
  requestId: string
  assistantId: string
  /** Exact `opt-user-*` id of the optimistic echo, when the binding recorded one. */
  optUserId: string | null
}

/**
 * Look up the optimistic binding minted for one request (by request id, no live-tracking
 * pruning) — the ack-warning dismiss path resolves it BEFORE settling the tracking so it
 * can remove that request's placeholder by exact ids instead of orphaning it.
 */
export function tuiOptimisticBindingForRequest(
  sessionFile: string,
  requestId: string,
): TuiOptimisticBindingInfo | null {
  const key = normalizeSessionFileKey(sessionFile) || sessionFile
  const byAssistant = optimisticTuiRequests.get(key)
  if (!byAssistant) return null
  for (const [assistantId, stored] of byAssistant) {
    if (stored.requestId === requestId) return { requestId, assistantId, optUserId: stored.optUserId }
  }
  return null
}

export function clearOptimisticTuiSend(
  binding: Pick<TuiOptimisticSendBinding, 'requestId' | 'assistantId'>,
  sessionFile: string,
): void {
  const key = normalizeSessionFileKey(sessionFile) || sessionFile
  const byAssistant = optimisticTuiRequests.get(key)
  if (byAssistant?.get(binding.assistantId)?.requestId !== binding.requestId) return
  byAssistant.delete(binding.assistantId)
  if (byAssistant.size === 0) optimisticTuiRequests.delete(key)
}

export interface TuiPersistedPromptMatch {
  index: number
  item: TimelineItem
}

/**
 * Find the persisted prompt row that may replace this request's optimistic echo in a
 * merged timeline: exact canonical payload attributed to this request by
 * `attributeTuiConsumptions` (anchor + ordinal baseline + finite-timestamp veto +
 * FIFO/retention across concurrent identical sends). Replacing the echo keeps the reply
 * visible exactly once. The match is a heuristic activity signal only: it may retire the
 * waiting notice inside the notice component, but it is never per-request delivery proof
 * (the row could be another client's identical send) and must never be worded as such.
 */
export function findTuiPersistedPrompt(
  items: readonly TimelineItem[],
  binding: Pick<TuiOptimisticSendBinding, 'payloadText' | 'lastEntryIdAtSend' | 'userPayloadCountAtSend' | 'tracking' | 'sessionFile'>,
): TuiPersistedPromptMatch | null {
  const payload = (
    binding.payloadText ||
    binding.tracking.snapshot.payloadText ||
    binding.tracking.snapshot.text
  ).trim()
  if (!payload) return null
  // Route through FIFO attribution (follow-up #3): the returned row must be the row
  // attributed to THIS request among all live trackings of the session (retained rows
  // excluded). A first-text-match must never clear this placeholder — the row may belong
  // to an earlier/foreign identical send, in which case this request stays honestly
  // pending (placeholder + notice state). An attributed row is a heuristic activity
  // signal for the notice lifecycle, never delivery proof wording.
  const allTrackings = binding.sessionFile ? trackingsFor(binding.sessionFile) : [binding.tracking]
  const retained = binding.sessionFile ? claimedPersistedUsersFor(binding.sessionFile) : []
  const claim = attributeTuiConsumptions(allTrackings, items, retained).get(binding.tracking.requestId)
  if (!claim) return null
  const item = items[claim.index]
  if (!item || item.type !== 'user-message' || item.text?.trim() !== payload) return null
  return { index: claim.index, item }
}
