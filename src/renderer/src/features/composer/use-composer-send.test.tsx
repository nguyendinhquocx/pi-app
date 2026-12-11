import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useUIStore } from '@renderer/stores/ui-store'
import { renderRichFromSegments, serializeRichInput, type StagedImage } from './attachments'
import {
  clearTransientComposerDraft,
  composerDraftContextKey,
  readTransientComposerDraft,
  readTransientComposerImages,
} from './composer-transient-draft'
import { beginSessionNavigation } from '@renderer/lib/session-navigation'
import { trackingsFor, unknownResendFor, useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'

type WarningOpts = { action?: { label: string; onClick: () => void }; onDismiss?: () => void }

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(method: string, request?: unknown) => Promise<unknown>>(async () => ({})),
  appendOptimistic: vi.fn<(text: string, opts?: unknown) => {
    sessionFile: string
    assistantId: string
  } | null>(() => ({
    sessionFile: 'C:/sessions/current.jsonl',
    assistantId: 'opt-asst-1',
  })),
  bindOptimistic: vi.fn<(token: unknown, sessionFile: string | null) => void>(),
  clearOptimistic: vi.fn<(token: unknown) => boolean>(() => true),
  afterPromptSent: vi.fn<(bind?: unknown) => Promise<void>>(async () => {}),
  turnActive: vi.fn(() => false),
  routeSlash: vi.fn(async () => ({ handled: false })),
  cancelForSession: vi.fn(),
  toastWarning: vi.fn((_message: string, _opts?: WarningOpts) => 'toast-id'),
  lastWarningOpts: undefined as WarningOpts | undefined,
  setStagedImages: vi.fn(),
  readStagedImages: () => [] as StagedImage[],
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  }
})

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    message: vi.fn(),
    warning: mocks.toastWarning,
  },
}))

vi.mock('@renderer/lib/ipc-client', () => ({
  ipcClient: { invoke: (method: string, request?: unknown) => mocks.invoke(method, request) },
}))

vi.mock('@renderer/lib/session-worker-sync', () => ({
  composerTurnActive: () => mocks.turnActive(),
}))

vi.mock('@renderer/lib/optimistic-send', () => ({
  appendOptimisticOutgoingMessage: (text: string, opts?: unknown) =>
    mocks.appendOptimistic(text, opts),
  bindOptimisticOutgoingToSession: (token: unknown, sessionFile: string | null) =>
    mocks.bindOptimistic(token, sessionFile),
  clearOptimisticOutgoing: (token: unknown) => mocks.clearOptimistic(token),
}))

vi.mock('@renderer/lib/after-prompt-sent', () => ({
  afterPromptSent: (bind?: unknown) => mocks.afterPromptSent(bind),
}))

vi.mock('@renderer/lib/slash-desktop-router', () => ({
  routeDesktopSlashBeforeSend: () => mocks.routeSlash(),
}))

vi.mock('@renderer/lib/composer-run-display', () => ({ refreshComposerRunDisplay: vi.fn() }))

vi.mock('@renderer/lib/composer-abort', () => ({
  abortAgentTurn: vi.fn(async () => {}),
  isComposerAbortCooldown: () => false,
}))

vi.mock('@renderer/stores/extension-ui-store', () => ({
  extensionUiBlocksComposer: () => false,
  useExtensionUIStore: { getState: () => ({ cancelForSession: mocks.cancelForSession }) },
}))

vi.mock('./delayed-tooltip', () => ({ hideAllDelayedTooltips: vi.fn(), wireDelayedTooltip: vi.fn() }))

import { useComposerSend } from './use-composer-send'

function createEditor(text: string): HTMLDivElement {
  const editor = document.createElement('div')
  editor.textContent = text
  return editor
}

function renderSender(input: string | HTMLDivElement, stagedImages: StagedImage[] = []) {
  const editor = typeof input === 'string' ? createEditor(input) : input
  const text = serializeRichInput(editor).displayText
  const updateFromEditor = vi.fn()
  const inputHistory = {
    recordSent: vi.fn(),
    tryArrowUp: vi.fn(),
    tryArrowDown: vi.fn(),
    onUserEdit: vi.fn(),
    onComposerBlur: vi.fn(),
    resetNav: vi.fn(),
  }
  const clearEditor = vi.fn(() => { editor.textContent = '' })
  return {
    inputHistory,
    updateFromEditor,
    clearEditor,
    ...renderHook(() => useComposerSend({
      editorRef: { current: editor },
      text,
      attachments: [],
      stagedImages,
      setStagedImages: mocks.setStagedImages,
      updateFromEditor,
      clearEditor,
      setContent: vi.fn(),
      inputHistory,
      refreshCommands: vi.fn(async () => {}),
      showComposerStop: false,
      isRunning: false,
    })),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('useComposerSend submission arbitration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.invoke.mockReset()
    mocks.invoke.mockResolvedValue({})
    mocks.turnActive.mockReturnValue(false)
    mocks.routeSlash.mockResolvedValue({ handled: false })
    mocks.clearOptimistic.mockReturnValue(true)
    mocks.afterPromptSent.mockReset().mockResolvedValue()
    for (const key of ['draft:pending:d:/workspace', 'C:/sessions/current.jsonl', 'C:/sessions/new.jsonl']) {
      clearTransientComposerDraft(key)
    }
    useTuiSendNoticeStore.setState({ trackings: {}, unknownResends: {} })
    mocks.toastWarning.mockClear()
    mocks.toastWarning.mockImplementation((_message: string, opts?: WarningOpts) => {
      mocks.lastWarningOpts = opts
      return 'toast-id'
    })
    useUIStore.setState({
      currentWorkspace: 'D:/workspace',
      currentSessionId: 'session-1',
      historySessionFile: 'C:/sessions/current.jsonl',
      timelineItems: [],
      pendingNewSessionPlaceholder: false,
      ephemeralSandboxDraft: false,
      workerLiveSnapshot: {
        sessionId: 'session-1',
        sessionFile: 'C:/sessions/current.jsonl',
        status: 'idle',
      },
      sessionRuntimeRunning: {},
      sessions: [],
      sessionsWorkspace: 'D:/workspace',
      runState: { status: 'idle', model: 'openai/test-model', thinkingLevel: 'high', toolCount: 0, errorCount: 0 },
    })
  })

  it('notifies the extension to cancel before aborting the visible session', async () => {
    const { result } = renderSender('')
    const { abortAgentTurn } = await import('@renderer/lib/composer-abort')

    await act(async () => { await result.current.runComposerAbort('') })

    expect(mocks.cancelForSession).toHaveBeenCalledWith('C:/sessions/current.jsonl')
    expect(mocks.cancelForSession.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(abortAgentTurn).mock.invocationCallOrder[0])
  })

  it('should_send_only_once_when_submit_reenters_before_editor_clear', async () => {
    const { result, inputHistory } = renderSender('hello')

    await act(async () => {
      const first = result.current.sendCurrent()
      const second = result.current.sendCurrent()
      await Promise.all([first, second])
    })

    expect(mocks.appendOptimistic).toHaveBeenCalledTimes(1)
    expect(
      mocks.invoke.mock.calls.filter((call) => call[0] === 'prompt.send'),
    ).toHaveLength(1)
    expect(inputHistory.recordSent).toHaveBeenCalledTimes(1)
  })

  it.each(['project', 'home', 'sandbox'] as const)(
    'should_keep_the_created_%s_session_as_the_first_prompt_target_during_navigation',
    async (kind) => {
      const model = deferred<{ modelId: string }>()
      useUIStore.setState({
        currentSessionId: kind === 'home' ? null : '__pending_new__',
        historySessionFile: null,
        pendingNewSessionPlaceholder: kind === 'project',
        ephemeralSandboxDraft: kind === 'sandbox',
        ...(kind === 'sandbox' ? { currentWorkspace: null } : {}),
        sessionRuntimeRunning: { 'C:/sessions/current.jsonl': true },
      })
      mocks.invoke.mockImplementation(async (method) => {
        if (method === 'workspace.sandbox.create') return { sandbox: { path: 'D:/sandbox', label: 'Sandbox' } }
        if (method === 'session.new') return { session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } }
        if (method === 'model.set') return model.promise
        if (method === 'session.list') return { sessions: [] }
        return {}
      })
      const { result } = renderSender('first prompt')
      let sending!: Promise<void>
      act(() => { sending = result.current.sendCurrent() })
      await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('model.set', expect.objectContaining({
        sessionFile: 'C:/sessions/new.jsonl',
      })))

      await act(async () => {
        useUIStore.setState({ currentSessionId: 'session-1', historySessionFile: 'C:/sessions/current.jsonl' })
        model.resolve({ modelId: 'openai/test-model' })
        await sending
      })

      expect(mocks.invoke).toHaveBeenCalledWith('prompt.send', expect.objectContaining({
        sessionFile: 'C:/sessions/new.jsonl', text: 'first prompt',
      }))
      expect(mocks.bindOptimistic).toHaveBeenCalledWith(expect.anything(), 'C:/sessions/new.jsonl')
      expect(useUIStore.getState().sessions.find((s) => s.sessionId === 'new-id')?.title).toBe('first prompt')
    },
  )

  it.each([
    ['project', 'session.new'],
    ['home', 'session.new'],
    ['sandbox', 'session.new'],
    ['sandbox', 'workspace.sandbox.create'],
  ] as const)('keeps the selected view while %s creation waits for %s', async (kind, waitingFor) => {
    const pending = deferred<unknown>()
    const newSession = { session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } }
    const sandbox = { sandbox: { path: 'D:/sandbox', label: 'Sandbox' } }
    useUIStore.setState({
      currentSessionId: kind === 'home' ? null : '__pending_new__',
      historySessionFile: null,
      pendingNewSessionPlaceholder: kind === 'project',
      ephemeralSandboxDraft: kind === 'sandbox',
      ...(kind === 'sandbox' ? { currentWorkspace: null } : {}),
    })
    mocks.invoke.mockImplementation(async (method) => {
      if (method === waitingFor) return pending.promise
      if (method === 'workspace.sandbox.create') return sandbox
      if (method === 'session.new') return newSession
      if (method === 'model.set') return { modelId: 'openai/test-model' }
      if (method === 'session.list') return { sessions: [] }
      return {}
    })
    const { result } = renderSender('first prompt')
    let sending!: Promise<void>
    act(() => { sending = result.current.sendCurrent() })
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(waitingFor, expect.anything()))

    const otherItems = [{ id: 'other', type: 'user-message' as const, text: 'other conversation', timestamp: 1 }]
    await act(async () => {
      beginSessionNavigation()
      useUIStore.setState({
        currentWorkspace: 'D:/workspace', currentSessionId: 'other',
        historySessionFile: 'C:/sessions/other.jsonl', timelineItems: otherItems,
        ephemeralSandboxDraft: false, pendingNewSessionPlaceholder: false,
        runState: { status: 'idle', model: 'openai/other-model', toolCount: 0, errorCount: 0 },
      })
      pending.resolve(waitingFor === 'session.new' ? newSession : sandbox)
      await sending
    })

    expect(useUIStore.getState().currentSessionId).toBe('other')
    expect(useUIStore.getState().historySessionFile).toBe('C:/sessions/other.jsonl')
    expect(useUIStore.getState().currentWorkspace).toBe('D:/workspace')
    expect(useUIStore.getState().timelineItems).toEqual(otherItems)
    expect(mocks.invoke).toHaveBeenCalledWith('prompt.send', expect.objectContaining({
      sessionFile: 'C:/sessions/new.jsonl', text: 'first prompt',
    }))
    expect(mocks.invoke).toHaveBeenCalledWith('model.set', expect.objectContaining({ modelId: 'test-model' }))
    expect(mocks.afterPromptSent).not.toHaveBeenCalled()
    if (waitingFor === 'workspace.sandbox.create') {
      expect(mocks.invoke).not.toHaveBeenCalledWith('workspace.open', expect.anything())
    }
  })

  it.each([undefined, 'steer', 'followUp'] as const)(
    'should_keep_the_original_session_as_the_target_for_%s_submission',
    async (queue) => {
      const routed = deferred<{ handled: boolean }>()
      mocks.routeSlash.mockReturnValue(routed.promise)
      mocks.turnActive.mockReturnValue(queue !== undefined)
      const { result } = renderSender('/extension-command')
      let sending!: Promise<void>
      act(() => { sending = result.current.sendCurrent(queue ? { queue } : undefined) })
      await vi.waitFor(() => expect(mocks.routeSlash).toHaveBeenCalled())

      await act(async () => {
        useUIStore.setState({ currentSessionId: 'other-id', historySessionFile: 'C:/sessions/other.jsonl' })
        routed.resolve({ handled: false })
        await sending
      })

      const method = queue === 'steer' ? 'prompt.steer' : queue === 'followUp' ? 'prompt.followUp' : 'prompt.send'
      expect(mocks.invoke).toHaveBeenCalledWith(method, expect.objectContaining({
        sessionFile: 'C:/sessions/current.jsonl', text: '/extension-command',
      }))
    },
  )

  it.each(['send', 'steer', 'followUp'] as const)('executes a builtin before the %s prompt path using current editor text', async (mode) => {
    const editor = createEditor('stale render text')
    const { result, clearEditor } = renderSender(editor)
    editor.textContent = '/compact keep decisions'
    useUIStore.setState({ sessionRuntimeRunning: { 'C:/sessions/current.jsonl': mode !== 'send' } })
    mocks.invoke.mockResolvedValue({ compacted: true })

    await act(() => mode === 'send'
      ? result.current.handleSend()
      : result.current.sendCurrent({ queue: mode }))

    expect(mocks.invoke).toHaveBeenCalledWith('session.compact', expect.objectContaining({
      sessionFile: 'C:/sessions/current.jsonl', customInstructions: 'keep decisions',
    }))
    expect(mocks.invoke.mock.calls.some(([method]) => method.startsWith('prompt.'))).toBe(false)
    expect(mocks.appendOptimistic).not.toHaveBeenCalled()
    expect(clearEditor).toHaveBeenCalledOnce()
  })

  it('does not mistake a slash message with attachments for a builtin', async () => {
    const editor = createEditor('')
    renderRichFromSegments(editor, [
      { type: 'text', text: '/compact ' },
      { type: 'file', attachment: { path: '/example.ts', name: 'example.ts', kind: 'code' } },
    ])
    const { result } = renderSender(editor)

    await act(() => result.current.handleSend())

    expect(mocks.invoke).toHaveBeenCalledWith('prompt.send', expect.anything())
    expect(mocks.invoke).not.toHaveBeenCalledWith('session.compact', expect.anything())
  })

  it('sends staged images as attachments without writing them to the editor', async () => {
    const editor = createEditor('')
    const { result } = renderSender(editor, [
      {
        path: 'C:/tmp/pi-clipboard-a.png',
        name: 'clipboard-image-1.png',
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,eA==',
      },
    ])

    await act(() => result.current.handleSend())

    const sendCall = mocks.invoke.mock.calls.find(([method]) => method === 'prompt.send')
    expect(sendCall).toBeTruthy()
    expect(String((sendCall?.[1] as { text: string }).text)).toContain('C:/tmp/pi-clipboard-a.png')
    expect(mocks.setStagedImages).toHaveBeenCalledWith([])
    expect(editor.textContent).toBe('')
  })

  it('should_restore_staged_images_to_origin_session_without_duplicating_into_editor_when_send_fails', async () => {
    const staged: StagedImage = {
      path: 'C:/tmp/pi-clipboard-fail.png',
      name: 'clipboard-image-fail.png',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,eA==',
    }
    const originDraftKey = composerDraftContextKey(useUIStore.getState())
    mocks.invoke.mockImplementationOnce(async (method) => {
      if (method === 'prompt.send') {
        useUIStore.setState({
          currentSessionId: 'session-other',
          historySessionFile: 'C:/sessions/other.jsonl',
        })
        throw new Error('send failed')
      }
      return {}
    })

    const editor = createEditor('hello')
    const { result } = renderSender(editor, [staged])

    await act(() => result.current.handleSend())

    expect(editor.querySelectorAll('.rich-attachment-chip').length).toBe(0)
    expect(mocks.setStagedImages).toHaveBeenCalledTimes(1)
    expect(mocks.setStagedImages).toHaveBeenCalledWith([])
    expect(readTransientComposerImages(originDraftKey)).toEqual([staged])
    clearTransientComposerDraft(originDraftKey)

    // Same-session failure also keeps staged images out of the contenteditable DOM.
    mocks.setStagedImages.mockClear()
    mocks.invoke.mockImplementationOnce(async (method) => {
      if (method === 'prompt.send') throw new Error('send failed in same session')
      return {}
    })
    const sameEditor = createEditor('retry')
    const sameSender = renderSender(sameEditor, [staged])
    await act(() => sameSender.result.current.handleSend())
    expect(sameEditor.querySelectorAll('.rich-attachment-chip').length).toBe(0)
    expect(sameEditor.textContent).toBe('retry')
    expect(mocks.setStagedImages).toHaveBeenCalledTimes(2)
    clearTransientComposerDraft(composerDraftContextKey(useUIStore.getState()))
  })

  it('sends the first prompt to a new session while another session is running', async () => {
    useUIStore.setState({
      currentSessionId: '__pending_new__',
      historySessionFile: null,
      pendingNewSessionPlaceholder: true,
      sessionRuntimeRunning: { 'C:/sessions/running.jsonl': true },
      runState: { status: 'idle', toolCount: 0, errorCount: 0 },
    })
    mocks.invoke.mockImplementation(async (method) => {
      if (method === 'session.new') {
        return { session: { sessionId: 'new', sessionFile: 'C:/sessions/new.jsonl' } }
      }
      return {}
    })
    const { result } = renderSender(createEditor('first prompt'))

    await act(() => result.current.sendCurrent())

    expect(mocks.bindOptimistic).toHaveBeenCalledWith(expect.anything(), 'C:/sessions/new.jsonl')
    expect(mocks.invoke).toHaveBeenCalledWith('prompt.send', expect.objectContaining({
      sessionFile: 'C:/sessions/new.jsonl', text: 'first prompt',
    }))
    expect(mocks.invoke).not.toHaveBeenCalledWith('prompt.steer', expect.anything())
    expect(useUIStore.getState().sessionRuntimeRunning['C:/sessions/running.jsonl']).toBe(true)
    expect(useUIStore.getState().sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'new', title: 'first prompt' }),
    ]))
  })

  it.each([true, false])('restores a failed new-session draft with attachments (text: %s)', async (withText) => {
    useUIStore.setState({
      currentSessionId: '__pending_new__',
      historySessionFile: null,
      pendingNewSessionPlaceholder: true,
    })
    mocks.invoke.mockRejectedValue(new Error('SESSION_NEW_CANCELLED'))
    if (!withText) mocks.appendOptimistic.mockReturnValueOnce(null)
    const editor = createEditor('')
    renderRichFromSegments(editor, [
      { type: 'text', text: withText ? 'first prompt\nwith attachment ' : '' },
      { type: 'file', attachment: { path: '/workspace/example.ts', name: 'example.ts', kind: 'code' } },
    ])
    const original = serializeRichInput(editor)
    const { result, updateFromEditor } = renderSender(editor)

    await act(() => result.current.sendCurrent())

    expect(serializeRichInput(editor).payload).toBe(original.payload)
    expect(serializeRichInput(editor).attachments).toEqual(original.attachments)
    expect(updateFromEditor).toHaveBeenCalledTimes(2)
    expect(readTransientComposerDraft('draft:pending:d:/workspace')).not.toBeNull()
    expect(mocks.invoke).not.toHaveBeenCalledWith('prompt.send', expect.anything())
  })

  it('keeps a newer draft when restoring a rejected prompt', async () => {
    const editor = createEditor('rejected prompt')
    mocks.invoke.mockImplementation(async () => {
      editor.textContent = 'new draft'
      throw new Error('Worker exited')
    })
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent())

    expect(serializeRichInput(editor).displayText).toBe('rejected prompt\nnew draft')
  })

  it('does not restore into a different session after switching away', async () => {
    const editor = createEditor('original prompt')
    mocks.clearOptimistic.mockReturnValue(false)
    mocks.invoke.mockImplementation(async () => {
      useUIStore.setState({ currentSessionId: 'other', historySessionFile: 'C:/sessions/other.jsonl' })
      editor.textContent = 'other session draft'
      throw new Error('Worker exited')
    })
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent())

    expect(serializeRichInput(editor).displayText).toBe('other session draft')
    expect(readTransientComposerDraft('C:/sessions/current.jsonl')).toEqual([
      { type: 'text', text: 'original prompt' },
    ])
  })

  it('keeps the failed draft with its created session when model selection fails', async () => {
    useUIStore.setState({
      currentSessionId: '__pending_new__',
      historySessionFile: null,
      pendingNewSessionPlaceholder: true,
      runState: { status: 'idle', toolCount: 0, errorCount: 0, model: 'openai/missing' },
    })
    mocks.invoke.mockImplementation(async (method) => {
      if (method === 'session.new') {
        return { session: { sessionId: 'new', sessionFile: 'C:/sessions/new.jsonl' } }
      }
      if (method === 'model.set') throw new Error('MODEL_NOT_FOUND')
      return {}
    })
    const editor = createEditor('first prompt')
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent())

    expect(readTransientComposerDraft('C:/sessions/new.jsonl')).toEqual([
      { type: 'text', text: 'first prompt' },
    ])
    expect(serializeRichInput(editor).displayText).toBe('first prompt')
    expect(mocks.invoke).not.toHaveBeenCalledWith('prompt.send', expect.anything())
  })

  it('does not roll back a prompt accepted before display refresh fails', async () => {
    mocks.afterPromptSent.mockRejectedValue(new Error('Display refresh failed'))
    const editor = createEditor('accepted prompt')
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent())

    expect(mocks.clearOptimistic).not.toHaveBeenCalled()
    expect(serializeRichInput(editor).displayText).toBe('')
  })

  it('records a scheduled TUI notice and keeps the editor cleared (spec §D)', async () => {
    mocks.invoke.mockImplementation(async (method) =>
      method === 'prompt.send' ? { tuiOwned: true, disposition: 'scheduled' } : {},
    )
    const editor = createEditor('into the tui')
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent())

    expect(serializeRichInput(editor).displayText).toBe('')
    expect(mocks.clearOptimistic).not.toHaveBeenCalled()
    const notice = trackingsFor('C:/sessions/current.jsonl')[0]
    expect(notice?.kind).toBe('scheduled')
    expect(notice?.snapshot.text).toBe('into the tui')
    expect(notice?.live).toBe(true)
  })

  it('restores the draft when the TUI disposition is aborted_before_start (spec §D)', async () => {
    mocks.invoke.mockImplementation(async (method) =>
      method === 'prompt.send' ? { tuiOwned: true, disposition: 'aborted_before_start' } : {},
    )
    const editor = createEditor('never started')
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent())

    expect(serializeRichInput(editor).displayText).toBe('never started')
    expect(mocks.clearOptimistic).toHaveBeenCalled()
    expect(trackingsFor('C:/sessions/current.jsonl')[0]?.kind).toBe('aborted_before_start')
  })

  it('records a followUp-queued TUI notice with the original text (spec §D)', async () => {
    mocks.turnActive.mockReturnValue(true)
    mocks.invoke.mockImplementation(async (method) =>
      method === 'prompt.followUp' ? { tuiOwned: true, disposition: 'followUp-queued' } : {},
    )
    const editor = createEditor('after this turn')
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent({ queue: 'followUp' }))

    const notice = trackingsFor('C:/sessions/current.jsonl')[0]
    expect(notice?.kind).toBe('followUp-queued')
    expect(notice?.snapshot.text).toBe('after this turn')
    expect(mocks.clearOptimistic).not.toHaveBeenCalled()
  })

  it('keeps trackings for sequential TUI sends without overwriting snapshots (D-P1a)', async () => {
    mocks.invoke.mockImplementation(async (method) => {
      if (method === 'prompt.send') return { tuiOwned: true, disposition: 'scheduled' }
      if (method === 'prompt.steer') return { tuiOwned: true, disposition: 'steered' }
      return {}
    })
    const editor = createEditor('first into tui')
    const { result } = renderSender(editor)
    await act(() => result.current.sendCurrent())
    // Second send routes to steer (live TUI tracking, D-P2b) — its tracking must coexist
    // with the first send's snapshot instead of overwriting it.
    editor.textContent = 'second into tui'
    await act(() => result.current.sendCurrent())

    const list = trackingsFor('C:/sessions/current.jsonl')
    expect(list).toHaveLength(2)
    expect(list.map((t) => t.snapshot.text)).toEqual(['first into tui', 'second into tui'])
    expect(list.map((t) => t.kind)).toEqual(['scheduled', 'steered'])
    expect(list.every((t) => t.live)).toBe(true)
  })

  it('routes Enter to steer while a TUI turn is live but the worker is idle (D-P2b)', async () => {
    useTuiSendNoticeStore.getState().addTracking('C:/sessions/current.jsonl', {
      requestId: 'live-1',
      kind: 'scheduled',
      snapshot: { text: 'running in tui', segments: [{ type: 'text', text: 'running in tui' }], stagedImages: [] },
      sentAt: Date.now(),
      lastAssistantIdAtSend: null,
      userTextCountAtSend: 0,
      warned: false,
      noticeVisible: true,
      live: true,
    })
    mocks.turnActive.mockReturnValue(false)
    mocks.invoke.mockImplementation(async (method) =>
      method === 'prompt.steer' ? { tuiOwned: true, disposition: 'steered' } : {},
    )
    const editor = createEditor('steer this')
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent({ queue: 'steer' }))

    expect(mocks.invoke).toHaveBeenCalledWith('prompt.steer', expect.anything())
    expect(mocks.invoke).not.toHaveBeenCalledWith('prompt.send', expect.anything())
  })

  it('gates same-text resend after unknown_state behind explicit confirm (D-P1c)', async () => {
    let sendCount = 0
    mocks.invoke.mockImplementation(async (method) => {
      if (method !== 'prompt.send') return {}
      sendCount += 1
      if (sendCount === 1) return { ok: false, code: 'unknown_state', error: 'outcome unknown, not resending' }
      return { tuiOwned: true, disposition: 'scheduled' }
    })
    const editor = createEditor('maybe arrived')
    const { result } = renderSender(editor)

    await act(() => result.current.sendCurrent())
    expect(sendCount).toBe(1)
    expect(unknownResendFor('C:/sessions/current.jsonl')?.snapshot.text).toBe('maybe arrived')
    expect(serializeRichInput(editor).displayText).toBe('maybe arrived')

    // Second send attempt: confirm dialog pending — nothing sent yet.
    let secondDone: Promise<void> | undefined
    await act(async () => {
      secondDone = result.current.sendCurrent()
    })
    expect(mocks.toastWarning).toHaveBeenCalled()
    expect(sendCount).toBe(1)
    // User confirms via the toast action → the resend proceeds.
    const opts = mocks.lastWarningOpts as { action: { onClick: () => void } }
    await act(async () => {
      opts.action.onClick()
      await secondDone
    })
    expect(sendCount).toBe(2)
    expect(unknownResendFor('C:/sessions/current.jsonl')).toBeNull()
  })

  it('cancelling the unknown_state confirm keeps the draft and sends nothing (D-P1c)', async () => {
    let sendCount = 0
    mocks.invoke.mockImplementation(async (method) => {
      if (method !== 'prompt.send') return {}
      sendCount += 1
      return { ok: false, code: 'unknown_state', error: 'outcome unknown, not resending' }
    })
    const editor = createEditor('maybe arrived')
    const { result } = renderSender(editor)
    await act(() => result.current.sendCurrent())
    expect(sendCount).toBe(1)

    let secondDone: Promise<void> | undefined
    await act(async () => {
      secondDone = result.current.sendCurrent()
    })
    const opts = mocks.lastWarningOpts as { onDismiss?: () => void }
    await act(async () => {
      opts.onDismiss?.()
      await secondDone
    })
    expect(sendCount).toBe(1)
    expect(serializeRichInput(editor).displayText).toBe('maybe arrived')
    expect(unknownResendFor('C:/sessions/current.jsonl')).not.toBeNull()
  })
})
