import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { sha256 } from '@noble/hashes/sha2.js'
import { canonicalUiResultJson, type UiRequest, type UiResponse } from '@shared/remote'
import { resolveAdapter, fallbackRawPayload, FALLBACK_NOTICE } from '../extensions/adapter-registry'
import type { WebUiRequest } from '../transport/web-ui-request'
import { DisconnectedError, RpcRejectedError } from '../transport/host-connection'
import { emptyQuestionnaireUiState, questionnaireUiKey, useWorkbench, type QuestionnaireSubmission, type QuestionnaireUiState } from './workbench-store'

export type UiActionAck = { accepted: boolean; status?: string; retryAfterMs?: number }
export type DialogActions = {
  onRespond(id: string, response: Omit<UiResponse, 'id'>): Promise<UiActionAck | void>
  onCancel(id: string, details?: { sessionKey: string; submissionId: string }): Promise<UiActionAck | void>
  onActivity(id: string, sessionKey: string): Promise<boolean>
  onResolved(id: string, sessionKey: string): void
}

export function ExtensionDialogs({ requests, sessionKey, hostId = '', actions, readOnly = false }: { requests: WebUiRequest[]; sessionKey: string; hostId?: string; actions: DialogActions; readOnly?: boolean }) {
  const visible = requests.filter((request) => request.sessionKey === sessionKey && request.method !== 'notify')
  if (visible.length === 0) return null
  return (
    <div className="extension-dialogs" role="region" aria-label="Extension dialogs">
      {visible.map((request) => <DialogCard key={request.id} request={request} hostId={hostId} actions={actions} readOnly={readOnly} />)}
    </div>
  )
}

function DialogCard({ request, hostId, actions, readOnly }: { request: WebUiRequest; hostId: string; actions: DialogActions; readOnly: boolean }) {
  if (readOnly) return <ReadOnlyDialog request={request} />
  const adapter = resolveAdapter(request)
  const respond = (response: Omit<UiResponse, 'id'>) => void actions.onRespond(request.id, response).then((ack) => {
    if (ack?.accepted) actions.onResolved(request.id, request.sessionKey)
  }).catch(() => undefined)
  const cancel = () => void actions.onCancel(request.id).then((ack) => {
    if (ack?.accepted) actions.onResolved(request.id, request.sessionKey)
  }).catch(() => undefined)

  if (adapter.kind === 'fallback') {
    const toolName = request.method === 'custom' && request.kind === 'unknown_custom' ? request.toolName : 'image_review'
    return (
      <div className="ext-dialog fallback-card" role="alert">
        <div className="fallback-head">
          <strong>{adapter.extension}</strong><span className="fallback-tool">{toolName}</span><span className="fallback-notice">{FALLBACK_NOTICE}</span>
        </div>
        <details className="fallback-raw"><summary>Raw payload</summary><pre>{fallbackRawPayload(request)}</pre></details>
        <button onClick={cancel}>Đóng</button>
      </div>
    )
  }
  if (request.method === 'select') return (
    <div className="ext-dialog">
      <strong>{request.title}</strong>
      <ul role="listbox">{request.options.map((option) => <li key={option}><button onClick={() => respond({ value: option })}>{option}</button></li>)}</ul>
      <button onClick={cancel}>Huỷ</button>
    </div>
  )
  if (request.method === 'confirm') return (
    <div className="ext-dialog">
      <strong>{request.title}</strong><p>{request.message}</p>
      <button className="primary" onClick={() => respond({ confirmed: true })}>Đồng ý</button>
      <button onClick={cancel}>Huỷ</button>
    </div>
  )
  if (request.method === 'input' || request.method === 'editor') return <InputDialog request={request} onRespond={respond} onCancel={cancel} />
  if (request.method === 'custom' && request.kind === 'ask_user_question') {
    return <AskUserQuestions request={request} hostId={hostId} onRespond={(response) => actions.onRespond(request.id, response)} onCancel={(details) => actions.onCancel(request.id, details)} onActivity={(session) => actions.onActivity(request.id, session)} onResolved={actions.onResolved} />
  }
  if (request.method === 'custom' && request.kind === 'image_review') return <ImageReview request={request} onRespond={respond} onCancel={cancel} />
  return null
}

function ReadOnlyDialog({ request }: { request: WebUiRequest }) {
  let title = 'Yêu cầu của host'
  let body: ReactNode = null
  if (request.method === 'select') {
    title = request.title
    body = <ul>{request.options.map((option) => <li key={option}>{option}</li>)}</ul>
  } else if (request.method === 'confirm') {
    title = request.title
    body = <p>{request.message}</p>
  } else if (request.method === 'input' || request.method === 'editor') {
    title = request.title
  } else if (request.method === 'custom' && request.kind === 'ask_user_question') {
    title = 'Câu hỏi cần trả lời'
    body = <ol>{request.questions.map((question, index) => (
      <li key={index}>
        <strong>{question.question}</strong>
        {question.header && <p>{question.header}</p>}
        <ul>{question.options.map((option) => (
          <li key={option.label}>{option.label}{option.description ? ` — ${option.description}` : ''}</li>
        ))}</ul>
      </li>
    ))}</ol>
  } else if (request.method === 'custom' && request.kind === 'image_review') {
    title = request.title
    body = <><p>{request.question}</p>{request.context && <p>{request.context}</p>}<ul>{request.options.map((option) => <li key={option}>{option}</li>)}</ul></>
  } else if (request.method === 'custom' && request.kind === 'unknown_custom') {
    title = request.extensionName
    body = <p>{request.toolName} · {request.rawKind}</p>
  } else {
    return null
  }
  return (
    <section className="ext-dialog guest-readonly" aria-label="Yêu cầu chỉ xem">
      <strong>{title}</strong>
      <p>Chủ phiên cần phản hồi. Guest đang ở chế độ chỉ xem nên không thể trả lời hoặc huỷ yêu cầu.</p>
      {body}
    </section>
  )
}

type InputRequest = Extract<UiRequest, { method: 'input' | 'editor' }>
function InputDialog({ request, onRespond, onCancel }: { request: InputRequest; onRespond(response: Omit<UiResponse, 'id'>): void; onCancel(): void }) {
  const [value, setValue] = useState(request.method === 'editor' ? request.prefill ?? '' : '')
  return (
    <div className="ext-dialog">
      <strong>{request.title}</strong>
      {request.method === 'input'
        ? <input value={value} placeholder={request.placeholder ?? ''} onChange={(event) => setValue(event.target.value)} aria-label={request.title} />
        : <textarea value={value} onChange={(event) => setValue(event.target.value)} aria-label={request.title} rows={6} />}
      <button className="primary" disabled={!value.trim()} onClick={() => onRespond({ value })}>Gửi</button>
      <button onClick={onCancel}>Huỷ</button>
    </div>
  )
}

type AskQuestionRequest = Extract<UiRequest, { method: 'custom'; kind: 'ask_user_question' }>
type QuestionnaireAnswer = Record<string, unknown>
type BuiltQuestionnaire = { result: Record<string, unknown>; fingerprintValue: Record<string, unknown> }
type QuestionSubmission = QuestionnaireSubmission

const EMPTY_QUESTIONNAIRE_UI = emptyQuestionnaireUiState()
const ACTIVITY_WINDOW_MS = 5_000

function responseFingerprint(value: unknown): string {
  const bytes = sha256(new TextEncoder().encode(canonicalUiResultJson(value)))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function newSubmissionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

function buildQuestionnaireResult(request: AskQuestionRequest, draft: QuestionnaireUiState): BuiltQuestionnaire | null {
  const tuiV1 = request.schemaVersion === 1
  const answers: QuestionnaireAnswer[] = []
  for (const [questionIndex, question] of request.questions.entries()) {
    const selected = new Set(draft.selected[questionIndex] ?? [])
    const selectedLabels = question.options.map((option) => option.label).filter((label) => selected.has(label))
    const customText = (draft.custom[questionIndex] ?? '').trim()
    if (question.multiSelect) {
      if (selectedLabels.length === 0 && !customText) return null
      answers.push(tuiV1
        ? { questionIndex, kind: 'multi', selectedLabels, ...(customText ? { customText } : {}) }
        : { questionIndex, question: question.question, kind: 'multi', answer: null, selected: selectedLabels, ...(customText ? { customText } : {}) })
      continue
    }
    if (customText) {
      answers.push(tuiV1
        ? { questionIndex, kind: 'custom', text: customText }
        : { questionIndex, question: question.question, kind: 'custom', answer: customText })
      continue
    }
    const value = selectedLabels[0]
    if (!value) return null
    answers.push(tuiV1
      ? { questionIndex, kind: 'option', value }
      : { questionIndex, question: question.question, kind: 'option', answer: value })
  }

  const notes: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [questionIndex, note] of Object.entries(draft.notes)) {
    const question = request.questions[Number(questionIndex)]
    if (question && note.trim()) notes[question.question] = note
  }
  const fingerprintValue: Record<string, unknown> = {
    answers,
    ...(Object.keys(notes).length ? { notes } : {}),
    ...(draft.overallNote.trim() ? { overallNote: draft.overallNote } : {}),
  }
  // The client→host contract requires an explicit cancellation flag. The host
  // strips `cancelled: false` before forwarding/fingerprinting the owner result.
  return { result: { cancelled: false, ...fingerprintValue }, fingerprintValue }
}

function questionnairePayloadError(built: BuiltQuestionnaire, draft: QuestionnaireUiState): string | null {
  const textValues = [...Object.values(draft.custom), ...Object.values(draft.notes), draft.overallNote]
  if (textValues.some((value) => new TextEncoder().encode(value).byteLength > 64 * 1024)) {
    return 'Một câu trả lời hoặc ghi chú vượt giới hạn 64 KiB.'
  }
  if (new TextEncoder().encode(JSON.stringify(built.fingerprintValue)).byteLength > 384 * 1024) {
    return 'Toàn bộ câu trả lời vượt giới hạn 384 KiB; rút ngắn ghi chú rồi thử lại.'
  }
  return null
}

function questionnaireIsDirty(draft: QuestionnaireUiState): boolean {
  return Object.values(draft.selected).some((labels) => labels.length > 0) ||
    Object.values(draft.custom).some((text) => !!text.trim()) ||
    Object.values(draft.notes).some((text) => !!text.trim()) || !!draft.overallNote.trim()
}

function AskUserQuestions({ request, hostId, onRespond, onCancel, onActivity, onResolved }: {
  request: AskQuestionRequest
  hostId: string
  onRespond(response: Omit<UiResponse, 'id'>): Promise<UiActionAck | void>
  onCancel(details?: { sessionKey: string; submissionId: string }): Promise<UiActionAck | void>
  onActivity(sessionKey: string): Promise<boolean>
  onResolved(id: string, sessionKey: string): void
}) {
  const key = questionnaireUiKey(hostId, request.sessionKey, request.id)
  const draft = useWorkbench((state) => state.questionnaireUi[key] ?? EMPTY_QUESTIONNAIRE_UI)
  const updateDraft = useWorkbench((state) => state.updateQuestionnaireUi)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [legacySubmitting, setLegacySubmitting] = useState(false)
  const [cooldownNow, setCooldownNow] = useState(Date.now())
  const submitLock = useRef(false)
  const reopenButton = useRef<HTMLButtonElement>(null)
  const firstControl = useRef<HTMLInputElement>(null)
  const wasDeferred = useRef(draft.deferred)
  const activity = useRef<{ lastSentAt: number; timer: ReturnType<typeof setTimeout> | null }>({ lastSentAt: -Infinity, timer: null })
  const tuiV1 = request.schemaVersion === 1
  const phase = tuiV1 ? draft.submission?.phase ?? 'OPEN' : legacySubmitting ? 'SUBMITTING' : 'OPEN'
  const busy = phase === 'SUBMITTING'
  const frozen = phase === 'UNKNOWN' || draft.terminalStatus === 'not_owner'
  const currentSubmission = tuiV1 ? draft.submission : undefined
  const cooldownUntil = draft.retryAfterUntil ?? currentSubmission?.retryAfterUntil ?? 0
  const coolingDown = cooldownUntil > cooldownNow
  const dirty = questionnaireIsDirty(draft)

  useEffect(() => {
    if (!coolingDown) return
    const timer = setTimeout(() => setCooldownNow(Date.now()), Math.max(0, cooldownUntil - Date.now()))
    return () => clearTimeout(timer)
  }, [cooldownUntil, coolingDown])

  useEffect(() => {
    if (draft.deferred) reopenButton.current?.focus()
    else if (wasDeferred.current) firstControl.current?.focus()
    wasDeferred.current = draft.deferred
  }, [draft.deferred])

  useEffect(() => () => {
    if (activity.current.timer) clearTimeout(activity.current.timer)
  }, [request.id])

  const setDraft = (update: (current: QuestionnaireUiState) => QuestionnaireUiState) => {
    updateDraft(hostId, request.sessionKey, request.id, update)
  }

  const markActivity = () => {
    if (!tuiV1) return
    const now = Date.now()
    const elapsed = now - activity.current.lastSentAt
    if (elapsed >= ACTIVITY_WINDOW_MS) {
      activity.current.lastSentAt = now
      void onActivity(request.sessionKey).catch(() => false)
      return
    }
    if (activity.current.timer) return
    activity.current.timer = setTimeout(() => {
      activity.current.timer = null
      const current = useWorkbench.getState().questionnaireUi[key]
      if (!current || current.deferred || current.submission?.phase === 'SUBMITTING' || current.submission?.phase === 'UNKNOWN') return
      activity.current.lastSentAt = Date.now()
      void onActivity(request.sessionKey).catch(() => false)
    }, ACTIVITY_WINDOW_MS - elapsed)
  }

  const updateField = (updater: (current: QuestionnaireUiState) => QuestionnaireUiState) => {
    if (busy || frozen) return
    setDraft((current) => ({ ...updater(current), submission: undefined, error: undefined }))
    markActivity()
  }

  const useAck = async (mode: 'respond' | 'cancel', submission?: QuestionSubmission, legacyResponse?: Omit<UiResponse, 'id'>) => {
    if (submitLock.current) return
    submitLock.current = true
    if (!tuiV1) setLegacySubmitting(true)
    try {
      const ack = mode === 'cancel'
        ? await onCancel(submission ? { sessionKey: request.sessionKey, submissionId: submission.submissionId } : undefined)
        : await onRespond(submission?.response ?? legacyResponse ?? {})
      if (ack?.accepted) {
        if (tuiV1) {
          const latest = useWorkbench.getState().questionnaireUi[key]?.submission
          if (!submission || latest?.submissionId !== submission.submissionId || latest.fingerprint !== submission.fingerprint) return
        }
        onResolved(request.id, request.sessionKey)
        return
      }
      const status = ack?.status
      if (status === 'invalid_result' || status === 'rate_limited') {
        if (tuiV1 && submission) {
          setDraft((current) => ({
            ...current,
            error: status === 'rate_limited' ? 'Đang giới hạn lượt gửi. Chờ một chút rồi thử lại.' : 'Câu trả lời chưa hợp lệ; kiểm tra lại nội dung rồi gửi lại.',
            submission: { ...submission, phase: 'OPEN' },
            ...(ack?.retryAfterMs ? { retryAfterUntil: Date.now() + ack.retryAfterMs } : {}),
          }))
        } else {
          setDraft((current) => ({ ...current, error: status === 'rate_limited' ? 'Đang giới hạn lượt gửi. Chờ một chút rồi thử lại.' : 'Câu trả lời chưa hợp lệ; kiểm tra lại nội dung rồi gửi lại.' }))
        }
        return
      }
      if (status === 'not_owner') {
        setDraft((current) => ({
          ...current,
          deferred: true,
          terminalStatus: 'not_owner',
          error: 'Session đã đổi chủ; câu trả lời này được giữ lại nhưng không thể gửi lại.',
          submission: current.submission ? { ...current.submission, phase: 'UNKNOWN' } : undefined,
        }))
        return
      }
      if (status === 'already_answered' || status === 'expired' || status === 'generation_stale' || status === 'unauthorized' || status === 'unsupported') {
        onResolved(request.id, request.sessionKey)
        return
      }
      if (tuiV1 && submission) {
        setDraft((current) => ({
          ...current,
          error: 'Kết quả gửi chưa rõ. Giữ câu trả lời nguyên trạng và chờ host xác nhận; không gửi lại.',
          submission: { ...submission, phase: 'UNKNOWN' },
        }))
      } else if (ack) {
        setDraft((current) => ({ ...current, error: 'Không gửi được câu trả lời. Thử lại.' }))
      }
    } catch (cause) {
      const beforeSend = cause instanceof DisconnectedError && cause.beforeSend
      const rejectedBeforeCommit = cause instanceof RpcRejectedError
      if (tuiV1 && submission) {
        const remainsUnknown = submission.phase === 'UNKNOWN' || (!beforeSend && !rejectedBeforeCommit)
        setDraft((current) => ({
          ...current,
          error: remainsUnknown
            ? 'Kết quả gửi chưa rõ vì mất kết nối. Câu trả lời đã khóa để chờ xác nhận.'
            : rejectedBeforeCommit
              ? 'Host từ chối yêu cầu trước khi xử lý. Nội dung vẫn được giữ; kiểm tra lỗi rồi thử lại.'
              : 'Chưa gửi được vì kết nối đang ngoại tuyến. Nội dung vẫn được giữ; thử lại khi có mạng.',
          submission: { ...submission, phase: remainsUnknown ? 'UNKNOWN' : 'OPEN' },
        }))
      } else {
        setDraft((current) => ({ ...current, error: cause instanceof Error ? cause.message : String(cause) }))
      }
    } finally {
      submitLock.current = false
      if (!tuiV1) setLegacySubmitting(false)
    }
  }

  const sendCurrent = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || frozen || coolingDown || submitLock.current) return
    const built = buildQuestionnaireResult(request, draft)
    if (!built) {
      setDraft((current) => ({ ...current, error: 'Trả lời từng câu trước khi gửi.' }))
      return
    }
    const payloadError = questionnairePayloadError(built, draft)
    if (payloadError) {
      setDraft((current) => ({ ...current, error: payloadError }))
      return
    }
    if (coolingDown) return
    if (!tuiV1) {
      await useAck('respond', undefined, { result: built.result })
      return
    }
    const fingerprint = responseFingerprint(built.fingerprintValue)
    const existing = draft.submission
    const submissionId = existing?.phase === 'OPEN' && existing.mode === 'respond' && existing.fingerprint === fingerprint
      ? existing.submissionId
      : newSubmissionId()
    const submission: QuestionSubmission = {
      submissionId,
      fingerprint,
      mode: 'respond',
      response: { sessionKey: request.sessionKey, submissionId, result: built.result },
      phase: 'SUBMITTING',
    }
    setDraft((current) => ({ ...current, deferred: false, error: undefined, submission }))
    await useAck('respond', submission)
  }

  const retryUnknown = () => {
    if (!currentSubmission || submitLock.current || phase !== 'UNKNOWN' || draft.terminalStatus === 'not_owner') return
    const previous = currentSubmission
    setDraft((current) => ({ ...current, error: undefined, submission: { ...previous, phase: 'SUBMITTING' } }))
    // Keep the prior UNKNOWN phase in this attempt's receipt so a pre-send drop during
    // reconciliation cannot be mistaken for the first, definitely-unsent delivery.
    void useAck(previous.mode, previous)
  }

  const cancelQuestion = async () => {
    if (busy || frozen || coolingDown || submitLock.current) return
    setConfirmCancel(false)
    if (!tuiV1) {
      await useAck('cancel')
      return
    }
    const result = { cancelled: true, answers: [] }
    const fingerprint = responseFingerprint(result)
    const existing = draft.submission
    const submissionId = existing?.phase === 'OPEN' && existing.mode === 'cancel' && existing.fingerprint === fingerprint
      ? existing.submissionId
      : newSubmissionId()
    const submission: QuestionSubmission = {
      submissionId,
      fingerprint,
      mode: 'cancel',
      response: { sessionKey: request.sessionKey, submissionId, cancelled: true },
      phase: 'SUBMITTING',
    }
    setDraft((current) => ({ ...current, error: undefined, submission }))
    await useAck('cancel', submission)
  }

  const deferQuestion = () => {
    setConfirmCancel(false)
    if (phase === 'OPEN') setDraft((current) => ({ ...current, deferred: true }))
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    if (phase === 'OPEN') deferQuestion()
  }

  if (draft.deferred) {
    return (
      <section className="ext-dialog ask-user ask-user-deferred" aria-label="Câu hỏi đang để sau">
        <div className="ask-user-head"><h3>Câu hỏi đang chờ</h3></div>
        {draft.error && <p className="ask-user-error" role="status">{draft.error}</p>}
        <button ref={reopenButton} type="button" onClick={() => setDraft((current) => ({ ...current, deferred: false }))}>Mở lại</button>
      </section>
    )
  }

  return (
    <section className="ext-dialog ask-user" aria-label="Câu hỏi cần trả lời" onKeyDown={handleKeyDown}>
      <header className="ask-user-head">
        <h3>Câu hỏi</h3>
        <span>{request.questions.length} câu</span>
      </header>
      <form className="ask-user-form" onSubmit={(event) => void sendCurrent(event)} aria-busy={busy || frozen}>
        <div className="ask-user-questions">
          {request.questions.map((question, index) => (
            <fieldset className="ask-question" key={index} disabled={busy || frozen}>
              <legend className="ask-question-heading">
                <span className="ask-question-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                <span className="ask-question-copy">
                  <span className="ask-question-title">{question.question}</span>
                  {question.header && <span className="ask-question-category">{question.header}</span>}
                </span>
              </legend>
              <div className="ask-options">
                {question.options.map((option, optionIndex) => {
                  const checked = (draft.selected[index] ?? []).includes(option.label)
                  return (
                    <label className={`ask-option${checked ? ' selected' : ''}`} key={option.label}>
                      <input
                        ref={index === 0 && optionIndex === 0 ? firstControl : undefined}
                        className="ask-choice-input"
                        type={question.multiSelect ? 'checkbox' : 'radio'}
                        name={`question-${request.id}-${index}`}
                        checked={checked}
                        disabled={busy || frozen}
                        onChange={() => updateField((current) => {
                          const chosen = current.selected[index] ?? []
                          const next = question.multiSelect
                            ? chosen.includes(option.label) ? chosen.filter((item) => item !== option.label) : [...chosen, option.label]
                            : [option.label]
                          return {
                            ...current,
                            selected: { ...current.selected, [index]: next },
                            ...(!question.multiSelect ? { custom: { ...current.custom, [index]: '' } } : {}),
                          }
                        })}
                      />
                      <span className="ask-option-copy">
                        <span className="ask-option-label">{option.label}</span>
                        {option.description && <span className="ask-option-description">{option.description}</span>}
                        {option.preview && <span className="ask-option-preview">{option.preview}</span>}
                      </span>
                    </label>
                  )
                })}
              </div>
              <label className="ask-custom-answer">
                <span>Hoặc câu trả lời khác</span>
                <input
                  ref={index === 0 && question.options.length === 0 ? firstControl : undefined}
                  aria-label={`Câu trả lời khác ${index + 1}`}
                  disabled={busy || frozen}
                  value={draft.custom[index] ?? ''}
                  placeholder="Viết câu trả lời…"
                  onChange={(event) => {
                    const value = event.target.value
                    updateField((current) => ({
                      ...current,
                      custom: { ...current.custom, [index]: value },
                      ...(!question.multiSelect && value.trim() ? { selected: { ...current.selected, [index]: [] } } : {}),
                    }))
                  }}
                />
              </label>
              <label className="ask-custom-answer">
                <span>Ghi chú câu {index + 1}</span>
                <textarea
                  aria-label={`Ghi chú câu ${index + 1}`}
                  disabled={busy || frozen}
                  rows={2}
                  value={draft.notes[index] ?? ''}
                  onChange={(event) => updateField((current) => ({ ...current, notes: { ...current.notes, [index]: event.target.value } }))}
                />
              </label>
            </fieldset>
          ))}
        </div>
        <label className="ask-custom-answer">
          <span>Ghi chú chung</span>
          <textarea
            aria-label="Ghi chú chung"
            rows={2}
            disabled={busy || frozen}
            value={draft.overallNote}
            onChange={(event) => updateField((current) => ({ ...current, overallNote: event.target.value }))}
          />
        </label>
        {busy && <p className="ask-user-error" role="status">Đang chờ xác nhận từ host…</p>}
        {frozen && <p className="ask-user-error" role="status">{draft.error ?? 'Kết quả chưa xác định; nội dung đang khóa.'}</p>}
        {draft.error && phase === 'OPEN' && <p className="ask-user-error" role="alert">{draft.error}</p>}
        {coolingDown && <p className="ask-user-error" role="status">Có thể thử lại sau {Math.ceil((cooldownUntil - cooldownNow) / 1000)} giây.</p>}
        {confirmCancel && (
          <div role="alertdialog" aria-labelledby={`cancel-title-${request.id}`}>
            <p id={`cancel-title-${request.id}`}>Hủy câu hỏi này? Phần trả lời đang nhập sẽ không được gửi.</p>
            <button type="button" onClick={() => setConfirmCancel(false)}>Giữ câu hỏi</button>
            <button type="button" onClick={() => void cancelQuestion()}>Xác nhận hủy</button>
          </div>
        )}
        <div className="ask-user-footer">
          <button className="primary ask-user-submit" type="submit" disabled={busy || frozen || coolingDown} aria-disabled={busy || frozen || coolingDown} aria-busy={busy}>
            {busy ? 'Đang gửi…' : currentSubmission?.phase === 'OPEN' ? 'Thử lại câu trả lời' : 'Gửi câu trả lời'}
          </button>
          {frozen && draft.terminalStatus !== 'not_owner' && <button type="button" onClick={retryUnknown}>Kiểm tra lại</button>}
          <button type="button" onClick={deferQuestion} disabled={busy || frozen}>Để sau</button>
          <button type="button" onClick={() => dirty ? setConfirmCancel(true) : void cancelQuestion()} disabled={busy || frozen || coolingDown}>Hủy câu hỏi</button>
        </div>
      </form>
    </section>
  )
}

function ImageReview({ request, onRespond, onCancel }: {
  request: Extract<UiRequest, { method: 'custom'; kind: 'image_review' }>
  onRespond(response: Omit<UiResponse, 'id'>): void
  onCancel(): void
}) {
  const [selected, setSelected] = useState<{ label: string; index: number } | null>(null)
  const [feedback, setFeedback] = useState('')
  const imageCanLoad = /^https?:\/\//i.test(request.image) || request.image.startsWith('data:') || request.image.startsWith('blob:')
  const choiceMap = ['approve', 'revise', 'reject', 'cancel']
  return (
    <div className="ext-dialog">
      <strong>{request.title}</strong>
      {imageCanLoad
        ? <img src={request.image} alt={request.title} />
        : <p className="notice">Ảnh nằm trên host và không được tải về trình duyệt; xem trước không khả dụng ở đây.</p>}
      <p>{request.question}</p>
      {request.context && <p className="muted">{request.context}</p>}
      <ul role="listbox">
        {request.options.map((option, index) => (
          <li key={option}><button aria-pressed={selected?.label === option} onClick={() => setSelected({ label: option, index })}>{option}</button></li>
        ))}
      </ul>
      {request.allowFeedback && <textarea aria-label="Feedback" value={feedback} onChange={(event) => setFeedback(event.target.value)} placeholder="Nhận xét thêm…" rows={2} />}
      <div className="dialog-actions">
        <button onClick={onCancel}>Huỷ</button>
        <button
          className="primary"
          disabled={!selected}
          onClick={() => selected && onRespond({ result: { choice: choiceMap[selected.index] ?? 'approve', label: selected.label, ...(request.allowFeedback && feedback ? { feedback } : {}) } })}
        >Xác nhận</button>
      </div>
    </div>
  )
}
