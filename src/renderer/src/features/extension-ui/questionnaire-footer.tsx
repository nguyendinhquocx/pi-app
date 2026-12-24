import type { Ref } from 'react'
import { useTranslation } from 'react-i18next'

type QuestionnaireFooterProps = {
  tab: number
  isLast: boolean
  notice: string | null
  phase?: 'OPEN' | 'SUBMITTING' | 'UNKNOWN'
  submissionStatus?: string | null
  retryBlocked?: boolean
  primaryRef?: Ref<HTMLButtonElement>
  onPrevious: () => void
  onNext: () => void
  onSubmit: () => void
  onSuspend: () => void
  onCancel: () => void
}

export function QuestionnaireFooter({
  tab,
  isLast,
  notice,
  phase = 'OPEN',
  submissionStatus,
  retryBlocked = false,
  primaryRef,
  onPrevious,
  onNext,
  onSubmit,
  onSuspend,
  onCancel,
}: QuestionnaireFooterProps) {
  const { t } = useTranslation()
  const locked = phase !== 'OPEN'
  return (
    <div className="border-t px-5 py-3">
      {notice && (
        <p className="questionnaire-reveal mb-2 text-right text-[12px] text-amber-600 dark:text-amber-400" role="alert" aria-live="polite">
          {notice}
        </p>
      )}
      {submissionStatus && (
        <p className="mb-2 text-right text-[12px] text-muted-foreground" role={phase === 'OPEN' ? 'alert' : 'status'} aria-live="polite">
          {submissionStatus}
        </p>
      )}
      <div className="flex items-center justify-between gap-3 whitespace-nowrap">
        <div className="flex gap-3">
          <button type="button" disabled={locked} className="text-[12.5px] text-muted-foreground hover:text-foreground disabled:opacity-60" onClick={onSuspend}>
            {t('extension:answerLater')}
          </button>
          <button type="button" disabled={locked} className="text-[12.5px] text-destructive/75 hover:text-destructive disabled:opacity-60" onClick={onCancel}>
            {t('extension:cancelNotifyExt')}
          </button>
        </div>
        <div className="flex items-center gap-2">
          {tab > 0 && (
            <button type="button" disabled={locked} className="rounded-md border px-3 py-1.5 text-[13px] hover:bg-muted disabled:opacity-60" onClick={onPrevious}>
              {t('extension:qPrevious')}
            </button>
          )}
          <button
            ref={primaryRef}
            type="button"
            disabled={phase === 'SUBMITTING' || retryBlocked}
            className="rounded-md bg-primary px-3.5 py-1.5 text-[13px] text-primary-foreground hover:bg-primary/90 focus-visible:bg-primary/80 focus-visible:font-semibold disabled:opacity-60"
            onClick={phase === 'UNKNOWN' || isLast ? onSubmit : onNext}
          >
            {phase === 'SUBMITTING'
              ? t('extension:saving')
              : phase === 'UNKNOWN'
                ? t('common:retry')
                : isLast
                  ? t('extension:qSubmit')
                  : t('extension:qNext')}
          </button>
        </div>
      </div>
    </div>
  )
}
