import { toast } from 'sonner'
import i18n from '@renderer/lib/i18n'
import { onExtensionUIRequest, onExtensionUIDismiss } from '@renderer/lib/ipc-client'
import { useExtensionUIStore, type ExtensionUIPending } from '@renderer/stores/extension-ui-store'
import { useUIStore } from '@renderer/stores/ui-store'
import { sessionFilesEqual } from '@renderer/lib/session-file-key'
import { shouldShowExtensionNotify } from '@renderer/lib/extension-notify-policy'
import { signalDesktopAlert } from '@renderer/lib/desktop-alerts'
import type { AskQuestionPayload } from '@renderer/features/extension-ui/questionnaire-dialog'
import { clearDrafts } from '@renderer/features/extension-ui/questionnaire-model'
import type { ImageReviewPayload } from '@renderer/features/extension-ui/image-review-dialog'
import { traceAudioRenderer } from '@renderer/lib/audio-trace'
import { alertTrace } from '@renderer/lib/alert-trace'
import {
  linkExtensionDialogToToolRow,
  reconcileAllStaleInteractiveToolRows,
  reconcileStaleInteractiveToolRows,
} from '@renderer/lib/extension-ui-tool-sync'

let started = false
const seenDialogIds = new Set<string>()
const INTERACTIVE_TOOL_NAMES = new Set(['ask_user_question', 'image_review'])

function pruneSeenIds(): void {
  if (seenDialogIds.size > 120) seenDialogIds.clear()
}

function sessionFileFromRaw(raw: Record<string, unknown>): string | undefined {
  return typeof raw.sessionFile === 'string' && raw.sessionFile ? raw.sessionFile : undefined
}

function rawToPending(raw: Record<string, unknown>): ExtensionUIPending | null {
  const id = raw.id as string
  const method = raw.method as string
  const sessionFile = sessionFileFromRaw(raw)
  if (method === 'custom' && raw.kind === 'ask_user_question') {
    const source = raw.source === 'tui-owner' ? 'tui-owner' : 'worker'
    const sessionKey = typeof raw.sessionKey === 'string' ? raw.sessionKey : undefined
    if (source === 'tui-owner' && (raw.schemaVersion !== 1 || !sessionKey)) return null
    if (raw.schemaVersion === 1 && source !== 'tui-owner') return null
    return {
      id,
      method: 'ask_user_question',
      questions: (raw.questions as AskQuestionPayload[]) || [],
      sessionFile: sessionFile ?? sessionKey,
      ...(source === 'tui-owner' ? { source, schemaVersion: 1 as const, sessionKey } : { source }),
    }
  }
  if (method === 'custom' && raw.kind === 'image_review') {
    return {
      id,
      method: 'image_review',
      payload: {
        image: (raw.image as string) || '',
        title: (raw.title as string) || i18n.t('common:extensionUi.imageReviewTitle'),
        question: (raw.question as string) || i18n.t('common:extensionUi.imageReviewQuestion'),
        context: raw.context as string | undefined,
        options: (Array.isArray(raw.options) && (raw.options as string[]).length > 0 ? raw.options as string[] : [
          i18n.t('common:extensionUi.imageReviewApprove'),
          i18n.t('common:extensionUi.imageReviewNeedsChanges'),
          i18n.t('common:extensionUi.imageReviewRedo'),
          i18n.t('common:cancel'),
        ]),
        allowFeedback: raw.allowFeedback !== false,
      },
      sessionFile,
    }
  }
  if (method === 'select') {
    return {
      id,
      method: 'select',
      title: raw.title as string,
      options: (raw.options as string[]) || [],
      sessionFile,
    }
  }
  if (method === 'confirm') {
    return {
      id,
      method: 'confirm',
      title: raw.title as string,
      message: raw.message as string,
      sessionFile,
    }
  }
  if (method === 'input') {
    return {
      id,
      method: 'input',
      title: raw.title as string,
      placeholder: raw.placeholder as string | undefined,
      sessionFile,
    }
  }
  return null
}

export function clearExtensionDialogDedupe(): void {
  seenDialogIds.clear()
}

/** Worker 侧对话框超时/中止或 compaction 开始时，清理 Renderer 悬挂状态 */
export function dismissExtensionDialogState(
  id?: string,
  meta?: { source?: 'worker' | 'tui-owner'; outcome?: string },
): void {
  const st = useExtensionUIStore.getState()
  const activeId = st.activePending?.id
  const suspendedId = st.suspended?.requestId
  const tuiSuspendedMatch = id ? Object.values(st.tuiSuspended).some((item) => item.requestId === id) : false
  if (id && activeId !== id && suspendedId !== id && !tuiSuspendedMatch) return
  if (id) {
    seenDialogIds.delete(id)
    // Ownership loss is terminal but the draft is user data: keep it (mirrors the ack path)
    // and tell the owner why the form closed instead of silently discarding their answers.
    if (meta?.source === 'tui-owner' && meta?.outcome === 'not_owner') {
      toast.error(i18n.t('common:askSessionOwnerChanged'))
    } else {
      clearDrafts(id)
    }
  }
  if (!id) {
    st.clearAllDialogs()
    return
  }
  st.dismissById(id)
}

/** 只注册一次 IPC 监听，避免 StrictMode 双挂载导致重复 toast / 双提示音 */
export function ensureExtensionUIChannel(): void {
  if (started) return
  started = true

  onExtensionUIDismiss((payload) => {
    if (payload.type === 'extension-ui-dismiss-all') {
      seenDialogIds.clear()
      useExtensionUIStore.getState().clearAllDialogs()
      reconcileAllStaleInteractiveToolRows()
      return
    }
    if (payload.type === 'extension-ui-dismiss' && payload.id) {
      const before = useExtensionUIStore.getState()
      const isTui =
        (before.activePending?.id === payload.id && before.activePending.method === 'ask_user_question' && before.activePending.source === 'tui-owner') ||
        Object.values(before.tuiSuspended).some((item) => item.requestId === payload.id)
      dismissExtensionDialogState(payload.id, { source: payload.source, outcome: payload.outcome })
      if (!isTui) reconcileStaleInteractiveToolRows(payload.id)
    }
  })

  onExtensionUIRequest((raw) => {
    const req = raw as Record<string, unknown>
    const method = req.method as string

    if (method === 'notify') {
      const t = (req.notifyType as string) || 'info'
      const msg = req.message as string
      traceAudioRenderer('extension-ui.notify', { notifyType: t, msg: msg?.slice(0, 120) })
      const show = shouldShowExtensionNotify(msg, t)
      alertTrace('extension notify', { notifyType: t, show, msg: msg?.slice(0, 120) })
      if (!show) return
      const running = useUIStore.getState().runState.status === 'running'
      if (!running && t !== 'error') {
        alertTrace('skip notify toast (not running)', { notifyType: t })
        return
      }
      alertTrace('sonner toast (Windows may also play a system sound, != the settings sound)', { notifyType: t })
      traceAudioRenderer('extension-ui.toast', { notifyType: t, msg: msg?.slice(0, 120) })
      if (t === 'error') toast.error(msg)
      else if (t === 'warning') toast.warning(msg)
      else toast.info(msg)
      return
    }

    const p = rawToPending(req)
    if (!p) return

    // Dialog requests (select/confirm/input/custom) must always be shown, even when
    // the agent is not running — pi-rewind and other extensions call ui.select()/confirm()
    // during session_before_tree / session_before_fork which happen outside agent turns.
    if (seenDialogIds.has(p.id)) return
    seenDialogIds.add(p.id)
    pruneSeenIds()

    traceAudioRenderer('extension-ui.dialog', { method: p.method, id: p.id })
    const viewFile = useUIStore.getState().historySessionFile
    const isTuiOwner = p.method === 'ask_user_question' && p.source === 'tui-owner'
    const isBackground = isTuiOwner
      ? !viewFile || !sessionFilesEqual(p.sessionKey || p.sessionFile, viewFile)
      : !!p.sessionFile && !!viewFile && !sessionFilesEqual(p.sessionFile, viewFile)
    if (isBackground) {
      useExtensionUIStore.getState().setActivePending(p)
      useExtensionUIStore.getState().suspendActive({ background: true })
    } else {
      useExtensionUIStore.getState().setActivePending(p)
    }
    if (INTERACTIVE_TOOL_NAMES.has(p.method) && !isTuiOwner) {
      linkExtensionDialogToToolRow(p.id, p.method)
    }

    const body =
      p.method === 'image_review'
        ? p.payload.title || i18n.t('common:extensionUi.imageReviewTitle')
        : p.method === 'ask_user_question'
          ? i18n.t('common:extensionUi.extensionQuestion')
          : p.method === 'confirm' || p.method === 'select' || p.method === 'input'
            ? p.title || i18n.t('common:extensionUi.needsYourAction')
            : i18n.t('common:extensionUi.needsYourAction')
    // Desktop alert only when running (idle dialog doesn't need system notification)
    if (useUIStore.getState().runState.status === 'running') {
      void signalDesktopAlert('extension_ui', {
        title: i18n.t('common:extensionUi.waitingTitle'),
        body,
      })
    }
  })
}