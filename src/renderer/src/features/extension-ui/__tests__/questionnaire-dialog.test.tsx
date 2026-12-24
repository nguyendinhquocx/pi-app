import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import i18n from '@renderer/lib/i18n'
import { QuestionnaireDialog, type AskQuestionPayload } from '../questionnaire-dialog'
import { buildAnswers, buildTuiAnswers, loadDrafts, loadOverallNote } from '../questionnaire-model'

const questions: AskQuestionPayload[] = [
  { question: 'Which database?', header: 'Storage', options: [{ label: 'SQLite' }, { label: 'Postgres', description: 'Server' }] },
  { question: 'Which features?', header: 'Scope', multiSelect: true, options: [{ label: 'Auth' }, { label: 'Billing' }, { label: 'Search' }] },
  { question: 'Ship when?', options: [{ label: 'Today' }, { label: 'Next week' }] },
]

function setup(id = 'req-1', qs = questions) {
  const onSubmit = vi.fn()
  const onSuspend = vi.fn()
  const onCancel = vi.fn()
  const view = render(<QuestionnaireDialog requestId={id} questions={qs} onSubmit={onSubmit} onSuspend={onSuspend} onCancel={onCancel} />)
  return { ...view, onSubmit, onSuspend, onCancel }
}

const title = () => screen.getByRole('heading', { level: 2 }).textContent

beforeAll(async () => {
  await i18n.changeLanguage('en')
})
afterEach(() => vi.useRealTimers())

describe('QuestionnaireDialog', () => {
  it('advances after a single-choice pick but never submits by itself', () => {
    vi.useFakeTimers()
    const { onSubmit } = setup()
    fireEvent.click(screen.getByRole('radio', { name: /SQLite/ }))
    expect(title()).toBe('Which database?')
    act(() => vi.advanceTimersByTime(300))
    expect(title()).toBe('Which features?')

    fireEvent.click(screen.getByRole('checkbox', { name: /Search/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Auth/ }))
    expect(title()).toBe('Which features?')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    fireEvent.click(screen.getByRole('radio', { name: /Today/ }))
    act(() => vi.advanceTimersByTime(300))
    expect(title()).toBe('Ship when?')
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(onSubmit).toHaveBeenCalledWith({
      cancelled: false,
      answers: [
        { questionIndex: 0, question: 'Which database?', kind: 'option', answer: 'SQLite' },
        // Option order, not click order.
        { questionIndex: 1, question: 'Which features?', kind: 'multi', answer: null, selected: ['Auth', 'Search'] },
        { questionIndex: 2, question: 'Ship when?', kind: 'option', answer: 'Today' },
      ],
    })
  })

  it('sends submit to the first unanswered question instead of submitting blanks', () => {
    const { onSubmit } = setup('req-2')
    fireEvent.click(screen.getByRole('button', { name: /Ship when|^3$/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Next week/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(title()).toBe('Which database?')
    expect(screen.getByRole('alert').textContent).toBe('2 questions unanswered')
  })

  it('keeps keyboard focus on the dialog after jumping with a step tab', () => {
    setup('req-8')
    const tab = screen.getByRole('button', { name: /Scope/ })
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    tab.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    fireEvent.click(tab)
    expect(title()).toBe('Which features?')
  })

  it('treats the custom answer as its own choice', () => {
    vi.useFakeTimers()
    const { onSubmit } = setup('req-3', [questions[0]])
    fireEvent.click(screen.getByRole('radio', { name: /Postgres/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Other/ }))
    expect(screen.getByRole('radio', { name: /Postgres/ })).toHaveAttribute('aria-checked', 'false')
    fireEvent.change(screen.getByPlaceholderText('Type your answer'), { target: { value: '  DuckDB  ' } })
    fireEvent.keyDown(screen.getByPlaceholderText('Type your answer'), { key: 'Enter', ctrlKey: true })
    expect(onSubmit).toHaveBeenCalledWith({
      cancelled: false,
      answers: [{ questionIndex: 0, question: 'Which database?', kind: 'custom', answer: 'DuckDB' }],
    })
  })

  it('supports number keys and Enter', () => {
    vi.useFakeTimers()
    const { onSubmit } = setup('req-4', [questions[0], questions[2]])
    const dialog = screen.getByRole('dialog')
    fireEvent.keyDown(dialog, { key: '2' })
    act(() => vi.advanceTimersByTime(300))
    expect(title()).toBe('Ship when?')
    fireEvent.keyDown(dialog, { key: '1' })
    fireEvent.keyDown(dialog, { key: 'Enter' })
    expect(onSubmit.mock.calls[0][0].answers.map((a: { answer: string }) => a.answer)).toEqual(['Postgres', 'Today'])
  })

  it('keeps the keys working after the focused option is replaced by the next question', () => {
    vi.useFakeTimers()
    const { onSubmit } = setup('req-9', [questions[0], questions[2]])
    const sqlite = screen.getByRole('radio', { name: /SQLite/ })
    sqlite.focus()
    fireEvent.click(sqlite)
    act(() => vi.advanceTimersByTime(300))
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Today' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('1 question unanswered')
  })

  it('keeps a draft across answer-later and resumes at the first open question', () => {
    vi.useFakeTimers()
    const first = setup('req-5')
    fireEvent.click(screen.getByRole('radio', { name: /Postgres/ }))
    act(() => vi.advanceTimersByTime(300))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(first.onSuspend).toHaveBeenCalled()
    first.unmount()

    setup('req-5')
    expect(title()).toBe('Which features?')
    expect(buildAnswers(questions, loadDrafts('req-5', 3))[0]).toMatchObject({ answer: 'Postgres' })
    fireEvent.click(screen.getByRole('button', { name: /Storage/ }))
    expect(screen.getByRole('radio', { name: /Postgres/ })).toHaveAttribute('aria-checked', 'true')
  })

  it('confirms cancellation after a dirty draft and keeps the form until confirmed', () => {
    const { onCancel } = setup('req-6')
    fireEvent.click(screen.getByRole('radio', { name: /SQLite/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel (notify extension)' }))
    expect(onCancel).not.toHaveBeenCalled()
    const confirm = screen.getByRole('alertdialog')
    expect(confirm).toBeVisible()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel (notify extension)' }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(loadDrafts('req-6', 3)[0].selected).toEqual([])
  })

  it('builds TUI-v1 answers with notes and keeps multi-select labels beside custom text', () => {
    const qs: AskQuestionPayload[] = [
      { question: 'Database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
      { question: 'Features?', multiSelect: true, options: [{ label: 'Search' }, { label: 'Auth' }] },
    ]
    const onSubmit = vi.fn()
    render(<QuestionnaireDialog requestId="req-v1" questions={qs} schemaVersion={1} onSubmit={onSubmit} onSuspend={vi.fn()} onCancel={vi.fn()} />)
    fireEvent.click(screen.getByRole('radio', { name: /Postgres/ }))
    fireEvent.click(screen.getByRole('button', { name: '2' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Auth/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Search/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Other/ }))
    fireEvent.change(screen.getByPlaceholderText('Type your answer'), { target: { value: 'Hosted option' } })
    const questionNote = screen.getByRole('textbox', { name: 'Features? Feedback (optional)' })
    fireEvent.change(questionNote, { target: { value: 'Keep order stable' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Overall Feedback (optional)' }), { target: { value: 'Ship soon' } })
    expect(screen.getByRole('checkbox', { name: /Auth/ })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: /Search/ })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))

    expect(onSubmit).toHaveBeenCalledWith({
      cancelled: false,
      answers: [
        { questionIndex: 0, kind: 'option', value: 'Postgres' },
        { questionIndex: 1, kind: 'multi', selectedLabels: ['Search', 'Auth'], customText: 'Hosted option' },
      ],
      notes: { 'Features?': 'Keep order stable' },
      overallNote: 'Ship soon',
    })
    expect(buildTuiAnswers(qs, loadDrafts('req-v1', 2))[1]).toEqual({
      questionIndex: 1, kind: 'multi', selectedLabels: ['Search', 'Auth'], customText: 'Hosted option',
    })
  })

  it('keeps the legacy worker shape while including multi-select custom text and notes', () => {
    const qs: AskQuestionPayload[] = [
      { question: 'Features?', multiSelect: true, options: [{ label: 'Search' }, { label: 'Auth' }] },
    ]
    const onSubmit = vi.fn()
    render(<QuestionnaireDialog requestId="req-legacy-multi" questions={qs} onSubmit={onSubmit} onSuspend={vi.fn()} onCancel={vi.fn()} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Auth/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Other/ }))
    fireEvent.change(screen.getByPlaceholderText('Type your answer'), { target: { value: 'Audit trail' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Features? Feedback (optional)' }), { target: { value: 'Keep auth' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))

    expect(onSubmit).toHaveBeenCalledWith({
      cancelled: false,
      answers: [{ questionIndex: 0, question: 'Features?', kind: 'multi', answer: null, selected: ['Auth'], customText: 'Audit trail' }],
      notes: { 'Features?': 'Keep auth' },
    })
  })

  it('does not allow notes to satisfy a required answer', () => {
    const { onSubmit } = setup('req-note-only', [questions[0]])
    fireEvent.change(screen.getByRole('textbox', { name: 'Storage Feedback (optional)' }), { target: { value: 'I am not sure' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('1 question unanswered')
    expect(screen.getByRole('textbox', { name: 'Storage Feedback (optional)' })).toHaveValue('I am not sure')
  })

  it('preserves per-question and overall notes across defer/remount', () => {
    const first = setup('req-notes-resume', [questions[0]])
    fireEvent.click(screen.getByRole('radio', { name: /SQLite/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Storage Feedback (optional)' }), { target: { value: 'Per-question note' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Overall Feedback (optional)' }), { target: { value: 'Overall note' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Answer later' })[0]!)
    first.unmount()
    setup('req-notes-resume', [questions[0]])
    expect(screen.getByRole('textbox', { name: 'Storage Feedback (optional)' })).toHaveValue('Per-question note')
    expect(screen.getByRole('textbox', { name: 'Overall Feedback (optional)' })).toHaveValue('Overall note')
    expect(loadOverallNote('req-notes-resume')).toBe('Overall note')
  })

  it('keeps submitting and unknown forms frozen, but offers same-submission retry', () => {
    const { onSubmit, rerender } = setup('req-frozen', [questions[0]])
    fireEvent.click(screen.getByRole('radio', { name: /SQLite/ }))
    rerender(<QuestionnaireDialog requestId="req-frozen" questions={[questions[0]]} schemaVersion={1} phase="UNKNOWN" submissionStatus="Could not confirm" onSubmit={onSubmit} onSuspend={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByRole('radio', { name: /SQLite/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel (notify extension)' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onSubmit).toHaveBeenCalledWith({ cancelled: false, answers: [{ questionIndex: 0, kind: 'option', value: 'SQLite' }] })
  })

  it('renders no hard-coded Chinese in English', () => {
    const { baseElement } = setup('req-7')
    const attrs = [...baseElement.querySelectorAll('[title],[aria-label],[placeholder]')].map(
      (el) => `${el.getAttribute('title')} ${el.getAttribute('aria-label')} ${el.getAttribute('placeholder')}`,
    )
    expect(`${baseElement.textContent} ${attrs.join(' ')}`).not.toMatch(/[一-鿿]/)
  })
})
