// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UiResponseSchema, type UiRequest, type UiResponse } from '@shared/remote'
import { ExtensionDialogs, type DialogActions } from '../workbench/ExtensionDialogs'
import { emptyTimeline } from '../workbench/timeline-store'
import { questionnaireUiKey, useWorkbench } from '../workbench/workbench-store'
import { normalizeUnknownCustomUiRequest, type WebUiRequest } from '../transport/web-ui-request'
import { DisconnectedError } from '../transport/host-connection'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  useWorkbench.setState({ slices: {}, activeHostId: null, questionnaireUi: {}, notice: null })
})

const HOST_ID = 'host-dialog-test'
const SESSION_KEY = 'proj/s.jsonl'
type AskRequest = Extract<UiRequest, { method: 'custom'; kind: 'ask_user_question' }>

function askRequest(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    id: 'u-question',
    sessionKey: SESSION_KEY,
    method: 'custom',
    kind: 'ask_user_question',
    questions: [
      { question: 'Database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
      { question: 'Features?', multiSelect: true, options: [{ label: 'Auth' }, { label: 'Search' }] },
    ],
    ...overrides,
  }
}

function seedQuestion(request: WebUiRequest): void {
  useWorkbench.setState({ slices: {}, activeHostId: null, questionnaireUi: {}, notice: null })
  useWorkbench.getState().ensureSlice(HOST_ID)
  const timeline = { ...emptyTimeline(), sessionKey: request.sessionKey, pendingUi: [request] }
  useWorkbench.getState().setTimeline(HOST_ID, request.sessionKey, timeline)
}

function defaultActions(overrides: Partial<DialogActions> = {}): DialogActions {
  return {
    onRespond: vi.fn(async () => ({ accepted: true })),
    onCancel: vi.fn(async () => ({ accepted: true })),
    onActivity: vi.fn(async () => true),
    onResolved: vi.fn((id, sessionKey) => useWorkbench.getState().dismissUi(HOST_ID, sessionKey, id)),
    ...overrides,
  }
}

function renderQuestionnaire(request: AskRequest, overrides: Partial<DialogActions> = {}) {
  seedQuestion(request)
  const actions = defaultActions(overrides)
  const rendered = render(<ExtensionDialogs requests={[request]} sessionKey={request.sessionKey} hostId={HOST_ID} actions={actions} />)
  return { ...rendered, actions }
}

describe('ExtensionDialogs (spec T4)', () => {
  it('unknown custom UI reaches a warning fallback card, with tool identity and redacted raw payload', async () => {
    const actions = defaultActions()
    const raw = {
      id: 'u-unknown',
      sessionKey: SESSION_KEY,
      method: 'custom',
      kind: 'vendor_action',
      extensionName: 'vendor-extension',
      toolName: 'dangerous_tool',
      apiToken: 'do-not-show-this',
      prompt: 'Need human input',
    }
    const unknown = normalizeUnknownCustomUiRequest(raw)
    if (!unknown) throw new Error('test fixture should satisfy fallback routing envelope')
    render(<ExtensionDialogs requests={[unknown]} sessionKey={SESSION_KEY} actions={actions} />)

    expect(screen.getByText('vendor-extension')).toBeTruthy()
    expect(screen.getByText('dangerous_tool')).toBeTruthy()
    expect(screen.getByText('Chưa hỗ trợ trên Web')).toBeTruthy()
    fireEvent.click(screen.getByText('Raw payload'))
    await waitFor(() => expect(screen.getByText(/apiToken/)).toBeTruthy())
    const rawText = document.querySelector('.fallback-raw pre')?.textContent ?? ''
    expect(rawText).toContain('[redacted]')
    expect(document.body.textContent).not.toContain('do-not-show-this')
    fireEvent.click(screen.getByText('Đóng'))
    await waitFor(() => expect(actions.onCancel).toHaveBeenCalledWith('u-unknown'))
  })

  it('host-local image_review path falls back honestly instead of showing a broken image', () => {
    const request = {
      id: 'u-image', sessionKey: SESSION_KEY, method: 'custom', kind: 'image_review',
      image: 'D:/private/workspace/result.png', title: 'Review image', question: 'Looks right?',
      options: ['approve', 'revise'], allowFeedback: false,
    } as unknown as UiRequest
    render(<ExtensionDialogs requests={[request]} sessionKey={SESSION_KEY} actions={defaultActions()} />)
    expect(screen.getByText('pi-image-gen')).toBeTruthy()
    expect(screen.getByText('Chưa hỗ trợ trên Web')).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('legacy worker response keeps answer/selected shape while carrying both kinds of notes', async () => {
    const request = askRequest()
    const onRespond = vi.fn(async (_id: string, _response: Omit<UiResponse, 'id'>) => ({ accepted: true }))
    const { actions } = renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()

    await user.click(screen.getByLabelText('SQLite'))
    await user.click(screen.getByLabelText('Auth'))
    await user.click(screen.getByLabelText('Search'))
    await user.type(screen.getByLabelText('Câu trả lời khác 2'), 'Deploy')
    await user.type(screen.getByLabelText('Ghi chú câu 1'), 'Prefer local storage')
    await user.type(screen.getByLabelText('Ghi chú chung'), 'Keep it simple')
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    const [id, response] = onRespond.mock.calls[0]
    expect(id).toBe('u-question')
    expect(response).toEqual({
      result: {
        cancelled: false,
        answers: [
          { questionIndex: 0, question: 'Database?', kind: 'option', answer: 'SQLite' },
          { questionIndex: 1, question: 'Features?', kind: 'multi', answer: null, selected: ['Auth', 'Search'], customText: 'Deploy' },
        ],
        notes: { 'Database?': 'Prefer local storage' },
        overallNote: 'Keep it simple',
      },
    })
    expect(UiResponseSchema.safeParse({ id, ...response }).success).toBe(true)
    expect(actions.onResolved).toHaveBeenCalledWith('u-question', SESSION_KEY)
  })

  it('TUI v1 sends strict rows, notes and session-scoped submission identity without nulls', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const onRespond = vi.fn(async (_id: string, _response: Omit<UiResponse, 'id'>) => ({ accepted: true, status: 'accepted' }))
    renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()

    await user.click(screen.getByLabelText('Postgres'))
    await user.click(screen.getByLabelText('Auth'))
    await user.click(screen.getByLabelText('Search'))
    await user.type(screen.getByLabelText('Câu trả lời khác 2'), 'Deploy')
    expect((screen.getByLabelText('Auth') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Search') as HTMLInputElement).checked).toBe(true)
    await user.type(screen.getByLabelText('Ghi chú câu 1'), 'Local first')
    await user.type(screen.getByLabelText('Ghi chú chung'), 'No cloud')
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    const [id, response] = onRespond.mock.calls[0]
    expect(id).toBe(request.id)
    expect(response.sessionKey).toBe(SESSION_KEY)
    expect(response.submissionId).toEqual(expect.any(String))
    expect(response).toEqual({
      sessionKey: SESSION_KEY,
      submissionId: response.submissionId,
      result: {
        cancelled: false,
        answers: [
          { questionIndex: 0, kind: 'option', value: 'Postgres' },
          { questionIndex: 1, kind: 'multi', selectedLabels: ['Auth', 'Search'], customText: 'Deploy' },
        ],
        notes: { 'Database?': 'Local first' },
        overallNote: 'No cloud',
      },
    })
    expect(JSON.stringify(response)).not.toContain(':null')
  })

  it('submits the actual TUI v1 form through the host validator with an overall note', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner', questions: [
      { question: 'Pet?', options: [{ label: 'Cat' }, { label: 'Dog' }] },
      { question: 'Brain?', options: [{ label: 'Dancer' }, { label: 'Doctor' }] },
      { question: 'Midnight?', options: [{ label: 'Family' }, { label: 'Sleep' }] },
    ] })
    // Dynamic test-only imports avoid pulling Electron main modules into the web TS project.
    const routerPath = '../../../../src/main/remote/ui-router'
    const hostPath = '../../../../src/main/remote/testing/fake-host'
    const { UiRouter, uiSubmissionFingerprint } = await import(/* @vite-ignore */ routerPath)
    const { FakeHost } = await import(/* @vite-ignore */ hostPath)
    const binding = { pathHash: 'test-path', sessionId: 'test-session', leaseId: 'test-lease', ownerEpoch: 1, generation: 1 }
    let browserFingerprint: string | undefined
    const forward = vi.fn(async (input: { result: unknown; submissionId: string; binding: typeof binding }) => {
      browserFingerprint = useWorkbench.getState().questionnaireUi[questionnaireUiKey(HOST_ID, SESSION_KEY, request.id)]?.submission?.fingerprint
      return { accepted: true, status: 'accepted', submissionId: input.submissionId,
        fingerprint: uiSubmissionFingerprint(input.result), binding: input.binding }
    })
    const router = new UiRouter(new FakeHost(), () => {}, { respondUi: forward } as never)
    expect(router.onTuiRequest(SESSION_KEY, binding, {
      requestId: request.id, binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: request.questions },
    })).toBe(true)
    const onRespond = vi.fn((id: string, response: Omit<UiResponse, 'id'>) =>
      router.respondFromRemote({ id, ...response }, SESSION_KEY, 'tui-owner'))
    renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('Cat'))
    await user.click(screen.getByLabelText('Dancer'))
    await user.click(screen.getByLabelText('Family'))
    await user.type(screen.getByLabelText('Ghi chú chung'), 'Nói chung khá ổn')
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(forward).toHaveBeenCalledOnce())
    expect(forward.mock.calls[0]?.[0].result).toEqual({
      answers: [
        { questionIndex: 0, kind: 'option', value: 'Cat' },
        { questionIndex: 1, kind: 'option', value: 'Dancer' },
        { questionIndex: 2, kind: 'option', value: 'Family' },
      ],
      overallNote: 'Nói chung khá ổn',
    })
    expect(browserFingerprint).toBe(uiSubmissionFingerprint(forward.mock.calls[0]![0].result))
  })

  it('keeps keyboard focus in option → per-question note → overall note → submit order', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    renderQuestionnaire(request)
    const user = userEvent.setup()

    await user.click(screen.getByLabelText('SQLite'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Câu trả lời khác 1'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Ghi chú câu 1'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Auth'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Search'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Câu trả lời khác 2'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Ghi chú câu 2'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Ghi chú chung'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
  })

  it('requires every question, announces validation and preserves the draft', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const onRespond = vi.fn(async () => ({ accepted: true }))
    renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    expect(screen.getByRole('alert').textContent).toContain('Trả lời từng câu')
    expect(onRespond).not.toHaveBeenCalled()
    await user.click(screen.getByLabelText('SQLite'))
    await user.click(screen.getByLabelText('Search'))
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
  })

  it('reuses submissionId for unchanged retries and mints a new one after draft edits', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    let call = 0
    const onRespond = vi.fn(async (_id: string, _response: Omit<UiResponse, 'id'>) => {
      call++
      return call < 3 ? { accepted: false, status: 'invalid_result' } : { accepted: true, status: 'accepted' }
    })
    renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('SQLite'))
    await user.click(screen.getByLabelText('Search'))
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    const firstResponse = onRespond.mock.calls[0]?.[1]
    if (!firstResponse) throw new Error('first submit should have a response payload')
    await user.click(screen.getByRole('button', { name: 'Thử lại câu trả lời' }))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(2))
    expect(onRespond.mock.calls[1]?.[1].submissionId).toBe(firstResponse.submissionId)
    expect(onRespond.mock.calls[1]?.[1].result).toEqual(firstResponse.result)

    await user.type(screen.getByLabelText('Ghi chú chung'), 'Changed after reject')
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(3))
    expect(onRespond.mock.calls[2]?.[1].submissionId).not.toBe(firstResponse.submissionId)
  })

  it('returns a provably pre-send failure to OPEN with its draft and submission id intact', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const onRespond = vi.fn(async (_id: string, _response: Omit<UiResponse, 'id'>) => { throw new DisconnectedError('offline', true) })
    renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('SQLite'))
    await user.click(screen.getByLabelText('Search'))
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('ngoại tuyến'))

    const stateKey = questionnaireUiKey(HOST_ID, SESSION_KEY, request.id)
    const submissionId = useWorkbench.getState().questionnaireUi[stateKey]?.submission?.submissionId
    expect(useWorkbench.getState().questionnaireUi[stateKey]?.submission?.phase).toBe('OPEN')
    expect((screen.getByLabelText('SQLite') as HTMLInputElement).disabled).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Thử lại câu trả lời' }))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(2))
    expect(onRespond.mock.calls[1]?.[1].submissionId).toBe(submissionId)
  })

  it('keeps the inline form and disables edits/dismissal until a matching accepted ack', async () => {
    let resolveResponse!: (value: { accepted: boolean; status: 'accepted' }) => void
    const onRespond = vi.fn(() => new Promise<{ accepted: boolean; status: 'accepted' }>((resolve) => { resolveResponse = resolve }))
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const { actions } = renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('SQLite'))
    await user.click(screen.getByLabelText('Auth'))
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))

    const form = document.querySelector('.ask-user-form')
    expect(form?.getAttribute('aria-busy')).toBe('true')
    expect((screen.getByLabelText('SQLite') as HTMLInputElement).disabled).toBe(true)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('button', { name: 'Mở lại' })).toBeNull()
    expect(actions.onResolved).not.toHaveBeenCalled()

    resolveResponse({ accepted: true, status: 'accepted' })
    await waitFor(() => expect(useWorkbench.getState().slices[HOST_ID]?.timelines[SESSION_KEY]?.pendingUi).toHaveLength(0))
    expect(actions.onResolved).toHaveBeenCalledWith(request.id, SESSION_KEY)
  })

  it('keeps UNKNOWN frozen after a post-send disconnect until a matching id+fingerprint terminal event', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const onRespond = vi.fn(async () => { throw new DisconnectedError('socket dropped', false) })
    renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('SQLite'))
    await user.click(screen.getByLabelText('Search'))
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('mất kết nối'))

    const stateKey = questionnaireUiKey(HOST_ID, SESSION_KEY, request.id)
    const submission = useWorkbench.getState().questionnaireUi[stateKey]?.submission
    expect(submission?.phase).toBe('UNKNOWN')
    expect((screen.getByLabelText('SQLite') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Gửi câu trả lời' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('region', { name: 'Extension dialogs' })).toBeTruthy()

    act(() => useWorkbench.getState().handleUiDismiss(HOST_ID, {
      id: request.id, sessionKey: SESSION_KEY, by: 'remote', source: 'tui-owner',
    }))
    expect(useWorkbench.getState().slices[HOST_ID]?.timelines[SESSION_KEY]?.pendingUi).toHaveLength(1)
    act(() => useWorkbench.getState().handleUiDismiss(HOST_ID, {
      id: request.id, sessionKey: SESSION_KEY, by: 'remote', source: 'worker', outcome: 'accepted',
      submissionId: submission!.submissionId, fingerprint: submission!.fingerprint,
    }))
    expect(useWorkbench.getState().slices[HOST_ID]?.timelines[SESSION_KEY]?.pendingUi).toHaveLength(1)
    act(() => useWorkbench.getState().handleUiDismiss(HOST_ID, {
      id: request.id, sessionKey: SESSION_KEY, by: 'remote', source: 'tui-owner', outcome: 'accepted',
      submissionId: submission!.submissionId, fingerprint: 'wrong-fingerprint',
    }))
    expect(useWorkbench.getState().slices[HOST_ID]?.timelines[SESSION_KEY]?.pendingUi).toHaveLength(1)
    act(() => useWorkbench.getState().handleUiDismiss(HOST_ID, {
      id: request.id, sessionKey: SESSION_KEY, by: 'remote', source: 'tui-owner', outcome: 'accepted',
      submissionId: submission!.submissionId, fingerprint: submission!.fingerprint,
    }))
    expect(useWorkbench.getState().slices[HOST_ID]?.timelines[SESSION_KEY]?.pendingUi).toHaveLength(0)
  })

  it('not_owner terminal state defers and preserves the frozen draft for inspection', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    renderQuestionnaire(request)
    const user = userEvent.setup()
    act(() => useWorkbench.getState().updateQuestionnaireUi(HOST_ID, SESSION_KEY, request.id, (current) => ({
      ...current,
      selected: { 0: ['Postgres'] },
      overallNote: 'Keep as local draft',
      submission: {
        submissionId: 'submission-not-owner',
        fingerprint: 'fingerprint-not-owner',
        mode: 'respond',
        response: { sessionKey: SESSION_KEY, submissionId: 'submission-not-owner', result: { answers: [] } },
        phase: 'UNKNOWN',
      },
    })))

    act(() => useWorkbench.getState().handleUiDismiss(HOST_ID, {
      id: request.id, sessionKey: SESSION_KEY, by: 'system', source: 'tui-owner', outcome: 'not_owner',
    }))
    expect(useWorkbench.getState().slices[HOST_ID]?.timelines[SESSION_KEY]?.pendingUi).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Mở lại' })).toBeTruthy()
    expect(useWorkbench.getState().questionnaireUi[questionnaireUiKey(HOST_ID, SESSION_KEY, request.id)]?.error).toContain('đổi chủ')

    await user.click(screen.getByRole('button', { name: 'Mở lại' }))
    expect((screen.getByLabelText('Postgres') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Ghi chú chung') as HTMLTextAreaElement).value).toBe('Keep as local draft')
    expect((screen.getByLabelText('Postgres') as HTMLInputElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Kiểm tra lại' })).toBeNull()
  })

  it('UNKNOWN retry reuses the frozen payload and waits for its matching accepted ack', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    let calls = 0
    const onRespond = vi.fn(async (_id: string, _response: Omit<UiResponse, 'id'>) => {
      calls++
      if (calls === 1) throw new DisconnectedError('socket dropped', false)
      return { accepted: true, status: 'accepted' }
    })
    const { actions } = renderQuestionnaire(request, { onRespond })
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('SQLite'))
    await user.click(screen.getByLabelText('Search'))
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('mất kết nối'))
    const original = onRespond.mock.calls[0]?.[1]
    if (!original) throw new Error('first submit should have a response payload')

    await user.click(screen.getByRole('button', { name: 'Kiểm tra lại' }))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(2))
    expect(onRespond.mock.calls[1]?.[1]).toEqual(original)
    await waitFor(() => expect(useWorkbench.getState().slices[HOST_ID]?.timelines[SESSION_KEY]?.pendingUi).toHaveLength(0))
    expect(actions.onResolved).toHaveBeenCalledWith(request.id, SESSION_KEY)
  })

  it('Escape defers without losing its draft across unmount/remount; outside click does not dismiss or steal focus', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const { unmount } = renderQuestionnaire(request)
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('Postgres'))
    await user.type(screen.getByLabelText('Ghi chú câu 1'), 'Keep this note')
    const outside = document.createElement('button')
    outside.textContent = 'outside target'
    document.body.append(outside)
    await user.click(outside)
    expect(document.activeElement).toBe(outside)
    expect(screen.getByLabelText('Câu hỏi cần trả lời')).toBeTruthy()

    await user.click(screen.getByLabelText('Ghi chú câu 1'))
    await user.keyboard('{Escape}')
    const reopen = screen.getByRole('button', { name: 'Mở lại' })
    expect(document.activeElement).toBe(reopen)
    unmount()

    render(<ExtensionDialogs requests={[request]} sessionKey={SESSION_KEY} hostId={HOST_ID} actions={defaultActions()} />)
    const restored = screen.getByRole('button', { name: 'Mở lại' })
    expect(restored).toBeTruthy()
    await user.click(restored)
    expect((screen.getByLabelText('Postgres') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Ghi chú câu 1') as HTMLTextAreaElement).value).toBe('Keep this note')
    expect(document.activeElement).toBe(screen.getByLabelText('SQLite'))
    outside.remove()
  })

  it('requires confirmation to cancel a dirty form and sends the dedicated cancel RPC identity', async () => {
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const onCancel = vi.fn(async () => ({ accepted: true, status: 'accepted' }))
    renderQuestionnaire(request, { onCancel })
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Ghi chú chung'), 'Do not lose this')
    await user.click(screen.getByRole('button', { name: 'Hủy câu hỏi' }))
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    expect(onCancel).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Xác nhận hủy' }))
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    expect(onCancel.mock.calls[0]).toEqual(['u-question', { sessionKey: SESSION_KEY, submissionId: expect.any(String) }])
  })

  it('debounces activity pulses and never includes answer/note text', async () => {
    vi.useFakeTimers()
    const request = askRequest({ schemaVersion: 1, source: 'tui-owner' })
    const onActivity = vi.fn(async () => true)
    renderQuestionnaire(request, { onActivity })
    fireEvent.change(screen.getByLabelText('Câu trả lời khác 1'), { target: { value: 'private answer' } })
    fireEvent.change(screen.getByLabelText('Ghi chú câu 1'), { target: { value: 'private note' } })
    expect(onActivity).toHaveBeenCalledTimes(1)
    expect(onActivity).toHaveBeenLastCalledWith(request.id, SESSION_KEY)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onActivity).toHaveBeenCalledTimes(2)
    for (const call of onActivity.mock.calls) expect(call).toEqual([request.id, SESSION_KEY])
  })
})
