import { ipcClient } from '@renderer/lib/ipc-client'
import { throwIfIpcError } from '@renderer/lib/ipc-result'
import { useUIStore } from '@renderer/stores/ui-store'
import { currentSessionCapabilities } from '@renderer/lib/session-capabilities'
import { countUserTextOccurrences, lastAssistantId, tuiDispositionOf } from '@renderer/lib/tui-send-notice'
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
  // Snapshot the send's identity + settle baselines BEFORE the request flies: the user may
  // switch sessions while IPC is in flight, and a reply landing before the ack must still
  // count for this send (not whichever session is viewed when the ack returns).
  const targetFile = sessionFile
  const lastAssistantIdAtSend = lastAssistantId(useUIStore.getState().timelineItems ?? [])
  const userTextCountAtSend = countUserTextOccurrences(useUIStore.getState().timelineItems ?? [], trimmed)
  const requestId = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `ipc-${Date.now()}`
  const bind = throwIfIpcError(await ipcClient.invoke('prompt.send', {
    sessionId,
    sessionFile,
    text: trimmed,
    capabilities,
    // Stable idempotency id for the TUI-inject router dedupe (SPEC-2026-12-07 B3).
    requestId,
  }))
  const disposition = tuiDispositionOf(bind)
  if (disposition && targetFile) {
    useTuiSendNoticeStore.getState().addTracking(targetFile, {
      requestId,
      kind: disposition,
      snapshot: { text: trimmed, segments: [{ type: 'text', text: trimmed }], stagedImages: [] },
      sentAt: Date.now(),
      lastAssistantIdAtSend,
      userTextCountAtSend,
      warned: false,
      noticeVisible: true,
      live: disposition === 'scheduled' || disposition === 'steered' || disposition === 'followUp-queued',
    })
  }
  // Display sync only applies to the session the send targeted; if the view moved on,
  // the bind's model display must not stomp the newly viewed session.
  const stillHere = !targetFile || useUIStore.getState().historySessionFile === targetFile
  if (stillHere) {
    const { afterPromptSent } = await import('@renderer/lib/after-prompt-sent')
    await afterPromptSent(bind)
  }
  // Editor-less send (review panel): a routed TUI reply records the §D tracking under the
  // TARGET session even after a view switch; aborted_before_start never entered the
  // transcript, so report failure and let the panel keep its text visible.
  if (disposition === 'aborted_before_start') return false
  return true
}
