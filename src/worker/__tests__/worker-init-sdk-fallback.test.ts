import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The builtin import path must be observable — the SDK fallback re-imports this module.
const builtinSdk = vi.hoisted(() => {
  const buildSession = (sessionFile: string) => ({
    sessionId: 'cold',
    sessionFile,
    sessionManager: {
      getCwd: () => '/workspace',
      getLeafId: vi.fn(() => null),
    },
    settingsManager: { getGlobalSettings: () => ({}) },
    getOwnerStatus: vi.fn(() => ({ ownerEpoch: 7 })),
    bindExtensions: vi.fn(async () => {}),
    subscribe: vi.fn(() => vi.fn()),
    isStreaming: false,
    thinkingLevel: 'medium',
  })
  let lastSession: ReturnType<typeof buildSession> | null = null
  const mock = {
    getAgentDir: () => '/agent',
    SessionManager: {
      open: vi.fn(() => lastSession?.sessionManager),
      create: vi.fn(),
    },
    createEventBus: () => ({}),
    createAgentSessionServices: vi.fn(async () => ({})),
    createAgentSessionFromServices: vi.fn(async ({ sessionManager }: { sessionManager: unknown }) => {
      const session = {
        ...lastSession!,
        sessionManager,
      } as unknown as Record<string, unknown>
      return { session, services: {}, diagnostics: [] }
    }),
    createAgentSessionRuntime: vi.fn(async (factory: unknown, opts: { sessionManager: unknown }) => {
      const created = {
        session: { ...lastSession!, sessionManager: opts.sessionManager } as unknown as Record<string, unknown>,
        services: {},
      }
      return {
        session: created.session,
        services: created.services,
        setBeforeSessionInvalidate: vi.fn(),
        setRebindSession: vi.fn(),
      }
    }),
  }
  return { __mock: mock, __buildSession: buildSession, __setLastSession: (s: ReturnType<typeof buildSession>) => { lastSession = s }, __getLastSession: () => lastSession }
})
vi.mock('@earendil-works/pi-coding-agent', () => ({ default: builtinSdk.__mock, ...builtinSdk.__mock }))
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
vi.mock('../desktop-ui-bridge', () => ({
  createDesktopUIBridge: () => ({ uiContext: {}, attachWidgetHost: vi.fn() }),
}))
vi.mock('../worker-owner-protocol', () => ({
  claimOwnerHandoffFromEnv: vi.fn(async () => {}),
  enableOwnerStrictMode: vi.fn(async () => 1),
  classifyOwnerError: vi.fn(() => ({ code: null })),
  resolveOwnerProtocol: vi.fn(async () => ({ module: null, version: null })),
}))

import { st } from '../worker-runtime'
import { handleInit } from '../handlers/worker-handlers-turn'

const originalState = { ...st }

let workDir: string
let sessionFile: string

beforeEach(() => {
  Object.assign(st, originalState)
  workDir = mkdtempSync(join(tmpdir(), 'lix-sdk-fallback-'))
  sessionFile = join(workDir, 'session.jsonl')
  writeFileSync(sessionFile, '')
  builtinSdk.__setLastSession(builtinSdk.__buildSession(sessionFile))
})
afterEach(() => {
  Object.assign(st, originalState)
  try {
    rmSync(workDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('handleInit SDK fallback keeps the single-init bind (SPEC T3)', () => {
  it('falls back to the builtin SDK after a bad sdkPath and still binds the session file in runtime #1', async () => {
    // A sdkPath import that genuinely fails (missing file).
    st.activeSdkPath = join(workDir, 'missing-sdk', 'index.mjs')
    st.sharedEventBus = null
    const reply = vi.fn()

    await handleInit({ cwd: '/workspace', sdkPath: st.activeSdkPath, sessionFile, poolKey: sessionFile }, reply)

    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'init-done', sessionId: 'cold', sdkFallback: true }),
    )
    // Single-init: the file was opened in the FIRST runtime — no blank session, no re-open.
    expect(builtinSdk.__mock.SessionManager.open).toHaveBeenCalledWith(sessionFile)
    expect(builtinSdk.__mock.createAgentSessionRuntime).toHaveBeenCalledTimes(1)
    expect(st.promptSent).toBe(true)
    expect(st.runtimeCount).toBe(1)
    const done = reply.mock.calls[0]?.[0] as Record<string, unknown>
    expect(done.ownerEpoch).toBe(7)
    expect(done.leafId).toBeNull()
  })
})
