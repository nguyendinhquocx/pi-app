// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UiResponse } from '@shared/remote'
import type { HostConnection } from '../transport/host-connection'
import { ExtensionDialogs } from './ExtensionDialogs'
import { LAYOUT_KEY, Workbench } from './Workbench'
import { emptyTimeline } from './timeline-store'
import { useWorkbench } from './workbench-store'

vi.mock('@xterm/xterm', () => ({ Terminal: class { cols = 80; rows = 24; loadAddon() {}; open() {}; write() {}; onData() { return { dispose() {} } }; onResize() { return { dispose() {} } }; dispose() {} } }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))

const SESSION_KEY = 'project/shared.jsonl'
const askRequest = {
  id: 'ask_guest',
  sessionKey: SESSION_KEY,
  method: 'custom' as const,
  kind: 'ask_user_question' as const,
  schemaVersion: 1 as const,
  source: 'tui-owner' as const,
  questions: [{ question: 'Which release?', multiSelect: false, options: [{ label: 'Stable' }, { label: 'Preview' }] }],
}

const baseConn = {
  hostId: 'guest_host',
  state: 'online',
  online: true,
  errorDetail: null,
  hello: { hostId: 'guest_host', hostName: 'Guest host', role: 'viewer', ownerProtocol: 1 },
  bindEvents() {},
  hasSessionOpenListener: () => false,
  openSessionTracked: async () => ({ current: true, result: { sessionKey: SESSION_KEY, title: 'Shared session', epoch: 'e1', seq: 1, kind: 'snapshot', turns: [], state: { running: false }, pendingUi: [askRequest] } }),
  closeSession: async () => ({}),
  start() {},
  stop() {},
  dispose() {},
  subscribeEvents() { return () => {} },
  subscribeState() { return () => {} },
  request: async (method: string) => {
    if (method === 'session.stats') return { context: null, usage: null }
    if (method === 'session.writerOwners') return { kind: null, owners: [] }
    if (method === 'session.branches') return { branches: [] }
    if (method === 'model.list') return { models: [], availableThinking: [] }
    return {}
  },
} as unknown as HostConnection

function seedGuestStore(): void {
  useWorkbench.setState({
    activeHostId: null,
    notice: null,
    questionnaireUi: {},
    slices: {},
  })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  seedGuestStore()
})
afterEach(() => cleanup())

describe('guest Workbench lock', () => {
  it('uses a single full-width center at 320, 375 and 1280px even when saved rails were open', async () => {
    for (const width of [320, 375, 1280]) {
      cleanup()
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      localStorage.setItem(LAYOUT_KEY, JSON.stringify({ railOpen: true, railWidth: 400, inspectorOpen: true, inspectorWidth: 380 }))
      seedGuestStore()
      const methods: string[] = []
      let openCalls = 0
      let openSettled = false
      const conn = {
        ...baseConn,
        openSessionTracked: async () => {
          openCalls += 1
          const result = await (baseConn.openSessionTracked as unknown as () => Promise<unknown>)()
          openSettled = true
          return result
        },
        request: async (method: string) => { methods.push(method); return (baseConn.request as unknown as (m: string) => Promise<unknown>)(method) },
      } as unknown as HostConnection
      render(<Workbench connections={[{ hostId: 'guest_host', conn }]} guest={{ sessionKey: SESSION_KEY, sessionLabel: 'Shared session', mode: 'viewer' }} />)
      await waitFor(() => expect(screen.getByText('Shared session')).toBeTruthy())
      await waitFor(() => expect(openSettled).toBe(true))
      expect(openCalls).toBe(1)
      expect(document.querySelector('#session-rail')).toBeNull()
      expect(document.querySelector('.inspector')).toBeNull()
      expect(document.querySelector('.rail-sep, .inspector-sep')).toBeNull()
      expect(screen.queryByRole('button', { name: /danh sách phiên/i })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Tạo phiên mới' })).toBeNull()
      expect(screen.queryByRole('button', { name: /Inspector/i })).toBeNull()
      expect(screen.queryByLabelText('Tin nhắn')).toBeNull()
      expect(document.querySelector('.workbench-main')?.getAttribute('style')).toContain('grid-template-columns: minmax(0, 1fr)')
      expect(methods).not.toContain('project.list')
      expect(methods).not.toContain('session.watchList')
      expect(methods).not.toContain('command.list')
      expect(methods).not.toContain('file.list')
      expect(methods).not.toContain('host.status')
    }
  })

  it('renders VIEW questionnaires without controls, but EDIT can answer through the supplied RPC action', async () => {
    const dialogHost = 'guest-dialog-host'
    useWorkbench.getState().ensureSlice(dialogHost)
    useWorkbench.getState().setTimeline(dialogHost, SESSION_KEY, { ...emptyTimeline(), sessionKey: SESSION_KEY, pendingUi: [askRequest] })
    const readOnlyRespond = vi.fn(async () => ({ accepted: true }))
    const view = render(<ExtensionDialogs
      requests={[askRequest]}
      sessionKey={SESSION_KEY}
      hostId={dialogHost}
      readOnly
      actions={{ onRespond: readOnlyRespond, onCancel: vi.fn(), onActivity: vi.fn(), onResolved: vi.fn() }}
    />)
    expect(screen.getByText('Which release?')).toBeTruthy()
    expect(view.container.querySelectorAll('button, input, textarea, select')).toHaveLength(0)
    view.unmount()

    const onRespond = vi.fn(async (_id: string, _response: Omit<UiResponse, 'id'>) => ({ accepted: true }))
    render(<ExtensionDialogs
      requests={[askRequest]}
      sessionKey={SESSION_KEY}
      hostId={dialogHost}
      actions={{ onRespond, onCancel: vi.fn(), onActivity: vi.fn().mockResolvedValue(true), onResolved: vi.fn() }}
    />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('radio', { name: /Stable/ }))
    await user.click(screen.getByRole('button', { name: 'Gửi câu trả lời' }))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond.mock.calls[0][0]).toBe('ask_guest')
    expect(onRespond.mock.calls[0][1]).toMatchObject({ sessionKey: SESSION_KEY, result: { cancelled: false } })
  })
})
