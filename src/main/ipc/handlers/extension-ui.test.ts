import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (request: Record<string, unknown>) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  respondExtensionUI: vi.fn(),
  cancelExtensionUI: vi.fn(),
  routeDesktopUiResponse: vi.fn(),
  routeDesktopUiCancel: vi.fn(),
  routeDesktopUiActivity: vi.fn(),
}))

vi.mock('../registry', () => ({
  registerHandler: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler),
}))

vi.mock('../../worker-manager', () => ({
  workerManager: {
    cwd: '/work/pi-app',
    respondExtensionUI: mocks.respondExtensionUI,
    cancelExtensionUI: mocks.cancelExtensionUI,
  },
}))

vi.mock('../../config-store', () => ({ configStore: { get: vi.fn(() => undefined), setExtensionConfig: vi.fn(), getExtensionConfig: vi.fn() } }))

vi.mock('../../remote-gateway-service', () => ({
  routeDesktopUiResponse: mocks.routeDesktopUiResponse,
  routeDesktopUiCancel: mocks.routeDesktopUiCancel,
  routeDesktopUiActivity: mocks.routeDesktopUiActivity,
}))

import { registerExtensionUiHandlers } from './extension-ui'

beforeEach(() => {
  mocks.handlers.clear()
  for (const fn of [mocks.respondExtensionUI, mocks.cancelExtensionUI, mocks.routeDesktopUiResponse, mocks.routeDesktopUiCancel, mocks.routeDesktopUiActivity]) {
    fn.mockReset()
  }
  mocks.routeDesktopUiResponse.mockResolvedValue({ handled: false, accepted: false })
  mocks.routeDesktopUiCancel.mockResolvedValue({ handled: false, accepted: false })
  mocks.routeDesktopUiActivity.mockResolvedValue(false)
  registerExtensionUiHandlers()
})

describe('extension UI IPC worker compatibility', () => {
  it('forwards explicit Desktop cancellation reason through the main IPC handler', async () => {
    const handler = mocks.handlers.get('ipc:extension.cancelUI')!
    const result = await handler({ id: 'worker-ask', reason: 'user-abort' })
    expect(result).toEqual({ ok: true, accepted: true })
    expect(mocks.routeDesktopUiCancel).toHaveBeenCalledWith('worker-ask', undefined, 'user-abort')
    expect(mocks.cancelExtensionUI).toHaveBeenCalledWith('worker-ask', 'user-abort')
  })

  it('keeps a TUI-owned request terminal when its pending record is no longer in the gateway router', async () => {
    mocks.routeDesktopUiCancel.mockResolvedValue({ handled: true, accepted: false, status: 'already_answered' })
    const handler = mocks.handlers.get('ipc:extension.cancelUI')!
    const result = await handler({ id: 'stale-tui-ask', source: 'tui-owner', sessionKey: '/work/pi-app/session.jsonl', submissionId: 'submit-1' })
    expect(result).toEqual({ ok: true, accepted: false, status: 'already_answered' })
    expect(mocks.cancelExtensionUI).not.toHaveBeenCalled()
  })
})
