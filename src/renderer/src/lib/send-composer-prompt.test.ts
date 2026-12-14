import { beforeEach, describe, expect, it, vi } from 'vitest'
import { trackingsFor, useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'

const invoke = vi.fn()
const afterPromptSent = vi.fn()
const materializePendingNewSession = vi.fn()
const applyPendingDraftModel = vi.fn()
let storeState: {
  currentSessionId: string | null
  historySessionFile: string | null
  pendingNewSessionPlaceholder: boolean
  currentWorkspace: string | null
}

vi.mock('@renderer/lib/ipc-client', () => ({
  ipcClient: { invoke: (...args: unknown[]) => invoke(...args) },
}))
vi.mock('@renderer/lib/after-prompt-sent', () => ({
  afterPromptSent: (...args: unknown[]) => afterPromptSent(...args),
}))
vi.mock('@renderer/lib/new-session', () => ({
  materializePendingNewSession: (...args: unknown[]) => materializePendingNewSession(...args),
  applyPendingDraftModel: (...args: unknown[]) => applyPendingDraftModel(...args),
}))
vi.mock('@renderer/stores/ui-store', () => ({
  useUIStore: {
    getState: () => storeState,
  },
}))

describe('sendComposerPrompt', () => {
  beforeEach(() => {
    invoke.mockReset()
    useTuiSendNoticeStore.setState({ trackings: {}, unknownResends: {} })
    afterPromptSent.mockReset()
    materializePendingNewSession.mockReset()
    applyPendingDraftModel.mockReset()
    applyPendingDraftModel.mockResolvedValue(true)
    invoke.mockResolvedValue({ ok: true })
    afterPromptSent.mockResolvedValue(undefined)
    materializePendingNewSession.mockImplementation(async (_workspace: string, _text: string, onCreated?: (file: string) => void) => {
      storeState = {
        currentSessionId: 'new',
        historySessionFile: '/tmp/new.jsonl',
        pendingNewSessionPlaceholder: false,
        currentWorkspace: '/proj',
      }
      onCreated?.('/tmp/new.jsonl')
      return '/tmp/new.jsonl'
    })
    storeState = {
      currentSessionId: 's1',
      historySessionFile: '/tmp/a.jsonl',
      pendingNewSessionPlaceholder: false,
      currentWorkspace: '/proj',
    }
  })

  it('sends current session file and waits for bind', async () => {
    const { sendComposerPrompt } = await import('./send-composer-prompt')
    await expect(sendComposerPrompt('请按这些行评修改')).resolves.toBe(true)
    expect(invoke).toHaveBeenCalledWith('prompt.send', {
      sessionId: 's1',
      sessionFile: '/tmp/a.jsonl',
      text: '请按这些行评修改',
      // New sessions start with every capability off.
      capabilities: [],
      requestId: expect.any(String),
    })
    expect(afterPromptSent).toHaveBeenCalled()
  })

  it('structured IPC error envelope (unknown_state) → rejects with code, bind side-effect skipped', async () => {
    invoke.mockResolvedValue({ ok: false, code: 'unknown_state', error: 'outcome unknown, not resending' })
    const { sendComposerPrompt } = await import('./send-composer-prompt')
    await expect(sendComposerPrompt('hi')).rejects.toMatchObject({ code: 'unknown_state' })
    expect(afterPromptSent).not.toHaveBeenCalled()
  })

  it('should_materialize_pending_new_session_before_sending_review_prompt', async () => {
    storeState = {
      currentSessionId: '__pending_new__',
      historySessionFile: null,
      pendingNewSessionPlaceholder: true,
      currentWorkspace: '/proj',
    }
    const { sendComposerPrompt } = await import('./send-composer-prompt')
    await expect(sendComposerPrompt('请按这些行评修改')).resolves.toBe(true)
    expect(materializePendingNewSession).toHaveBeenCalledWith('/proj', '请按这些行评修改')
    expect(invoke).toHaveBeenCalledWith('prompt.send', {
      sessionId: '',
      sessionFile: '/tmp/new.jsonl',
      text: '请按这些行评修改',
      capabilities: [],
      requestId: expect.any(String),
    })
  })

  it('keeps the created session as the target when the view changes during materialization', async () => {
    storeState.pendingNewSessionPlaceholder = true
    storeState.historySessionFile = null
    materializePendingNewSession.mockImplementation(async () => {
      storeState = { ...storeState, currentSessionId: 'other', historySessionFile: '/tmp/other.jsonl' }
      return '/tmp/new.jsonl'
    })

    const { sendComposerPrompt } = await import('./send-composer-prompt')
    await sendComposerPrompt('first prompt')

    expect(invoke).toHaveBeenCalledWith('prompt.send', expect.objectContaining({
      sessionFile: '/tmp/new.jsonl', text: 'first prompt',
    }))
  })

  it('does not materialize or send twice when invoked concurrently (double-click safe)', async () => {
    storeState = {
      currentSessionId: '__pending_new__',
      historySessionFile: null,
      pendingNewSessionPlaceholder: true,
      currentWorkspace: '/proj',
    }
    const { sendComposerPrompt } = await import('./send-composer-prompt')
    const [first, second] = await Promise.all([sendComposerPrompt('hi'), sendComposerPrompt('hi')])
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(materializePendingNewSession).toHaveBeenCalledTimes(1)
    expect(invoke.mock.calls.filter(([m]) => m === 'prompt.send')).toHaveLength(1)
  })

  it('re-runs a pending model apply for an existing session before sending (promoted-session retry)', async () => {
    const { sendComposerPrompt } = await import('./send-composer-prompt')
    await expect(sendComposerPrompt('retry prompt')).resolves.toBe(true)
    expect(applyPendingDraftModel).toHaveBeenCalledWith('/tmp/a.jsonl')
    const applyOrder = applyPendingDraftModel.mock.invocationCallOrder[0]
    const promptOrder = invoke.mock.calls.findIndex(([m]) => m === 'prompt.send')
    expect(promptOrder).toBeGreaterThan(-1)
    // invocationCallOrder is across all mocks in this file's registry; invoke
    // recorded its prompt.send call after the apply resolved.
    expect(applyOrder).toBeLessThan(invoke.mock.invocationCallOrder[invoke.mock.calls.findIndex(([m]) => m === 'prompt.send')])
  })

  it('does not send when the pending model apply fails again', async () => {
    applyPendingDraftModel.mockRejectedValue(new Error('MODEL_NOT_FOUND'))
    const { sendComposerPrompt } = await import('./send-composer-prompt')
    await expect(sendComposerPrompt('retry prompt')).rejects.toThrow('MODEL_NOT_FOUND')
    expect(invoke).not.toHaveBeenCalledWith('prompt.send', expect.anything())
  })

  it('records tracking under the target session when the view switches mid-IPC (D-P1b)', async () => {
    let resolveInvoke!: (v: unknown) => void
    invoke.mockImplementation(() => new Promise((r) => { resolveInvoke = r }))
    const { sendComposerPrompt } = await import('./send-composer-prompt')
    const pending = sendComposerPrompt('hello from A')
    // Wait until the send is actually in flight (the pending-apply check now
    // awaits a module import first), then switch while IPC is outstanding.
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('prompt.send', expect.objectContaining({ sessionFile: '/tmp/a.jsonl' })))
    // User switches to session B while the IPC is still in flight.
    storeState = { ...storeState, currentSessionId: 'b', historySessionFile: '/tmp/b.jsonl' }
    resolveInvoke({ tuiOwned: true, disposition: 'scheduled' })
    await expect(pending).resolves.toBe(true)

    // Tracking belongs to A (the send target), never to the newly viewed B...
    expect(trackingsFor('/tmp/a.jsonl')).toHaveLength(1)
    expect(trackingsFor('/tmp/a.jsonl')[0].kind).toBe('scheduled')
    expect(trackingsFor('/tmp/b.jsonl')).toEqual([])
    // ...and the bind's display sync must not stomp B.
    expect(afterPromptSent).not.toHaveBeenCalled()
  })
})
