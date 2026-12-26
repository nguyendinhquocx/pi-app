import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { Role } from '@shared/remote'
import { ipcClient } from '@renderer/lib/ipc-client'
import { useUIStore } from '@renderer/stores/ui-store'
import { SettingsPageHeader } from '@renderer/features/settings/settings-shell'
import { SettingRow, SettingsSection, Toggle } from '@renderer/features/settings/settings-page-shared'
import { btnCompact, btnDanger, btnOutline, btnPrimary, inputCls, numberInputCls, selectCls } from '@renderer/features/settings/settings-controls'
import { cn } from '@renderer/lib/utils'
import { projectGroups } from '@renderer/features/settings/mobile-project-groups'

type Device = {
  id: string
  name: string
  platform: string
  role: 'viewer' | 'operator'
  createdAt: number
  lastSeenAt?: number
  revokedAt?: number
  fingerprint: string
  online: boolean
}

type RemoteStatus = {
  enabled: boolean
  listening: boolean
  port: number
  error?: string
  endpoints: string[]
  endpointInfo?: { url: string; kind: 'lan' | 'tailscale' | 'overlay' }[]
  hostName: string
  hostKeyEphemeral: boolean
  pairing: { link: string; exp: number } | null
  qrSvg?: string
  devices: Device[]
  projects: string[]
  trustedProjects: string[]
  projectInfo?: Record<string, { label?: string; temporary?: boolean }>
}

const POLL_MS = 3000
const projectName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p
const sameProject = (a: string, b: string) => a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [active])
  return now
}

type ShareRow = {
  id: string
  mode: Role
  exp: number
  createdAt: number
  revokedAt?: number
  guestCount: number
  needPass: boolean
  sessionLabel: string
}

type ShareState = 'active' | 'expired' | 'revoked'
const EDIT_SHARE_WARNING = 'Người có link có thể ra lệnh agent đọc/sửa file, chạy lệnh trên máy — như bạn'
const SHARE_EXPIRY_OPTIONS = [
  { minutes: 5, label: '5 phút' },
  { minutes: 60, label: '1 giờ' },
  { minutes: 24 * 60, label: '24 giờ' },
  { minutes: 7 * 24 * 60, label: '7 ngày' },
] as const

function shareState(share: ShareRow, now: number): ShareState {
  if (share.revokedAt !== undefined) return 'revoked'
  return now >= share.exp ? 'expired' : 'active'
}

function shareCountdown(exp: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((exp - now) / 1000))
  if (seconds === 0) return 'Đã hết hạn'
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  if (days) return `Còn ${days} ngày ${hours} giờ`
  if (hours) return `Còn ${hours} giờ ${minutes} phút`
  if (minutes) return `Còn ${minutes} phút ${rest} giây`
  return `Còn ${rest} giây`
}

function shareErrorMessage(error: unknown, action: 'create' | 'revoke' | 'list'): string {
  const code = error instanceof Error ? error.message : String(error)
  if (code === 'remote_gateway_offline') return 'Remote đang tắt — bật Remote rồi thử lại.'
  if (code === 'session_not_found') return 'Không tìm thấy session — tải lại danh sách session rồi thử lại.'
  if (code === 'pass_required') return 'Link chỉnh sửa cần mật khẩu — nhập mật khẩu rồi thử lại.'
  if (code === 'no_web_endpoint') return 'Máy này chưa có đường kết nối cho link chia sẻ.'
  if (code === 'share_quota') return 'Đã đủ 20 link. Thu hồi bớt rồi tạo tiếp.'
  if (code === 'share_rate_limited') return 'Tạo quá nhanh. Thử lại sau một phút.'
  if (code === 'share_not_found') return 'Link chia sẻ không còn tồn tại — tải lại danh sách để cập nhật.'
  if (action === 'list') return `Không tải được danh sách share (${code}) — kiểm tra Remote rồi thử tải lại.`
  return `${action === 'create' ? 'Không tạo được link' : 'Không thu hồi được link'} (${code}) — kiểm tra Remote rồi thử lại.`
}

function SessionSharesSection({ online }: { online: boolean }) {
  const sessions = useUIStore((state) => state.sessions)
  const currentWorkspace = useUIStore((state) => state.currentWorkspace)
  const sessionsWorkspace = useUIStore((state) => state.sessionsWorkspace)
  const currentSessionId = useUIStore((state) => state.currentSessionId)
  const [shares, setShares] = useState<ShareRow[]>([])
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [selectedSession, setSelectedSession] = useState('')
  const [mode, setMode] = useState<Role>('viewer')
  const [pass, setPass] = useState('')
  const [confirmedEdit, setConfirmedEdit] = useState(false)
  const [expiryMinutes, setExpiryMinutes] = useState(24 * 60)
  const [createdLink, setCreatedLink] = useState('')
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const [confirmingRevoke, setConfirmingRevoke] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [shareErrors, setShareErrors] = useState<Record<string, string>>({})
  const listRequest = useRef(0)
  const now = useNow(shares.some((share) => shareState(share, Date.now()) === 'active'))

  const openSessions = useMemo(() => {
    if (!currentWorkspace || !sessionsWorkspace || !sameProject(currentWorkspace, sessionsWorkspace)) return []
    return sessions.filter((session) =>
      !!session.sessionFile && (!session.workspaceId || sameProject(session.workspaceId, currentWorkspace)),
    )
  }, [currentWorkspace, sessions, sessionsWorkspace])

  useEffect(() => {
    if (openSessions.some((session) => session.sessionFile === selectedSession)) return
    const current = openSessions.find((session) => session.sessionId === currentSessionId)
    setSelectedSession(current?.sessionFile ?? openSessions[0]?.sessionFile ?? '')
  }, [currentSessionId, openSessions, selectedSession])

  const loadShares = useCallback(async (showLoading = false) => {
    const requestId = ++listRequest.current
    if (showLoading) setLoading(true)
    try {
      const response = await ipcClient.invoke('remote.shares.list') as { shares?: ShareRow[] }
      if (requestId !== listRequest.current) return
      setShares(response.shares ?? [])
      setListError('')
    } catch (error) {
      if (requestId === listRequest.current) setListError(shareErrorMessage(error, 'list'))
    } finally {
      if (requestId === listRequest.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadShares(true)
    const timer = window.setInterval(() => void loadShares(), POLL_MS)
    return () => window.clearInterval(timer)
  }, [loadShares])

  const onModeChange = (next: Role) => {
    setMode(next)
    setPass('')
    setConfirmedEdit(false)
    setCreateError('')
    setCreatedLink('')
  }

  const createShare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!online || !selectedSession || (mode === 'operator' && (!pass || !confirmedEdit))) return
    if (mode === 'operator' && pass.length < 6) {
      setCreateError('Mật khẩu cần tối thiểu 6 ký tự.')
      return
    }
    setCreating(true)
    setCreateError('')
    setCreatedLink('')
    try {
      const response = await ipcClient.invoke('remote.shares.create', {
        sessionKey: selectedSession,
        mode,
        ...(mode === 'operator' ? { pass } : {}),
        expMinutes: expiryMinutes,
      }) as { link: string; share: ShareRow }
      listRequest.current++
      setShares((current) => [response.share, ...current.filter((share) => share.id !== response.share.id)])
      setCreatedLink(response.link)
      setPass('')
      setConfirmedEdit(false)
      toast.success('Đã tạo link chia sẻ')
      void loadShares()
    } catch (error) {
      setCreateError(shareErrorMessage(error, 'create'))
    } finally {
      setCreating(false)
    }
  }

  const copyCreatedLink = async () => {
    try {
      await navigator.clipboard.writeText(createdLink)
      toast.success('Đã copy link')
    } catch {
      toast.error('Không copy được link — kiểm tra quyền clipboard rồi thử lại.')
    }
  }

  const revoke = async (id: string) => {
    setRevoking(id)
    setShareErrors((current) => ({ ...current, [id]: '' }))
    try {
      await ipcClient.invoke('remote.shares.revoke', { id })
      listRequest.current++
      setShares((current) => current.map((share) => share.id === id ? { ...share, revokedAt: Date.now(), guestCount: 0 } : share))
      setConfirmingRevoke(null)
      toast.success('Đã thu hồi link')
      void loadShares()
    } catch (error) {
      setShareErrors((current) => ({ ...current, [id]: shareErrorMessage(error, 'revoke') }))
    } finally {
      setRevoking(null)
    }
  }

  return (
    <SettingsSection title="Session shares">
      {!online && (
        <div role="status" className="settings-row text-[12.5px] text-amber-700 dark:text-amber-300">
          Máy chủ đang offline — guest không thể mở link khi Remote không chạy. Bật Remote để tạo link và nhận khách.
        </div>
      )}
      <form className="settings-row flex-col !items-stretch gap-3" onSubmit={(event) => void createShare(event)}>
        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="flex min-w-0 flex-col gap-1 text-[12px] text-foreground-secondary">
            Session
            <select
              className={cn(selectCls, 'min-h-11 w-full')}
              aria-label="Session"
              value={selectedSession}
              disabled={creating || !openSessions.length}
              onChange={(event) => { setSelectedSession(event.target.value); setCreateError(''); setCreatedLink('') }}
            >
              {!openSessions.length && <option value="">Không có session đang mở</option>}
              {openSessions.map((session) => (
                <option key={session.sessionFile} value={session.sessionFile}>
                  {session.title || session.firstMessage || session.sessionId}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-[12px] text-foreground-secondary">
            Quyền
            <select className={cn(selectCls, 'min-h-11 w-full')} aria-label="Quyền" value={mode} disabled={creating} onChange={(event) => onModeChange(event.target.value as Role)}>
              <option value="viewer">Chỉ xem</option>
              <option value="operator">Chỉnh sửa</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-[12px] text-foreground-secondary">
            Hết hạn sau
            <select
              className={cn(selectCls, 'min-h-11 w-full')}
              aria-label="Hết hạn sau"
              value={expiryMinutes}
              disabled={creating}
              onChange={(event) => { setExpiryMinutes(Number(event.target.value)); setCreateError(''); setCreatedLink('') }}
            >
              {SHARE_EXPIRY_OPTIONS.map((option) => <option key={option.minutes} value={option.minutes}>{option.label}</option>)}
            </select>
          </label>
        </div>
        {mode === 'operator' && (
          <div className="flex flex-col gap-2">
            <label className="flex min-w-0 flex-col gap-1 text-[12px] text-foreground-secondary">
              Mật khẩu bắt buộc
              <input
                className={cn(inputCls, 'min-h-11 w-full font-sans')}
                type="password"
                autoComplete="new-password"
                aria-label="Mật khẩu cho link chỉnh sửa"
                value={pass}
                disabled={creating}
                onChange={(event) => { setPass(event.target.value); setCreateError(''); setCreatedLink('') }}
              />
            </label>
            <p role="note" className="text-[12.5px] leading-[1.55] text-amber-700 dark:text-amber-300">{EDIT_SHARE_WARNING}</p>
            <label className="flex min-h-11 items-center gap-2 text-[12.5px] text-foreground">
              <input type="checkbox" className="h-4 w-4 accent-primary" checked={confirmedEdit} disabled={creating} onChange={(event) => { setConfirmedEdit(event.target.checked); setCreateError('') }} />
              <span>Tôi đã hiểu và muốn tạo link chỉnh sửa</span>
            </label>
          </div>
        )}
        {createError && <p role="alert" className="text-[12.5px] text-destructive">{createError}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            className={cn(btnPrimary, 'min-h-11 px-3')}
            disabled={creating || !online || !selectedSession || (mode === 'operator' && (!pass || !confirmedEdit))}
            aria-busy={creating}
          >
            {creating ? 'Đang tạo…' : 'Tạo link'}
          </button>
          {!openSessions.length && <span className="text-[12px] text-foreground-secondary">Mở một session trong project hiện tại rồi thử lại.</span>}
        </div>
        {createdLink && (
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
            <code className="min-w-0 break-all rounded-md bg-muted px-2.5 py-2 text-[12px] text-foreground">{createdLink}</code>
            <button type="button" className={cn(btnOutline, 'min-h-11 shrink-0 px-3')} onClick={() => void copyCreatedLink()}>Copy link</button>
          </div>
        )}
      </form>

      {listError && (
        <div className="settings-row flex-col !items-start gap-2">
          <p role="alert" className="text-[12.5px] text-destructive">{listError}</p>
          <button type="button" className={btnCompact} onClick={() => void loadShares(true)}>Tải lại share</button>
        </div>
      )}
      {loading && shares.length === 0 ? <div className="settings-row text-[12.5px] text-foreground-secondary">Đang tải share…</div> : null}
      {!loading && !listError && shares.length === 0 ? <div className="settings-row text-[12.5px] text-foreground-secondary">Chưa có session share nào.</div> : null}
      {shares.map((share) => {
        const state = shareState(share, now)
        const statusLabel = state === 'revoked' ? 'Đã thu hồi' : state === 'expired' ? 'Hết hạn' : 'Đang hoạt động'
        return (
          <div key={share.id} className="settings-row flex-col !items-stretch gap-2" data-share-status={state}>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground" title={share.sessionLabel}>{share.sessionLabel}</span>
              <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] text-foreground-secondary">{share.mode === 'operator' ? 'Chỉnh sửa' : 'Chỉ xem'}</span>
              <span className={cn('rounded-md px-2 py-0.5 text-[11px]', state === 'active' ? 'bg-primary/10 text-primary' : 'bg-muted text-foreground-secondary')} role="status">{statusLabel}</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-foreground-secondary">
              <span>{state === 'active' ? shareCountdown(share.exp, now) : statusLabel}</span>
              <span>{share.guestCount} khách đang online</span>
              {state === 'active' && confirmingRevoke !== share.id && (
                <button type="button" className={cn(btnDanger, 'min-h-11 px-3')} disabled={!!revoking} onClick={() => setConfirmingRevoke(share.id)}>Thu hồi</button>
              )}
              {confirmingRevoke === share.id && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-foreground">Thu hồi link này?</span>
                  <button type="button" className={cn(btnDanger, 'min-h-11 px-3')} disabled={revoking === share.id} onClick={() => void revoke(share.id)}>
                    {revoking === share.id ? 'Đang thu hồi…' : 'Xác nhận thu hồi'}
                  </button>
                  <button type="button" className={cn(btnCompact, 'min-h-11 px-3')} disabled={revoking === share.id} onClick={() => { setConfirmingRevoke(null); setShareErrors((current) => ({ ...current, [share.id]: '' })) }}>Hủy</button>
                </div>
              )}
            </div>
            {shareErrors[share.id] && <p role="alert" className="text-[12px] text-destructive">{shareErrors[share.id]}</p>}
          </div>
        )
      })}
    </SettingsSection>
  )
}

/** Settings → 手机连接: gateway switch, pairing QR, paired devices, project whitelist. */
export function MobileSettingsPanel() {
  const { t, i18n } = useTranslation()
  const [status, setStatus] = useState<RemoteStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [portDraft, setPortDraft] = useState('')
  const now = useNow(!!status?.pairing)
  const [projectQuery, setProjectQuery] = useState('')
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})

  const call = useCallback(async (channel: string, request?: unknown) => {
    setBusy(true)
    try {
      const next = (await ipcClient.invoke(channel, request)) as RemoteStatus
      setStatus(next)
      return next
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    let alive = true
    const load = () =>
      ipcClient
        .invoke('remote.status')
        .then((s) => alive && setStatus(s as RemoteStatus))
        .catch(() => {})
    void load()
    const timer = window.setInterval(load, POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (status) setPortDraft(String(status.port))
  }, [status?.port])

  const expiresIn = status?.pairing ? Math.max(0, Math.round((status.pairing.exp - now) / 1000)) : 0
  const expired = !!status?.pairing && expiresIn === 0
  const rtf = useMemo(() => new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' }), [i18n.language])
  const ago = (ms?: number) => {
    if (!ms) return t('settings:mobile.never')
    const s = Math.round((ms - Date.now()) / 1000)
    if (s > -60) return t('settings:mobile.justNow')
    if (s > -3600) return rtf.format(Math.round(s / 60), 'minute')
    if (s > -86400) return rtf.format(Math.round(s / 3600), 'hour')
    return rtf.format(Math.round(s / 86400), 'day')
  }

  const groups = useMemo(() => {
    const q = projectQuery.trim().toLowerCase()
    const list = (status?.trustedProjects ?? []).filter((p) => !q || p.toLowerCase().includes(q))
    return projectGroups(list, status?.projectInfo ?? {}, t('settings:mobile.temporaryChats'))
  }, [status?.trustedProjects, status?.projectInfo, projectQuery, t])

  if (!status) return <div className="text-[12.5px] text-foreground-secondary">{t('settings:mobile.loading')}</div>

  const statusLine = status.error
    ? t(status.error === 'port_in_use' ? 'settings:mobile.portInUse' : 'settings:mobile.startFailed', { port: status.port, error: status.error })
    : status.listening
      ? t('settings:mobile.listening', { port: status.port })
      : t('settings:mobile.off')

  const isOn = (p: string) => status.projects.some((x) => sameProject(x, p))
  const setGroupProjects = (paths: string[], on: boolean) => {
    const rest = status.projects.filter((x) => !paths.some((p) => sameProject(x, p)))
    void call('remote.setProjects', { projects: on ? [...rest, ...paths] : rest })
  }
  const toggleProject = (p: string, on: boolean) => {
    const next = on ? [...status.projects, p] : status.projects.filter((x) => !sameProject(x, p))
    void call('remote.setProjects', { projects: next })
  }

  return (
    <div className="space-y-8">
      <SettingsPageHeader title={t('settings:mobile.title')} description={t('settings:mobile.description')} />

      <SettingsSection title={t('settings:mobile.connection')}>
        <SettingRow label={t('settings:mobile.enable')} description={statusLine}>
          <Toggle on={status.enabled} disabled={busy} onChange={(v) => void call('remote.setEnabled', { enabled: v })} />
        </SettingRow>
        <SettingRow label={t('settings:mobile.port')} description={t('settings:mobile.portDesc')}>
          <input
            className={numberInputCls}
            inputMode="numeric"
            value={portDraft}
            aria-label={t('settings:mobile.port')}
            onChange={(e) => setPortDraft(e.target.value.replace(/\D/g, ''))}
            onBlur={() => {
              const n = Number(portDraft)
              if (n !== status.port && n >= 1024 && n <= 65535) void call('remote.setPort', { port: n })
              else setPortDraft(String(status.port))
            }}
          />
        </SettingRow>
        <SettingRow label={t('settings:mobile.addresses')} description={status.endpoints.length ? t('settings:mobile.addressesDesc') : t('settings:mobile.noAddress')}>
          <div className="flex flex-col items-end gap-0.5 text-[12px] text-foreground-secondary">
            {(status.endpointInfo ?? status.endpoints.map((url) => ({ url, kind: 'lan' as const }))).map((e) => (
              <span key={e.url} className="flex items-baseline gap-2">
                <span className="text-[11px] text-foreground-tertiary">{t(`settings:mobile.addressKind.${e.kind}`)}</span>
                <span className="font-mono">{e.url.replace(/^ws:\/\//, '')}</span>
              </span>
            ))}
          </div>
        </SettingRow>
      </SettingsSection>

      {status.listening && (
        <SettingsSection title={t('settings:mobile.pairing')} description={t('settings:mobile.pairingDesc')}>
          <div className="settings-row flex flex-wrap items-center gap-5">
            <div
              className={cn('h-[168px] w-[168px] shrink-0 rounded-md border border-border bg-white p-1.5 [&>svg]:h-full [&>svg]:w-full', expired && 'opacity-25')}
              role="img"
              aria-label={t('settings:mobile.qrLabel')}
              // QR SVG is generated in the main process by the qrcode library from our own pairing link.
              dangerouslySetInnerHTML={{ __html: status.qrSvg ?? '' }}
            />
            <div className="flex min-w-0 flex-col gap-1.5 text-[12.5px] leading-[1.6] text-foreground-secondary">
              <span className="text-[13px] text-foreground">{t('settings:mobile.scanHint')}</span>
              <span className="tabular-nums">
                {status.pairing
                  ? expired
                    ? t('settings:mobile.expired')
                    : t('settings:mobile.expiresIn', { time: `${Math.floor(expiresIn / 60)}:${String(expiresIn % 60).padStart(2, '0')}` })
                  : t('settings:mobile.noPairing')}
              </span>
              <span>{t('settings:mobile.oneTime')}</span>
              <div className="mt-1 flex gap-1">
                <button type="button" className={btnCompact} disabled={busy} onClick={() => void call('remote.regeneratePairing')}>
                  {t('settings:mobile.regenerate')}
                </button>
                {status.pairing && !expired && (
                  <button type="button" className={btnCompact} onClick={() => void navigator.clipboard.writeText(status.pairing!.link).catch(() => {})}>
                    {t('settings:mobile.copyLink')}
                  </button>
                )}
              </div>
              {status.hostKeyEphemeral && <span className="text-[12px] text-amber-700 dark:text-amber-300">{t('settings:mobile.ephemeralKey')}</span>}
            </div>
          </div>
        </SettingsSection>
      )}

      <SessionSharesSection online={status.listening} />

      <SettingsSection title={t('settings:mobile.devices')} description={status.devices.length ? undefined : t('settings:mobile.noDevices')}>
        {status.devices.map((d) => (
          <SettingRow
            key={d.id}
            label={d.name}
            description={
              d.revokedAt
                ? t('settings:mobile.revoked')
                : `${d.platform ? `${d.platform} · ` : ''}${d.online ? t('settings:mobile.online') : t('settings:mobile.lastSeen', { time: ago(d.lastSeenAt) })} · ${d.fingerprint}`
            }
          >
            <div className="flex items-center gap-1">
              {!d.revokedAt && (
                <select
                  className={cn(selectCls, 'min-w-0 py-1 text-[12px]')}
                  value={d.role}
                  aria-label={t('settings:mobile.role')}
                  onChange={(e) => void call('remote.setDeviceRole', { id: d.id, role: e.target.value })}
                >
                  <option value="operator">{t('settings:mobile.roleOperator')}</option>
                  <option value="viewer">{t('settings:mobile.roleViewer')}</option>
                </select>
              )}
              <button
                type="button"
                className={btnCompact}
                disabled={busy}
                onClick={() => void call(d.revokedAt ? 'remote.removeDevice' : 'remote.revokeDevice', { id: d.id })}
              >
                {d.revokedAt ? t('settings:mobile.forget') : t('settings:mobile.unpair')}
              </button>
            </div>
          </SettingRow>
        ))}
      </SettingsSection>

      <SettingsSection title={t('settings:mobile.projects')} description={t('settings:mobile.projectsDesc')}>
        {status.trustedProjects.length === 0 && <div className="settings-row text-[12.5px] text-foreground-secondary">{t('settings:mobile.noProjects')}</div>}
        {status.trustedProjects.length > 10 && (
          <div className="settings-row">
            <input
              className={cn(numberInputCls, 'w-full text-left')}
              placeholder={t('settings:mobile.projectSearch')}
              value={projectQuery}
              onChange={(e) => setProjectQuery(e.target.value)}
            />
          </div>
        )}
        {groups.map((g) => {
          const on = g.projects.filter((p) => isOn(p.path)).length
          // Temporary chats start folded: usually many, rarely what the phone should see.
          const open = projectQuery.trim() !== '' || (openGroups[g.key] ?? !g.temporary)
          return (
            <div key={g.key} className="settings-row block py-1">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left text-[12.5px] text-foreground-secondary hover:text-foreground"
                  onClick={() => setOpenGroups((m) => ({ ...m, [g.key]: !open }))}
                  title={g.label}
                >
                  <span className={cn('inline-block text-[10px] transition-transform', open && 'rotate-90')}>▸</span>
                  <span className={cn('truncate text-[12px]', !g.temporary && 'font-mono')}>{g.label}</span>
                  <span className="shrink-0 tabular-nums text-foreground-tertiary">
                    {on}/{g.projects.length}
                  </span>
                </button>
                <Toggle
                  on={on === g.projects.length}
                  disabled={busy}
                  onChange={(v) => setGroupProjects(g.projects.map((p) => p.path), v)}
                />
              </div>
              {open && (
                <div className="ml-4 mt-0.5 grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                  {g.projects.map((p) => (
                    <label key={p.path} className="flex cursor-pointer items-center justify-between gap-3 py-1 text-[13px]" title={p.path}>
                      <span className="truncate">{p.name}</span>
                      <Toggle on={isOn(p.path)} disabled={busy} onChange={(v) => toggleProject(p.path, v)} />
                    </label>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </SettingsSection>
    </div>
  )
}
