import { ipcClient } from '@renderer/lib/ipc-client'
import { throwIfIpcError } from '@renderer/lib/ipc-result'
import { useUIStore } from '@renderer/stores/ui-store'
import { currentSessionCapabilities } from '@renderer/lib/session-capabilities'
import { countPersistedUserTextOccurrences, lastAssistantId, tuiDispositionOf } from '@renderer/lib/tui-send-notice'

let fallbackIpcRequestSeq = 0

function newIpcRequestId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  fallbackIpcRequestSeq += 1
  return `ipc-${Date.now()}-${fallbackIpcRequestSeq}-${Math.random().toString(36).slice(2, 10)}`
}
import { useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'

// One editor-less send at a time: a double-click must not materialize twice
// or deliver the same review prompt twice (the composer lane has its own guard).
let composerPromptInFlight = false

export async function sendComposerPrompt(text: string): Promise<boolean> {
  if (composerPromptInFlight) return false
  composerPromptInFlight = true
  try {
    return await sendComposerPromptLocked(text)
  } finally {
    composerPromptInFlight = false
  }
}

async function sendComposerPromptLocked(text: string): Promise<boolean> {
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
  } else if (sessionFile) {
    // Same promoted-session retry as the composer lane: a first send whose
    // model/thinking apply failed left the session created but unconfigured;
    // re-run that pending apply before prompting, never skip straight to send.
    const newSessionModule = await import('@renderer/lib/new-session')
    if (typeof newSessionModule.applyPendingDraftModel === 'function') {
      await newSessionModule.applyPendingDraftModel(sessionFile)
    }
  }
  // Snapshot the send's identity + settle baselines BEFORE the request flies: the user may
  // switch sessions while IPC is in flight, and a reply landing before the ack must still
  // count for this send (not whichever session is viewed when the ack returns).
  const targetFile = sessionFile
  const itemsAtSend = useUIStore.getState().timelineItems ?? []
  const lastAssistantIdAtSend = lastAssistantId(itemsAtSend)
  const lastEntryIdAtSend =
    [...itemsAtSend].reverse().find((item) => item.sessionEntryId)?.sessionEntryId ?? null
  const userTextCountAtSend = countPersistedUserTextOccurrences(itemsAtSend, trimmed)
  // Send-initiation time (before IPC): a persisted row timestamped while the ack was
  // in flight must not be vetoed as pre-send by a post-ack clock reading.
  const sentAt = Date.now()
  const requestId = newIpcRequestId()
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
      snapshot: { text: trimmed, payloadText: trimmed, segments: [{ type: 'text', text: trimmed }], stagedImages: [] },
      sentAt,
      lastAssistantIdAtSend,
      lastEntryIdAtSend,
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
