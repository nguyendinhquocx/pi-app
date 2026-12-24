import { useTranslation } from 'react-i18next'
import { sessionFilesEqual } from '@renderer/lib/session-file-key'
import { useExtensionUIStore } from '@renderer/stores/extension-ui-store'
import { useUIStore } from '@renderer/stores/ui-store'

/** Session-scoped reopen affordance for a deferred TUI-owned ask_user request. */
export function TuiPendingAskRow() {
  const { t } = useTranslation()
  const sessionFile = useUIStore((state) => state.historySessionFile)
  const tuiSuspended = useExtensionUIStore((state) => state.tuiSuspended)
  const resumeTuiSuspended = useExtensionUIStore((state) => state.resumeTuiSuspended)
  const hasActiveDialog = useExtensionUIStore((state) => state.activePending !== null)
  if (!sessionFile) return null

  const request = Object.values(tuiSuspended).find((item) => sessionFilesEqual(item.sessionKey, sessionFile))
  if (!request) return null

  return (
    <div
      data-tui-pending-ask-row
      className="mb-2 flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-[12px] text-muted-foreground"
    >
      <span role="status">{t('extension:waitingAnswer')}</span>
      <button
        type="button"
        disabled={hasActiveDialog}
        className="shrink-0 rounded-md px-2.5 py-1 text-[12px] font-medium text-foreground hover:bg-muted focus-visible:font-semibold disabled:opacity-60"
        aria-label={t('common:continue')}
        onClick={() => resumeTuiSuspended(request.sessionKey, request.requestId)}
      >
        {t('common:continue')}
      </button>
    </div>
  )
}
