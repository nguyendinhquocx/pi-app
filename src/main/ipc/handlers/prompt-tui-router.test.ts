import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (request: Record<string, unknown>) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  sendPrompt: vi.fn(),
  steer: vi.fn(),
  followUp: vi.fn(),
  abort: vi.fn(),
  clearPromptQueue: vi.fn(),
  getState: vi.fn(),
  setCapabilities: vi.fn(),
  bind: vi.fn(),
  trySend: vi.fn(),
  tryAbort: vi.fn(),
  isTuiOwned: vi.fn(),
  runMutationFenced: vi.fn(),
  enabled: true,
}))

vi.mock('../registry', () => ({
  registerHandler: (channel: string, handler: Handler) => {
    mocks.handlers.set(channel, handler)
  },
  registerHandlerWithSchema: (channel: string, _schema: unknown, handler: Handler) => {
    mocks.handlers.set(channel, handler)
  },
}))
vi.mock('../../worker-manager', () => ({
  workerManager: {
    sendPrompt: mocks.sendPrompt,
    steer: mocks.steer,
    followUp: mocks.followUp,
    abort: mocks.abort,
    clearPromptQueue: mocks.clearPromptQueue,
    getState: mocks.getState,
    setCapabilities: mocks.setCapabilities,
  },
}))
vi.mock('../../session-bind-state', () => ({
  ensureWorkerSessionBound: mocks.bind,
}))
vi.mock('../../clipboard-temp-images', () => ({
  writeClipboardTempImage: vi.fn(),
  readRemoteAttachment: vi.fn(() => null),
  writeRemoteAttachment: vi.fn(),
}))
vi.mock('../../remote/desktop-turn-router', () => ({
  getDesktopTurnRouter: () => ({
    enabled: () => mocks.enabled,
    trySend: mocks.trySend,
    tryAbort: mocks.tryAbort,
    isTuiOwned: mocks.isTuiOwned,
    runMutationFenced: mocks.runMutationFenced,
  }),
}))

import { registerPromptHandlers } from './prompt'

const SESSION = 'C:/sessions/s1.jsonl'

beforeEach(() => {
  mocks.handlers.clear()
  for (const fn of [mocks.sendPrompt, mocks.steer, mocks.followUp, mocks.abort, mocks.clearPromptQueue, mocks.getState, mocks.setCapabilities, mocks.bind, mocks.trySend, mocks.tryAbort, mocks.isTuiOwned, mocks.runMutationFenced]) {
    fn.mockReset()
  }
  // Default fence double: probe once via isTuiOwned, refuse when owned, else run the op.
  mocks.runMutationFenced.mockImplementation(async (sessionFile: string, op: () => Promise<unknown>) => {
    if (await mocks.isTuiOwned(sessionFile)) {
      throw Object.assign(new Error('not_supported: session is owned by the Li TUI'), { code: 'not_supported' })
    }
    return op()
  })
  mocks.enabled = true
  mocks.bind.mockResolvedValue({ model: 'm1', thinkingLevel: 'high' })
  mocks.getState.mockResolvedValue({ sessionFile: SESSION, isStreaming: false })
  mocks.clearPromptQueue.mockResolvedValue({ steering: ['q1'], followUp: [] })
  registerPromptHandlers()
})

describe('desktop IPC prompt routing to TUI owner', () => {
  it('prompt.send routed → no worker bind, no capabilities apply, no worker send', async () => {
    mocks.trySend.mockResolvedValue({ routed: true, outcome: { kind: 'admitted', requestId: 'r1', admissionState: 'scheduled' }, images: [] })
    const handler = mocks.handlers.get('ipc:prompt.send')!
    const result = (await handler({ text: 'hi tui', sessionFile: SESSION, requestId: 'r1' })) as Record<string, unknown>
    expect(result).toMatchObject({ tuiOwned: true, disposition: 'scheduled' })
    expect(mocks.bind).not.toHaveBeenCalled()
    expect(mocks.sendPrompt).not.toHaveBeenCalled()
    expect(mocks.setCapabilities).not.toHaveBeenCalled()
    expect(mocks.trySend).toHaveBeenCalledWith(expect.objectContaining({ sessionFile: SESSION, mode: 'prompt', callerNamespace: 'desktop', requestId: 'r1' }))
  })

  it('prompt.send not routed (unverified/absent) → legacy bind+send unchanged', async () => {
    mocks.trySend.mockResolvedValue({ routed: false })
    const handler = mocks.handlers.get('ipc:prompt.send')!
    const result = (await handler({ text: 'hi worker', sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ model: 'm1', thinkingLevel: 'high' })
    expect(result.tuiOwned).toBeUndefined()
    expect(mocks.bind).toHaveBeenCalled()
    expect(mocks.sendPrompt).toHaveBeenCalledWith('hi worker', SESSION)
  })

  it('prompt.steer routed → worker steer untouched', async () => {
    mocks.trySend.mockResolvedValue({ routed: true, outcome: { kind: 'admitted', requestId: 'r2', admissionState: 'steered' }, images: [] })
    const handler = mocks.handlers.get('ipc:prompt.steer')!
    const result = (await handler({ text: 'steer it', sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ steered: true, tuiOwned: true, disposition: 'steered' })
    expect(mocks.steer).not.toHaveBeenCalled()
    expect(mocks.bind).not.toHaveBeenCalled()
  })

  it('flag off → router never consulted, legacy send', async () => {
    mocks.enabled = false
    const handler = mocks.handlers.get('ipc:prompt.send')!
    await handler({ text: 'legacy', sessionFile: SESSION })
    expect(mocks.trySend).not.toHaveBeenCalled()
    expect(mocks.sendPrompt).toHaveBeenCalledWith('legacy', SESSION)
  })

  it('definitive bridge failure (busy) → structured ok:false envelope WITH code (Electron drops Error.code) — no silent worker fallback', async () => {
    const err = Object.assign(new Error('busy'), { code: 'busy' })
    mocks.trySend.mockRejectedValue(err)
    const handler = mocks.handlers.get('ipc:prompt.send')!
    const result = (await handler({ text: 'hi', sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ tuiOwned: true, ok: false, code: 'busy' })
    expect(mocks.bind).not.toHaveBeenCalled()
    expect(mocks.sendPrompt).not.toHaveBeenCalled()
  })

  it('unknown_state → structured envelope with code — worker send never attempted after a maybe-delivered prompt', async () => {
    const err = Object.assign(new Error('outcome unknown'), { code: 'unknown_state' })
    mocks.trySend.mockRejectedValue(err)
    const handler = mocks.handlers.get('ipc:prompt.followUp')!
    const result = (await handler({ text: 'hi', sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ tuiOwned: true, ok: false, code: 'unknown_state' })
    expect(mocks.followUp).not.toHaveBeenCalled()
  })

  it('admitted with unverifiable admissionState → unknown_state envelope, no routed reply, no worker fallback', async () => {
    mocks.trySend.mockResolvedValue({ routed: true, outcome: { kind: 'admitted', requestId: 'r9', admissionState: 'pending' }, images: [] })
    const handler = mocks.handlers.get('ipc:prompt.send')!
    const result = (await handler({ text: 'hi', sessionFile: SESSION, requestId: 'r9' })) as Record<string, unknown>
    expect(result).toMatchObject({ tuiOwned: true, ok: false, code: 'unknown_state' })
    expect(mocks.sendPrompt).not.toHaveBeenCalled()
  })

  it('pending (duplicate in flight) → unknown_state envelope; steer wrapper must not claim steered', async () => {
    mocks.trySend.mockResolvedValue({ routed: true, outcome: { kind: 'pending', requestId: 'r10' }, images: [] })
    const handler = mocks.handlers.get('ipc:prompt.steer')!
    const result = (await handler({ text: 'hi', sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ tuiOwned: true, ok: false, code: 'unknown_state' })
    expect(result.steered).not.toBe(true)
    expect(mocks.steer).not.toHaveBeenCalled()
  })

  it('prompt.steer admitted scheduled (idle TUI starts run) → steered:false, disposition honest', async () => {
    mocks.trySend.mockResolvedValue({ routed: true, outcome: { kind: 'admitted', requestId: 'r3', admissionState: 'scheduled' }, images: [] })
    const handler = mocks.handlers.get('ipc:prompt.steer')!
    const result = (await handler({ text: 'steer it', sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ steered: false, tuiOwned: true, disposition: 'scheduled' })
    expect(mocks.steer).not.toHaveBeenCalled()
  })

  it('prompt.steer aborted-before-start → steered:false (never claims a steer that did not happen)', async () => {
    mocks.trySend.mockResolvedValue({ routed: true, outcome: { kind: 'aborted-before-start', requestId: 'r4' }, images: [] })
    const handler = mocks.handlers.get('ipc:prompt.steer')!
    const result = (await handler({ text: 'steer it', sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ steered: false, tuiOwned: true, disposition: 'aborted_before_start' })
    expect(mocks.steer).not.toHaveBeenCalled()
  })

  it('aborted-before-start outcome → disposition aborted_before_start', async () => {
    mocks.trySend.mockResolvedValue({ routed: true, outcome: { kind: 'aborted-before-start', requestId: 'r11' }, images: [] })
    const handler = mocks.handlers.get('ipc:prompt.send')!
    const result = (await handler({ text: 'hi', sessionFile: SESSION, requestId: 'r11' })) as Record<string, unknown>
    expect(result).toMatchObject({ tuiOwned: true, disposition: 'aborted_before_start' })
    expect(mocks.sendPrompt).not.toHaveBeenCalled()
  })
})

describe('desktop IPC abort routing', () => {
  it('routed abort → truthful tuiAbortAccepted, worker abort untouched', async () => {
    mocks.tryAbort.mockResolvedValue({ routed: true })
    const handler = mocks.handlers.get('ipc:prompt.abort')!
    const result = await handler({ sessionFile: SESSION })
    expect(result).toEqual({ aborted: false, tuiAbortAccepted: true, tuiOwned: true })
    expect(mocks.abort).not.toHaveBeenCalled()
  })

  it('not routed → legacy worker abort', async () => {
    mocks.tryAbort.mockResolvedValue({ routed: false })
    mocks.abort.mockResolvedValue({ wasRunning: true, stopped: true })
    const handler = mocks.handlers.get('ipc:prompt.abort')!
    const result = await handler({ sessionFile: SESSION })
    expect(result).toEqual({ aborted: true })
    expect(mocks.abort).toHaveBeenCalledWith(SESSION)
  })

  it('nothing running (idle worker or no slot, real shape wasRunning:false) → truthful not_running, never a fake stop', async () => {
    mocks.tryAbort.mockResolvedValue({ routed: false })
    mocks.abort.mockResolvedValue({ wasRunning: false, stopped: true })
    const handler = mocks.handlers.get('ipc:prompt.abort')!
    const result = await handler({ sessionFile: SESSION })
    expect(result).toEqual({ aborted: false, reason: 'not_running' })
  })

  it('stop registered but not stopped → not_stopped', async () => {
    mocks.tryAbort.mockResolvedValue({ routed: false })
    mocks.abort.mockResolvedValue({ wasRunning: true, stopped: false })
    const handler = mocks.handlers.get('ipc:prompt.abort')!
    const result = await handler({ sessionFile: SESSION })
    expect(result).toEqual({ aborted: false, ignored: true, reason: 'not_stopped' })
  })

  it('worker abort throws → aborted:false reason abort_failed (honest failure, not mislabeled no_worker)', async () => {
    mocks.tryAbort.mockResolvedValue({ routed: false })
    mocks.abort.mockRejectedValue(new Error('no live worker'))
    const handler = mocks.handlers.get('ipc:prompt.abort')!
    const result = (await handler({ sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toMatchObject({ aborted: false, ignored: true, reason: 'abort_failed' })
  })

  it('missing sessionFile → legacy session_required (router not consulted)', async () => {
    const handler = mocks.handlers.get('ipc:prompt.abort')!
    const result = await handler({})
    expect(result).toEqual({ aborted: false, ignored: true, reason: 'session_required' })
    expect(mocks.tryAbort).not.toHaveBeenCalled()
  })
})

describe('desktop IPC dequeue guard (Q2)', () => {
  it('TUI-owned → rejects not_supported, worker queue untouched', async () => {
    mocks.isTuiOwned.mockResolvedValue(true)
    const handler = mocks.handlers.get('ipc:prompt.dequeueClearQueue')!
    await expect(handler({ sessionFile: SESSION, currentText: 'draft' })).rejects.toMatchObject({ code: 'not_supported' })
    expect(mocks.clearPromptQueue).not.toHaveBeenCalled()
  })

  it('barrier: ownership claimed after the outer probe → fenced refusal, queue untouched', async () => {
    // Outer probe: not owned. The fence's inner re-probe: owned. The legacy op
    // (which clears the queue) must never run.
    mocks.isTuiOwned.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    mocks.runMutationFenced.mockImplementation(async (sessionFile: string, op: () => Promise<unknown>) => {
      await mocks.isTuiOwned(sessionFile) // outer probe: not owned
      if (await mocks.isTuiOwned(sessionFile)) { // inner re-probe inside the fence: owned
        throw Object.assign(new Error('not_supported: session is owned by the Li TUI'), { code: 'not_supported' })
      }
      return op()
    })
    const handler = mocks.handlers.get('ipc:prompt.dequeueClearQueue')!
    await expect(handler({ sessionFile: SESSION, currentText: 'draft' })).rejects.toMatchObject({ code: 'not_supported' })
    expect(mocks.clearPromptQueue).not.toHaveBeenCalled()
  })

  it('fenced BridgeClientError without prefix → handler prefixes code into the message', async () => {
    // Real BridgeClientError carries the code as a property and a bare message; Electron
    // drops the property, so the handler must prefix `code:` for the renderer banner.
    mocks.isTuiOwned.mockResolvedValue(false)
    mocks.runMutationFenced.mockImplementation(async () => {
      throw Object.assign(new Error('queue belongs to the TUI'), { code: 'not_supported' })
    })
    const handler = mocks.handlers.get('ipc:prompt.dequeueClearQueue')!
    await expect(handler({ sessionFile: SESSION, currentText: 'draft' })).rejects.toMatchObject({
      code: 'not_supported',
      message: 'not_supported: queue belongs to the TUI',
    })
    expect(mocks.clearPromptQueue).not.toHaveBeenCalled()
  })

  it('not TUI-owned → legacy dequeue', async () => {
    mocks.isTuiOwned.mockResolvedValue(false)
    const handler = mocks.handlers.get('ipc:prompt.dequeueClearQueue')!
    const result = (await handler({ sessionFile: SESSION, currentText: 'draft' })) as Record<string, unknown>
    expect(result).toMatchObject({ restoredCount: 1, combinedText: 'q1\ndraft' })
    expect(mocks.clearPromptQueue).toHaveBeenCalledWith(SESSION)
  })
})
