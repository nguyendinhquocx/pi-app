import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, X } from '@renderer/components/icons'
import { cn } from '@renderer/lib/utils'
import { QuestionnaireOptions } from './questionnaire-options'
import { QuestionnaireFooter } from './questionnaire-footer'
import {
  buildAnswers,
  buildQuestionNotes,
  buildTuiAnswers,
  chooseOption,
  clearDrafts,
  isAnswered,
  loadDrafts,
  loadOverallNote,
  saveDrafts,
  saveOverallNote,
  unansweredIndexes,
  type QuestionDraft,
  type QuestionnaireResult,
} from './questionnaire-model'
import './extension-ui.css'

export type AskQuestionPayload = {
  question: string
  header?: string
  multiSelect?: boolean
  options: { label: string; description?: string; hasPreview?: boolean; preview?: string }[]
}

export type QuestionnaireDialogProps = {
  requestId: string
  questions: AskQuestionPayload[]
  schemaVersion?: 1
  phase?: 'OPEN' | 'SUBMITTING' | 'UNKNOWN'
  submissionStatus?: string | null
  retryAfterUntil?: number
  onSubmit: (result: QuestionnaireResult) => void
  /** Dismissal defers the request; drafts remain keyed by requestId. */
  onSuspend: (reason: 'escape' | 'close' | 'outside-click' | 'defer') => void
  /** Explicit cancellation is the only path that tells the owner to cancel. */
  onCancel: () => void
  onActivity?: () => void
}

/** Pause after a single-choice click, so the pick is visible before the next question slides in. */
const AUTO_ADVANCE_MS = 240

function isTextField(target: EventTarget | null): boolean {
  return target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && target.type === 'text')
}

export function QuestionnaireDialog({
  requestId,
  questions,
  schemaVersion,
  phase = 'OPEN',
  submissionStatus,
  retryAfterUntil,
  onSubmit,
  onSuspend,
  onCancel,
  onActivity,
}: QuestionnaireDialogProps) {
  const { t } = useTranslation()
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => loadDrafts(requestId, questions.length))
  const [overallNote, setOverallNote] = useState(() => loadOverallNote(requestId))
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // Resuming a half-answered questionnaire starts at the first open question.
  const [tab, setTab] = useState(() => Math.max(0, unansweredIndexes(questions, drafts)[0] ?? 0))
  const [direction, setDirection] = useState<'forward' | 'back'>('forward')
  const [notice, setNotice] = useState<string | null>(null)
  const [previewLabel, setPreviewLabel] = useState<string | undefined>()
  const panelRef = useRef<HTMLDivElement>(null)
  const cancelConfirmRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const advanceTimer = useRef<number | undefined>(undefined)
  const locked = phase !== 'OPEN'

  useEffect(() => {
    const opener = document.activeElement
    if (
      opener instanceof HTMLElement &&
      opener !== document.body &&
      opener !== document.documentElement &&
      !panelRef.current?.contains(opener)
    ) openerRef.current = opener
  }, [requestId])
  useEffect(() => {
    saveDrafts(requestId, drafts)
    saveOverallNote(requestId, overallNote)
  }, [requestId, drafts, overallNote])
  useEffect(() => () => window.clearTimeout(advanceTimer.current), [])
  useEffect(() => {
    if (retryAfterUntil === undefined || retryAfterUntil <= Date.now()) {
      setNow(Date.now())
      return
    }
    const timer = window.setTimeout(() => setNow(Date.now()), retryAfterUntil - Date.now())
    return () => window.clearTimeout(timer)
  }, [retryAfterUntil])
  const retryBlocked = retryAfterUntil !== undefined && retryAfterUntil > now
  const suspend = (reason: 'escape' | 'close' | 'outside-click' | 'defer', outsideTarget?: HTMLElement | null) => {
    onSuspend(reason)
    window.requestAnimationFrame(() => {
      if (reason === 'outside-click') {
        const focusTarget = outsideTarget?.closest<HTMLElement>('button,a,input,textarea,select,[tabindex]:not([tabindex="-1"])')
        if (focusTarget?.isConnected) focusTarget.focus({ preventScroll: true })
        else if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true })
        return
      }
      if (openerRef.current?.isConnected) {
        openerRef.current.focus({ preventScroll: true })
        return
      }
      if (schemaVersion === 1) {
        document.querySelector<HTMLElement>('[data-tui-pending-ask-row] button')?.focus({ preventScroll: true })
      }
    })
  }
  // The question is announced before keyboard focus enters its first answer choice.
  useEffect(() => {
    const firstChoice = panelRef.current?.querySelector<HTMLElement>('[data-questionnaire-choice]')
    if (firstChoice) firstChoice.focus({ preventScroll: true })
    else panelRef.current?.focus({ preventScroll: true })
  }, [requestId, tab])
  useEffect(() => {
    if (cancelConfirmOpen) cancelConfirmRef.current?.focus({ preventScroll: true })
  }, [cancelConfirmOpen])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (cancelConfirmOpen) {
        event.preventDefault()
        setCancelConfirmOpen(false)
        primaryRef.current?.focus({ preventScroll: true })
        return
      }
      if (locked) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      suspend('escape')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [cancelConfirmOpen, locked, onSuspend, schemaVersion, suspend])

  const q = questions[tab]
  if (!q) return null
  const draft = drafts[tab]
  const isLast = tab >= questions.length - 1
  const multi = !!q.multiSelect
  const many = questions.length > 1

  const goTo = (index: number) => {
    window.clearTimeout(advanceTimer.current)
    if (index === tab || index < 0 || index >= questions.length) return
    setDirection(index > tab ? 'forward' : 'back')
    setTab(index)
    setNotice(null)
    setPreviewLabel(undefined)
  }

  const updateDraft = (next: QuestionDraft) => {
    if (locked) return
    setDrafts((current) => current.map((value, index) => (index === tab ? next : value)))
    setNotice(null)
    onActivity?.()
  }

  const submit = () => {
    if (phase === 'SUBMITTING' || retryBlocked) return
    window.clearTimeout(advanceTimer.current)
    const open = unansweredIndexes(questions, drafts)
    if (open.length) {
      if (open[0] !== tab) goTo(open[0])
      setNotice(t('extension:qUnanswered', { count: open.length }))
      return
    }
    const notes = buildQuestionNotes(questions, drafts)
    const cleanOverallNote = overallNote.trim() ? overallNote : undefined
    onSubmit({
      cancelled: false,
      answers: schemaVersion === 1 ? buildTuiAnswers(questions, drafts) : buildAnswers(questions, drafts),
      ...(notes ? { notes } : {}),
      ...(cleanOverallNote ? { overallNote: cleanOverallNote } : {}),
    })
  }

  const cancel = () => {
    if (locked) return
    const dirty = drafts.some((entry) => entry.selected.length > 0 || !!entry.custom.trim() || !!entry.note.trim()) || !!overallNote.trim()
    if (dirty) {
      setCancelConfirmOpen(true)
      return
    }
    onCancel()
  }

  const confirmCancel = () => {
    setCancelConfirmOpen(false)
    if (schemaVersion !== 1) clearDrafts(requestId)
    onCancel()
  }

  const next = () => (isLast ? submit() : goTo(tab + 1))

  const choose = (label: string) => {
    if (locked) return
    updateDraft(chooseOption(draft, label, multi))
    if (multi) return
    window.clearTimeout(advanceTimer.current)
    if (isLast) {
      primaryRef.current?.focus({ preventScroll: true })
      return
    }
    advanceTimer.current = window.setTimeout(() => goTo(tab + 1), AUTO_ADVANCE_MS)
  }

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (locked || event.defaultPrevented || event.altKey || isTextField(event.target)) return
    if (/^[1-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey) {
      const option = q.options[Number(event.key) - 1]
      if (option) {
        event.preventDefault()
        choose(option.label)
      }
      return
    }
    // Enter on a focused option/button activates it; elsewhere it moves on.
    if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault()
      next()
    }
  }

  const hasPreviewLayout = !multi && q.options.some((option) => typeof option.preview === 'string' && option.preview.length > 0)
  const previewOption =
    q.options.find((option) => option.label === (previewLabel ?? draft.selected[0])) ??
    q.options.find((option) => typeof option.preview === 'string' && option.preview)
  const previewText = typeof previewOption?.preview === 'string' && previewOption.preview ? previewOption.preview : undefined

  return (
    <div
      className="overlay-backdrop fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(event) => {
        if (!locked && event.target === event.currentTarget) {
          const behind = document.elementsFromPoint(event.clientX, event.clientY)
            .find((element) => !element.closest('.overlay-backdrop')) as HTMLElement | undefined
          suspend('outside-click', behind ?? null)
        }
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-busy={phase === 'SUBMITTING'}
        aria-labelledby={`questionnaire-${requestId}-title`}
        className={cn(
          'overlay-panel relative flex max-h-[85vh] w-full flex-col rounded-xl border border-border bg-background shadow-xl outline-none',
          hasPreviewLayout ? 'max-w-4xl' : 'max-w-lg',
        )}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="border-b px-5 pb-3.5 pt-4 pr-11">
          {many && (
            <nav className="mb-3 flex flex-wrap items-center gap-1.5" aria-label={t('extension:qSteps')}>
              {questions.map((question, index) => {
                const answered = isAnswered(drafts[index], !!question.multiSelect)
                return (
                  <button
                    key={index}
                    type="button"
                    disabled={locked}
                    aria-current={index === tab ? 'step' : undefined}
                    title={question.question}
                    // Keep focus on the panel so number keys and Enter keep working after a click.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => goTo(index)}
                    className={cn(
                      'flex max-w-[11rem] items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] leading-4 outline-none transition-colors focus-visible:bg-muted/70 focus-visible:font-semibold',
                      index === tab
                        ? 'border-primary/50 bg-primary/10 text-foreground'
                        : answered
                          ? 'border-border/60 text-foreground/80 hover:bg-muted'
                          : 'border-dashed border-border/70 text-muted-foreground hover:bg-muted',
                    )}
                  >
                    {answered && <Check className="h-3 w-3 shrink-0 text-primary" />}
                    <span className="truncate">{question.header || `${index + 1}`}</span>
                  </button>
                )
              })}
              <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
                {tab + 1} / {questions.length}
              </span>
            </nav>
          )}
          {!many && q.header && (
            <span className="mb-1.5 inline-block rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{q.header}</span>
          )}
          <h2 id={`questionnaire-${requestId}-title`} className="text-[15px] font-medium leading-snug">
            {q.question}
          </h2>
          {multi && <p className="mt-1 text-[12px] text-muted-foreground">{t('extension:qMultiHint')}</p>}
        </div>

        <div
          key={tab}
          data-direction={direction}
          className={cn(
            'questionnaire-step min-h-0 overflow-y-auto px-5 py-4',
            hasPreviewLayout && 'grid grid-cols-1 gap-4 md:grid-cols-2',
          )}
        >
          <QuestionnaireOptions
            question={q}
            draft={draft}
            onChoose={choose}
            onChooseCustom={() => updateDraft({ ...draft, useCustom: multi ? !draft.useCustom : true, selected: draft.selected })}
            onCustomChange={(text) => updateDraft({ ...draft, custom: text, useCustom: true })}
            onPreview={setPreviewLabel}
            onCommit={next}
            disabled={locked}
          />
          <label className="mt-4 block text-[12px] text-muted-foreground">
            <span className="mb-1 block">{t('extension:feedbackOptional')}</span>
            <textarea
              aria-label={`${q.header || q.question} ${t('extension:feedbackOptional')}`}
              className="w-full resize-none rounded-md border border-input bg-background px-2.5 py-2 text-[13px] leading-5 text-foreground outline-none focus-visible:bg-muted/40 disabled:opacity-60"
              rows={2}
              value={draft.note}
              disabled={locked}
              onChange={(event) => updateDraft({ ...draft, note: event.target.value })}
            />
          </label>
          {hasPreviewLayout && (
            <div className="min-h-[120px] rounded-lg border border-border/60 bg-muted/30 p-3">
              <div className="mb-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/60">
                {t('extension:qPreview')}
              </div>
              {previewText ? (
                <pre className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground/90">
                  {previewText}
                </pre>
              ) : (
                <p className="text-[12px] text-muted-foreground/60">{t('extension:qPreviewEmpty')}</p>
              )}
            </div>
          )}
          <p className="mt-3 hidden text-[11px] text-muted-foreground/55 sm:block md:col-span-2">
            {t(isLast ? 'extension:qKeysLast' : 'extension:qKeys')}
          </p>
          {isLast && (
            <label className="mt-3 block text-[12px] text-muted-foreground md:col-span-2">
              <span className="mb-1 block">{t('extension:feedbackOptional')}</span>
              <textarea
                aria-label={`Overall ${t('extension:feedbackOptional')}`}
                className="w-full resize-none rounded-md border border-input bg-background px-2.5 py-2 text-[13px] leading-5 text-foreground outline-none focus-visible:bg-muted/40 disabled:opacity-60"
                rows={2}
                value={overallNote}
                disabled={locked}
                onChange={(event) => {
                  if (locked) return
                  setOverallNote(event.target.value)
                  setNotice(null)
                  onActivity?.()
                }}
              />
            </label>
          )}
        </div>

        {cancelConfirmOpen && (
          <div className="absolute inset-0 z-20 flex items-center justify-center rounded-xl bg-background/95 p-5" role="alertdialog" aria-modal="true" aria-labelledby={`questionnaire-${requestId}-cancel-title`}>
            <div className="w-full max-w-sm">
              <h3 id={`questionnaire-${requestId}-cancel-title`} className="mb-4 text-[14px] font-medium">{t('common:unsavedChanges')}</h3>
              <div className="flex justify-end gap-2">
                <button ref={cancelConfirmRef} type="button" className="rounded-md px-3 py-1.5 text-[13px] hover:bg-muted" onClick={() => setCancelConfirmOpen(false)}>
                  {t('common:cancel')}
                </button>
                <button type="button" className="rounded-md px-3 py-1.5 text-[13px] text-destructive hover:bg-muted" onClick={confirmCancel}>
                  {t('extension:cancelNotifyExt')}
                </button>
              </div>
            </div>
          </div>
        )}

        <QuestionnaireFooter
          tab={tab}
          isLast={isLast}
          notice={notice}
          phase={phase}
          submissionStatus={submissionStatus}
          retryBlocked={retryBlocked}
          primaryRef={primaryRef}
          onPrevious={() => goTo(tab - 1)}
          onNext={() => goTo(tab + 1)}
          onSubmit={submit}
          onSuspend={() => suspend('defer')}
          onCancel={cancel}
        />
        <button
          type="button"
          className="absolute right-3 top-3 z-10 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted/60 focus-visible:font-semibold disabled:opacity-60"
          aria-label={t('extension:answerLater')}
          title={t('extension:answerLater')}
          disabled={locked}
          onClick={() => suspend('close')}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}
