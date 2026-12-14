import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.fn()
const store = {
  ephemeralSandboxDraft: true,
  currentWorkspace: null as string | null,
  currentSessionId: '__ephemeral_draft__' as string | null,
  historySessionFile: null as string | null,
  runState: { model: 'openai/org/model/v2', thinkingLevel: 'high' },
  pendingNewSessionPlaceholder: false,
  sessions: [] as unknown[],
  sessionsWorkspace: null as string | null,
  // Real transition semantics (ui-store.ts): clearing the ephemeral flag and
  // switching workspace (changed) nulls currentSessionId and the session list.
  clearEphemeralSandboxDraft: vi.fn(() => { store.ephemeralSandboxDraft = false }),
  setWorkspace: vi.fn((path: string | null) => {
    const changed = path !== store.currentWorkspace
    store.currentWorkspace = path
    store.ephemeralSandboxDraft = false
    store.pendingNewSessionPlaceholder = false
    if (changed) {
      store.currentSessionId = null
      store.sessions = []
      store.sessionsWorkspace = null
    }
  }),
  adoptViewSessionState: vi.fn(),
  promoteViewSession: vi.fn(({ sessionId, sessionFile }: { sessionId: string; sessionFile: string }) => {
    store.currentSessionId = sessionId
    store.historySessionFile = sessionFile
    store.ephemeralSandboxDraft = false
  }),
  clearFileChanges: vi.fn(),
  setSessions: vi.fn((sessions: unknown[]) => { store.sessions = sessions }),
}

vi.mock('@renderer/lib/ipc-client', () => ({
  ipcClient: { invoke: (...args: unknown[]) => invoke(...args) },
}))
vi.mock('@renderer/stores/ui-store', () => ({
  useUIStore: { getState: () => store },
}))
vi.mock('@renderer/lib/composer-run-display', () => ({
  refreshComposerRunDisplay: vi.fn(),
}))

// NOTE: @renderer/lib/new-session is intentionally REAL here (no mock): the
// regression under test is the sandbox -> session.new chain across two
// concurrent ephemeral sends losing view ownership mid-chain.
import { finalizeEphemeralSandboxOnFirstSend } from './ephemeral-sandbox'
import { materializePendingNewSession } from './new-session'
import { beginSessionNavigation } from './session-navigation'

describe('finalizeEphemeralSandboxOnFirstSend whole-chain sharing (integration)', () => {
  beforeEach(() => {
    beginSessionNavigation()
    invoke.mockReset()
    store.ephemeralSandboxDraft = true
    store.pendingNewSessionPlaceholder = false
    store.currentWorkspace = null
    store.currentSessionId = '__ephemeral_draft__'
    store.historySessionFile = null
    store.sessions = []
    store.sessionsWorkspace = null
    store.clearEphemeralSandboxDraft.mockClear()
    store.setWorkspace.mockClear()
    store.adoptViewSessionState.mockClear()
    store.promoteViewSession.mockClear()
    store.clearFileChanges.mockClear()
    store.setSessions.mockClear()
  })

  it('fires session.new exactly once for two concurrent ephemeral sends sharing one sandbox', async () => {
    let finishSandbox!: (value: unknown) => void
    invoke.mockImplementation((method: string) => {
      if (method === 'workspace.sandbox.create') return new Promise((resolve) => { finishSandbox = resolve })
      if (method === 'session.new') {
        return Promise.resolve({ session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } })
      }
      if (method === 'model.set') return Promise.resolve({ modelId: 'openai/org/model/v2' })
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({ ok: true })
    })

    const first = finalizeEphemeralSandboxOnFirstSend('hello')
    const second = finalizeEphemeralSandboxOnFirstSend('hello')
    finishSandbox({ sandbox: { path: 'C:/sandbox/box', label: 'hello' } })

    await expect(first).resolves.toBe('C:/sessions/new.jsonl')
    await expect(second).resolves.toBe('C:/sessions/new.jsonl')
    expect(invoke.mock.calls.filter(([m]) => m === 'workspace.sandbox.create')).toHaveLength(1)
    expect(invoke.mock.calls.filter(([m]) => m === 'session.new')).toHaveLength(1)
  })

  // Sequential retry after the chain's own transition: the ephemeral flag is
  // already false, so the composer retries via the homeMode lane
  // (materializePendingNewSession with a fresh creationOrigin — the default
  // origin here, useUIStore.getState() + current navigation token). The retry
  // derives its draft-create key from the POST-transition state, so the first
  // attempt must record its outcome under that same key.
  it('keeps the unknown-session lock for a sequential retry after ambiguous session.new', async () => {
    let sessionNewAttempts = 0
    invoke.mockImplementation((method: string) => {
      if (method === 'workspace.sandbox.create') {
        return Promise.resolve({ sandbox: { path: 'C:/sandbox/box', label: 'hello' } })
      }
      if (method === 'session.new') {
        sessionNewAttempts += 1
        return Promise.reject(new Error('ipc invoke transport lost'))
      }
      return Promise.resolve({ ok: true })
    })

    await expect(finalizeEphemeralSandboxOnFirstSend('hello')).rejects.toThrow(/unknown|locked/i)
    // The chain transitioned for real before session.new was attempted.
    expect(store.ephemeralSandboxDraft).toBe(false)
    expect(store.currentSessionId).toBeNull()
    expect(store.currentWorkspace).toBe('C:/sandbox/box')

    // Even if the host would succeed now, the locked draft must not re-create.
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') {
        return Promise.resolve({ session: { sessionId: 'second-id', sessionFile: 'C:/sessions/second.jsonl' } })
      }
      if (method === 'model.set') return Promise.resolve({ modelId: 'openai/org/model/v2' })
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({ ok: true })
    })
    await expect(materializePendingNewSession(store.currentWorkspace!, 'hello')).rejects.toThrow(
      /unknown|locked/i,
    )
    expect(sessionNewAttempts).toBe(1)
    expect(invoke.mock.calls.filter(([m]) => m === 'session.new')).toHaveLength(1)
  })

  it('retry succeeds after a definite session.new rejection through the transition', async () => {
    let sessionNewAttempts = 0
    invoke.mockImplementation((method: string) => {
      if (method === 'workspace.sandbox.create') {
        return Promise.resolve({ sandbox: { path: 'C:/sandbox/box', label: 'hello' } })
      }
      if (method === 'session.new') {
        sessionNewAttempts += 1
        if (sessionNewAttempts === 1) {
          return Promise.reject(new Error(
            "Error invoking remote method 'ipc:session.new': Error: Invalid IPC input for ipc:session.new: workspaceId: Required",
          ))
        }
        return Promise.resolve({ session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } })
      }
      if (method === 'model.set') return Promise.resolve({ modelId: 'openai/org/model/v2' })
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({ ok: true })
    })

    await expect(finalizeEphemeralSandboxOnFirstSend('hello')).rejects.toThrow('Invalid IPC input')
    expect(store.ephemeralSandboxDraft).toBe(false)
    expect(store.currentWorkspace).toBe('C:/sandbox/box')

    await expect(materializePendingNewSession(store.currentWorkspace!, 'hello')).resolves.toBe(
      'C:/sessions/new.jsonl',
    )
    expect(sessionNewAttempts).toBe(2)
  })
})
