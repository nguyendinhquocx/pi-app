import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn(() => Promise.resolve({ ok: true })) }))

vi.mock('@renderer/lib/ipc-client', () => ({
  ipcClient: { invoke },
}))

vi.mock('@renderer/stores/ui-store', () => ({
  useUIStore: {
    getState: () => ({
      timelineItems: [],
      runState: { status: 'running' },
      historySessionFile: '/sessions/current.jsonl',
      setSessionWaitingUi: () => {},
    }),
  },
}))

import { useExtensionUIStore } from '../extension-ui-store'

const pending = { id: 'dialog-1', method: 'confirm' as const, title: 'Confirm', message: 'Continue?' }

describe('extension UI cancellation', () => {
  beforeEach(() => {
    invoke.mockClear()
    useExtensionUIStore.setState({ activePending: null, suspended: null, tuiSuspended: {}, tuiSubmissions: {} })
  })

  it('should_cancel_suspended_dialog_when_session_context_resets', () => {
    const store = useExtensionUIStore.getState()
    store.setActivePending(pending)
    store.suspendActive({ toolCallId: 'tool-1' })

    useExtensionUIStore.getState().resetForSessionContext()

    expect(invoke).toHaveBeenCalledWith('extension.cancelUI', {
      id: 'dialog-1',
      reason: 'session-reset',
    })
    expect(useExtensionUIStore.getState().suspended).toBeNull()
  })

  it.each([false, true])('cancels the visible session dialog in the worker when suspended=%s', (suspended) => {
    const store = useExtensionUIStore.getState()
    store.setActivePending({ ...pending, sessionFile: '/sessions/current.jsonl' })
    if (suspended) store.suspendActive({})

    store.cancelForSession('/sessions/current.jsonl')

    expect(invoke).toHaveBeenCalledExactlyOnceWith('extension.cancelUI', {
      id: pending.id,
      reason: 'user-abort',
    })
    expect(useExtensionUIStore.getState().activePending).toBeNull()
    expect(useExtensionUIStore.getState().suspended).toBeNull()
  })

  it('keeps another session dialog when the visible session is stopped', () => {
    const store = useExtensionUIStore.getState()
    store.setActivePending({ ...pending, sessionFile: '/sessions/other.jsonl' })
    store.suspendActive({})

    store.cancelForSession('/sessions/current.jsonl')

    expect(invoke).not.toHaveBeenCalled()
    expect(useExtensionUIStore.getState().suspended?.requestId).toBe(pending.id)
  })

  it('should_not_cancel_after_a_response_has_already_been_sent', () => {
    useExtensionUIStore.getState().setActivePending(pending)

    useExtensionUIStore.getState().clearAfterRespond()

    expect(invoke).not.toHaveBeenCalled()
  })

  it('should_keep_background_suspension_when_composer_prunes_stale_rows', () => {
    const background = {
      id: 'bg-1',
      method: 'confirm' as const,
      title: 'Confirm',
      message: 'Continue?',
      sessionFile: '/sessions/a.jsonl',
    }
    const store = useExtensionUIStore.getState()
    store.setActivePending(background)
    store.suspendActive({})

    store.pruneStaleSuspension()

    expect(useExtensionUIStore.getState().suspended?.requestId).toBe('bg-1')
  })

  it('keeps TUI suspension separate from worker pruning and session reset', () => {
    const sessionKey = '/sessions/tui-owner.jsonl'
    const tuiPending = {
      id: 'tui-request-1', method: 'ask_user_question' as const, source: 'tui-owner' as const, schemaVersion: 1 as const,
      sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
    }
    useExtensionUIStore.getState().setActivePending(tuiPending)
    useExtensionUIStore.getState().suspendActive({})

    expect(useExtensionUIStore.getState().suspended).toBeNull()
    expect(Object.values(useExtensionUIStore.getState().tuiSuspended)).toMatchObject([
      { requestId: 'tui-request-1', sessionKey, pending: tuiPending },
    ])

    useExtensionUIStore.getState().pruneStaleSuspension()
    useExtensionUIStore.getState().resetForSessionContext()
    expect(Object.values(useExtensionUIStore.getState().tuiSuspended)).toHaveLength(1)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('does not cancel TUI suspended asks when a worker session is cancelled; terminal dismiss clears matching ask', () => {
    const sessionKey = '/sessions/tui-owner.jsonl'
    const tuiPending = {
      id: 'tui-request-2', method: 'ask_user_question' as const, source: 'tui-owner' as const, schemaVersion: 1 as const,
      sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
    }
    useExtensionUIStore.getState().setActivePending(tuiPending)
    useExtensionUIStore.getState().suspendActive({})
    useExtensionUIStore.getState().cancelForSession(sessionKey)

    expect(invoke).not.toHaveBeenCalled()
    expect(Object.values(useExtensionUIStore.getState().tuiSuspended)).toHaveLength(1)
    useExtensionUIStore.getState().dismissById('tui-request-2')
    expect(useExtensionUIStore.getState().tuiSuspended).toEqual({})
  })

  it('keeps background suspension when a foreground dialog is answered', () => {
    const background = {
      id: 'bg-1',
      method: 'confirm' as const,
      title: 'Confirm',
      message: 'Continue?',
      sessionFile: '/sessions/a.jsonl',
    }
    const foreground = {
      id: 'fg-1',
      method: 'confirm' as const,
      title: 'Confirm',
      message: 'Now?',
      sessionFile: '/sessions/b.jsonl',
    }
    const store = useExtensionUIStore.getState()
    store.setActivePending(background)
    store.suspendActive({})
    store.setActivePending(foreground)

    store.clearAfterRespond()

    const next = useExtensionUIStore.getState()
    expect(next.activePending).toBeNull()
    expect(next.suspended?.requestId).toBe('bg-1')
  })
})
