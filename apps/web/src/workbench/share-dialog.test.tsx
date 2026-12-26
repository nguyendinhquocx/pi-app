// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionSummary, ShareSummary } from '@shared/remote'
import { RpcRejectedError, type HostConnection } from '../transport/host-connection'
import { ShareDialog } from './ShareDialog'
import { SessionRail } from './SessionRail'

const sessionKey = '/home/u/.pi/agent/sessions/--work--/a.jsonl'
const link = 'https://li.quoc.app/#s=abc'
/** What the sheet shows: the host link tagged with the owner's theme. */
const shown = 'https://li.quoc.app/?t=light#s=abc'
const row = (over: Partial<ShareSummary> = {}): ShareSummary => ({ id: 'sh_one_000001', sessionKey, mode: 'viewer', needPass: false, exp: Date.now() + 86_400_000, createdAt: Date.now(), guestCount: 0, ...over })

function host(opts: { features?: string[]; shares?: ShareSummary[]; create?: (params: unknown) => Promise<unknown>; online?: boolean } = {}) {
  let shares = opts.shares ?? []
  const calls: { method: string; params: unknown }[] = []
  const conn = {
    online: opts.online ?? true,
    hello: { role: 'operator', features: opts.features ?? ['shareCreate', 'sharePublic'] },
    subscribeState: () => () => undefined,
    request: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'share.list') return { shares }
      if (method === 'share.revoke') { shares = shares.filter((s) => s.id !== (params as { shareId: string }).shareId); return { ok: true } }
      if (method === 'share.create') {
        if (opts.create) return opts.create(params)
        const made = row({ id: 'sh_new_000001', mode: (params as { mode: 'viewer' }).mode })
        shares = [made, ...shares]
        return { link, share: made }
      }
      throw new Error(`unexpected ${method}`)
    },
  } as unknown as HostConnection
  return { conn, calls }
}

function open(h: ReturnType<typeof host>, hadShare = false) {
  const onClose = vi.fn()
  const onShares = vi.fn()
  const onSessionGone = vi.fn()
  render(<ShareDialog conn={h.conn} sessionKey={sessionKey} title="Phiên A" hadShare={hadShare} onClose={onClose} onShares={onShares} onSessionGone={onSessionGone} />)
  return { onClose, onShares, onSessionGone }
}

const rejected = (code: string, message: string) => () => Promise.reject(new RpcRejectedError({ code, message } as never, 'share.create' as never))
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Tạo link' }))

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('ShareDialog (SPEC-2026-12-26)', () => {
  it('creates a view link with the defaults, focuses the view choice, and never auto-copies', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    const h = host()
    open(h)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Chỉ xem' })))
    submit()
    await waitFor(() => expect(screen.getByText(shown)).toBeTruthy())
    expect(h.calls.find((c) => c.method === 'share.create')!.params).toEqual({ sessionKey, mode: 'viewer', expMinutes: 1440 })
    expect(writeText).not.toHaveBeenCalled()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy link' })))
  })

  it('requires a six-character password and shows the edit warning', async () => {
    const h = host()
    open(h)
    await waitFor(() => screen.getByRole('radio', { name: 'Chỉnh sửa' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Chỉnh sửa' }))
    const button = screen.getByRole('button', { name: 'Tạo link chỉnh sửa' }) as HTMLButtonElement
    expect(screen.getByRole('note').textContent).toContain('chạy lệnh trên máy này')
    expect(button.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Mật khẩu'), { target: { value: '123' } })
    expect(screen.getByText('Tối thiểu 6 ký tự')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Mật khẩu'), { target: { value: '123456' } })
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByText('Gửi mật khẩu bằng kênh khác.')).toBeTruthy())
    expect(h.calls.find((c) => c.method === 'share.create')!.params).toEqual({ sessionKey, mode: 'operator', expMinutes: 1440, pass: '123456' })
  })

  it('asks once before closing an uncopied link, and closes freely after copying', async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } })
    const { onClose } = open(host())
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
    submit()
    await waitFor(() => screen.getByText(shown))
    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }))
    expect(screen.getByText('Link chưa được copy. Đóng luôn?')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Quay lại' }))
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    await waitFor(() => screen.getByRole('button', { name: 'Đã copy' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('tells the owner to copy by hand when the clipboard refuses', async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => { throw new Error('denied') }) } })
    open(host())
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
    submit()
    await waitFor(() => screen.getByText(shown))
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Không copy được, hãy bôi đen link và copy tay.'))
  })

  it('opens on live links only, then returns to the form after the last revoke', async () => {
    const h = host({ shares: [row({ guestCount: 1 }), row({ id: 'sh_dead_000001', exp: Date.now() - 1 }), row({ id: 'sh_other_00001', sessionKey: '/other.jsonl' })] })
    open(h, true)
    await waitFor(() => screen.getByText('1 khách đang xem'))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Thu hồi link Chỉ xem' })))
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi link Chỉ xem' }))
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi' }))
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
  })

  it('says the link is gone when the rail mark was stale', async () => {
    open(host(), true)
    await waitFor(() => screen.getByText('Không còn link nào.'))
    expect(screen.getByRole('button', { name: 'Tạo link' })).toBeTruthy()
  })

  it.each([
    ['conflict', 'share_quota', 'Đã đủ 20 link. Thu hồi bớt rồi tạo tiếp.'],
    ['rate_limited', 'share_rate_limited', 'Tạo quá nhanh. Thử lại sau một phút.'],
    ['forbidden', 'device_not_operator', 'Thiết bị này không còn quyền tạo link.'],
    ['internal', 'ENOSPC: no space left on device', 'Không tạo được link. Thử lại.'],
  ])('explains %s and keeps the choices', async (code, message, shown) => {
    open(host({ create: rejected(code, message) }))
    await waitFor(() => screen.getByRole('radio', { name: '7 ngày' }))
    fireEvent.click(screen.getByRole('radio', { name: '7 ngày' }))
    submit()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(shown))
    expect((screen.getByRole('radio', { name: '7 ngày' }) as HTMLInputElement).checked).toBe(true)
  })

  it('hands a deleted session back to the owner surface', async () => {
    const { onSessionGone } = open(host({ create: rejected('not_found', 'session_not_found') }))
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
    submit()
    await waitFor(() => expect(onSessionGone).toHaveBeenCalledTimes(1))
  })

  it('cannot be closed while the only copy of the link is still in flight', async () => {
    let finish: (value: unknown) => void = () => undefined
    const { onClose } = open(host({ create: () => new Promise((resolve) => { finish = resolve }) }))
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
    submit()
    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    finish({ link, share: row() })
    await waitFor(() => screen.getByText(shown))
  })

  it('drops a list response that was requested before a revoke', async () => {
    const old = row()
    const h = host({ shares: [old, row({ id: 'sh_two_000001', mode: 'operator' })] })
    const real = h.conn.request.bind(h.conn) as (method: string, params: unknown) => Promise<unknown>
    let online: (state: string) => void = () => undefined
    let holdNext = false
    let release: (value: unknown) => void = () => undefined
    Object.assign(h.conn, {
      subscribeState: (fn: (state: string) => void) => { online = fn; return () => undefined },
      request: (method: string, params: unknown) => {
        if (method === 'share.list' && holdNext) { holdNext = false; return new Promise((resolve) => { release = resolve }) }
        return real(method, params)
      },
    })
    const { onShares } = open(h)
    await waitFor(() => screen.getByRole('button', { name: 'Thu hồi link Chỉ xem' }))
    holdNext = true
    act(() => online('online'))
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi link Chỉ xem' }))
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Thu hồi link Chỉ xem' })).toBeNull())
    await act(async () => { release({ shares: [old] }) })
    expect(screen.queryByRole('button', { name: 'Thu hồi link Chỉ xem' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Thu hồi link Chỉnh sửa' })).toBeTruthy()
    expect((onShares.mock.lastCall![0] as ShareSummary[]).map((s) => s.id)).toEqual(['sh_two_000001'])
  })

  it('does not retry after a timeout and keeps the list with the warning', async () => {
    const h = host({ create: () => Promise.reject(new Error('share.create timed out')) })
    open(h)
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
    submit()
    await waitFor(() => screen.getByText(/Chưa rõ link đã tạo chưa/))
    expect(h.calls.filter((c) => c.method === 'share.create')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Tạo link mới' })).toBeTruthy()
  })

  it('has no form without a usable endpoint and flags tailnet-only hosts', async () => {
    open(host({ features: ['shareCreate'] }))
    expect(screen.getByText('Máy này chưa có đường kết nối cho link chia sẻ.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Tạo link' })).toBeNull()
    cleanup()
    open(host({ features: ['shareCreate', 'shareTailnet'] }))
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
    expect(screen.getByText('Chỉ mở được trong tailnet')).toBeTruthy()
  })

  it('disables creation while offline', async () => {
    open(host({ online: false }))
    await waitFor(() => screen.getByRole('button', { name: 'Tạo link' }))
    expect((screen.getByRole('button', { name: 'Tạo link' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Mất kết nối — đang thử lại…')).toBeTruthy()
  })
})

describe('SessionRail share entry', () => {
  const sessions = [{ sessionKey, title: 'Phiên A', projectId: 'p', updatedAt: Date.now(), status: 'idle' } as unknown as SessionSummary]
  const actions = { onOpen: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), onClone: vi.fn(), onCreate: vi.fn() }

  it('hides the menu item without permission and shows no mark', () => {
    render(<SessionRail hostId="h" sessions={sessions} selectedSessionKey={null} actions={actions} />)
    fireEvent.click(screen.getByRole('button', { name: 'Tuỳ chọn phiên Phiên A' }))
    expect(screen.queryByRole('menuitem', { name: 'Chia sẻ' })).toBeNull()
    expect(screen.queryByRole('img', { name: 'Đang chia sẻ' })).toBeNull()
  })

  it('puts Chia sẻ first, returns focus to the row button, and marks shared sessions', () => {
    const onShare = vi.fn()
    render(<SessionRail hostId="h" sessions={sessions} selectedSessionKey={null} actions={{ ...actions, onShare }} sharedKeys={new Set([sessionKey])} />)
    expect(screen.getByRole('img', { name: 'Đang chia sẻ' })).toBeTruthy()
    const trigger = screen.getByRole('button', { name: 'Tuỳ chọn phiên Phiên A' })
    fireEvent.click(trigger)
    expect(screen.getAllByRole('menuitem')[0].textContent).toBe('Chia sẻ')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Chia sẻ' }))
    expect(onShare).toHaveBeenCalledWith(sessionKey, 'Phiên A')
    expect(document.activeElement).toBe(trigger)
  })
})
