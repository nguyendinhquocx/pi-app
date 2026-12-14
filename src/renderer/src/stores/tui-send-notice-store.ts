import { create } from 'zustand'
import { normalizeSessionFileKey } from '@renderer/lib/session-file-key'
import type { TuiDisposition } from '@renderer/lib/tui-send-notice'
import type { Segment, StagedImage } from '@renderer/features/composer/attachments'

/** Full pre-send snapshot kept while the tracking lives (text + rich segments + images). */
export interface TuiSendSnapshot {
  /** Display text (attachment chips omitted) — used for notices and unknown-resend matching. */
  text: string
  /** Canonical prompt payload actually sent/persisted (attachment refs included) — attribution text. */
  payloadText?: string
  segments: Segment[]
  stagedImages: StagedImage[]
}

/**
 * One in-flight or notice-bearing TUI send. Multiple sends can be outstanding for the same
 * session (a second scheduled send must not overwrite the first one's snapshot/notice).
 * `live` means the turn may still be running inside the TUI (Stop tracking); dismissing a
 * notice only hides it. A live tracking retires quietly on heuristic timeline activity
 * (attributed row + following completion — never proof this send ran, and no guard is
 * armed), escalates to the missing-activity warning when no related activity appears
 * (dismissing that warning ends it and arms the unknown-resend guard), or ends via
 * dismiss for terminal kinds (spec §D lifecycle).
 */
export interface TuiSendTracking {
  requestId: string
  kind: TuiDisposition
  snapshot: TuiSendSnapshot
  sentAt: number
  /** Id of the last assistant item at send time (diagnostic anchor; never settles — see header). */
  lastAssistantIdAtSend: string | null
  /** Occurrences of the snapshot text as a user item at send time; growth feeds FIFO attribution. */
  userTextCountAtSend: number
  /**
   * sessionEntryId of the very last timeline item at send time (branch-order anchor).
   * Persisted rows at/before it predate this send; rows after it may be attributed to
   * this send — subject to FIFO attribution against earlier concurrent sends (F3).
   * Optional for trackings minted before this field existed.
   */
  lastEntryIdAtSend?: string | null
  warned: boolean
  noticeVisible: boolean
  live: boolean
}

/** An unresolved unknown_state outcome guarding the next same-text resend (spec §D). */
export interface TuiUnknownResend {
  requestId: string
  snapshot: TuiSendSnapshot
  at: number
}

/** Upper bound of retained claimed-row keys per session (FIFO eviction). */
const MAX_CLAIMED_PERSISTED_USERS = 1_000

/**
 * Per-session TUI-inject send tracking (SPEC-2026-12-07 §D), keyed like `retryingSessions`.
 * Renderer-memory only: an app restart loses trackings/notices — documented Phase-1
 * limitation; the turn inside the TUI is unaffected and the client simply stops knowing.
 */
interface TuiSendNoticeState {
  trackings: Record<string, TuiSendTracking[]>
  unknownResends: Record<string, TuiUnknownResend>
  /**
   * Persisted user-row keys already consumed for TIMELINE RENDERING by an earlier send
   * that has since left `trackings` (F3 retention) — accounting only, never delivery
   * proof. Without this, a queued identical followUp could re-claim the earlier send's
   * row the moment that send leaves and have its placeholder replaced by that row.
   * Keyed by session like trackings.
   */
  claimedPersistedUsers: Record<string, string[]>
  addTracking: (sessionFile: string, tracking: TuiSendTracking) => void
  claimPersistedUser: (sessionFile: string, itemKey: string) => void
  settleTracking: (sessionFile: string, requestId: string) => void
  dismissNotice: (sessionFile: string, requestId: string) => void
  markWarned: (sessionFile: string, requestId: string) => void
  setUnknownResend: (sessionFile: string, unknown: TuiUnknownResend) => void
  clearUnknownResend: (sessionFile: string) => void
}

export function tuiNoticeKey(sessionFile: string): string {
  return normalizeSessionFileKey(sessionFile) || sessionFile
}

export const useTuiSendNoticeStore = create<TuiSendNoticeState>()((set) => ({
  trackings: {},
  unknownResends: {},
  claimedPersistedUsers: {},
  addTracking: (sessionFile, tracking) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      const list = (s.trackings[key] ?? []).filter((t) => t.requestId !== tracking.requestId)
      return { trackings: { ...s.trackings, [key]: [...list, tracking] } }
    }),
  claimPersistedUser: (sessionFile, itemKey) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      const existing = s.claimedPersistedUsers[key] ?? []
      // `index:` keys are positional fallbacks for id-less rows — retaining one could
      // block an unrelated row that later lands at the same index, so never retain it.
      if (!itemKey || itemKey.startsWith('index:') || existing.includes(itemKey)) return s
      const next = [...existing, itemKey]
      return {
        claimedPersistedUsers: {
          ...s.claimedPersistedUsers,
          [key]: next.length > MAX_CLAIMED_PERSISTED_USERS ? next.slice(-MAX_CLAIMED_PERSISTED_USERS) : next,
        },
      }
    }),
  settleTracking: (sessionFile, requestId) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      const list = (s.trackings[key] ?? []).filter((t) => t.requestId !== requestId)
      if (list.length === (s.trackings[key] ?? []).length) return s
      const trackings = { ...s.trackings }
      if (list.length) trackings[key] = list
      else delete trackings[key]
      return { trackings }
    }),
  dismissNotice: (sessionFile, requestId) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      const list = (s.trackings[key] ?? []).map((t) => (t.requestId === requestId ? { ...t, noticeVisible: false } : t))
      return { trackings: { ...s.trackings, [key]: list } }
    }),
  markWarned: (sessionFile, requestId) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      // Resurface the notice: a send the user early-dismissed must still be able to
      // report "cannot verify" when the bounded warn window expires — never a silent
      // zombie (hidden notice, live Stop, no path to acknowledge).
      const list = (s.trackings[key] ?? []).map((t) =>
        t.requestId === requestId && !t.warned ? { ...t, warned: true, noticeVisible: true } : t,
      )
      return { trackings: { ...s.trackings, [key]: list } }
    }),
  setUnknownResend: (sessionFile, unknown) =>
    set((s) => ({ unknownResends: { ...s.unknownResends, [tuiNoticeKey(sessionFile)]: unknown } })),
  clearUnknownResend: (sessionFile) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      if (!(key in s.unknownResends)) return s
      const unknownResends = { ...s.unknownResends }
      delete unknownResends[key]
      return { unknownResends }
    }),
}))

/** All trackings for a session (normalized-key lookup). */
export function trackingsFor(sessionFile: string | null | undefined): TuiSendTracking[] {
  if (!sessionFile) return []
  return useTuiSendNoticeStore.getState().trackings[tuiNoticeKey(sessionFile)] ?? []
}

/** Persisted user-row keys already consumed for timeline rendering by earlier sends of this session. */
export function claimedPersistedUsersFor(sessionFile: string | null | undefined): string[] {
  if (!sessionFile) return []
  return useTuiSendNoticeStore.getState().claimedPersistedUsers[tuiNoticeKey(sessionFile)] ?? []
}

/** True while any send for the session may still be running inside the TUI. */
export function hasLiveTracking(sessionFile: string | null | undefined): boolean {
  return trackingsFor(sessionFile).some((t) => t.live)
}

/** Unresolved unknown_state guard for the session, if any. */
export function unknownResendFor(sessionFile: string | null | undefined): TuiUnknownResend | null {
  if (!sessionFile) return null
  return useTuiSendNoticeStore.getState().unknownResends[tuiNoticeKey(sessionFile)] ?? null
}
