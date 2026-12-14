import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.fn()
const materializePendingNewSession = vi.fn()
const store = {
  ephemeralSandboxDraft: true,
  currentWorkspace: null as string | null,
  currentSessionId: '__ephemeral_draft__' as string | null,
  historySessionFile: null as string | null,
  clearEphemeralSandboxDraft: vi.fn(),
  setWorkspace: vi.fn(),
  adoptViewSessionState: vi.fn(),
}

vi.mock('@renderer/lib/ipc-client', () => ({
  ipcClient: { invoke: (...args: unknown[]) => invoke(...args) },
}))
vi.mock('@renderer/lib/new-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/lib/new-session')>()
  return {
    ...actual,
    materializePendingNewSession: (...args: unknown[]) => materializePendingNewSession(...args),
  }
})
vi.mock('@renderer/stores/ui-store', () => ({
  useUIStore: { getState: () => store },
}))
vi.mock('@renderer/stores/session-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/stores/session-state')>()
  return { ...actual, selectViewSession: vi.fn(() => store) }
})

import { finalizeEphemeralSandboxOnFirstSend } from './ephemeral-sandbox'
import { beginSessionNavigation } from './session-navigation'

describe('finalizeEphemeralSandboxOnFirstSend draft create lock', () => {
  beforeEach(() => {
    beginSessionNavigation()
    invoke.mockReset()
    materializePendingNewSession.mockReset()
    store.currentWorkspace = null
    store.currentSessionId = '__ephemeral_draft__'
    store.historySessionFile = null
    store.clearEphemeralSandboxDraft.mockReset()
    store.setWorkspace.mockReset()
    store.adoptViewSessionState.mockReset()
    materializePendingNewSession.mockResolvedValue('C:/sandbox/session.jsonl')
  })

  it('creates the sandbox exactly once for concurrent first sends', async () => {
    let finishCreate!: (value: unknown) => void
    invoke.mockImplementation((method: string) => {
      if (method === 'workspace.sandbox.create') return new Promise((r) => { finishCreate = r })
      return Promise.resolve({ ok: true })
    })

    const first = finalizeEphemeralSandboxOnFirstSend('hello')
    const second = finalizeEphemeralSandboxOnFirstSend('hello')
    finishCreate({ sandbox: { path: 'C:/sandbox/box', label: 'hello' } })

    await expect(first).resolves.toBe('C:/sandbox/session.jsonl')
    await expect(second).resolves.toBe('C:/sandbox/session.jsonl')
    expect(invoke.mock.calls.filter(([m]) => m === 'workspace.sandbox.create')).toHaveLength(1)
  })

  it('locks the ephemeral draft after an unknown sandbox.create outcome (no second sandbox on retry)', async () => {
    invoke.mockImplementation((method: string) => {
      if (method === 'workspace.sandbox.create') return Promise.reject(new Error('ipc invoke transport lost'))
      return Promise.resolve({ ok: true })
    })

    await expect(finalizeEphemeralSandboxOnFirstSend('hello')).rejects.toThrow(/unknown|locked/i)
    invoke.mockImplementation((method: string) => {
      if (method === 'workspace.sandbox.create') {
        return Promise.resolve({ sandbox: { path: 'C:/sandbox/second', label: 'hello' } })
      }
      return Promise.resolve({ ok: true })
    })
    await expect(finalizeEphemeralSandboxOnFirstSend('hello')).rejects.toThrow(/unknown|locked/i)
    expect(invoke.mock.calls.filter(([m]) => m === 'workspace.sandbox.create')).toHaveLength(1)
    expect(materializePendingNewSession).not.toHaveBeenCalled()
  })

  it('reuses the created sandbox on retry after a definite pre-create failure', async () => {
    let attempts = 0
    invoke.mockImplementation((method: string) => {
      if (method === 'workspace.sandbox.create') {
        attempts += 1
        if (attempts === 1) {
          return Promise.reject(new Error(
            "Error invoking remote method 'ipc:workspace.sandbox.create': Error: Invalid IPC input for ipc:workspace.sandbox.create: label: Required",
          ))
        }
        return Promise.resolve({ sandbox: { path: 'C:/sandbox/box', label: 'hello' } })
      }
      return Promise.resolve({ ok: true })
    })

    await expect(finalizeEphemeralSandboxOnFirstSend('hello')).rejects.toThrow('Invalid IPC input')
    await expect(finalizeEphemeralSandboxOnFirstSend('hello')).resolves.toBe('C:/sandbox/session.jsonl')
    expect(attempts).toBe(2)
  })
})
