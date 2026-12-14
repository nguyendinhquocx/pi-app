import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.fn()
const store = {
  currentWorkspace: 'D:/workspace',
  currentSessionId: '__pending_new__',
  historySessionFile: null as string | null,
  runState: { model: 'openai/org/model/v2', thinkingLevel: 'high' },
  promoteViewSession: vi.fn(),
  clearPendingNewSessionPlaceholder: vi.fn(),
  setCurrentSession: vi.fn(),
  clearFileChanges: vi.fn(),
  setHistoryMeta: vi.fn(),
  setSessions: vi.fn(),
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

import { isDefinitePreCreateRejection, materializePendingNewSession } from './new-session'
import { beginSessionNavigation } from './session-navigation'

describe('new session model preselection', () => {
  beforeEach(() => {
    // Each test enters a fresh draft (new navigation generation), so the
    // draft create-record starts empty exactly as on re-entering a draft.
    beginSessionNavigation()
    invoke.mockReset()
    store.currentWorkspace = 'D:/workspace'
    store.currentSessionId = '__pending_new__'
    store.historySessionFile = null
    store.promoteViewSession.mockReset()
    store.clearPendingNewSessionPlaceholder.mockReset()
    store.setCurrentSession.mockReset()
    store.clearFileChanges.mockReset()
    store.setHistoryMeta.mockReset()
    store.setSessions.mockReset()
  })

  it('binds the created session before model confirmation completes', async () => {
    let confirmModel: ((value: { modelId: string }) => void) | undefined
    const onSessionCreated = vi.fn()
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') {
        return Promise.resolve({ session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } })
      }
      if (method === 'session.setPendingBind') return Promise.resolve({ ok: true })
      if (method === 'model.set') return new Promise((resolve) => { confirmModel = resolve })
      if (method === 'thinkingLevel.set') return Promise.resolve({ ok: true })
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({})
    })

    const materialized = materializePendingNewSession('D:/workspace', 'first prompt', onSessionCreated)
    await vi.waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith('C:/sessions/new.jsonl'))
    expect(confirmModel).toBeDefined()

    confirmModel?.({ modelId: 'openai/org/model/v2' })
    await expect(materialized).resolves.toBe('C:/sessions/new.jsonl')
    // Completion alerts and inbox read state follow the conversation now on screen.
    expect(invoke).toHaveBeenCalledWith('session.setVisible', { sessionFile: 'C:/sessions/new.jsonl' })
  })

  it.each([false, true])('keeps navigation intact when creation returns after switching away (returned: %s)', async (returned) => {
    let finishCreation!: (value: unknown) => void
    const onSessionCreated = vi.fn()
    invoke.mockImplementation(async (method: string) => {
      if (method === 'session.new') return new Promise((resolve) => { finishCreation = resolve })
      if (method === 'model.set') return { modelId: 'openai/org/model/v2' }
      if (method === 'session.list') return { sessions: [] }
      return { ok: true }
    })

    const materialized = materializePendingNewSession('D:/workspace', 'first prompt', onSessionCreated)
    beginSessionNavigation()
    store.currentSessionId = 'other'
    store.historySessionFile = 'C:/sessions/other.jsonl'
    if (returned) {
      beginSessionNavigation()
      store.currentSessionId = '__pending_new__'
      store.historySessionFile = null
    }
    finishCreation({ session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } })

    await expect(materialized).resolves.toBe('C:/sessions/new.jsonl')
    expect(onSessionCreated).toHaveBeenCalledWith('C:/sessions/new.jsonl')
    expect(store.setCurrentSession).not.toHaveBeenCalled()
    expect(store.setHistoryMeta).not.toHaveBeenCalled()
    expect(store.clearPendingNewSessionPlaceholder).not.toHaveBeenCalled()
    expect(store.promoteViewSession).not.toHaveBeenCalled()
    expect(store.clearFileChanges).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalledWith('session.setPendingBind', expect.anything())
    expect(invoke).toHaveBeenCalledWith('model.set', expect.objectContaining({ sessionFile: 'C:/sessions/new.jsonl' }))
  })

  it('waits for model confirmation before finishing session materialization', async () => {
    let confirmModel: ((value: { modelId: string }) => void) | undefined
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') {
        return Promise.resolve({ session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } })
      }
      if (method === 'session.setPendingBind') return Promise.resolve({ ok: true })
      if (method === 'model.set') {
        return new Promise((resolve) => { confirmModel = resolve })
      }
      if (method === 'thinkingLevel.set') return Promise.resolve({ ok: true })
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({})
    })

    let settled = false
    const materialized = materializePendingNewSession('D:/workspace', 'first prompt').then(() => {
      settled = true
    })
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('model.set', {
      sessionId: '',
      sessionFile: 'C:/sessions/new.jsonl',
      provider: 'openai',
      modelId: 'org/model/v2',
    }))

    expect(settled).toBe(false)
    expect(invoke).not.toHaveBeenCalledWith('thinkingLevel.set', expect.anything())

    confirmModel?.({ modelId: 'openai/org/model/v2' })
    await materialized

    expect(invoke).toHaveBeenCalledWith('thinkingLevel.set', {
      sessionId: '',
      sessionFile: 'C:/sessions/new.jsonl',
      level: 'high',
    })
  })

  it('rejects materialization when the Worker rejects the preselected model', async () => {
    invoke.mockImplementation(async (method: string) => {
      if (method === 'session.new') {
        return { session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } }
      }
      if (method === 'session.setPendingBind') return { ok: true }
      if (method === 'model.set') throw new Error('MODEL_NOT_FOUND')
      return { ok: true }
    })

    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).rejects.toThrow(
      'MODEL_NOT_FOUND',
    )
    expect(invoke).not.toHaveBeenCalledWith('thinkingLevel.set', expect.anything())
    expect(invoke).not.toHaveBeenCalledWith('session.list', expect.anything())
  })

  it('rejects materialization when the Worker confirms a different model', async () => {
    invoke.mockImplementation(async (method: string) => {
      if (method === 'session.new') {
        return { session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } }
      }
      if (method === 'session.setPendingBind') return { ok: true }
      if (method === 'model.set') return { modelId: 'openai/different-model' }
      return { ok: true }
    })

    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).rejects.toThrow(
      'Model selection was not confirmed: openai/different-model',
    )
    expect(invoke).not.toHaveBeenCalledWith('thinkingLevel.set', expect.anything())
    expect(invoke).not.toHaveBeenCalledWith('session.list', expect.anything())
  })

  it('creates the session exactly once for concurrent sends from the same draft', async () => {
    let finishCreation!: (value: unknown) => void
    const createdA = vi.fn()
    const createdB = vi.fn()
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') return new Promise((resolve) => { finishCreation = resolve })
      if (method === 'model.set') return Promise.resolve({ modelId: 'openai/org/model/v2' })
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({ ok: true })
    })

    const first = materializePendingNewSession('D:/workspace', 'first prompt', createdA)
    const second = materializePendingNewSession('D:/workspace', 'first prompt', createdB)
    finishCreation({ session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } })

    await expect(first).resolves.toBe('C:/sessions/new.jsonl')
    await expect(second).resolves.toBe('C:/sessions/new.jsonl')
    expect(invoke.mock.calls.filter(([m]) => m === 'session.new')).toHaveLength(1)
    expect(createdA).toHaveBeenCalledWith('C:/sessions/new.jsonl')
    expect(createdB).toHaveBeenCalledWith('C:/sessions/new.jsonl')
  })

  it('locks the draft after an unknown create outcome so a retry never creates a second session', async () => {
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') return Promise.reject(new Error('ipc invoke transport lost'))
      return Promise.resolve({ ok: true })
    })

    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).rejects.toThrow(
      /unknown|locked/i,
    )
    // Even if the host would succeed now, the locked draft must not re-create.
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') {
        return Promise.resolve({ session: { sessionId: 'second-id', sessionFile: 'C:/sessions/second.jsonl' } })
      }
      return Promise.resolve({ ok: true })
    })
    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).rejects.toThrow(
      /unknown|locked/i,
    )
    expect(invoke.mock.calls.filter(([m]) => m === 'session.new')).toHaveLength(1)
  })

  it('allows retry after a definite pre-create failure (schema validation never reached the host)', async () => {
    let attempts = 0
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') {
        attempts += 1
        if (attempts === 1) {
          // Electron wraps handler errors: the schema marker is no longer a prefix.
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

    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).rejects.toThrow('Invalid IPC input')
    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).resolves.toBe('C:/sessions/new.jsonl')
    expect(invoke.mock.calls.filter(([m]) => m === 'session.new')).toHaveLength(2)
  })

  it('reuses the created session when model selection fails (no second session.new on retry)', async () => {
    let modelAttempts = 0
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') {
        return Promise.resolve({ session: { sessionId: 'new-id', sessionFile: 'C:/sessions/new.jsonl' } })
      }
      if (method === 'model.set') {
        modelAttempts += 1
        if (modelAttempts === 1) return Promise.reject(new Error('MODEL_NOT_FOUND'))
        return Promise.resolve({ modelId: 'openai/org/model/v2' })
      }
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({ ok: true })
    })

    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).rejects.toThrow('MODEL_NOT_FOUND')
    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).resolves.toBe('C:/sessions/new.jsonl')
    expect(invoke.mock.calls.filter(([m]) => m === 'session.new')).toHaveLength(1)
    expect(modelAttempts).toBe(2)
  })

  it('detects definite pre-create rejection anywhere in the message (Electron wrap), and only that marker', () => {
    expect(isDefinitePreCreateRejection(new Error('Invalid IPC input for ipc:session.new: workspaceId: Required'))).toBe(true)
    expect(isDefinitePreCreateRejection(
      new Error("Error invoking remote method 'ipc:session.new': Error: Invalid IPC input for ipc:session.new: workspaceId: Required"),
    )).toBe(true)
    expect(isDefinitePreCreateRejection(new Error('Error invoking remote method \'ipc:session.new\': Error: MODEL_NOT_FOUND'))).toBe(false)
    expect(isDefinitePreCreateRejection(new Error('Invalid IPC'))).toBe(false)
    expect(isDefinitePreCreateRejection(undefined)).toBe(false)
  })

  it('bounds resolved draft-create records across workspaces (LRU) without losing recent reuse', async () => {
    let created = 0
    invoke.mockImplementation(async (method: string) => {
      if (method === 'session.new') {
        created += 1
        return { session: { sessionId: `id-${created}`, sessionFile: `C:/sessions/${created}.jsonl` } }
      }
      if (method === 'model.set') return { modelId: 'openai/org/model/v2' }
      if (method === 'session.list') return { sessions: [] }
      return { ok: true }
    })

    const files: string[] = []
    for (let i = 1; i <= 40; i += 1) {
      const workspace = `D:/ws-${i}`
      store.currentWorkspace = workspace
      files.push(await materializePendingNewSession(workspace, `prompt ${i}`))
    }
    expect(created).toBe(40)

    // The most recent draft still reuses its resolved record (no second session.new).
    store.currentWorkspace = 'D:/ws-40'
    await expect(materializePendingNewSession('D:/ws-40', 'prompt 40')).resolves.toBe(files[39])
    expect(created).toBe(40)

    // The oldest resolved record was pruned (cap across view-keys), so its draft
    // generation creates afresh instead of holding a record per workspace forever.
    store.currentWorkspace = 'D:/ws-1'
    await expect(materializePendingNewSession('D:/ws-1', 'prompt 1')).resolves.toBe('C:/sessions/41.jsonl')
    expect(created).toBe(41)
  })

  it('creates a fresh session for a new draft in the same workspace', async () => {
    let created = 0
    invoke.mockImplementation((method: string) => {
      if (method === 'session.new') {
        created += 1
        return Promise.resolve({
          session: { sessionId: `id-${created}`, sessionFile: `C:/sessions/${created}.jsonl` },
        })
      }
      if (method === 'model.set') return Promise.resolve({ modelId: 'openai/org/model/v2' })
      if (method === 'session.list') return Promise.resolve({ sessions: [] })
      return Promise.resolve({ ok: true })
    })

    await expect(materializePendingNewSession('D:/workspace', 'one')).resolves.toBe('C:/sessions/1.jsonl')
    beginSessionNavigation() // leaving + re-entering a draft bumps the generation
    await expect(materializePendingNewSession('D:/workspace', 'two')).resolves.toBe('C:/sessions/2.jsonl')
    expect(created).toBe(2)
  })

  it('rejects creation without a session file before changing the selected session', async () => {
    invoke.mockResolvedValue({ session: { sessionId: 'new-id' } })

    await expect(materializePendingNewSession('D:/workspace', 'first prompt')).rejects.toThrow(
      'session.new returned no sessionFile',
    )
    expect(store.setCurrentSession).not.toHaveBeenCalled()
    expect(store.setHistoryMeta).not.toHaveBeenCalled()
  })
})
