import { toast } from 'sonner'
import { ipcClient } from '@renderer/lib/ipc-client'
import i18n from '@renderer/lib/i18n'
import { isTuiInFlightKind } from '@renderer/lib/tui-send-notice'
import { tuiNoticeFor } from '@renderer/stores/tui-send-notice-store'
import { applyComposerAbortUi } from '@renderer/lib/composer-queue-restore'
import { abortUiHoldRemainingMs, isAbortUiHoldActive } from '@renderer/lib/abort-ui-hold'
import { applyLiveSnapshotToView, composerTurnActive, fetchWorkerLiveSnapshot } from '@renderer/lib/session-worker-sync'
import { normalizeSessionFileKey, sessionFilesEqual } from '@renderer/lib/session-file-key'
import { useUIStore } from '@renderer/stores/ui-store'

const abortCooldownUntil = new Map<string, number>()

export function isComposerAbortCooldown(sessionFile: string | null | undefined): boolean {
  const key = normalizeSessionFileKey(sessionFile)
  if (!key) return false
  const until = abortCooldownUntil.get(key) ?? 0
  if (Date.now() < until) return true
  abortCooldownUntil.delete(key)
  return false
}

/** 单次 Worker abort（内含 clearQueue）；避免 clearQueue + abort 双 RPC */
export async function abortAgentTurn(opts?: {
  restoreEditorText?: string
  setEditorText?: (v: string) => void
}): Promise<void> {
  const store = useUIStore.getState()
  const sessionFile = store.historySessionFile
  if (!sessionFile) return
  if (isComposerAbortCooldown(sessionFile)) return
  // A turn sent into the TUI from this composer has no desktop worker running it, so the
  // worker-activity gate alone would make Stop unreachable on TUI-owned sessions. The
  // in-flight TUI notice (set from the routed bind) is the renderer-local proof instead.
  const tuiInFlight = isTuiInFlightKind(tuiNoticeFor(sessionFile)?.kind)
  if (
    !tuiInFlight &&
    !composerTurnActive({
      historySessionFile: sessionFile,
      workerLiveSnapshot: store.workerLiveSnapshot,
      sessionRuntimeRunning: store.sessionRuntimeRunning,
    })
  )
    return
  abortCooldownUntil.set(normalizeSessionFileKey(sessionFile), Date.now() + 700)
  const queued = [...store.pendingSteering, ...store.pendingFollowUp].filter(Boolean)
  const merged = [queued.join('\n'), (opts?.restoreEditorText || '').trim()].filter(Boolean).join('\n')

  // On the TUI lane the optimistic idle chrome of applyComposerAbortUi would claim a stop
  // that has not happened — the TUI may keep running. Skip it there; the notice + honest
  // toast carry the state until the reply (or lack of it) settles things (spec §D).
  if (!tuiInFlight) applyComposerAbortUi(sessionFile)

  if (merged && opts?.setEditorText) opts.setEditorText(merged)

  try {
    const result = await ipcClient.invoke('prompt.abort', {
      sessionId: '',
      sessionFile: sessionFile ?? undefined,
    })
    // Bridge lane accepted the stop signal (spec §D): say exactly that — never claim the
    // TUI run stopped, never force the chrome idle, and keep the in-flight notice (it
    // clears on reply arrival and keeps Stop reachable while the TUI may still run).
    if (result && (result as { tuiAbortAccepted?: boolean }).tuiAbortAccepted) {
      toast.message(i18n.t('composer:toast.tuiStopSent'))
      return
    }
    if (result && (result as { ignored?: boolean }).ignored) {
      console.warn('[composer-abort] prompt.abort ignored by main', result)
      // Force local idle again — user clicked Stop; never leave chrome stuck running.
      if (isAbortUiHoldActive(sessionFile)) applyComposerAbortUi(sessionFile)
    }
  } catch (e) {
    console.error('[composer-abort] prompt.abort failed:', e)
    if (isAbortUiHoldActive(sessionFile)) applyComposerAbortUi(sessionFile)
  }

  // Do not re-apply a late getState that might re-light running for this session
  // until the worker has settled; only refresh if still focused here.
  window.setTimeout(() => {
    if (!isAbortUiHoldActive(sessionFile)) return
    void fetchWorkerLiveSnapshot(useUIStore.getState().currentWorkspace, sessionFile)
      .then((snap) => {
        const s = useUIStore.getState()
        if (!sessionFilesEqual(s.historySessionFile, sessionFile)) return
        if (!isAbortUiHoldActive(sessionFile)) return
        // Abort holds UI idle; ignore streaming=true for a short hold window
        applyLiveSnapshotToView(s.historySessionFile, { ...snap, status: 'idle' }, s)
      })
      .catch(() => {})
  }, 250)

  // While the hold lasts, run.started/running events are dropped. If the turn survived the
  // stop (e.g. it was still in prompt preflight), nothing re-lights it afterwards — ask the
  // worker once the hold lapses so the view shows the real state and Stop works again.
  window.setTimeout(() => {
    if (isAbortUiHoldActive(sessionFile)) return
    void fetchWorkerLiveSnapshot(useUIStore.getState().currentWorkspace, sessionFile)
      .then((snap) => {
        const s = useUIStore.getState()
        if (!sessionFilesEqual(s.historySessionFile, sessionFile)) return
        if (isAbortUiHoldActive(sessionFile)) return
        applyLiveSnapshotToView(s.historySessionFile, snap, s)
      })
      .catch(() => {})
  }, abortUiHoldRemainingMs(sessionFile) + 50)
}
