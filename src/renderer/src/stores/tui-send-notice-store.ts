import { create } from 'zustand'
import { normalizeSessionFileKey } from '@renderer/lib/session-file-key'
import type { TuiDisposition } from '@renderer/lib/tui-send-notice'
import type { Segment, StagedImage } from '@renderer/features/composer/attachments'

/** Full pre-send snapshot kept with every send until it settles (text + rich segments + images). */
export interface TuiSendSnapshot {
  text: string
  segments: Segment[]
  stagedImages: StagedImage[]
}

/**
 * One in-flight or notice-bearing TUI send. Multiple sends can be outstanding for the same
 * session (a second scheduled send must not overwrite the first one's snapshot/notice).
 * `live` means the turn may still be running inside the TUI (Stop tracking); dismissing a
 * notice only hides it — live tracking settles on turn completion/consumption, not on
 * dismiss and not on the first streamed text (spec §D lifecycle).
 */
export interface TuiSendTracking {
  requestId: string
  kind: TuiDisposition
  snapshot: TuiSendSnapshot
  sentAt: number
  /** Id of the last assistant item at send time; identity (not count) anchors settle. */
  lastAssistantIdAtSend: string | null
  /** Occurrences of the snapshot text as a user item at send time; growth proves consumption. */
  userTextCountAtSend: number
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

/**
 * Per-session TUI-inject send tracking (SPEC-2026-12-07 §D), keyed like `retryingSessions`.
 * Renderer-memory only: an app restart loses trackings/notices — documented Phase-1
 * limitation; the turn inside the TUI is unaffected and the client simply stops knowing.
 */
interface TuiSendNoticeState {
  trackings: Record<string, TuiSendTracking[]>
  unknownResends: Record<string, TuiUnknownResend>
  addTracking: (sessionFile: string, tracking: TuiSendTracking) => void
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
  addTracking: (sessionFile, tracking) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      const list = (s.trackings[key] ?? []).filter((t) => t.requestId !== tracking.requestId)
      return { trackings: { ...s.trackings, [key]: [...list, tracking] } }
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
      const list = (s.trackings[key] ?? []).map((t) => (t.requestId === requestId && !t.warned ? { ...t, warned: true } : t))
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

/** True while any send for the session may still be running inside the TUI. */
export function hasLiveTracking(sessionFile: string | null | undefined): boolean {
  return trackingsFor(sessionFile).some((t) => t.live)
}

/** Unresolved unknown_state guard for the session, if any. */
export function unknownResendFor(sessionFile: string | null | undefined): TuiUnknownResend | null {
  if (!sessionFile) return null
  return useTuiSendNoticeStore.getState().unknownResends[tuiNoticeKey(sessionFile)] ?? null
}
