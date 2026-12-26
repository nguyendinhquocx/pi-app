// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { base64UrlEncode, encodeShareLink, encodeWebPairLink, type ShareOffer } from '@shared/remote'
import { generateKeyPair } from '@shared/remote/crypto'
import { encodeKeyPair, MemoryDeviceKeyStore } from '../transport/device-keys'
import { HostSim, testKeyPair } from '../test/host-sim'
import { HostManager } from './HostManager'
import * as endpoint from '../transport/endpoint'
import { activeTimeline, useWorkbench } from '../workbench/workbench-store'

const HOST_STATIC = testKeyPair('ee'.repeat(32))

function seedRecord(hostId: string, hostName: string, endpoints: string[]) {
  return {
    hostId,
    hostName,
    hostPub: base64UrlEncode(HOST_STATIC.pub),
    ...encodeKeyPair(generateKeyPair()),
    endpoints,
    createdAt: 1,
    lastConnectedAt: null,
    deviceId: null,
  }
}

const originalPermissions = Object.getOwnPropertyDescriptor(navigator, 'permissions')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (originalPermissions) Object.defineProperty(navigator, 'permissions', originalPermissions)
  else Reflect.deleteProperty(navigator, 'permissions')
})
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  useWorkbench.setState({ slices: {}, activeHostId: null, notice: null })
})

function guestOffer(mode: ShareOffer['mode'] = 'viewer'): ShareOffer {
  return {
    v: 1,
    hostId: 'host_guest',
    hostName: 'Shared Host',
    hostPub: base64UrlEncode(HOST_STATIC.pub),
    endpoints: ['wss://lii.quoc.app/ws'],
    shareId: 'share_guest_1',
    shareToken: 'share-token-abcdefghijklmnop',
    sessionKey: 'project/shared-session.jsonl',
    mode,
    needPass: mode === 'operator',
    exp: Date.now() + 60_000,
    sessionLabel: 'Shared session',
  }
}

function setShareFragment(offer: ShareOffer): void {
  const hash = new URL(encodeShareLink(offer)).hash
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`)
}

function rejectingGuestSocket(code: string) {
  const sockets: Array<{ onopen: (() => void) | null }> = []
  const socketFactory = vi.fn((_url: string) => {
    const socket = {
      readyState: 1,
      onopen: null as (() => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
      onclose: null as ((event: CloseEvent) => void) | null,
      onerror: null as (() => void) | null,
      send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        if (typeof data === 'string' && JSON.parse(data).t === 'hs1') {
          socket.onmessage?.({ data: JSON.stringify({ t: 'hs_err', code }) } as MessageEvent)
        }
      },
      close() {},
    }
    sockets.push(socket)
    return socket as unknown as WebSocket
  })
  return { socketFactory: socketFactory as unknown as (url: string) => WebSocket, open: () => sockets[0]?.onopen?.() }
}

function guestHandlers(projectList: () => unknown, watchList: () => unknown) {
  return {
    'host.hello': () => ({ hostId: 'host_guest', hostName: 'Shared Host', version: '0.7.13', epoch: 'e_1', deviceId: 'guest_share_1', role: 'viewer', features: [], assets: [] }),
    'session.open': (params: unknown) => ({ sessionKey: (params as { sessionKey: string }).sessionKey, title: 'Shared session', epoch: 'e_1', seq: 1, kind: 'snapshot', turns: [], state: { running: false }, pendingUi: [] }),
    'session.stats': () => ({ context: null, usage: null }),
    'session.writerOwners': () => ({ kind: 'none', bridgeState: 'absent', epoch: 0 }),
    'session.branches': () => ({ branches: [] }),
    'model.list': () => ({ models: [], availableThinking: [] }),
    'project.list': projectList,
    'session.watchList': watchList,
  }
}

describe('HostManager → mounted Workbench integration (T3/T4 seam)', () => {
  it('valid #s fragment wins over saved paired hosts, strips the fragment and opens only the offered session', async () => {
    const offer = guestOffer()
    setShareFragment(offer)
    const paired = seedRecord('paired_host', 'Previously paired', ['wss://paired.tail1234.ts.net/ws'])
    const keyStore = new MemoryDeviceKeyStore([paired])
    const projectList = vi.fn(() => ({ projects: [] }))
    const watchList = vi.fn(() => ({ sessions: [] }))
    const sim = new HostSim({ hostStatic: HOST_STATIC, hostId: offer.hostId, hostName: offer.hostName, handlers: guestHandlers(projectList, watchList) })
    const socketFactory = vi.fn((_url: string) => sim.newSocket() as unknown as WebSocket)
    render(<HostManager keyStore={keyStore} socketFactory={socketFactory} />)

    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1))
    expect(socketFactory.mock.calls[0][0]).toBe('wss://lii.quoc.app/ws')
    expect(window.location.hash).toBe('')
    expect(sessionStorage.getItem('li-web-guest-share-offer')).toContain(offer.shareToken)
    sim.socket.open()

    await waitFor(() => expect(useWorkbench.getState().slices[offer.hostId]?.selectedSessionKey).toBe(offer.sessionKey))
    expect(screen.getByText('Shared session')).toBeTruthy()
    expect(screen.getByText('Chỉ xem')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Host: Previously paired/ })).toBeNull()
    expect(projectList).not.toHaveBeenCalled()
    expect(watchList).not.toHaveBeenCalled()
    expect(socketFactory).toHaveBeenCalledTimes(1)
  })

  it('shows the original-link recovery screen in the same tab when the scrubbed URL has no stored offer', async () => {
    setShareFragment(guestOffer())
    const keyStore = new MemoryDeviceKeyStore([seedRecord('paired_host', 'Previously paired', ['wss://paired.tail1234.ts.net/ws'])])
    const firstFactory = vi.fn((_url: string) => ({} as WebSocket))
    render(<HostManager keyStore={keyStore} socketFactory={firstFactory} />)
    await waitFor(() => expect(firstFactory).toHaveBeenCalledTimes(1))
    cleanup()

    // Same tab, scrubbed URL: the tab-scoped marker remains, only the stored offer is gone.
    sessionStorage.removeItem('li-web-guest-share-offer')
    window.history.replaceState(null, '', '/')
    const secondFactory = vi.fn((_url: string) => ({} as WebSocket))
    render(<HostManager keyStore={keyStore} socketFactory={secondFactory} />)
    expect(screen.getByRole('alert').textContent).toContain('mở lại link gốc')
    expect(secondFactory).not.toHaveBeenCalled()
  })

  it('fresh tab without guest context restores paired hosts instead of the guest recovery screen', async () => {
    const keyStore = new MemoryDeviceKeyStore([seedRecord('paired_host', 'Previously paired', ['wss://paired.tail1234.ts.net/ws'])])
    const sim = new HostSim({ hostStatic: HOST_STATIC, hostId: 'paired_host', hostName: 'Previously paired', handlers: guestHandlers(vi.fn(() => ({ projects: [] })), vi.fn(() => ({ sessions: [] }))) })
    const socketFactory = vi.fn((_url: string) => sim.newSocket() as unknown as WebSocket)
    render(<HostManager keyStore={keyStore} socketFactory={socketFactory} />)
    await waitFor(() => expect(socketFactory).toHaveBeenCalledWith('wss://paired.tail1234.ts.net/ws'))
    expect(screen.queryByText(/mở lại link gốc/i)).toBeNull()
  })

  it('asks for EDIT pass, stores the full offer without the pass, and asks again after reload', async () => {
    const offer = guestOffer('operator')
    setShareFragment(offer)
    const keyStore = new MemoryDeviceKeyStore([seedRecord('paired_host', 'Previously paired', ['wss://paired.tail1234.ts.net/ws'])])
    const sim = new HostSim({ hostStatic: HOST_STATIC, hostId: offer.hostId, hostName: offer.hostName, handlers: guestHandlers(vi.fn(() => ({ projects: [] })), vi.fn(() => ({ sessions: [] }))) })
    const socketFactory = vi.fn((_url: string) => sim.newSocket() as unknown as WebSocket)
    const first = render(<HostManager keyStore={keyStore} socketFactory={socketFactory} />)

    expect(screen.getByLabelText('Mật khẩu chia sẻ')).toBeTruthy()
    expect(socketFactory).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Mật khẩu chia sẻ'), { target: { value: 'guest-pass-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Vào chỉnh sửa' }))
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1))
    sim.socket.open()
    await waitFor(() => expect(screen.getByLabelText('Tin nhắn')).toBeTruthy())
    expect(screen.getByText('Chỉnh sửa')).toBeTruthy()
    const stored = sessionStorage.getItem('li-web-guest-share-offer') ?? ''
    expect(stored).toContain(offer.sessionKey)
    expect(stored).toContain(offer.shareToken)
    expect(stored).not.toContain('guest-pass-secret')
    expect(localStorage.getItem('li-web-guest-key:host_guest')).not.toBeNull()

    first.unmount()
    const reloadedFactory = vi.fn((_url: string) => sim.newSocket() as unknown as WebSocket)
    render(<HostManager keyStore={keyStore} socketFactory={reloadedFactory} />)
    expect(screen.getByLabelText('Mật khẩu chia sẻ')).toBeTruthy()
    expect(reloadedFactory).not.toHaveBeenCalled()
  })

  it.each([
    ['share_expired', 'Link đã hết hạn'],
    ['share_revoked', 'Link đã bị thu hồi'],
  ])('clears stored context and shows the distinct %s handshake state', async (code, title) => {
    setShareFragment(guestOffer())
    const failing = rejectingGuestSocket(code)
    render(<HostManager keyStore={new MemoryDeviceKeyStore()} socketFactory={failing.socketFactory} />)
    await waitFor(() => expect(failing.socketFactory).toHaveBeenCalledTimes(1))
    failing.open()
    await waitFor(() => expect(screen.getByRole('heading', { name: title })).toBeTruthy())
    expect(sessionStorage.getItem('li-web-guest-share-offer')).toBeNull()
  })

  it('keeps an EDIT offer after a wrong pass and lets the guest retry; rate limits are distinct', async () => {
    setShareFragment(guestOffer('operator'))
    const wrongPass = rejectingGuestSocket('share_invalid')
    render(<HostManager keyStore={new MemoryDeviceKeyStore()} socketFactory={wrongPass.socketFactory} />)
    fireEvent.change(screen.getByLabelText('Mật khẩu chia sẻ'), { target: { value: 'bad-pass' } })
    fireEvent.click(screen.getByRole('button', { name: 'Vào chỉnh sửa' }))
    await waitFor(() => expect(wrongPass.socketFactory).toHaveBeenCalledTimes(1))
    wrongPass.open()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Mật khẩu không đúng'))
    expect(sessionStorage.getItem('li-web-guest-share-offer')).toContain('share-token-abcdefghijklmnop')

    cleanup()
    setShareFragment(guestOffer('operator'))
    const rateLimited = rejectingGuestSocket('share_rate_limited')
    render(<HostManager keyStore={new MemoryDeviceKeyStore()} socketFactory={rateLimited.socketFactory} />)
    fireEvent.change(screen.getByLabelText('Mật khẩu chia sẻ'), { target: { value: 'guest-pass' } })
    fireEvent.click(screen.getByRole('button', { name: 'Vào chỉnh sửa' }))
    await waitFor(() => expect(rateLimited.socketFactory).toHaveBeenCalledTimes(1))
    rateLimited.open()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('giới hạn lượt thử mật khẩu'))
    expect(sessionStorage.getItem('li-web-guest-share-offer')).not.toBeNull()
  })

  it('clears the tab context when the offered session was deleted', async () => {
    const offer = guestOffer()
    setShareFragment(offer)
    const handlers = guestHandlers(vi.fn(() => ({ projects: [] })), vi.fn(() => ({ sessions: [] })))
    handlers['session.open'] = () => {
      const error = new Error('session was deleted') as Error & { rpcCode: string }
      error.rpcCode = 'not_found'
      throw error
    }
    const sim = new HostSim({ hostStatic: HOST_STATIC, hostId: offer.hostId, handlers })
    render(<HostManager keyStore={new MemoryDeviceKeyStore()} socketFactory={() => sim.newSocket() as unknown as WebSocket} />)
    await waitFor(() => expect(() => sim.socket).not.toThrow())
    sim.socket.open()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Phiên đã bị xoá' })).toBeTruthy())
    expect(sessionStorage.getItem('li-web-guest-share-offer')).toBeNull()
  })

  it('falls through public then private offer endpoints after a bounded retry budget', async () => {
    const offer = { ...guestOffer(), endpoints: ['wss://lii.quoc.app/ws', 'wss://host.tail1234.ts.net/ws'] }
    setShareFragment(offer)
    const query = vi.fn().mockResolvedValue({ state: 'granted' })
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query } })
    vi.spyOn(endpoint, 'pagePolicy').mockReturnValue({ secure: true })
    const sockets: Array<{ onclose: ((event: { code: number }) => void) | null; close(): void }> = []
    const socketFactory = vi.fn((_url: string) => {
      const socket = { onopen: null, onmessage: null, onclose: null, onerror: null, readyState: 0, send() {}, close() {} }
      sockets.push(socket)
      return socket as unknown as WebSocket
    })
    render(<HostManager keyStore={new MemoryDeviceKeyStore()} socketFactory={socketFactory} />)
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1))
    expect(socketFactory.mock.calls[0][0]).toBe('wss://lii.quoc.app/ws')

    for (const delay of [0, 400, 800]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      const socket = sockets.at(-1)!
      await act(async () => { socket.onclose?.({ code: 1006 }) })
      if (delay < 800) {
        const nextCount = sockets.length + 1
        await waitFor(() => expect(sockets.length).toBe(nextCount), { timeout: 1_500 })
      }
    }
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(4), { timeout: 1_500 })
    expect(socketFactory.mock.calls.map(([url]) => url)).toEqual([
      'wss://lii.quoc.app/ws',
      'wss://lii.quoc.app/ws',
      'wss://lii.quoc.app/ws',
      'wss://host.tail1234.ts.net/ws',
    ])
    expect(query).toHaveBeenCalled()

    await act(async () => { sockets[3].onclose?.({ code: 1006 }) })
    await waitFor(() => expect(sockets.length).toBe(5), { timeout: 1_500 })
    await new Promise((resolve) => setTimeout(resolve, 400))
    await act(async () => { sockets[4].onclose?.({ code: 1006 }) })
    await waitFor(() => expect(sockets.length).toBe(6), { timeout: 1_500 })
    await new Promise((resolve) => setTimeout(resolve, 800))
    await act(async () => { sockets[5].onclose?.({ code: 1006 }) })
    await waitFor(() => expect(screen.getByText(/Host offline.*hết endpoint/i)).toBeTruthy(), { timeout: 1_500 })
  }, 15_000)

  it('waits for an explicit Connect on an LNA endpoint and does not retry while permission is prompt/denied', async () => {
    const offer = { ...guestOffer(), endpoints: ['wss://host.tail1234.ts.net/ws'] }
    setShareFragment(offer)
    const query = vi.fn().mockResolvedValue({ state: 'prompt' })
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query } })
    vi.spyOn(endpoint, 'pagePolicy').mockReturnValue({ secure: true })
    const sim = new HostSim({ hostStatic: HOST_STATIC, hostId: offer.hostId, handlers: guestHandlers(vi.fn(), vi.fn()) })
    const socketFactory = vi.fn((_url: string) => sim.newSocket() as unknown as WebSocket)
    render(<HostManager keyStore={new MemoryDeviceKeyStore()} socketFactory={socketFactory} />)

    await waitFor(() => expect(screen.getByText(/guest không tự kết nối từ link/i)).toBeTruthy())
    expect(socketFactory).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối lại' }))
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1))

    // A denied site permission prevents both the retry loop and a new socket until the user
    // changes browser site settings and explicitly tries again.
    query.mockResolvedValue({ state: 'denied' })
    sim.close(1006)
    await waitFor(() => expect(screen.getByText(/bị chặn/i)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối lại' }))
    await waitFor(() => expect(screen.getByText(/Cho phép truy cập mạng cục bộ/i)).toBeTruthy())
    expect(socketFactory).toHaveBeenCalledTimes(1)
  })
  it('does not carry an explicit guest Connect across failover into an LNA candidate', async () => {
    const offer = { ...guestOffer(), endpoints: ['wss://lii.quoc.app/ws', 'wss://192.168.1.5:47900/ws'] }
    setShareFragment(offer)
    const query = vi.fn().mockResolvedValue({ state: 'prompt' })
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query } })
    vi.spyOn(endpoint, 'pagePolicy').mockReturnValue({ secure: true })
    const sim = new HostSim({ hostStatic: HOST_STATIC, hostId: offer.hostId, handlers: guestHandlers(vi.fn(), vi.fn()) })
    const socketFactory = vi.fn((url: string) => {
      if (url.startsWith('wss://lii.quoc.app')) {
        const socket = {
          readyState: 1,
          onopen: null as (() => void) | null,
          onmessage: null as ((event: MessageEvent) => void) | null,
          onclose: null as ((event: CloseEvent) => void) | null,
          onerror: null as ((event: unknown) => void) | null,
          send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
            if (typeof data === 'string' && JSON.parse(data).t === 'hs1') {
              socket.onmessage?.({ data: JSON.stringify({ t: 'hs_err', code: 'bad' }) } as MessageEvent)
            }
          },
          close() {},
        }
        queueMicrotask(() => socket.onopen?.())
        return socket as unknown as WebSocket
      }
      return sim.newSocket() as unknown as WebSocket
    })
    render(<HostManager keyStore={new MemoryDeviceKeyStore()} socketFactory={socketFactory} />)

    // Auto-start (no gesture): the public candidate is attempted and refused; failover to the
    // LAN candidate must stop at the LNA gate instead of inheriting any explicit gesture.
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1))
    expect(socketFactory.mock.calls[0][0]).toBe('wss://lii.quoc.app/ws')
    await waitFor(() => expect(screen.getByText(/guest không tự kết nối từ link/i)).toBeTruthy(), { timeout: 5_000 })
    // Internal same-endpoint retries may occur, but nothing may attempt the LAN candidate yet.
    expect(socketFactory.mock.calls.every(([url]) => url === 'wss://lii.quoc.app/ws')).toBe(true)
    const callsBeforeClick = socketFactory.mock.calls.length

    // An explicit Connect now resumes at the gated LAN candidate itself.
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối lại' }))
    await waitFor(() => expect(socketFactory.mock.calls.length).toBeGreaterThan(callsBeforeClick), { timeout: 5_000 })
    expect(socketFactory.mock.calls.at(-1)![0]).toBe('wss://192.168.1.5:47900/ws')
  }, 15_000)

  it('pair link persists key, sends one-time pair token, and mounts the actual workbench after handshake', async () => {
    const keyStore = new MemoryDeviceKeyStore()
    const sim = new HostSim({
      hostStatic: HOST_STATIC,
      hostId: 'host_laptop',
      hostName: 'Laptop',
      handlers: {
        'host.hello': () => ({
          hostId: 'host_laptop', hostName: 'Laptop', version: '0.7.13', epoch: 'e_1', deviceId: 'dev_web',
          role: 'operator', features: [], assets: [], ownerProtocol: 1,
        }),
        'project.list': () => ({ projects: [{ id: 'D:/project', name: 'Project' }] }),
        'session.watchList': () => ({ sessions: [] }),
        'session.unwatchList': () => ({}),
      },
    })
    const offer = {
      v: 1 as const,
      hostId: 'host_laptop',
      hostName: 'Laptop',
      hostPub: base64UrlEncode(HOST_STATIC.pub),
      endpoints: ['ws://100.64.0.2:47900/ws'],
      pairToken: 'one-time-pair-token-123',
      exp: Date.now() + 60_000,
    }
    render(<HostManager keyStore={keyStore} socketFactory={() => sim.newSocket() as unknown as WebSocket} />)

    // Empty state has a single connect action (spec T1); it opens the host/pair dialog.
    fireEvent.click(screen.getByRole('button', { name: 'Thêm host' }))
    fireEvent.change(screen.getByLabelText('Pair link'), { target: { value: encodeWebPairLink(offer) } })
    fireEvent.click(screen.getByRole('button', { name: 'Ghép nối' }))
    await waitFor(() => expect(() => sim.socket).not.toThrow())
    sim.socket.open()

    // Pair success drops the user into the workbench (dialog auto-closes).
    await waitFor(() => expect(screen.getByRole('button', { name: /Host: Laptop/ })).toBeTruthy())
    await waitFor(() => expect(screen.queryByTestId('host-dialog-backdrop')).toBeNull())
    await waitFor(() => expect(sim.pairTokens[0]).toBe(offer.pairToken))
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.state).toBe('online'))
    expect(useWorkbench.getState().slices.host_laptop?.ownerProtocol).toBe(1)
    expect(await keyStore.get('host_laptop')).toMatchObject({ hostId: 'host_laptop', deviceId: 'dev_web' })
    // Pair token is intentionally not part of the persisted device record.
    expect(JSON.stringify(await keyStore.get('host_laptop'))).not.toContain(offer.pairToken)

    // Temporary disconnect from the host dialog never deletes the device key (spec T1).
    fireEvent.click(screen.getByRole('button', { name: /Host: Laptop/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cài đặt' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Đã ghép nối' }))
    fireEvent.click(screen.getByRole('button', { name: 'Đóng tạm' }))
    await waitFor(() => expect(screen.getByText('Đã ngắt')).toBeTruthy())
    expect(await keyStore.get('host_laptop')).not.toBeNull()
  })

  it('host menu Cài đặt switches theme to dark (owner UAT 2026-12-10)', async () => {
    document.documentElement.classList.remove('dark')
    const keyStore = new MemoryDeviceKeyStore([seedRecord('host_laptop', 'Laptop', ['wss://laptop.tail1234.ts.net/ws'])])
    const sim = new HostSim({
      hostStatic: HOST_STATIC,
      hostId: 'host_laptop',
      hostName: 'Laptop',
      handlers: {
        'host.hello': () => ({ hostId: 'host_laptop', hostName: 'Laptop', version: '0.7.13', epoch: 'e_1', deviceId: 'dev_web', role: 'operator', features: [], ownerProtocol: 1 }),
        'project.list': () => ({ projects: [] }),
        'session.watchList': () => ({ sessions: [] }),
        'session.unwatchList': () => ({}),
      },
    })
    const socketFactory = vi.fn(() => sim.newSocket() as unknown as WebSocket)
    render(<HostManager keyStore={keyStore} socketFactory={socketFactory} />)
    await waitFor(() => expect(socketFactory).toHaveBeenCalled())
    sim.socket.open()
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.state).toBe('online'))

    fireEvent.click(screen.getByRole('button', { name: /Host: Laptop/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cài đặt' }))
    const dark = await screen.findByRole('radio', { name: 'Tối' })
    expect(screen.getByRole('radio', { name: 'Sáng' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(dark)
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(dark.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByRole('radio', { name: 'Sáng' }))
    expect(document.documentElement.classList.contains('dark')).toBe(false)
  })

  it('paired host menu opens the Inspector settings tab without affecting guest navigation', async () => {
    const sessionKey = 'project/owned.jsonl'
    const keyStore = new MemoryDeviceKeyStore([seedRecord('host_laptop', 'Laptop', ['wss://laptop.tail1234.ts.net/ws'])])
    const sim = new HostSim({
      hostStatic: HOST_STATIC,
      hostId: 'host_laptop',
      hostName: 'Laptop',
      handlers: {
        'host.hello': () => ({ hostId: 'host_laptop', hostName: 'Laptop', version: '0.7.13', epoch: 'e_1', deviceId: 'dev_web', role: 'operator', features: [], assets: [] }),
        'host.status': () => ({ appVersion: '1.0', sdkVersion: '1.0', platform: 'test' }),
        'project.list': () => ({ projects: [{ id: 'p1', name: 'Project' }] }),
        'session.watchList': () => ({ sessions: [{ sessionKey, projectId: 'p1', title: 'Owned session', status: 'idle', updatedAt: 1 }] }),
        'session.open': () => ({ sessionKey, title: 'Owned session', epoch: 'e_1', seq: 0, kind: 'snapshot', turns: [], state: { running: false }, pendingUi: [] }),
        'session.writerOwners': () => ({ kind: 'none', bridgeState: 'absent', epoch: 0 }),
        'session.stats': () => ({ context: null, usage: null }),
        'command.list': () => ({ commands: [] }),
        'model.list': () => ({ models: [], availableThinking: [] }),
        'session.branches': () => ({ branches: [] }),
        'file.list': () => ({ entries: [], truncated: false }),
      },
    })
    render(<HostManager keyStore={keyStore} socketFactory={() => sim.newSocket() as unknown as WebSocket} />)
    await waitFor(() => expect(() => sim.socket).not.toThrow())
    sim.socket.open()
    fireEvent.click(await screen.findByText('Owned session'))
    await waitFor(() => expect(screen.getByLabelText('Tin nhắn')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /Host: Laptop/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cài đặt phiên' }))
    await waitFor(() => expect(screen.getByLabelText('Cài đặt host host_laptop')).toBeTruthy())
    expect(screen.queryByLabelText('Mở Inspector')).toBeNull()
  })

  it('waits for a user gesture when local-network permission is prompt, then connects from the host action', async () => {
    const query = vi.fn().mockResolvedValue({ state: 'prompt' })
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query } })
    vi.spyOn(endpoint, 'pagePolicy').mockReturnValue({ secure: true })

    const keyStore = new MemoryDeviceKeyStore([seedRecord('host_laptop', 'Laptop', ['wss://laptop.tail1234.ts.net/ws'])])
    const sim = new HostSim({
      hostStatic: HOST_STATIC,
      hostId: 'host_laptop',
      hostName: 'Laptop',
      handlers: {
        'host.hello': () => ({ hostId: 'host_laptop', hostName: 'Laptop', version: '0.7.13', epoch: 'e_1', deviceId: 'dev_web', role: 'operator', features: [], ownerProtocol: 1 }),
        'project.list': () => ({ projects: [] }),
        'session.watchList': () => ({ sessions: [] }),
        'session.unwatchList': () => ({}),
      },
    })
    const socketFactory = vi.fn(() => sim.newSocket() as unknown as WebSocket)
    render(<HostManager keyStore={keyStore} socketFactory={socketFactory} />)

    await waitFor(() => expect(screen.getByText(/Host cần quyền Mạng cục bộ/)).toBeTruthy())
    expect(query).toHaveBeenCalledWith({ name: 'local-network' })
    expect(socketFactory).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Quản lý host' }))
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối' }))
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối' }))
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1))
    sim.socket.open()
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.state).toBe('online'))
  })

  it('stops the automatic retry loop when a user-initiated socket fails while permission remains prompt', async () => {
    const query = vi.fn().mockResolvedValue({ state: 'prompt' })
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query } })
    vi.spyOn(endpoint, 'pagePolicy').mockReturnValue({ secure: true })

    const keyStore = new MemoryDeviceKeyStore([seedRecord('host_laptop', 'Laptop', ['wss://laptop.tail1234.ts.net/ws'])])
    const sim = new HostSim({
      hostStatic: HOST_STATIC,
      hostId: 'host_laptop',
      hostName: 'Laptop',
      handlers: {
        'host.hello': () => ({ hostId: 'host_laptop', hostName: 'Laptop', version: '0.7.13', epoch: 'e_1', deviceId: 'dev_web', role: 'operator', features: [], ownerProtocol: 1 }),
        'project.list': () => ({ projects: [] }),
        'session.watchList': () => ({ sessions: [] }),
        'session.unwatchList': () => ({}),
      },
    })
    const socketFactory = vi.fn(() => sim.newSocket() as unknown as WebSocket)
    render(<HostManager keyStore={keyStore} socketFactory={socketFactory} />)

    await waitFor(() => expect(screen.getByText(/Host cần quyền Mạng cục bộ/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Quản lý host' }))
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối' }))
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1))
    sim.socket.open()
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.state).toBe('online'))

    sim.close(1006)
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.state).toBe('idle'))
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(query).toHaveBeenCalledTimes(2)
    expect(socketFactory).toHaveBeenCalledTimes(1)

    // Once the owner grants permission in Site Settings, a new click must wire a fresh
    // HostConnection into Workbench rather than reuse the stopped connection's hostId.
    query.mockResolvedValue({ state: 'granted' })
    fireEvent.click(screen.getByRole('button', { name: 'Quản lý host' }))
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối' }))
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(2))
    sim.socket.open()
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.state).toBe('online'))
  })

  it('does not auto-connect when local-network permission is denied and shows site-settings recovery', async () => {
    const query = vi.fn().mockResolvedValue({ state: 'denied' })
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query } })
    vi.spyOn(endpoint, 'pagePolicy').mockReturnValue({ secure: true })
    const socketFactory = vi.fn(() => ({} as WebSocket))
    const keyStore = new MemoryDeviceKeyStore([seedRecord('host_laptop', 'Laptop', ['wss://laptop.tail1234.ts.net/ws'])])

    render(<HostManager keyStore={keyStore} socketFactory={socketFactory} />)

    await waitFor(() => expect(screen.getByText(/Quyền Mạng cục bộ đang bị chặn/)).toBeTruthy())
    expect(query).toHaveBeenCalledWith({ name: 'local-network' })
    expect(socketFactory).not.toHaveBeenCalled()
  })

  it('keeps paired endpoint-error hosts visible and never shows the previous host timeline', async () => {
    const oldSessionKey = 'D:/project/old-session.jsonl'
    const keyStore = new MemoryDeviceKeyStore([
      seedRecord('host_laptop', 'Laptop', ['ws://100.64.0.2:47900/ws']),
      seedRecord('host_unavailable', 'Unavailable host', ['ws://example.com:47900/ws']),
    ])
    const sim = new HostSim({
      hostStatic: HOST_STATIC,
      hostId: 'host_laptop',
      hostName: 'Laptop',
      handlers: {
        'host.hello': () => ({ hostId: 'host_laptop', hostName: 'Laptop', version: '0.7.13', epoch: 'e_1', deviceId: 'dev_web', role: 'operator', features: [], assets: [], ownerProtocol: 1 }),
        'project.list': () => ({ projects: [{ id: 'D:/project', name: 'Project' }] }),
        'session.watchList': () => ({ sessions: [{ sessionKey: oldSessionKey, projectId: 'D:/project', title: 'Old private session marker', status: 'idle', updatedAt: 1 }] }),
        'session.unwatchList': () => ({}),
      },
    })
    render(<HostManager keyStore={keyStore} socketFactory={(url) => url.includes('100.64.0.2') ? sim.newSocket() as unknown as WebSocket : ({} as WebSocket)} />)
    await waitFor(() => expect(() => sim.socket).not.toThrow())
    sim.socket.open()
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.state).toBe('online'))
    await waitFor(() => expect(useWorkbench.getState().slices.host_laptop?.sessions[0]?.sessionKey).toBe(oldSessionKey))
    await waitFor(() => expect(useWorkbench.getState().slices.host_unavailable?.state).toBe('error'))

    useWorkbench.getState().selectSession('host_laptop', oldSessionKey)
    expect(screen.getByText('Old private session marker')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Host: Laptop/ }))
    const unavailableHost = screen.getByRole('menuitemradio', { name: /Unavailable host/ })
    expect(unavailableHost.textContent).toContain('Không có endpoint')
    fireEvent.click(unavailableHost)

    await waitFor(() => expect(useWorkbench.getState().activeHostId).toBe('host_unavailable'))
    expect(useWorkbench.getState().slices.host_unavailable?.state).toBe('error')
    expect(activeTimeline(useWorkbench.getState())).toBeNull()
    expect(screen.queryByText('Old private session marker')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('endpoint')
  })
})
