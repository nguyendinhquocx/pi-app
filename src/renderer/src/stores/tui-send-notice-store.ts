import { create } from 'zustand'
import { normalizeSessionFileKey } from '@renderer/lib/session-file-key'
import type { TuiDisposition } from '@renderer/lib/tui-send-notice'

export interface TuiSendNotice {
  kind: TuiDisposition
  /** Original user text, kept for steered/followUp notices (spec §D draft column). */
  text: string
  sentAt: number
  /** Assistant-reply count in the timeline at send time; drives clear/warn transitions. */
  assistantCountAtSend: number
  /** Occurrences of `text` as a user item at send time; growth proves followUp consumption. */
  userTextCountAtSend: number
  warned: boolean
}

/**
 * Per-session TUI-inject send notices (SPEC-2026-12-07 §D), keyed like `retryingSessions`.
 * Renderer-memory only: an app restart loses the notice — documented Phase-1 limitation,
 * the turn inside the TUI is unaffected and the client simply no longer knows about it.
 */
interface TuiSendNoticeState {
  notices: Record<string, TuiSendNotice>
  setNotice: (sessionFile: string, notice: TuiSendNotice) => void
  clearNotice: (sessionFile: string) => void
  markWarned: (sessionFile: string) => void
}

export function tuiNoticeKey(sessionFile: string): string {
  return normalizeSessionFileKey(sessionFile) || sessionFile
}

export const useTuiSendNoticeStore = create<TuiSendNoticeState>()((set) => ({
  notices: {},
  setNotice: (sessionFile, notice) =>
    set((s) => ({ notices: { ...s.notices, [tuiNoticeKey(sessionFile)]: notice } })),
  clearNotice: (sessionFile) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      if (!(key in s.notices)) return s
      const notices = { ...s.notices }
      delete notices[key]
      return { notices }
    }),
  markWarned: (sessionFile) =>
    set((s) => {
      const key = tuiNoticeKey(sessionFile)
      const cur = s.notices[key]
      if (!cur || cur.warned) return s
      return { notices: { ...s.notices, [key]: { ...cur, warned: true } } }
    }),
}))

/** Notice currently relevant to a session file (normalized-key lookup). */
export function tuiNoticeFor(sessionFile: string | null | undefined): TuiSendNotice | null {
  if (!sessionFile) return null
  return useTuiSendNoticeStore.getState().notices[tuiNoticeKey(sessionFile)] ?? null
}
