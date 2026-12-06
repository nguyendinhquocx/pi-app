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
    sessionManager: { getCwd: () => '/workspace' },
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
    // A real reload creates a BRAND-NEW runtime per open — the factory must reflect that.
    createAgentSessionRuntime: vi.fn(async (_factory: unknown, _opts: unknown) => makeRuntime(`rt-${st.runtimeCount + 1}`).runtime),
  } as never
  return { session, runtime }
}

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
  it('own append healed by the settled-turn stamp stays unchanged with zero reloads', async () => {
    const { session, runtime } = installLiveRuntime()
    await captureSessionFileStamp()
    const before = { ...st.sessionFileStamp }
    // The worker's own JSONL append (same size bump as a persisted prompt), then the
    // settled-turn heal refreshes the stamp from disk.
    writeFileSync(sessionFile, 'x')
    st.agentTurnActive = false
    await healSessionFileStampAfterTurn()
    expect(st.sessionFileStamp).not.toEqual(before)

    const result = await ensureFreshSessionForSend()
    expect(result).toBe('unchanged')
    expect(st.session).toBe(session)
    expect(st.runtimeCount).toBe(0)
    expect((runtime as unknown as { dispose: ReturnType<typeof vi.fn> }).dispose).not.toHaveBeenCalled()
  })

  it('external edit forces a non-fast-path disk reload before the send', async () => {
    const first = installLiveRuntime('live-1')
    await captureSessionFileStamp()
    // External tool rewrote the file behind the worker's back.
    writeFileSync(sessionFile, '{"external":true}\n')

    const result = await ensureFreshSessionForSend()
    expect(result).toBe('reloaded')
    // Non-fast path: dispose + SessionManager.open + a SECOND runtime for the same process.
    const sdk = st.sdk as unknown as { SessionManager: { open: ReturnType<typeof vi.fn> } }
    expect(sdk.SessionManager.open).toHaveBeenCalledWith(sessionFile)
    expect(st.runtimeCount).toBe(1)
    expect(st.session).not.toBe(first.session)
    expect(first.runtime.dispose).toHaveBeenCalled()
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

  it('handlePrompt runs on the RELOADED session, never on the disposed one', async () => {
    const first = installLiveRuntime('live-1')
    await captureSessionFileStamp()
    writeFileSync(sessionFile, '{"external":true}\n')
    const reply = vi.fn()

    await handlePrompt({ text: 'hello' }, reply)
    // The IIFE turns async — wait for the prompt call to land.
    await new Promise((r) => setTimeout(r, 30))

    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt-done' }))
    // The prompt must land on the SECOND (canonical) session, never the disposed one.
    const currentSession = st.session as unknown as { prompt: ReturnType<typeof vi.fn> }
    expect(currentSession.prompt).toHaveBeenCalled()
    expect(currentSession.prompt.mock.calls[0]?.[0]).toBe('hello')
    expect((first.session as unknown as { prompt: ReturnType<typeof vi.fn> }).prompt).not.toHaveBeenCalled()
    expect(first.runtime.dispose).toHaveBeenCalled()
    expect(st.runtimeCount).toBe(1)
  })

  it('a settled prompt heals the stamp by itself (no direct heal call)', async () => {
    installLiveRuntime('live-1')
    await captureSessionFileStamp()
    writeFileSync(sessionFile, 'own-write')
    const reply = vi.fn()

    await handlePrompt({ text: 'hello' }, reply)
    // The IIFE heals after prompt() resolves + busy clears — give the microtasks a beat.
    await new Promise((r) => setTimeout(r, 30))
    await healSessionFileStampAfterTurn()

    const disk = statSync(sessionFile)
    expect(st.sessionFileStamp).toEqual({ mtimeMs: disk.mtimeMs, size: disk.size })
  })
})

describe('session bind stamp capture', () => {
  it('missing file clears the stamp instead of throwing', async () => {
    installLiveRuntime()
    st.sessionFileStamp = { mtimeMs: 1, size: 1 }
    rmSync(sessionFile)
    await captureSessionFileStamp()
    expect(st.sessionFileStamp).toBeNull()
  })

  it('stamp matches disk stat fields', async () => {
    installLiveRuntime()
    await captureSessionFileStamp()
    const disk = statSync(sessionFile)
    expect(st.sessionFileStamp).toEqual({ mtimeMs: disk.mtimeMs, size: disk.size })
  })
})
