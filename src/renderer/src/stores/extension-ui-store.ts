import { create } from 'zustand'
import { ipcClient } from '@renderer/lib/ipc-client'
import { useUIStore } from '@renderer/stores/ui-store'
import { normalizeSessionFileKey, sessionFilesEqual } from '@renderer/lib/session-file-key'
import type { AskQuestionPayload } from '@renderer/features/extension-ui/questionnaire-dialog'
import type { ImageReviewPayload } from '@renderer/features/extension-ui/image-review-dialog'

export type ExtensionUIPending =
  | { id: string; method: 'ask_user_question'; questions: AskQuestionPayload[]; sessionFile?: string; source?: 'worker' | 'tui-owner'; schemaVersion?: 1; sessionKey?: string }
  | { id: string; method: 'select'; title: string; options: string[]; sessionFile?: string }
  | { id: string; method: 'confirm'; title: string; message: string; sessionFile?: string }
  | { id: string; method: 'input'; title: string; placeholder?: string; sessionFile?: string }
  | { id: string; method: 'image_review'; payload: ImageReviewPayload; sessionFile?: string }

export type ExtensionUISuspended = {
  requestId: string
  pending: ExtensionUIPending
  toolCallId?: string
  toolName?: string
  timelineItemId?: string
  background?: boolean
  suspendedAt: number
}

export type TuiSuspendedAsk = {
  requestId: string
  sessionKey: string
  pending: Extract<ExtensionUIPending, { method: 'ask_user_question' }>
  suspendedAt: number
}

export type TuiSubmissionState = {
  phase: 'OPEN' | 'SUBMITTING' | 'UNKNOWN'
  submissionId?: string
  result?: unknown
  status?: string
  retryAfterMs?: number
  retryAfterUntil?: number
}

export function extensionUiTuiRequestKey(sessionKey: string, requestId: string): string {
  return `${normalizeSessionFileKey(sessionKey) || sessionKey}\u0000${requestId}`
}

type ExtensionUIState = {
  activePending: ExtensionUIPending | null
  suspended: ExtensionUISuspended | null
  tuiSuspended: Record<string, TuiSuspendedAsk>
  tuiSubmissions: Record<string, TuiSubmissionState>
  setTuiSubmission: (sessionKey: string, requestId: string, state: TuiSubmissionState) => void
  getTuiSubmission: (sessionKey: string, requestId: string) => TuiSubmissionState | undefined
  setActivePending: (p: ExtensionUIPending | null) => void
  suspendActive: (meta: { toolCallId?: string; toolName?: string; timelineItemId?: string; background?: boolean }) => void
  suspendTuiActive: () => void
  resumeTuiSuspended: (sessionKey: string, requestId: string) => void
  resumeSuspended: () => void
  clearAfterRespond: () => void
  cancelForSession: (sessionFile: string | null) => void
  clearAllDialogs: () => void
  dismissById: (id: string) => void
  parkForSessionSwitch: () => void
  restoreForSession: (sessionFile: string) => void
  resetForSessionContext: () => void
  pruneStaleSuspension: () => void
}

/** 仅全屏弹窗打开时阻塞（挂起后已关弹窗，可发消息、可切会话） */
function hasOpenExtensionDialog(): boolean {
  return useExtensionUIStore.getState().activePending != null
}

function pruneStaleSuspension(): void {
  const { activePending, suspended } = useExtensionUIStore.getState()
  if (activePending) return
  if (!suspended) return
  if (suspended.background) return
  const items = useUIStore.getState().timelineItems
  const tid = suspended.timelineItemId
  if (!tid) {
    useExtensionUIStore.setState({ suspended: null })
    return
  }
  const row = items.find((i) => i.id === tid)
  if (!row?.extensionUiSuspended) useExtensionUIStore.setState({ suspended: null })
}

function pendingSessionFile(pending: ExtensionUIPending | null | undefined): string | undefined {
  return pending?.sessionFile
}

function syncWaitingUi(sessionFile: string | undefined, waiting: boolean): void {
  const file = sessionFile || useUIStore.getState().historySessionFile
  if (!file) return
  useUIStore.getState().setSessionWaitingUi(file, waiting)
}

function cancelPendingDialog(reason: string): void {
  const { activePending, suspended } = useExtensionUIStore.getState()
  const id = activePending?.id ?? suspended?.requestId
  if (id) void ipcClient.invoke('extension.cancelUI', { id, reason }).catch(() => {})
}

export const useExtensionUIStore = create<ExtensionUIState>((set, get) => ({
  activePending: null,
  suspended: null,
  tuiSuspended: {},
  tuiSubmissions: {},

  setTuiSubmission: (sessionKey, requestId, submission) => {
    const key = extensionUiTuiRequestKey(sessionKey, requestId)
    set((state) => ({ tuiSubmissions: { ...state.tuiSubmissions, [key]: submission } }))
  },

  getTuiSubmission: (sessionKey, requestId) => get().tuiSubmissions[extensionUiTuiRequestKey(sessionKey, requestId)],

  setActivePending: (p) => {
    const prev = get().activePending
    if (prev && (!p || prev.id !== p.id)) {
      if (prev.method === 'ask_user_question' && prev.source === 'tui-owner') get().suspendTuiActive()
      else if (p?.method === 'ask_user_question' && p.source === 'tui-owner') get().suspendActive({})
      else syncWaitingUi(pendingSessionFile(prev), false)
    }
    if (p) syncWaitingUi(pendingSessionFile(p), true)
    set({ activePending: p })
  },

  suspendActive: (meta) => {
    const active = get().activePending
    if (!active) return
    if (active.method === 'ask_user_question' && active.source === 'tui-owner' && (active.sessionFile || active.sessionKey)) {
      get().suspendTuiActive()
      return
    }
    syncWaitingUi(pendingSessionFile(active), true)
    const parked = get().suspended
    const next: ExtensionUISuspended = {
      requestId: active.id,
      pending: active,
      toolCallId: meta.toolCallId,
      toolName: meta.toolName,
      timelineItemId: meta.timelineItemId,
      background: meta.background === true || (!meta.timelineItemId && !!active.sessionFile),
      suspendedAt: Date.now(),
    }
    const keepParked =
      parked && parked.requestId !== next.requestId && parked.background === true ? parked : null
    set({
      activePending: null,
      suspended: next.background || !keepParked ? next : keepParked,
    })
  },

  suspendTuiActive: () => {
    const active = get().activePending
    if (active?.method !== 'ask_user_question' || active.source !== 'tui-owner') return
    const sessionKey = active.sessionKey || active.sessionFile
    if (!sessionKey) return
    const key = extensionUiTuiRequestKey(sessionKey, active.id)
    const next: TuiSuspendedAsk = { requestId: active.id, sessionKey, pending: active, suspendedAt: Date.now() }
    syncWaitingUi(sessionKey, true)
    set((state) => ({ activePending: null, tuiSuspended: { ...state.tuiSuspended, [key]: next } }))
  },

  resumeTuiSuspended: (sessionKey, requestId) => {
    const key = extensionUiTuiRequestKey(sessionKey, requestId)
    const s = get().tuiSuspended[key]
    if (!s || get().activePending) return
    syncWaitingUi(s.sessionKey, true)
    set((state) => {
      const tuiSuspended = { ...state.tuiSuspended }
      delete tuiSuspended[key]
      return { activePending: s.pending, tuiSuspended }
    })
  },

  resumeSuspended: () => {
    const s = get().suspended
    if (!s) return
    syncWaitingUi(pendingSessionFile(s.pending), true)
    set({ activePending: s.pending, suspended: null })
  },

  clearAfterRespond: () => {
    const { activePending, suspended, tuiSuspended } = get()
    syncWaitingUi(pendingSessionFile(activePending), false)
    const keep =
      suspended &&
      suspended.background &&
      (!activePending || suspended.requestId !== activePending.id)
        ? suspended
        : null
    if (!keep) syncWaitingUi(pendingSessionFile(suspended?.pending), false)
    const nextTuiSuspended = { ...tuiSuspended }
    const nextTuiSubmissions = { ...get().tuiSubmissions }
    if (activePending?.method === 'ask_user_question' && activePending.source === 'tui-owner') {
      const key = extensionUiTuiRequestKey(activePending.sessionKey || activePending.sessionFile || '', activePending.id)
      delete nextTuiSuspended[key]
      delete nextTuiSubmissions[key]
    }
    set({ activePending: null, suspended: keep, tuiSuspended: nextTuiSuspended, tuiSubmissions: nextTuiSubmissions })
  },

  cancelForSession: (sessionFile) => {
    const { activePending, suspended } = get()
    const pending = [activePending, suspended?.pending].filter(
      (p): p is ExtensionUIPending => !!p && !(p.method === 'ask_user_question' && p.source === 'tui-owner') && (!p.sessionFile || sessionFilesEqual(p.sessionFile, sessionFile)),
    )
    for (const id of new Set(pending.map((p) => p.id))) {
      void ipcClient.invoke('extension.cancelUI', { id, reason: 'user-abort' }).catch(() => {})
      get().dismissById(id)
    }
  },

  pruneStaleSuspension: () => pruneStaleSuspension(),

  clearAllDialogs: () => {
    const { activePending, suspended } = get()
    if (activePending?.method === 'ask_user_question' && activePending.source === 'tui-owner') get().suspendTuiActive()
    else syncWaitingUi(pendingSessionFile(activePending || suspended?.pending), false)
    set({ activePending: null, suspended: null })
  },

  dismissById: (id) => {
    const { activePending, suspended, tuiSuspended } = get()
    if (activePending?.id === id) {
      syncWaitingUi(pendingSessionFile(activePending), false)
      if (activePending.method === 'ask_user_question' && activePending.source === 'tui-owner') {
        const sessionKey = activePending.sessionKey || activePending.sessionFile || ''
        const tuiSubmissions = { ...get().tuiSubmissions }
        delete tuiSubmissions[extensionUiTuiRequestKey(sessionKey, id)]
        set({ activePending: null, tuiSubmissions })
      } else set({ activePending: null })
      return
    }
    if (suspended?.requestId === id) {
      syncWaitingUi(pendingSessionFile(suspended.pending), false)
      set({ suspended: null })
      return
    }
    const match = Object.entries(tuiSuspended).find(([, item]) => item.requestId === id)
    if (match) {
      syncWaitingUi(match[1].sessionKey, false)
      const next = { ...tuiSuspended }
      delete next[match[0]]
      const tuiSubmissions = { ...get().tuiSubmissions }
      delete tuiSubmissions[match[0]]
      set({ tuiSuspended: next, tuiSubmissions: tuiSubmissions })
    }
  },

  parkForSessionSwitch: () => {
    const active = get().activePending
    if (!active) return
    if (active.method === 'ask_user_question' && active.source === 'tui-owner') get().suspendTuiActive()
    else get().suspendActive({})
  },

  restoreForSession: (sessionFile: string) => {
    const s = get().suspended
    if (!s) return
    if (s.pending.sessionFile && !sessionFilesEqual(s.pending.sessionFile, sessionFile)) return
    get().resumeSuspended()
  },

  resetForSessionContext: () => {
    const { activePending, suspended } = get()
    const tuiActive = activePending?.method === 'ask_user_question' && activePending.source === 'tui-owner'
    if (tuiActive) {
      get().suspendTuiActive()
      syncWaitingUi(pendingSessionFile(activePending), true)
    } else {
      const pendingFile = pendingSessionFile(activePending || suspended?.pending)
      cancelPendingDialog('session-reset')
      syncWaitingUi(pendingFile, false)
    }
    set({ activePending: null, ...(tuiActive ? {} : { suspended: null }) })
    void import('@renderer/lib/extension-ui-channel').then((m) => m.clearExtensionDialogDedupe())
  },
}))

export function extensionUiBlocksComposer(): boolean {
  pruneStaleSuspension()
  if (!hasOpenExtensionDialog()) return false
  const running = useUIStore.getState().runState.status === 'running'
  // 无弹窗宿主可渲染的 pending（如 Worker 已超时 resolve）不应阻塞
  const p = useExtensionUIStore.getState().activePending
  if (!p) return false
  if (!running) return false
  return true
}

