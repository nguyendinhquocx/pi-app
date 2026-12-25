import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ipcClient } from '@renderer/lib/ipc-client'
import { useUIStore } from '@renderer/stores/ui-store'
import { MobileSettingsPanel } from '../mobile-settings-panel'
import { toast } from 'sonner'

vi.mock('@renderer/lib/ipc-client', () => ({ ipcClient: { invoke: vi.fn() } }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'vi' } }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const now = 1_800_000_000_000
const session = {
  sessionId: 'session-1',
  sessionFile: 'D:/work/.pi/sessions/session-1.jsonl',
  workspaceId: 'D:/work',
  title: 'Session đang mở',
  updatedAt: now,
  modelId: 'test-model',
}
const activeShare = {
  id: 'sh_active123',
  mode: 'viewer' as const,
  exp: now + 60_000,
  createdAt: now - 60_000,
  guestCount: 2,
  needPass: false,
  sessionLabel: 'Session đang mở',
}
const link = 'https://li.quoc.app/#s=share-offer-once'

let sharesOnServer: typeof activeShare[]
let failRevoke = false
let clipboardWrite: ReturnType<typeof vi.fn>

function remoteStatus(listening = true) {
  return {
    enabled: listening,
    listening,
    port: 47900,
    endpoints: [],
    hostName: 'laptop',
    hostKeyEphemeral: false,
    pairing: null,
    devices: [],
    projects: [],
    trustedProjects: [],
  }
}

beforeEach(() => {
  vi.mocked(ipcClient.invoke).mockReset()
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
  vi.spyOn(Date, 'now').mockReturnValue(now)
  sharesOnServer = []
  failRevoke = false
  clipboardWrite = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboardWrite } })
  useUIStore.setState({
    currentWorkspace: 'D:/work',
    sessionsWorkspace: 'D:/work',
    currentSessionId: 'session-1',
    sessions: [session],
  })

  vi.mocked(ipcClient.invoke).mockImplementation(async (method: string, request?: unknown): Promise<unknown> => {
    if (method === 'remote.status') return remoteStatus()
    if (method === 'remote.shares.list') return { shares: sharesOnServer }
    if (method === 'remote.shares.create') {
      const req = request as { mode: 'viewer' | 'operator'; expMinutes: number }
      const created = {
        id: 'sh_created12',
        mode: req.mode,
        exp: now + req.expMinutes * 60_000,
        createdAt: now,
        guestCount: 0,
        needPass: req.mode === 'operator',
        sessionLabel: 'Session đang mở',
      }
      sharesOnServer = [created as typeof activeShare, ...sharesOnServer]
      return { link, share: created }
    }
    if (method === 'remote.shares.revoke') {
      if (failRevoke) throw new Error('share_not_found')
      const id = (request as { id: string }).id
      sharesOnServer = sharesOnServer.map((share) => share.id === id ? { ...share, revokedAt: now, guestCount: 0 } as typeof activeShare : share)
      return { ok: true }
    }
    return {}
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function renderPanel() {
  render(<MobileSettingsPanel />)
  await screen.findByText('Session shares')
  await waitFor(() => expect(ipcClient.invoke).toHaveBeenCalledWith('remote.shares.list'))
}

function shareRow(label: string) {
  const row = [...document.querySelectorAll<HTMLElement>('[data-share-status]')].find((item) => item.textContent?.includes(label))
  if (!row) throw new Error(`Share row not found: ${label}`)
  return row
}

describe('MobileSettingsPanel session shares', () => {
  it('creates a view link for a currently open session with the selected expiry', async () => {
    await renderPanel()
    fireEvent.change(screen.getByRole('combobox', { name: 'Hết hạn sau' }), { target: { value: '60' } })
    fireEvent.click(screen.getByRole('button', { name: 'Tạo link' }))

    await waitFor(() => expect(ipcClient.invoke).toHaveBeenCalledWith('remote.shares.create', {
      sessionKey: session.sessionFile,
      mode: 'viewer',
      expMinutes: 60,
    }))
    expect(await screen.findByText(link)).toBeInTheDocument()
    expect(screen.queryByLabelText('Mật khẩu cho link chỉnh sửa')).not.toBeInTheDocument()
  })

  it('requires an edit password and explicit acknowledgement of the exact warning before creating', async () => {
    await renderPanel()
    fireEvent.change(screen.getByRole('combobox', { name: 'Quyền' }), { target: { value: 'operator' } })
    expect(screen.getByText('Người có link có thể ra lệnh agent đọc/sửa file, chạy lệnh trên máy — như bạn')).toBeInTheDocument()
    const create = screen.getByRole('button', { name: 'Tạo link' })
    expect(create).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Mật khẩu cho link chỉnh sửa'), { target: { value: 'pass-do-not-echo' } })
    expect(create).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tôi đã hiểu và muốn tạo link chỉnh sửa' }))
    expect(create).toBeEnabled()
    fireEvent.click(create)

    await waitFor(() => expect(ipcClient.invoke).toHaveBeenCalledWith('remote.shares.create', {
      sessionKey: session.sessionFile,
      mode: 'operator',
      pass: 'pass-do-not-echo',
      expMinutes: 24 * 60,
    }))
    expect((screen.getByLabelText('Mật khẩu cho link chỉnh sửa') as HTMLInputElement).value).toBe('')
    expect(await screen.findByText(link)).toBeInTheDocument()
  })

  it('copies the one-time returned link and confirms via toast', async () => {
    await renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Tạo link' }))
    await screen.findByText(link)
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))

    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(link))
    expect(toast.success).toHaveBeenCalledWith('Đã copy link')
  })

  it('shows active, exactly-expired, and revoked as distinct states with online guest counts', async () => {
    sharesOnServer = [
      activeShare,
      { ...activeShare, id: 'sh_expired12', exp: now, guestCount: 0, sessionLabel: 'Session hết hạn' },
      { ...activeShare, id: 'sh_revoked12', exp: now + 60_000, revokedAt: now - 1, guestCount: 0, sessionLabel: 'Session đã thu hồi' },
    ] as typeof activeShare[]
    await renderPanel()

    expect(shareRow('Session đang mở')).toHaveAttribute('data-share-status', 'active')
    expect(shareRow('Session đang mở')).toHaveTextContent('2 khách đang online')
    expect(shareRow('Session hết hạn')).toHaveAttribute('data-share-status', 'expired')
    expect(shareRow('Session hết hạn')).toHaveTextContent('Hết hạn')
    expect(shareRow('Session đã thu hồi')).toHaveAttribute('data-share-status', 'revoked')
    expect(shareRow('Session đã thu hồi')).toHaveTextContent('Đã thu hồi')
    expect(screen.getByRole('button', { name: 'Thu hồi' })).toBeInTheDocument()
  })

  it('does not send a revoke mutation when inline confirmation is cancelled', async () => {
    sharesOnServer = [activeShare]
    await renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Thu hồi' }))
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }))

    expect(ipcClient.invoke).not.toHaveBeenCalledWith('remote.shares.revoke', expect.anything())
    expect(shareRow('Session đang mở')).toHaveAttribute('data-share-status', 'active')
  })

  it('updates to revoked after success and keeps an active row with inline recovery on error', async () => {
    sharesOnServer = [activeShare]
    await renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Thu hồi' }))
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận thu hồi' }))
    await waitFor(() => expect(shareRow('Session đang mở')).toHaveAttribute('data-share-status', 'revoked'))
    expect(ipcClient.invoke).toHaveBeenCalledWith('remote.shares.revoke', { id: activeShare.id })

    cleanup()
    sharesOnServer = [activeShare]
    failRevoke = true
    await renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Thu hồi' }))
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận thu hồi' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Link chia sẻ không còn tồn tại')
    expect(shareRow('Session đang mở')).toHaveAttribute('data-share-status', 'active')
    expect(screen.getByRole('button', { name: 'Xác nhận thu hồi' })).toBeInTheDocument()
  })

  it('shows an explicit offline badge for laptop-hosted shares', async () => {
    vi.mocked(ipcClient.invoke).mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'remote.status') return remoteStatus(false)
      if (method === 'remote.shares.list') return { shares: [] }
      return {}
    })
    await renderPanel()
    expect(screen.getByRole('status')).toHaveTextContent('Máy chủ đang offline')
    expect(screen.getByRole('button', { name: 'Tạo link' })).toBeDisabled()
  })
})
