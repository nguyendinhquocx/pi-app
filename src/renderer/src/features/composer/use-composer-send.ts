import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ipcClient } from '@renderer/lib/ipc-client'
import { throwIfIpcError } from '@renderer/lib/ipc-result'
import { useUIStore } from '@renderer/stores/ui-store'
import { executeSlashCommand, isExecutableBuiltin } from './slash-exec'
import { renderRichFromSegments, serializeRichInput, type AttachmentMeta, type Segment, type StagedImage } from './attachments'
import { segmentsToPromptPayload } from './attachment-text'
import { routeDesktopSlashBeforeSend } from '@renderer/lib/slash-desktop-router'
import { abortAgentTurn, isComposerAbortCooldown } from '@renderer/lib/composer-abort'
import { extensionUiBlocksComposer, useExtensionUIStore } from '@renderer/stores/extension-ui-store'
import type { useComposerInputHistory } from './use-composer-input-history'
import { currentSessionCapabilities } from '@renderer/lib/session-capabilities'
import { getSessionNavigationToken, isSessionNavigationCurrent } from '@renderer/lib/session-navigation'
import { sessionFilesEqual } from '@renderer/lib/session-file-key'
import { bindOptimisticSendToTui } from '@renderer/lib/tui-optimistic-send'
import { countPersistedUserTextOccurrences, lastAssistantId, tuiDispositionOf, tuiErrorToastKey } from '@renderer/lib/tui-send-notice'
import { hasLiveTracking, unknownResendFor, useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'
import {
  composerDraftContextKey,
  readTransientComposerDraft,
  readTransientComposerImages,
  rememberTransientComposerDraft,
  rememberTransientComposerImages,
} from './composer-transient-draft'

let fallbackIpcRequestSeq = 0

function newIpcRequestId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  fallbackIpcRequestSeq += 1
  return `ipc-${Date.now()}-${fallbackIpcRequestSeq}-${Math.random().toString(36).slice(2, 10)}`
}

export function useComposerSend(opts: {
  editorRef: React.RefObject<HTMLDivElement | null>
  text: string
  attachments: { path: string }[]
  /** 已暂存、未发送的图片（不在编辑器里）。 */
  stagedImages: StagedImage[]
  setStagedImages: React.Dispatch<React.SetStateAction<StagedImage[]>>
  updateFromEditor: () => void
  clearEditor: () => void
  setContent: (plain: string) => void
  inputHistory: ReturnType<typeof useComposerInputHistory>
  refreshCommands: () => Promise<void>
  showComposerStop: boolean
  isRunning: boolean
}) {
  const { t } = useTranslation()
  const sendingRef = useRef(false)
  const {
    editorRef,
    text,
    stagedImages,
    setStagedImages,
    updateFromEditor,
    clearEditor,
    setContent,
    inputHistory,
    refreshCommands,
    showComposerStop,
    isRunning,
  } = opts

  const sendCurrent = useCallback(
    async (queueOpts?: { queue?: 'steer' | 'followUp' }) => {
      if (sendingRef.current) return
      sendingRef.current = true
      // Snapshot the switches the user sees now: sending a new chat creates its session file
      // before the prompt goes out, and the draft's switches move to it.
      const capabilities = currentSessionCapabilities()
      try {
        if (extensionUiBlocksComposer()) {
          toast.message(t('composer:toast.completeExtensionFirst'))
          return
        }
        const el = editorRef.current
        if (!el) return
        const { displayText, payload, attachments: atts, segments } = serializeRichInput(el)
        const inlinePaths = new Set(atts.map((a) => a.path))
        const extraStaged = stagedImages.filter((img) => !inlinePaths.has(img.path))
        const stagedSegments: Segment[] = extraStaged.map((img) => ({
          type: 'file',
          attachment: { path: img.path, name: img.name, kind: 'image' },
        }))
        const allSegments = stagedSegments.length ? [...segments, ...stagedSegments] : segments
        const allAtts: AttachmentMeta[] = stagedSegments.length
          ? [...atts, ...stagedSegments.map((s) => (s as { attachment: AttachmentMeta }).attachment)]
          : atts
        const promptText = stagedSegments.length ? segmentsToPromptPayload(allSegments) : payload
        const stagedSnapshot = stagedImages
        const trimmed = displayText.trim()
        if (!trimmed && allAtts.length === 0) return
        const store = useUIStore.getState()
        const creationOrigin = { state: store, navigationToken: getSessionNavigationToken() }
        const ownsSourceView = () => {
          const current = useUIStore.getState()
          return isSessionNavigationCurrent(creationOrigin.navigationToken) &&
            current.currentWorkspace === store.currentWorkspace &&
            current.currentSessionId === store.currentSessionId &&
            current.historySessionFile === store.historySessionFile
        }
        if (allAtts.length === 0 && isExecutableBuiltin(trimmed)) {
          clearEditor()
          await executeSlashCommand(trimmed, { refreshCommands })
          return
        }
        if (trimmed.startsWith('/')) {
          const routed = await routeDesktopSlashBeforeSend(trimmed)
          if (routed.handled) {
            clearEditor()
            return
          }
        }
        const draft = store.ephemeralSandboxDraft
        // Baselines for TUI settle/warn (spec §D): last assistant item identity + exact
        // user-text occurrences, both captured BEFORE the editor is cleared / IPC flies.
        let lastAssistantIdAtSend = lastAssistantId(store.timelineItems)
        let lastAssistantEntryIdAtSend = [...store.timelineItems].reverse().find(
          (item) => item.type === 'assistant-message',
        )?.sessionEntryId ?? null
        let lastEntryIdAtSend =
          [...store.timelineItems].reverse().find((item) => item.sessionEntryId)?.sessionEntryId ?? null
        const payloadText = promptText.trim()
        let userPayloadCountAtSend = countPersistedUserTextOccurrences(store.timelineItems, payloadText)
        let sentAt = Date.now()
        const currentWorkspace = store.currentWorkspace
        if (!currentWorkspace && !draft) return
        let sessionFile = store.historySessionFile ?? undefined
        // Unknown-state resend guard (spec §D): a previous same-text send ended
        // unknown_state — resending may duplicate inside the TUI, so confirm first.
        // The editor is still untouched here; cancelling leaves the draft intact.
        if (sessionFile) {
          const unknown = unknownResendFor(sessionFile)
          if (
            unknown &&
            (unknown.snapshot.text === displayText.trim() || unknown.snapshot.payloadText === payloadText)
          ) {
            const confirmed = await confirmDuplicateResend(
              t('composer:toast.tuiUnknownConfirm'),
              t('composer:toast.tuiUnknownConfirmAction'),
            )
            if (!confirmed) return
            useTuiSendNoticeStore.getState().clearUnknownResend(sessionFile)
          }
          // The duplicate confirm may have hung for minutes: recapture sentAt and the
          // settle baselines NOW (same source view only), so the warn window and the
          // timestamp veto start at the actual send — a same-text row that landed
          // while the user was deciding is pre-send evidence, never this send's row.
          const afterConfirm = useUIStore.getState()
          if (
            sessionFilesEqual(afterConfirm.historySessionFile, store.historySessionFile) &&
            afterConfirm.currentSessionId === store.currentSessionId &&
            afterConfirm.currentWorkspace === store.currentWorkspace
          ) {
            lastAssistantIdAtSend = lastAssistantId(afterConfirm.timelineItems)
            lastAssistantEntryIdAtSend = [...afterConfirm.timelineItems].reverse().find(
              (item) => item.type === 'assistant-message',
            )?.sessionEntryId ?? null
            lastEntryIdAtSend =
              [...afterConfirm.timelineItems].reverse().find((item) => item.sessionEntryId)?.sessionEntryId ?? null
            userPayloadCountAtSend = countPersistedUserTextOccurrences(afterConfirm.timelineItems, payloadText)
            sentAt = Date.now()
          }
        }
        const { composerTurnActive } = await import('@renderer/lib/session-worker-sync')
        // TUI-live sessions have no desktop worker running: honour the chosen queue intent
        // (Enter → steer) instead of recomputing running from the worker alone (→ busy).
        const running = composerTurnActive({
          historySessionFile: store.historySessionFile,
          workerLiveSnapshot: store.workerLiveSnapshot,
          sessionRuntimeRunning: store.sessionRuntimeRunning,
        }) || hasLiveTracking(sessionFile)
        if (displayText.trim()) inputHistory.recordSent(displayText.trim())
        const { hideAllDelayedTooltips } = await import('./delayed-tooltip')
        hideAllDelayedTooltips()
        const { renderRichTextFromPlain } = await import('./attachments')
        renderRichTextFromPlain(el, '')
        setStagedImages([])
        updateFromEditor()
        editorRef.current?.focus()
        const pendingNew = store.pendingNewSessionPlaceholder
        const homeMode = !store.currentSessionId && store.timelineItems.length === 0
        const { appendOptimisticOutgoingMessage, bindOptimisticOutgoingToSession } =
          await import('@renderer/lib/optimistic-send')
        let optimisticToken: ReturnType<typeof appendOptimisticOutgoingMessage> = null
        let draftKey = composerDraftContextKey(store)
        rememberTransientComposerImages(draftKey, [])
        // One stable idempotency id for every send attempt inside this user action
        // (TUI-inject router dedupe, SPEC-2026-12-07 B3); a fresh send gets a fresh id.
        const ipcRequestId = newIpcRequestId()
        const promptPayload = () => ({
          sessionId: '',
          sessionFile,
          text: promptText,
          capabilities,
          requestId: ipcRequestId,
        })
        let promptAccepted = false
        // Roll the pre-send editor snapshot back (original segments + anything typed
        // meanwhile + staged images). Shared by the failure catch and the
        // aborted_before_start disposition, where the turn never entered the transcript.
        const restoreDraftAfterFailedSend = () => {
          const ownsEditor = editorRef.current === el &&
            draftKey === composerDraftContextKey(useUIStore.getState())
          const currentDraft = ownsEditor
            ? serializeRichInput(el).segments
            : readTransientComposerDraft(draftKey) ?? []
          const restored = [...segments]
          if (currentDraft.length) restored.push({ type: 'text', text: '\n' }, ...currentDraft)
          rememberTransientComposerDraft(draftKey, restored)
          if (stagedSnapshot.length > 0) {
            if (ownsEditor) {
              setStagedImages((prev) => {
                const merged = [
                  ...stagedSnapshot,
                  ...prev.filter((item) => !stagedSnapshot.some((s) => s.path === item.path)),
                ]
                rememberTransientComposerImages(draftKey, merged)
                return merged
              })
            } else {
              const existing = readTransientComposerImages(draftKey) ?? []
              const merged = [
                ...stagedSnapshot,
                ...existing.filter((item) => !stagedSnapshot.some((s) => s.path === item.path)),
              ]
              rememberTransientComposerImages(draftKey, merged)
            }
          }
          if (ownsEditor) {
            renderRichFromSegments(el, restored)
            updateFromEditor()
          }
        }
        // TUI-owned routed binds (spec §D): record per-send tracking with the FULL snapshot
        // (text + segments + staged images) keyed by requestId — a later send for the same
        // session must never overwrite an earlier send's snapshot or live tracking.
        const applyTuiBind = async (bind: unknown) => {
          // NOTE: a successful bind does NOT clear the unknown-resend guard here. The
          // guard is disarmed only by the explicit same-text duplicate confirm above;
          // an unrelated successful send (other text, or a non-TUI lane) must leave
          // the guard protecting the still-unknown text intact.
          const disposition = tuiDispositionOf(bind)
          if (!disposition || !sessionFile) return
          useTuiSendNoticeStore.getState().addTracking(sessionFile, {
            requestId: ipcRequestId,
            kind: disposition,
            snapshot: { text: pendMsg, payloadText, segments, stagedImages: stagedSnapshot },
            sentAt,
            lastAssistantIdAtSend,
            lastEntryIdAtSend,
            userTextCountAtSend: userPayloadCountAtSend,
            warned: false,
            noticeVisible: true,
            live: disposition === 'scheduled' || disposition === 'steered' || disposition === 'followUp-queued',
          })
          const liveDisposition =
            disposition === 'scheduled' || disposition === 'steered' || disposition === 'followUp-queued'
          if (liveDisposition && optimisticToken) {
            bindOptimisticSendToTui(sessionFile, ipcRequestId, optimisticToken.assistantId, {
              payloadText,
              lastAssistantEntryIdAtSend,
              lastEntryIdAtSend,
              userPayloadCountAtSend,
              optUserId: optimisticToken.userId ?? null,
            })
            const { scheduleExternalSlimReload } = await import('@renderer/lib/session-timeline-sync')
            // A TUI file event can be observed before this IPC ack and suppressed while the
            // optimistic send still looks local. Retry once after binding the exact request.
            scheduleExternalSlimReload(sessionFile)
          }
          if (disposition === 'handled' && optimisticToken) {
            // The extension consumed the prompt: nothing will be persisted for this turn, so
            // the placeholder must not linger as a phantom waiting turn.
            const { clearOptimisticOutgoing } = await import('@renderer/lib/optimistic-send')
            if (clearOptimisticOutgoing(optimisticToken)) {
              useUIStore.getState().setRunState({ status: 'idle' })
            }
            const { scheduleExternalSlimReload } = await import('@renderer/lib/session-timeline-sync')
            scheduleExternalSlimReload(sessionFile)
          }
          if (disposition === 'aborted_before_start') {
            const { clearOptimisticOutgoing } = await import('@renderer/lib/optimistic-send')
            if (clearOptimisticOutgoing(optimisticToken)) {
              useUIStore.getState().setRunState({ status: 'idle' })
            }
            restoreDraftAfterFailedSend()
          }
        }
        const sendPrompt = async () => {
          const bind = throwIfIpcError(await ipcClient.invoke('prompt.send', promptPayload()))
          promptAccepted = true
          await applyTuiBind(bind)
          return bind
        }
        const pendMsg = trimmed
        try {
          const { afterPromptSent } = await import('@renderer/lib/after-prompt-sent')
          const updateSentView = async (bind: Parameters<typeof afterPromptSent>[0]) => {
            if (sessionFilesEqual(useUIStore.getState().historySessionFile, sessionFile)) {
              await afterPromptSent(bind)
            }
          }
          // Retry after a failed first-send model apply: materialize already
          // promoted this draft to a real session, so the draft lanes below no
          // longer match and a plain retry would send with the default model.
          // Re-run the pending model/thinking apply for this session first
          // (throws -> prompt not sent, draft restored by the catch below).
          if (sessionFile && !draft && !pendingNew && !homeMode) {
            const { applyPendingDraftModel } = await import('@renderer/lib/new-session')
            await applyPendingDraftModel(sessionFile)
          }
          if (!running && draft) {
            if (ownsSourceView()) {
              optimisticToken = appendOptimisticOutgoingMessage(pendMsg, {
                bootstrap: true,
                attachments: allAtts,
                segments: allSegments,
              })
              useUIStore.getState().setPendingTurnStage('starting')
            }
            const { finalizeEphemeralSandboxOnFirstSend } =
              await import('@renderer/lib/ephemeral-sandbox')
            sessionFile = await finalizeEphemeralSandboxOnFirstSend(pendMsg, creationOrigin)
            draftKey = composerDraftContextKey({
              ...store,
              historySessionFile: sessionFile,
              ephemeralSandboxDraft: false,
              pendingNewSessionPlaceholder: false,
            })
            bindOptimisticOutgoingToSession(
              optimisticToken,
              sessionFile,
            )
            if (sessionFilesEqual(useUIStore.getState().historySessionFile, sessionFile)) {
              useUIStore.getState().setPendingTurnStage('sending')
            }
            const bind = await sendPrompt()
            await updateSentView(bind)
            return
          }
          if (!running && (homeMode || pendingNew) && store.currentWorkspace) {
            if (ownsSourceView()) {
              optimisticToken = appendOptimisticOutgoingMessage(pendMsg, {
                bootstrap: true,
                attachments: allAtts,
                segments: allSegments,
              })
              useUIStore.getState().setPendingTurnStage('starting')
            }
            const { materializePendingNewSession } = await import('@renderer/lib/new-session')
            sessionFile = await materializePendingNewSession(store.currentWorkspace, pendMsg, (sessionFile) => {
              draftKey = composerDraftContextKey({
                ...store,
                historySessionFile: sessionFile,
                pendingNewSessionPlaceholder: false,
              })
              bindOptimisticOutgoingToSession(optimisticToken, sessionFile)
            }, creationOrigin)
            if (sessionFilesEqual(useUIStore.getState().historySessionFile, sessionFile)) {
              useUIStore.getState().setPendingTurnStage('sending')
            }
            const bind = await sendPrompt()
            await updateSentView(bind)
            return
          }
          if (running) {
            const queue = queueOpts?.queue ?? 'steer'
            if (queue === 'steer') {
              const bind = throwIfIpcError(await ipcClient.invoke('prompt.steer', promptPayload()))
              promptAccepted = true
              await applyTuiBind(bind)
              await updateSentView(bind)
            } else {
              const bind = throwIfIpcError(await ipcClient.invoke('prompt.followUp', promptPayload()))
              promptAccepted = true
              await applyTuiBind(bind)
              await updateSentView(bind)
            }
            return
          }
          if (ownsSourceView()) {
            optimisticToken = appendOptimisticOutgoingMessage(pendMsg, { attachments: allAtts, segments: allSegments })
          }
          const bind = await sendPrompt()
          await updateSentView(bind)
        } catch (e) {
          console.error('Send failed:', e)
          const { clearOptimisticOutgoing } = await import('@renderer/lib/optimistic-send')
          if (!promptAccepted) {
            if (clearOptimisticOutgoing(optimisticToken)) {
              useUIStore.getState().setRunState({ status: 'idle' })
            }
            restoreDraftAfterFailedSend()
            // unknown_state: the turn may already be inside the TUI. Persist a guard so
            // the next same-text send must explicitly confirm the duplicate risk (spec §D)
            // instead of silently minting a fresh requestId and double-sending.
            if ((e as { code?: unknown } | null)?.code === 'unknown_state' && sessionFile) {
              useTuiSendNoticeStore.getState().setUnknownResend(sessionFile, {
                requestId: ipcRequestId,
                snapshot: { text: pendMsg, payloadText, segments, stagedImages: stagedSnapshot },
                at: Date.now(),
              })
            }
          }
          // Coded routed failures (busy/unknown_state/…) get their spec-§D copy; the draft
          // above is already restored, so unknown_state stays a manual, warned resend.
          const toastKey = tuiErrorToastKey((e as { code?: unknown } | null)?.code)
          toast.error(toastKey ? t(toastKey) : t('composer:toast.sendFailed'))
        }
      } finally {
        sendingRef.current = false
      }
    },
    [clearEditor, editorRef, inputHistory, refreshCommands, setStagedImages, stagedImages, t, updateFromEditor],
  )

  const handleSend = useCallback(
    () => sendCurrent(showComposerStop || isRunning ? { queue: 'steer' } : undefined),
    [isRunning, sendCurrent, showComposerStop],
  )

  const runComposerAbort = useCallback(
    async (currentText: string) => {
      useExtensionUIStore.getState().cancelForSession(useUIStore.getState().historySessionFile)
      await abortAgentTurn({ restoreEditorText: currentText, setEditorText: setContent })
    },
    [setContent],
  )

  const handleAbort = useCallback(() => {
    if (isComposerAbortCooldown(useUIStore.getState().historySessionFile)) return
    const el = editorRef.current
    const currentText = el ? serializeRichInput(el).displayText : text
    void runComposerAbort(currentText)
  }, [editorRef, runComposerAbort, text])

  return { sendCurrent, handleSend, runComposerAbort, handleAbort }
}

/**
 * Persistent duplicate-risk confirmation for an unknown_state resend (spec §D): resolves
 * true only when the user presses the toast action; dismiss/timeout resolves false and
 * the draft stays untouched. Sonner action + onDismiss both settle exactly once.
 */
function confirmDuplicateResend(message: string, confirmLabel: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (v: boolean) => {
      if (settled) return
      settled = true
      resolve(v)
    }
    toast.warning(message, {
      duration: Infinity,
      action: { label: confirmLabel, onClick: () => done(true) },
      onDismiss: () => done(false),
    })
  })
}
