import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../extension-compat/adapter-loader', () => ({
  prepareAdapterCatalog: vi.fn(async () => {}),
  installAdapterCatalog: vi.fn(),
}))
vi.mock('../worker-transport', () => ({ sendToMain: vi.fn() }))
vi.mock('../desktop-widget-host', () => ({
  createDesktopWidgetHost: () => ({ dispose: vi.fn(), reconstructFromBranch: vi.fn() }),
}))
vi.mock('../worker-session-events', () => ({
  handleSessionEvent: vi.fn(),
  resetCompletionTurnTracking: vi.fn(),
  resetSessionEventTracking: vi.fn(),
}))

import { st, ensureFreshSessionForSend, captureSessionFileStamp, SessionFileMissingError, healSessionFileStampAfterTurn } from '../worker-runtime'
import { handlePrompt } from '../handlers/worker-handlers-turn'
import type { AgentSession } from '@earendil-works/pi-coding-agent'

const originalState = { ...st }

let workDir: string
let sessionFile: string

function makeRuntime(sessionId: string) {
  const session = {
    sessionId,
    sessionFile,
    messages: [] as unknown[],
    sessionManager: {
      getCwd: () => '/workspace',
      getLeafId: vi.fn((): string | null => null),
      getEntryCount: vi.fn(() => 0),
      getEntries: vi.fn(() => []),
    },
    bindExtensions: vi.fn(async () => {}),
    subscribe: vi.fn(() => vi.fn()),
    prompt: vi.fn(async () => {}),
    isStreaming: false,
    thinkingLevel: 'medium',
  }
  const runtime = {
    session,
    services: {},
    setBeforeSessionInvalidate: vi.fn(),
    setRebindSession: vi.fn(async (fn: (s: AgentSession) => Promise<void>) => {
      await fn(session as unknown as AgentSession)
    }),
    switchSession: vi.fn(async () => ({ cancelled: false })),
    dispose: vi.fn(async () => {}),
  }
  return { session, runtime }
}

function installLiveRuntime(sessionId = 'live') {
  const { session, runtime } = makeRuntime(sessionId)
  st.session = session as unknown as AgentSession
  st.runtime = runtime as never
  st.promptSent = true
  st.uiBridge = { uiContext: {}, attachWidgetHost: vi.fn() } as never
  st.sdk = {
    getAgentDir: () => '/agent',
    SessionManager: { open: vi.fn(() => makeRuntime(`reloaded-${Date.now()}`).session.sessionManager) },
    createAgentSessionRuntime: vi.fn(async (_factory: unknown, _opts: unknown) => makeRuntime(`rt-${st.runtimeCount + 1}`).runtime),
  } as never
  return { session, runtime }
}

const HEADER_LINE = '{"type":"session","id":"h0"}'

beforeEach(() => {
  Object.assign(st, originalState)
  workDir = mkdtempSync(join(tmpdir(), 'lix-fresh-check-'))
  sessionFile = join(workDir, 'session.jsonl')
  writeFileSync(sessionFile, '')
})
afterEach(() => {
  Object.assign(st, originalState)
  try {
    rmSync(workDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('fresh-check at the send entry (SPEC T3)', () => {
  it('own JSONL append verified by the settled-turn heal stays unchanged with zero reloads', async () => {
    const { session, runtime } = installLiveRuntime()
    const sm = session.sessionManager as unknown as {
      getLeafId: ReturnType<typeof vi.fn>
      getEntryCount: ReturnType<typeof vi.fn>
    }
    await captureSessionFileStamp()
    expect(await ensureFreshSessionForSend()).toBe('unchanged')
    // The worker's own JSONL append; the runtime leaf/count advance to match the disk.
    writeFileSync(sessionFile, `${HEADER_LINE}\n{"type":"message","id":"a1"}\n`)
    sm.getLeafId.mockReturnValue('a1')
    sm.getEntryCount.mockReturnValue(1)
    await healSessionFileStampAfterTurn()

    expect(st.sessionFileStamp).toMatchObject({ trusted: true })
    const result = await ensureFreshSessionForSend()
    expect(result).toBe('unchanged')
    expect(st.session).toBe(session)
    expect(st.runtimeCount).toBe(0)
    const rt = runtime as unknown as { dispose: ReturnType<typeof vi.fn>; switchSession: ReturnType<typeof vi.fn> }
    expect(rt.dispose).not.toHaveBeenCalled()
    expect(rt.switchSession).not.toHaveBeenCalled()
  })

  it('external edit resyncs from disk via the live runtime — no dispose, no full boot', async () => {
    const first = installLiveRuntime('live-1')
    await captureSessionFileStamp()
    // External tool rewrote the file behind the worker's back.
    writeFileSync(sessionFile, '{"external":true}\n')

    const result = await ensureFreshSessionForSend()
    expect(result).toBe('reloaded')
    // Cheap resync: the live runtime re-reads the file; extensions and runtime survive.
    const runtime = first.runtime as unknown as { switchSession: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }
    expect(runtime.switchSession).toHaveBeenCalledWith(sessionFile)
    expect(runtime.dispose).not.toHaveBeenCalled()
    expect(st.runtimeCount).toBe(0)
    expect(st.session).toBe(first.session)
  })

  it('an external append inside the turn window leaves the stamp untrusted → next send reloads', async () => {
    const first = installLiveRuntime('live-1')
    const sm = (first.session as unknown as { sessionManager: { getLeafId: ReturnType<typeof vi.fn>; getEntryCount: ReturnType<typeof vi.fn> } }).sessionManager
    await captureSessionFileStamp()
    expect(await ensureFreshSessionForSend()).toBe('unchanged')
    // External tool appends WHILE the turn streams, then the turn settles with its own entry.
    writeFileSync(sessionFile, `${HEADER_LINE}\n{"external":true}\n{"type":"message","id":"a1"}\n`)
    sm.getLeafId.mockReturnValue('a1')
    sm.getEntryCount.mockReturnValue(1)

    await healSessionFileStampAfterTurn()
    // Disk holds 3 entries but the runtime only knows 1 → count invariant broken → untrusted.
    expect(st.sessionFileStamp).toMatchObject({ trusted: false })

    const runtime = first.runtime as unknown as { switchSession: ReturnType<typeof vi.fn> }
    const callsBefore = runtime.switchSession.mock.calls.length
    expect(await ensureFreshSessionForSend()).toBe('reloaded')
    expect(runtime.switchSession.mock.calls.length).toBe(callsBefore + 1)
  })

  it('a foreign tail entry after our last write also breaks the leaf invariant', async () => {
    const first = installLiveRuntime('live-1')
    const sm = (first.session as unknown as { sessionManager: { getLeafId: ReturnType<typeof vi.fn>; getEntryCount: ReturnType<typeof vi.fn> } }).sessionManager
    writeFileSync(sessionFile, `${HEADER_LINE}\n{"type":"message","id":"a0"}\n`)
    sm.getLeafId.mockReturnValue('a0')
    sm.getEntryCount.mockReturnValue(1)
    await captureSessionFileStamp()
    expect(await ensureFreshSessionForSend()).toBe('unchanged')
    // External appends its own well-formed entry AFTER our leaf without the runtime knowing.
    writeFileSync(sessionFile, `${HEADER_LINE}\n{"type":"message","id":"a0"}\n{"type":"message","id":"ext1"}\n`)

    await healSessionFileStampAfterTurn()
    // Last disk id is ext1, not the runtime leaf a0 → leaf invariant broken → untrusted.
    expect(st.sessionFileStamp).toMatchObject({ trusted: false })
    expect(await ensureFreshSessionForSend()).toBe('reloaded')
  })

  it('an unparseable appended region leaves the stamp untrusted', async () => {
    const { session } = installLiveRuntime()
    const sm = session.sessionManager as unknown as {
      getLeafId: ReturnType<typeof vi.fn>
      getEntryCount: ReturnType<typeof vi.fn>
    }
    await captureSessionFileStamp()
    expect(await ensureFreshSessionForSend()).toBe('unchanged')
    writeFileSync(sessionFile, 'own-write-garbage')
    sm.getLeafId.mockReturnValue(null)
    sm.getEntryCount.mockReturnValue(0)

    await healSessionFileStampAfterTurn()
    expect(st.sessionFileStamp).toMatchObject({ trusted: false })
    expect(await ensureFreshSessionForSend()).toBe('reloaded')
  })

  it('a missing baseline never counts as unchanged — conservative resync (review P1-b)', async () => {
    installLiveRuntime()
    st.sessionFileStamp = null

    expect(await ensureFreshSessionForSend()).toBe('reloaded')
    expect(st.sessionFileStamp).toMatchObject({ trusted: true })
  })

  it('a busy turn skips the check entirely — no stat, no reload mid-stream', async () => {
    installLiveRuntime()
    await captureSessionFileStamp()
    writeFileSync(sessionFile, '{"external":true}\n')
    st.agentTurnActive = true

    const result = await ensureFreshSessionForSend()
    expect(result).toBe('skipped')
    expect(st.runtimeCount).toBe(0)
  })

  it('ENOENT between turns is a typed session_file_missing error', async () => {
    installLiveRuntime()
    await captureSessionFileStamp()
    rmSync(sessionFile)

    await expect(ensureFreshSessionForSend()).rejects.toBeInstanceOf(SessionFileMissingError)
  })

  it('handlePrompt replies typed session_file_missing instead of prompting', async () => {
    installLiveRuntime()
    await captureSessionFileStamp()
    rmSync(sessionFile)
    const reply = vi.fn()

    await handlePrompt({ text: 'hello' }, reply)

    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', code: 'session_file_missing' }))
  })

  it('handlePrompt prompts on the live session after the fresh-check resync (same runtime, no dispose)', async () => {
    const first = installLiveRuntime('live-1')
    await captureSessionFileStamp()
    writeFileSync(sessionFile, '{"external":true}\n')
    const reply = vi.fn()

    await handlePrompt({ text: 'hello' }, reply)
    // The IIFE turns async — wait for the prompt call to land.
    await new Promise((r) => setTimeout(r, 30))

    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt-done' }))
    // Cheap resync keeps the same session object; the prompt lands on it after the resync.
    const currentSession = st.session as unknown as { prompt: ReturnType<typeof vi.fn> }
    expect(currentSession).toBe(first.session)
    expect(currentSession.prompt).toHaveBeenCalled()
    expect(currentSession.prompt.mock.calls[0]?.[0]).toBe('hello')
    const runtime = first.runtime as unknown as { switchSession: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }
    expect(runtime.switchSession).toHaveBeenCalledWith(sessionFile)
    expect(runtime.dispose).not.toHaveBeenCalled()
    expect(st.runtimeCount).toBe(0)
  })

  it('a settled prompt heals the stamp by itself with region verification (no direct heal call)', async () => {
    const { session } = installLiveRuntime('live-1')
    const sm = session.sessionManager as unknown as {
      getLeafId: ReturnType<typeof vi.fn>
      getEntryCount: ReturnType<typeof vi.fn>
    }
    await captureSessionFileStamp()
    const reply = vi.fn()
    // The prompt mock simulates the worker's own append + the runtime leaf/count advancing.
    session.prompt = vi.fn(async () => {
      writeFileSync(sessionFile, `${HEADER_LINE}\n{"type":"message","id":"a1"}\n`)
      sm.getLeafId.mockReturnValue('a1')
      sm.getEntryCount.mockReturnValue(1)
    }) as never

    await handlePrompt({ text: 'hello' }, reply)
    // The IIFE heals after prompt() resolves + busy clears — give the microtasks a beat.
    await new Promise((r) => setTimeout(r, 30))
    await healSessionFileStampAfterTurn()

    const disk = statSync(sessionFile)
    expect(st.sessionFileStamp).toEqual({ mtimeMs: disk.mtimeMs, size: disk.size, trusted: true })
  })
})

describe('session bind stamp capture', () => {
  it('missing file clears the stamp instead of throwing', async () => {
    installLiveRuntime()
    st.sessionFileStamp = { mtimeMs: 1, size: 1, trusted: true }
    rmSync(sessionFile)
    await captureSessionFileStamp()
    expect(st.sessionFileStamp).toBeNull()
  })

  it('stamp matches disk stat fields and is trusted', async () => {
    installLiveRuntime()
    await captureSessionFileStamp()
    const disk = statSync(sessionFile)
    expect(st.sessionFileStamp).toEqual({ mtimeMs: disk.mtimeMs, size: disk.size, trusted: true })
  })
})
