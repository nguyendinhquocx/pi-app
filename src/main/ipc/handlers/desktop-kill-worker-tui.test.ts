import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (request: Record<string, unknown>) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  abort: vi.fn(),
  isTuiOwned: vi.fn(),
  enabled: true,
}))

vi.mock('electron', () => ({
  app: { getAppMetrics: () => [], getPath: () => '/tmp' },
  powerSaveBlocker: { start: () => 1, stop: () => {} },
  dialog: {},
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
    abort: mocks.abort,
    listSessionRuntime: () => [],
  },
}))
vi.mock('../../config-store', () => ({
  configStore: { get: () => undefined, addRecentProject: () => {} },
}))
vi.mock('../../git-worktrees', () => ({
  listGitWorktrees: vi.fn(async () => ({ trees: [] })),
}))
vi.mock('../../completion-notification', () => ({
  listCompletionInbox: () => [],
  markCompletionInboxRead: () => {},
  markCompletionInboxUnread: () => {},
}))
vi.mock('../../app-memory', () => ({
  summarizeAppMemory: () => ({}),
}))
vi.mock('../../browser/browser-host', () => ({
  peekBrowserHost: () => null,
}))
vi.mock('../../remote/desktop-turn-router', () => ({
  getDesktopTurnRouter: () => ({
    enabled: () => mocks.enabled,
    isTuiOwned: mocks.isTuiOwned,
  }),
}))

import { registerDesktopChromeHandlers } from './desktop-chrome'

const SESSION = 'C:/sessions/s1.jsonl'

beforeEach(() => {
  mocks.handlers.clear()
  mocks.abort.mockReset()
  mocks.isTuiOwned.mockReset()
  mocks.enabled = true
  registerDesktopChromeHandlers()
})

describe('ipc:desktop.killWorker with TUI ownership', () => {
  it('TUI-owned → clear no-worker error, worker abort untouched', async () => {
    mocks.isTuiOwned.mockResolvedValue(true)
    const handler = mocks.handlers.get('ipc:desktop.killWorker')!
    const result = (await handler({ sessionFile: SESSION })) as Record<string, unknown>
    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/owned by the Li TUI; no worker to kill/)
    expect(mocks.abort).not.toHaveBeenCalled()
  })

  it('not TUI-owned → legacy abort', async () => {
    mocks.isTuiOwned.mockResolvedValue(false)
    const handler = mocks.handlers.get('ipc:desktop.killWorker')!
    const result = (await handler({ sessionFile: SESSION })) as Record<string, unknown>
    expect(result).toEqual({ ok: true })
    expect(mocks.abort).toHaveBeenCalledWith(SESSION)
  })

  it('flag off → legacy abort, ownership never probed', async () => {
    mocks.enabled = false
    const handler = mocks.handlers.get('ipc:desktop.killWorker')!
    await handler({ sessionFile: SESSION })
    expect(mocks.isTuiOwned).not.toHaveBeenCalled()
    expect(mocks.abort).toHaveBeenCalledWith(SESSION)
  })
})
