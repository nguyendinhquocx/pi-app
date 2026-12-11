import { ipcClient } from '@renderer/lib/ipc-client'
import { throwIfIpcError } from '@renderer/lib/ipc-result'
import { useUIStore } from '@renderer/stores/ui-store'
import { currentSessionCapabilities } from '@renderer/lib/session-capabilities'
import { countAssistantReplies, countUserTextOccurrences, tuiDispositionOf } from '@renderer/lib/tui-send-notice'
import { useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'

export async function sendComposerPrompt(text: string): Promise<boolean> {
  const trimmed = text.trim()
  if (!trimmed) return false
  const capabilities = currentSessionCapabilities()
  const store = useUIStore.getState()
  let sessionFile = store.historySessionFile ?? undefined
  let sessionId = store.currentSessionId || ''
  if (store.pendingNewSessionPlaceholder && store.currentWorkspace) {
    const { materializePendingNewSession } = await import('@renderer/lib/new-session')
    sessionFile = await materializePendingNewSession(store.currentWorkspace, trimmed)
    sessionId = ''
  }
  const bind = throwIfIpcError(await ipcClient.invoke('prompt.send', {
    sessionId,
    sessionFile,
    text: trimmed,
    capabilities,
    // Stable idempotency id for the TUI-inject router dedupe (SPEC-2026-12-07 B3).
    requestId: typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `ipc-${Date.now()}`,
  }))
  const { afterPromptSent } = await import('@renderer/lib/after-prompt-sent')
  await afterPromptSent(bind)
  // Editor-less send (review panel): a routed TUI reply still records the §D notice so
  // the composer banner explains where the text went; aborted_before_start never entered
  // the transcript, so report failure and let the panel keep its text visible.
  const disposition = tuiDispositionOf(bind)
  if (disposition) {
    const file = useUIStore.getState().historySessionFile ?? sessionFile
    if (file) {
      useTuiSendNoticeStore.getState().setNotice(file, {
        kind: disposition,
        text: trimmed,
        sentAt: Date.now(),
        assistantCountAtSend: countAssistantReplies(useUIStore.getState().timelineItems ?? []),
        userTextCountAtSend: countUserTextOccurrences(useUIStore.getState().timelineItems ?? [], trimmed),
        warned: false,
      })
    }
    if (disposition === 'aborted_before_start') return false
  }
  return true
}
