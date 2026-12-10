import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fs from 'node:fs'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { WorkerModelRuntime } from '../worker-runtime'
import * as workerRuntime from '../worker-runtime'
import { handleCompact, handleNewsession, handleSessionrenamefile, handleSetmodel, handleSetthinkinglevel, handleSessiondeletefile } from './worker-handlers-session'
import { st } from '../worker-runtime'
import { handleWorkerPortMessage } from '../worker-port-handlers'

const originalState = { ...st }

function modelRuntimeWith(getModel: (provider: string, modelId: string) => unknown): WorkerModelRuntime {
  return {
    getModel: vi.fn(getModel),
    getAvailable: vi.fn(async () => []),
    refresh: vi.fn(async () => ({ providers: [] })),
  } as unknown as WorkerModelRuntime
}

function sessionWith(options: {
  current?: { provider: string; id: string }
  setModel?: (model: { provider: string; id: string }) => Promise<void>
  setThinkingLevel?: (level: string) => void
  settingsManager?: {
    getDefaultProvider: () => string | undefined
    getDefaultModel: () => string | undefined
    setDefaultModelAndProvider: (provider: string, modelId: string) => void
    getDefaultThinkingLevel: () => string | undefined
    setDefaultThinkingLevel: (level: string) => void
  }
}): AgentSession {
  const current = options.current ?? { provider: 'anthropic', id: 'old' }
  return {
    model: current,
    thinkingLevel: 'medium',
    settingsManager: options.settingsManager,
    setModel: options.setModel ?? (async (model) => Object.assign(current, model)),
    setThinkingLevel: options.setThinkingLevel ?? (() => undefined),
  } as unknown as AgentSession
}

afterEach(() => {
  Object.assign(st, originalState)
})

describe('handleSessionrenamefile TUI fence', () => {
  async function setupForeignLease(): Promise<{ dir: string; appendSessionInfo: ReturnType<typeof vi.fn> }> {
    const dir = await mkdtemp(join(tmpdir(), 'lix-worker-rename-'))
    const appendSessionInfo = vi.fn()
    st.session = null as never
    st.currentCwd = dir
    st.sdk = {
      canonicalTranscriptIdentity: () => ({ pathHash: 'hash-1' }),
      getAgentDir: () => dir,
      SessionManager: { open: () => ({ appendSessionInfo }) },
    } as never
    const leasesDir = join(dir, 'session-open-leases', 'leases')
    await fs.promises.mkdir(leasesDir, { recursive: true })
    await writeFile(join(leasesDir, 'lease-1.json'), JSON.stringify({
      path_hash: 'hash-1', lease_state: 'open', pid: 999_999, process_start_utc: 'UNKNOWN',
    }), 'utf8')
    return { dir, appendSessionInfo }
  }

  it('refuses rename while a foreign live lease owns the file (append never runs)', async () => {
    const { dir, appendSessionInfo } = await setupForeignLease()
    try {
      const replies: unknown[] = []
      await handleSessionrenamefile({ type: 'sessionRenameFile', sessionFile: '/sessions/other.jsonl', title: 'New' } as never, (m) => replies.push(m))
      expect(replies).toEqual([expect.objectContaining({ ok: false, error: expect.stringContaining('not_supported') })])
      expect(appendSessionInfo).not.toHaveBeenCalled()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('renames normally when no foreign lease exists', async () => {
    const { dir, appendSessionInfo } = await setupForeignLease()
    try {
      await rm(join(dir, 'session-open-leases', 'leases', 'lease-1.json'))
      const replies: unknown[] = []
      await handleSessionrenamefile({ type: 'sessionRenameFile', sessionFile: '/sessions/other.jsonl', title: 'New' } as never, (m) => replies.push(m))
      expect(replies).toEqual([expect.objectContaining({ ok: true, title: 'New' })])
      expect(appendSessionInfo).toHaveBeenCalledWith('New')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('handleNewsession', () => {
  function installSession() {
    const newSession = vi.fn().mockResolvedValue({ cancelled: false })
    st.runtime = { newSession } as never
    st.session = {
      sessionId: 'fresh',
      sessionFile: '/sessions/fresh.jsonl',
      isStreaming: false,
    } as AgentSession
    st.currentSessionId = 'fresh'
    return newSession
  }

  it('reuses the initialized empty session without firing session-switch guards', async () => {
    const newSession = installSession()
    newSession.mockRejectedValue(new Error('Unexpected session_before_switch confirmation'))
    const reply = vi.fn()

    await handleNewsession({}, reply)

    expect(newSession).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith({
      type: 'newSession-done',
      sessionId: 'fresh',
      sessionFile: '/sessions/fresh.jsonl',
    })
  })

  it('still replaces a used session through the runtime', async () => {
    const newSession = installSession()
    st.promptSent = true
    const reply = vi.fn()

    await handleNewsession({}, reply)

    expect(newSession).toHaveBeenCalledOnce()
    expect(st.promptSent).toBe(false)
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: 'newSession-done' }))
  })

  it('preserves a used session when an extension cancels replacement', async () => {
    const newSession = installSession()
    newSession.mockResolvedValue({ cancelled: true })
    st.promptSent = true
    const reply = vi.fn()

    await handleNewsession({}, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'SESSION_NEW_CANCELLED' })
    expect(st.promptSent).toBe(true)
    expect(st.currentSessionId).toBe('fresh')
  })

  it('does not replace a running session', async () => {
    const newSession = installSession()
    st.agentTurnActive = true
    const reply = vi.fn()

    await handleNewsession({}, reply)

    expect(newSession).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'SESSION_BUSY' })
  })
})

describe('handleSessiondeletefile', () => {
  it('disposes the idle live runtime before unlinking, then creates a blank replacement session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'li-session-delete-'))
    const file = join(dir, 'idle-session.jsonl')
    const replacement = join(dir, 'replacement-session.jsonl')
    await writeFile(file, '{"type":"session","id":"idle"}\\n', 'utf8')
    const order: string[] = []
    st.currentCwd = dir
    st.currentSessionId = 'idle'
    st.promptSent = true
    st.agentTurnActive = false
    st.session = { sessionId: 'idle', sessionFile: file, isStreaming: false } as AgentSession
    st.runtime = { setRebindSession: vi.fn(), setBeforeSessionInvalidate: vi.fn(), dispose: vi.fn() } as never

    const dispose = vi.spyOn(workerRuntime, 'disposeRuntimeOrSession').mockImplementation(async () => {
      order.push('dispose')
      st.runtime = null
      st.session = null
    })
    const init = vi.spyOn(workerRuntime, 'initSession').mockImplementation(async (cwd) => {
      order.push('init')
      st.currentCwd = cwd
      st.currentSessionId = 'replacement'
      st.session = { sessionId: 'replacement', sessionFile: replacement, isStreaming: false } as AgentSession
    })
    const realUnlink = fs.promises.unlink.bind(fs.promises)
    const unlink = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (path) => {
      order.push('unlink')
      expect(st.session).toBeNull()
      await realUnlink(path)
    })
    const reply = vi.fn()

    try {
      const deleting = handleSessiondeletefile({ sessionFile: file } as never, reply)
      const promptReply = vi.fn()
      await handleWorkerPortMessage({ type: 'prompt', text: 'do not start during unlink' } as never, promptReply)
      expect(promptReply).toHaveBeenCalledWith({ type: 'error', error: 'SESSION_DELETE_IN_PROGRESS' })
      await deleting
      expect(st.sessionDeleteInProgress).toBe(false)
      expect(order).toEqual(['dispose', 'unlink', 'init'])
      expect(reply).toHaveBeenCalledWith({
        type: 'sessionDeleteFile-done', ok: true, sessionFile: replacement, sessionId: 'replacement',
      })
      await expect(fs.promises.stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      unlink.mockRestore()
      init.mockRestore()
      dispose.mockRestore()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('restores the live session if an external lock still blocks unlink after runtime disposal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'li-session-delete-locked-'))
    const file = join(dir, 'still-locked.jsonl')
    await writeFile(file, '{"type":"session","id":"locked"}\\n', 'utf8')
    const order: string[] = []
    st.currentCwd = dir
    st.agentTurnActive = false
    st.session = { sessionId: 'locked', sessionFile: file, isStreaming: false } as AgentSession
    st.runtime = { setRebindSession: vi.fn(), setBeforeSessionInvalidate: vi.fn(), dispose: vi.fn() } as never

    const dispose = vi.spyOn(workerRuntime, 'disposeRuntimeOrSession').mockImplementation(async () => {
      order.push('dispose')
      st.runtime = null
      st.session = null
    })
    const restore = vi.spyOn(workerRuntime, 'switchOrLoadSession').mockImplementation(async (sessionFile) => {
      order.push('restore')
      st.runtime = {} as never
      st.session = { sessionId: 'locked', sessionFile, isStreaming: false } as AgentSession
    })
    const unlink = vi.spyOn(fs.promises, 'unlink').mockImplementation(async () => {
      order.push('unlink')
      throw Object.assign(new Error(`EBUSY: locked ${file}`), { code: 'EBUSY' })
    })
    const reply = vi.fn()

    try {
      await handleSessiondeletefile({ sessionFile: file } as never, reply)
      expect(order).toEqual(['dispose', 'unlink', 'restore'])
      expect(st.session?.sessionFile).toBe(file)
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({
        type: 'sessionDeleteFile-done', ok: false, sessionFile: file,
      }))
      expect(st.sessionDeleteInProgress).toBe(false)
    } finally {
      unlink.mockRestore()
      restore.mockRestore()
      dispose.mockRestore()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses to delete a live session while its turn is active', async () => {
    st.agentTurnActive = true
    st.session = { sessionId: 'busy', sessionFile: '/sessions/busy.jsonl', isStreaming: false } as AgentSession
    const dispose = vi.spyOn(workerRuntime, 'disposeRuntimeOrSession')
    const reply = vi.fn()

    await handleSessiondeletefile({ sessionFile: '/sessions/busy.jsonl' } as never, reply)

    expect(dispose).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith({ type: 'sessionDeleteFile-done', ok: false, error: 'SESSION_BUSY' })
    dispose.mockRestore()
  })
})

describe('handleCompact', () => {
  it('uses SDK compaction without prompting and replies only after it finishes', async () => {
    let resolve!: (result: { tokensBefore: number; estimatedTokensAfter: number }) => void
    const compact = vi.fn(() => new Promise((done) => { resolve = done }))
    const prompt = vi.fn()
    st.session = { sessionId: 'current', compact, prompt } as unknown as AgentSession
    const reply = vi.fn()
    const secondReply = vi.fn()

    const pending = handleCompact({ customInstructions: 'keep decisions' }, reply)
    await handleCompact({}, secondReply)

    expect(compact).toHaveBeenCalledExactlyOnceWith('keep decisions')
    expect(prompt).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
    expect(secondReply).toHaveBeenCalledWith({ type: 'error', error: 'COMPACTION_BUSY' })
    resolve({ tokensBefore: 1000, estimatedTokensAfter: 200 })
    await pending
    expect(reply).toHaveBeenCalledWith({ type: 'compact-done', sessionId: 'current', tokensSaved: 800 })
  })

  it('propagates SDK failure and allows another compaction attempt', async () => {
    const compact = vi.fn().mockRejectedValueOnce(new Error('Nothing to compact'))
      .mockResolvedValueOnce({ tokensBefore: 1000 })
    st.session = { sessionId: 'current', compact } as unknown as AgentSession
    const reply = vi.fn()

    await handleCompact({}, reply)
    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'Nothing to compact' })
    reply.mockClear()
    await handleCompact({}, reply)
    expect(reply).toHaveBeenCalledWith({ type: 'compact-done', sessionId: 'current', tokensSaved: 0 })
  })

  it('does not interrupt an ongoing automatic compaction', async () => {
    const compact = vi.fn()
    st.session = { isCompacting: true, compact } as unknown as AgentSession
    const reply = vi.fn()

    await handleCompact({}, reply)

    expect(compact).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'COMPACTION_BUSY' })
  })
})

describe('handleSetmodel', () => {
  it('resolves through the service-owned ModelRuntime without session.modelRegistry', async () => {
    const model = { provider: 'openai', id: 'gpt/new' }
    const current = { provider: 'anthropic', id: 'old' }
    const modelRuntime = modelRuntimeWith(() => model)
    st.modelRuntime = modelRuntime
    st.session = sessionWith({
      current,
      setModel: async () => { Object.assign(current, model) },
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(modelRuntime.getModel).toHaveBeenCalledWith('openai', 'gpt/new')
    expect(reply).toHaveBeenCalledWith({ type: 'setModel-done', modelId: 'openai/gpt/new' })
  })

  it('rejects a model missing from the service-owned ModelRuntime', async () => {
    st.modelRuntime = modelRuntimeWith(() => undefined)
    st.session = sessionWith({})
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'MODEL_NOT_FOUND: openai/gpt/new' })
  })

  it('reports setModel failure instead of silently confirming success', async () => {
    st.modelRuntime = modelRuntimeWith(() => ({ provider: 'openai', id: 'gpt/new' }))
    st.session = sessionWith({
      setModel: async () => { throw new Error('provider rejected model') },
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'provider rejected model' })
  })

  it('rejects when the runtime remains on the previous model', async () => {
    st.modelRuntime = modelRuntimeWith(() => ({ provider: 'openai', id: 'gpt/new' }))
    st.session = sessionWith({
      setModel: async () => undefined,
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'MODEL_NOT_CONFIRMED: anthropic/old' })
  })

  it('returns the actual runtime model after confirmation', async () => {
    const current = { provider: 'anthropic', id: 'old' }
    st.modelRuntime = modelRuntimeWith(() => ({ provider: 'openai', id: 'gpt/new' }))
    st.session = sessionWith({
      current,
      setModel: async () => { Object.assign(current, { provider: 'openai', id: 'gpt/new' }) },
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'setModel-done', modelId: 'openai/gpt/new' })
  })

  it('restores the global default model after a session-scoped switch', async () => {
    let defaultModel = 'old'
    let defaultProvider = 'anthropic'
    const setDefault = vi.fn((provider: string, modelId: string) => {
      defaultProvider = provider
      defaultModel = modelId
    })
    const current = { provider: 'anthropic', id: 'old' }
    st.modelRuntime = modelRuntimeWith(() => ({ provider: 'openai', id: 'gpt/new' }))
    st.session = sessionWith({
      current,
      // 模拟 SDK：setModel 同时改写会话模型与全局默认。
      setModel: async () => {
        Object.assign(current, { provider: 'openai', id: 'gpt/new' })
        defaultProvider = 'openai'
        defaultModel = 'gpt/new'
      },
      settingsManager: {
        getDefaultProvider: () => defaultProvider,
        getDefaultModel: () => defaultModel,
        setDefaultModelAndProvider: setDefault,
        getDefaultThinkingLevel: () => undefined,
        setDefaultThinkingLevel: vi.fn(),
      },
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    // 会话模型已切换，但全局默认被还原为切前的值。
    expect(setDefault).toHaveBeenCalledWith('anthropic', 'old')
    expect(reply).toHaveBeenCalledWith({ type: 'setModel-done', modelId: 'openai/gpt/new' })
  })

  it('restores the global default even when the switch fails after the SDK wrote it', async () => {
    let defaultModel = 'old'
    let defaultProvider = 'anthropic'
    const setDefault = vi.fn((provider: string, modelId: string) => {
      defaultProvider = provider
      defaultModel = modelId
    })
    st.modelRuntime = modelRuntimeWith(() => ({ provider: 'openai', id: 'gpt/new' }))
    st.session = sessionWith({
      // SDK 语义：setModel 先写默认再可能抛错（如 thinking 重钳制失败）。
      setModel: async () => {
        defaultProvider = 'openai'
        defaultModel = 'gpt/new'
        throw new Error('clamp failed')
      },
      settingsManager: {
        getDefaultProvider: () => defaultProvider,
        getDefaultModel: () => defaultModel,
        setDefaultModelAndProvider: setDefault,
        getDefaultThinkingLevel: () => undefined,
        setDefaultThinkingLevel: vi.fn(),
      },
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'error', error: 'clamp failed' })
    expect(setDefault).toHaveBeenCalledWith('anthropic', 'old')
  })

  it('does not write a default when none was configured before the switch', async () => {
    const setDefault = vi.fn()
    const current = { provider: 'anthropic', id: 'old' }
    st.modelRuntime = modelRuntimeWith(() => ({ provider: 'openai', id: 'gpt/new' }))
    st.session = sessionWith({
      current,
      setModel: async () => { Object.assign(current, { provider: 'openai', id: 'gpt/new' }) },
      settingsManager: {
        getDefaultProvider: () => undefined,
        getDefaultModel: () => undefined,
        setDefaultModelAndProvider: setDefault,
        getDefaultThinkingLevel: () => undefined,
        setDefaultThinkingLevel: vi.fn(),
      },
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(setDefault).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith({ type: 'setModel-done', modelId: 'openai/gpt/new' })
  })

  it('leaves the default untouched when the session has no settings manager', async () => {
    const current = { provider: 'anthropic', id: 'old' }
    st.modelRuntime = modelRuntimeWith(() => ({ provider: 'openai', id: 'gpt/new' }))
    st.session = sessionWith({
      current,
      setModel: async () => { Object.assign(current, { provider: 'openai', id: 'gpt/new' }) },
    })
    const reply = vi.fn()

    await handleSetmodel({ provider: 'openai', modelId: 'gpt/new' }, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'setModel-done', modelId: 'openai/gpt/new' })
  })
})

describe('handleSetthinkinglevel', () => {
  it('restores the global default thinking level after a session-scoped change', () => {
    let defaultLevel = 'off'
    const setDefault = vi.fn((level: string) => { defaultLevel = level })
    st.session = sessionWith({
      setThinkingLevel: () => { defaultLevel = 'high' }, // 模拟 SDK 双写
      settingsManager: {
        getDefaultProvider: () => 'anthropic',
        getDefaultModel: () => 'old',
        setDefaultModelAndProvider: vi.fn(),
        getDefaultThinkingLevel: () => defaultLevel,
        setDefaultThinkingLevel: setDefault,
      },
    })
    const reply = vi.fn()

    handleSetthinkinglevel({ level: 'high' }, reply)

    // 会话思考级别已由 setThinkingLevel 更新，但全局默认被还原为切前的值。
    expect(setDefault).toHaveBeenCalledWith('off')
    expect(reply).toHaveBeenCalledWith({ type: 'setThinkingLevel-done' })
  })

  it('does not write a default thinking level when none was configured before', () => {
    const setDefault = vi.fn()
    st.session = sessionWith({
      setThinkingLevel: () => undefined,
      settingsManager: {
        getDefaultProvider: () => 'anthropic',
        getDefaultModel: () => 'old',
        setDefaultModelAndProvider: vi.fn(),
        getDefaultThinkingLevel: () => undefined,
        setDefaultThinkingLevel: setDefault,
      },
    })
    const reply = vi.fn()

    handleSetthinkinglevel({ level: 'high' }, reply)

    expect(setDefault).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith({ type: 'setThinkingLevel-done' })
  })

  it('leaves the default untouched when the session has no settings manager', () => {
    st.session = sessionWith({})
    const reply = vi.fn()

    handleSetthinkinglevel({ level: 'high' }, reply)

    expect(reply).toHaveBeenCalledWith({ type: 'setThinkingLevel-done' })
  })
})
