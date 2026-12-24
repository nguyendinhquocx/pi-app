import type { AskQuestionPayload } from './questionnaire-dialog'

/** One question's in-progress answer. Multi-select may keep choices and free text together. */
export type QuestionDraft = { selected: string[]; custom: string; useCustom: boolean; note: string }

/** Legacy worker result, retained for requests without schemaVersion. */
export type LegacyQuestionnaireAnswer =
  | { questionIndex: number; question: string; kind: 'custom'; answer: string }
  | { questionIndex: number; question: string; kind: 'multi'; answer: null; selected: string[]; customText?: string }
  | { questionIndex: number; question: string; kind: 'option'; answer: string | null }

/** Strict TUI-v1 answer rows; no null placeholders or legacy `answer` field. */
export type TuiQuestionnaireAnswer =
  | { questionIndex: number; kind: 'custom'; text: string }
  | { questionIndex: number; kind: 'multi'; selectedLabels: string[]; customText?: string }
  | { questionIndex: number; kind: 'option'; value: string }

export type QuestionnaireResult = {
  cancelled: boolean
  answers: LegacyQuestionnaireAnswer[] | TuiQuestionnaireAnswer[]
  notes?: Record<string, string>
  overallNote?: string
}

const emptyDraft = (): QuestionDraft => ({ selected: [], custom: '', useCustom: false, note: '' })

export function isAnswered(draft: QuestionDraft | undefined, multiSelect = false): boolean {
  if (!draft) return false
  if (multiSelect) return draft.selected.length > 0 || (draft.useCustom && draft.custom.trim().length > 0)
  return draft.useCustom ? draft.custom.trim().length > 0 : draft.selected.length > 0
}

export function unansweredIndexes(questions: AskQuestionPayload[], drafts: QuestionDraft[]): number[] {
  return questions.flatMap((question, index) => (isAnswered(drafts[index], !!question.multiSelect) ? [] : [index]))
}

function selectedInOptionOrder(question: AskQuestionPayload, draft: QuestionDraft): string[] {
  return question.options.map((option) => option.label).filter((label) => draft.selected.includes(label))
}

export function buildAnswers(questions: AskQuestionPayload[], drafts: QuestionDraft[]): LegacyQuestionnaireAnswer[] {
  return questions.map((question, questionIndex) => {
    const draft = drafts[questionIndex] ?? emptyDraft()
    const custom = draft.custom.trim()
    if (!question.multiSelect && draft.useCustom && custom) {
      return { questionIndex, question: question.question, kind: 'custom', answer: custom }
    }
    if (question.multiSelect) {
      const selected = selectedInOptionOrder(question, draft)
      return {
        questionIndex,
        question: question.question,
        kind: 'multi',
        answer: null,
        selected,
        ...(draft.useCustom && custom ? { customText: custom } : {}),
      }
    }
    return { questionIndex, question: question.question, kind: 'option', answer: draft.selected[0] ?? null }
  })
}

export function buildTuiAnswers(questions: AskQuestionPayload[], drafts: QuestionDraft[]): TuiQuestionnaireAnswer[] {
  return questions.map((question, questionIndex) => {
    const draft = drafts[questionIndex] ?? emptyDraft()
    const custom = draft.custom.trim()
    if (!question.multiSelect && draft.useCustom && custom) {
      return { questionIndex, kind: 'custom', text: custom }
    }
    if (question.multiSelect) {
      const selectedLabels = selectedInOptionOrder(question, draft)
      return {
        questionIndex,
        kind: 'multi',
        selectedLabels,
        ...(draft.useCustom && custom ? { customText: custom } : {}),
      }
    }
    const value = draft.selected[0]
    return value === undefined
      ? { questionIndex, kind: 'custom', text: custom }
      : { questionIndex, kind: 'option', value }
  })
}

export function buildQuestionNotes(questions: AskQuestionPayload[], drafts: QuestionDraft[]): Record<string, string> | undefined {
  const notes: Record<string, string> = {}
  questions.forEach((question, index) => {
    const note = drafts[index]?.note ?? ''
    if (note.trim()) notes[question.question] = note
  })
  return Object.keys(notes).length ? notes : undefined
}

export function chooseOption(draft: QuestionDraft, label: string, multi: boolean): QuestionDraft {
  if (!multi) return { ...draft, selected: [label], useCustom: false }
  const selected = draft.selected.includes(label) ? draft.selected.filter((value) => value !== label) : [...draft.selected, label]
  return { ...draft, selected }
}

/** Drafts survive defer/unmount but remain process-local, keyed by the stable request ID. */
const drafts = new Map<string, QuestionDraft[]>()
const overallNotes = new Map<string, string>()

export function loadDrafts(requestId: string, count: number): QuestionDraft[] {
  const saved = drafts.get(requestId) ?? []
  return Array.from({ length: count }, (_value, index) => ({ ...emptyDraft(), ...saved[index] }))
}

export function saveDrafts(requestId: string, next: QuestionDraft[]): void {
  drafts.delete(requestId)
  drafts.set(requestId, next.map((draft) => ({ ...draft, selected: [...draft.selected] })))
}

export function loadOverallNote(requestId: string): string {
  return overallNotes.get(requestId) ?? ''
}

export function saveOverallNote(requestId: string, note: string): void {
  if (note) overallNotes.set(requestId, note)
  else overallNotes.delete(requestId)
}

export function clearDrafts(requestId: string): void {
  drafts.delete(requestId)
  overallNotes.delete(requestId)
}
