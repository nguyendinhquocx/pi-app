import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { PairOffer } from '@shared/remote'
import { chooseEndpoint, chooseShareEndpoints, isShareLocalNetworkEndpoint, pagePolicy, queryLocalNetworkPermission, type LocalNetworkPermission } from '../transport/endpoint'
import { createDeviceKey, IdbDeviceKeyStore, type DeviceKeyStore } from '../transport/device-keys'
import { getOrCreateGuestKey } from '../transport/guest-keys'
import { HostConnection, type ConnState } from '../transport/host-connection'
import type { HostConnectionOptions } from '../transport/host-connection'
import { HostStore } from './host-store'
import { pairFromFragment, parsePairLink } from './pair'
import { clearGuestOffer, clearGuestTabMarker, guestTabNeedsOriginalLink, markGuestTab, parseShareFragment, readStoredShareOffer, saveGuestOffer, type GuestEntry } from './share'
import { QrScanner, qrScanSupported } from './QrScanner'
import { useWorkbench } from '../workbench/workbench-store'
import { OPEN_INSPECTOR_SETTINGS_EVENT, Workbench, applyTheme, loadTheme, type WorkbenchConnection, type WorkbenchGuest } from '../workbench/Workbench'

/**
 * Host management keeps the real HostStore/connection/pairing behavior while presenting the
 * active-host picker in the SessionRail footer. The QA preview shell is never part of this UI.
 * Pair tokens remain memory-only through the first handshake.
 */

type HostView = { hostId: string; hostName: string }
type HostStateView = { state: ConnState; detail: string | null; permissionRequired?: boolean; permissionDenied?: boolean }
type GuestStatus = {
  kind: 'ready' | 'connecting' | 'reconnecting' | 'online' | 'permission' | 'error'
  message?: string
  code?: 'wrong_pass' | 'pass_required' | 'rate_limited' | 'host_offline' | 'retry_exhausted'
  endpoint?: string
  permission?: LocalNetworkPermission
}

function initialGuestEntry(): GuestEntry {
  const hash = window.location.hash
  if (hash.startsWith('#s=')) return parseShareFragment(hash)
  // A new pair link in this tab is a deliberate operator flow, not a resumed guest offer.
  if (hash.startsWith('#pair=')) return null
  const stored = readStoredShareOffer()
  if (stored?.kind === 'offer' && chooseShareEndpoints(stored.offer.endpoints, pagePolicy()).length === 0) {
    return { kind: 'error', code: 'no_endpoint', message: 'Không có endpoint chia sẻ hợp lệ. Hãy mở lại link gốc hoặc xin link mới.' }
  }
  if (!stored && ((window.history.state as { liWebGuestShare?: boolean } | null)?.liWebGuestShare || guestTabNeedsOriginalLink())) {
    return { kind: 'error', code: 'broken_link', message: 'Tab này không có ngữ cảnh link chia sẻ. Hãy mở lại link gốc do chủ phiên gửi.' }
  }
  return stored
}

const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Accessible modal (spec T1): Escape/backdrop/close-button dismissal, focus containment and return. */
export function ModalDialog({ open, onClose, label, children }: {
  open: boolean
  onClose(): void
  label: string
  children: React.ReactNode
}) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    const panel = panelRef.current
    const trigger = document.activeElement as HTMLElement | null
    const first = panel?.querySelector<HTMLElement>(FOCUSABLE)
    if (document.activeElement === document.body || !panel?.contains(document.activeElement)) (first ?? panel)?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
        return
      }
      if (e.key !== 'Tab' || !panel) return
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
      if (focusables.length === 0) return
      const firstEl = focusables[0]
      const lastEl = focusables[focusables.length - 1]
      if (e.shiftKey && (document.activeElement === firstEl || document.activeElement === panel)) {
        e.preventDefault()
        lastEl.focus()
      } else if (!e.shiftKey && document.activeElement === lastEl) {
        e.preventDefault()
        firstEl.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      trigger?.focus?.()
    }
  }, [open, onClose])

  if (!open) return null
  return (
    <div
      className="dialog-backdrop"
      data-testid="host-dialog-backdrop"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div ref={panelRef} className="host-dialog" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        <button className="dialog-close" aria-label="Đóng" onClick={onClose}>×</button>
        {children}
      </div>
    </div>
  )
}

function GuestGate({ entry, status, pass, passOpen, onPassChange, onClosePass, onOpenPass, onConnect }: {
  entry: Exclude<GuestEntry, null>
  status: GuestStatus
  pass: string
  passOpen: boolean
  onPassChange(value: string): void
  onClosePass(): void
  onOpenPass(): void
  onConnect(): void
}) {
  if (entry.kind === 'error') {
    const title = entry.code === 'expired' ? 'Link đã hết hạn'
      : entry.code === 'revoked' ? 'Link đã bị thu hồi'
        : entry.code === 'session_deleted' ? 'Phiên đã bị xoá'
          : entry.code === 'no_endpoint' ? 'Không thể kết nối link này'
            : 'Link chia sẻ bị lỗi'
    return (
      <main className="empty-state">
        <section className="empty-state-inner" aria-labelledby="guest-error-heading">
          <h2 id="guest-error-heading">{title}</h2>
          <p role="alert">{entry.message}</p>
          <p>Hãy mở lại link gốc do chủ phiên gửi hoặc xin chủ phiên tạo link mới.</p>
        </section>
      </main>
    )
  }

  const offer = entry.offer
  const busy = status.kind === 'connecting' || status.kind === 'reconnecting'
  return (
    <main className="empty-state">
      <section className="empty-state-inner" aria-labelledby="guest-heading">
        <h2 id="guest-heading">{offer.sessionLabel || 'Phiên được chia sẻ'}</h2>
        <p>Host: <strong>{offer.hostName}</strong></p>
        <p>Chế độ: <strong>{offer.mode === 'viewer' ? 'Chỉ xem' : 'Chỉnh sửa'}</strong></p>
        {status.message && <p role={status.kind === 'error' || status.kind === 'permission' ? 'alert' : 'status'}>{status.message}</p>}
        {offer.needPass && passOpen && (
          <form onSubmit={(event) => { event.preventDefault(); onConnect() }}>
            <label htmlFor="guest-share-pass">Mật khẩu chia sẻ</label>
            <input
              id="guest-share-pass"
              type="password"
              autoComplete="current-password"
              value={pass}
              onChange={(event) => onPassChange(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClosePass() } }}
              style={{ boxSizing: 'border-box', width: '100%', minHeight: 44, margin: '6px 0 10px' }}
            />
            <button type="submit" disabled={busy || !pass} style={{ minHeight: 44 }}>
              {status.code === 'wrong_pass' ? 'Thử lại' : 'Kết nối'}
            </button>
          </form>
        )}
        {offer.needPass && !passOpen && <button type="button" onClick={onOpenPass} style={{ minHeight: 44 }}>Nhập mật khẩu</button>}
        {!offer.needPass && <button type="button" disabled={busy} onClick={onConnect} style={{ minHeight: 44 }}>
          {busy ? 'Đang kết nối…' : status.kind === 'error' || status.kind === 'permission' ? 'Kết nối lại' : offer.mode === 'viewer' ? 'Vào xem' : 'Vào chỉnh sửa'}
        </button>}
      </section>
    </main>
  )
}

export function HostManager({ keyStore, socketFactory, initialDialogOpen = false }: { keyStore?: DeviceKeyStore; socketFactory?: HostConnectionOptions['socketFactory']; initialDialogOpen?: boolean }) {
  // Use the SAME persistent key store for HostStore and createDeviceKey. A fresh Memory store
  // per render/pair would lose the private key at reload and rotate identity on every re-pair.
  const deviceKeys = useMemo(() => keyStore ?? new IdbDeviceKeyStore(), [keyStore])
  const store = useMemo(() => new HostStore(deviceKeys), [deviceKeys])
  const [hosts, setHosts] = useState<HostView[]>([])
  const [connStates, setConnStates] = useState<Record<string, HostStateView>>({})
  const [pairText, setPairText] = useState('')
  const [pairError, setPairError] = useState<string | null>(null)
  const [pairSuccess, setPairSuccess] = useState<string | null>(null)
  const [connections, setConnections] = useState<WorkbenchConnection[]>([])
  const [dialogOpen, setDialogOpen] = useState(initialDialogOpen)
  const [dialogTab, setDialogTab] = useState<'hosts' | 'pair' | 'settings'>('hosts')
  const [theme, setTheme] = useState<'light' | 'dark'>(loadTheme)
  const changeTheme = useCallback((next: 'light' | 'dark') => {
    setTheme(next)
    applyTheme(next)
  }, [])
  const [forgetTarget, setForgetTarget] = useState<string | null>(null)
  const [hostPickerOpen, setHostPickerOpen] = useState(false)
  const forgetTriggerRef = useRef<HTMLButtonElement | null>(null)
  const forgetConfirmRef = useRef<HTMLButtonElement | null>(null)
  const activeHostId = useWorkbench((s) => s.activeHostId)
  const setActiveHost = useWorkbench((s) => s.setActiveHost)
  const hostPickerRef = useRef<HTMLDivElement | null>(null)
  const hostPickerTriggerRef = useRef<HTMLButtonElement | null>(null)
  const hostMenuRef = useRef<HTMLDivElement | null>(null)
  const pairTextRef = useRef<HTMLTextAreaElement | null>(null)
  const connectionsByHost = useRef(new Map<string, HostConnection>())
  const connectionStarts = useRef(new Set<string>())
  const permissionChecks = useRef(new Set<string>())
  const mounted = useRef(true)
  const [guestEntry, setGuestEntry] = useState<GuestEntry>(initialGuestEntry)
  const [guestPass, setGuestPass] = useState('')
  const [guestPassOpen, setGuestPassOpen] = useState(() => guestEntry?.kind === 'offer' && guestEntry.offer.needPass)
  const [guestStatus, setGuestStatus] = useState<GuestStatus>({ kind: 'ready' })
  const [guestConnection, setGuestConnection] = useState<HostConnection | null>(null)
  const [guestEverOnline, setGuestEverOnline] = useState(false)
  const guestConnectionRef = useRef<HostConnection | null>(null)
  const guestAttemptRef = useRef(0)
  const guestStartingRef = useRef(false)
  const guestAutoStartedRef = useRef(false)

  const refreshHosts = useCallback(async () => {
    const list = await store.list()
    setHosts(list.map((h) => ({ hostId: h.hostId, hostName: h.hostName })))
    return list
  }, [store])

  const syncConnections = useCallback(() => {
    if (!mounted.current) return
    setConnections([...connectionsByHost.current].map(([hostId, conn]) => ({ hostId, conn })))
  }, [])

  const showLocalNetworkPermission = useCallback((hostId: string, permission: LocalNetworkPermission) => {
    const permissionDenied = permission === 'denied'
    const detail = permissionDenied
      ? 'Quyền “Mạng cục bộ” đang bị chặn. Mở Cài đặt trang cho li.quoc.app → Mạng cục bộ → Cho phép, rồi bấm Kết nối.'
      : permission === 'prompt'
        ? 'Chrome cần quyền “Mạng cục bộ” để li.quoc.app nối tới host. Bấm Kết nối và chọn Cho phép.'
        : 'Trình duyệt chưa báo trạng thái quyền Mạng cục bộ. Bấm Kết nối để thử; nếu được hỏi thì chọn Cho phép.'
    const state: ConnState = permissionDenied ? 'error' : 'idle'
    setConnStates((s) => ({ ...s, [hostId]: { state, detail, permissionRequired: true, permissionDenied } }))
    useWorkbench.getState().setConnState(hostId, state, detail)
  }, [])

  const connectHost = useCallback(
    async (hostId: string, pairToken?: string): Promise<void> => {
      if (connectionStarts.current.has(hostId)) return
      const existing = connectionsByHost.current.get(hostId)
      if (existing && existing.state !== 'closed') {
        existing.start()
        return
      }

      connectionStarts.current.add(hostId)
      try {
        if (existing) {
          existing.dispose()
          connectionsByHost.current.delete(hostId)
        }

        const record = await store.record(hostId)
        if (!record) return
        const choice = chooseEndpoint(record.endpoints, pagePolicy())
        if (!choice.ok) {
          const detail = choice.reason === 'mixed_content'
            ? 'Host chưa có wss:// — bật Tailscale Serve để kết nối từ HTTPS.'
            : 'Không có endpoint riêng/tailnet hợp lệ trong pair link.'
          setConnStates((s) => ({ ...s, [hostId]: { state: 'error', detail } }))
          // Surface the selected host's real policy failure in its own slice; never leave the
          // previous host's selected session visible while this host is unavailable.
          useWorkbench.getState().setConnState(hostId, 'error', detail)
          return
        }

        const connection: HostConnection = new HostConnection({
          endpoint: choice.endpoint,
          device: record,
          ...(socketFactory ? { socketFactory } : {}),
          ...(pairToken ? { pairToken } : {}),
          events: {
            onState: (state, detail) => {
              setConnStates((s) => ({ ...s, [hostId]: { state, detail: detail ?? null } }))
              if (state === 'online') permissionChecks.current.delete(hostId)
              if (!pagePolicy().secure || (state !== 'reconnecting' && state !== 'error') || permissionChecks.current.has(hostId)) return
              permissionChecks.current.add(hostId)
              void queryLocalNetworkPermission().then((permission) => {
                if (!mounted.current || (permission !== 'prompt' && permission !== 'denied') || connection.online || (connection.state !== 'reconnecting' && connection.state !== 'error') || connectionsByHost.current.get(hostId) !== connection) return
                // Chrome blocked the ungranted request. Stop retries and remove this object from
                // Workbench so it unwires listeners before a later Connect creates a new connection.
                connection.stop()
                connectionsByHost.current.delete(hostId)
                syncConnections()
                showLocalNetworkPermission(hostId, permission)
              }).finally(() => permissionChecks.current.delete(hostId))
            },
            onHello: (hello) => {
              // HostConnection verifies the pinned hostId before this event; persist only the
              // server-assigned device id + lastConnectedAt, never the pair token.
              void store.markConnected(hostId, hello.deviceId)
            },
          },
        })
        connectionsByHost.current.set(hostId, connection)
        syncConnections()
        connection.start()
      } finally {
        connectionStarts.current.delete(hostId)
      }
    },
    [store, socketFactory, syncConnections, showLocalNetworkPermission],
  )

  const stopGuestConnection = useCallback(() => {
    guestAttemptRef.current += 1
    guestConnectionRef.current?.dispose()
    guestConnectionRef.current = null
    guestStartingRef.current = false
    setGuestConnection(null)
  }, [])

  const endGuestContext = useCallback((code: 'expired' | 'revoked' | 'session_deleted' | 'broken_link', message: string) => {
    stopGuestConnection()
    clearGuestOffer()
    clearGuestTabMarker()
    setGuestPass('')
    setGuestEntry({ kind: 'error', code, message })
    setGuestStatus({ kind: 'error', message })
  }, [stopGuestConnection])

  const guestStatusRef = useRef(guestStatus)
  guestStatusRef.current = guestStatus

  const connectGuest = useCallback(async (explicit = false, passOverride?: string, fromIndex = 0, existingAttempt?: number) => {
    if (guestEntry?.kind !== 'offer') return
    const offer = guestEntry.offer
    const candidates = chooseShareEndpoints(offer.endpoints, pagePolicy())
    if (!candidates.length) {
      endGuestContext('broken_link', 'Link chia sẻ không có endpoint hợp lệ. Xin chủ phiên gửi link mới.')
      return
    }
    const pass = passOverride ?? guestPass
    if (offer.needPass && !pass) {
      setGuestPassOpen(true)
      setGuestStatus({ kind: 'error', code: 'pass_required', message: 'Link này cần mật khẩu. Nhập mật khẩu rồi bấm Kết nối.' })
      return
    }
    const attempt = existingAttempt ?? ++guestAttemptRef.current
    if (guestStartingRef.current) return
    // An explicit Connect resumes at the permission-gated candidate that stopped us,
    // and only that candidate counts as explicit — async failover to a LAN candidate
    // must stop at the LNA gate again instead of inheriting the earlier gesture.
    const resumeStatus = guestStatusRef.current
    const resumeEndpoint = explicit && resumeStatus.kind === 'permission' ? resumeStatus.endpoint : undefined
    const resumeIndex = resumeEndpoint ? candidates.indexOf(resumeEndpoint) : -1
    const startIndex = fromIndex > 0 ? fromIndex : Math.max(0, resumeIndex)

    const startCandidate = async (index: number): Promise<void> => {
      if (attempt !== guestAttemptRef.current || guestEntry?.kind !== 'offer') return
      const endpoint = candidates[index]
      if (!endpoint) {
        setGuestStatus({ kind: 'error', code: 'retry_exhausted', message: 'Host đang offline hoặc gateway không truy cập được. Đã thử hết endpoint; kiểm tra host/mạng rồi bấm Kết nối lại.' })
        return
      }
      guestStartingRef.current = true
      let permission: LocalNetworkPermission = 'granted'
      const needsLna = pagePolicy().secure && isShareLocalNetworkEndpoint(endpoint)
      try {
        if (needsLna) {
          permission = await queryLocalNetworkPermission()
          if (attempt !== guestAttemptRef.current) return
          if (permission === 'denied' || (!(explicit && index === startIndex) && permission !== 'granted')) {
            const message = permission === 'denied'
              ? 'Quyền “Mạng cục bộ” đang bị chặn. Cho phép truy cập mạng cục bộ trong cài đặt trang, rồi bấm Kết nối.'
              : permission === 'prompt'
                ? 'Chrome cần quyền “Mạng cục bộ”. Bấm Kết nối và chọn Cho phép; guest không tự kết nối từ link.'
                : 'Trình duyệt chưa xác nhận quyền “Mạng cục bộ”. Bấm Kết nối để thử bằng thao tác rõ ràng.'
            setGuestStatus({ kind: 'permission', message, endpoint, permission })
            return
          }
        }

        const key = getOrCreateGuestKey(offer.hostId)
        const device = { hostId: offer.hostId, hostPub: offer.hostPub, ...key }
        let connection!: HostConnection
        connection = new HostConnection({
          endpoint,
          device,
          share: { id: offer.shareId, token: offer.shareToken, ...(pass ? { pass } : {}) },
          ...(socketFactory ? { socketFactory } : {}),
          // Each endpoint gets a small retry budget. With ungranted LNA, one explicit
          // gesture gets exactly one socket attempt; failures must return to the user.
          backoff: { baseMs: 350, factor: 2, capMs: 1_000, jitter: 0, maxAttempts: needsLna && permission !== 'granted' ? 0 : 2 },
          events: {
            onState: (state, detail) => {
              if (guestConnectionRef.current !== connection || attempt !== guestAttemptRef.current) return
              if (state === 'online') {
                setGuestEverOnline(true)
                setGuestStatus({ kind: 'online', endpoint })
              } else if (state === 'connecting' || state === 'handshaking') {
                setGuestStatus({ kind: 'connecting', endpoint, message: 'Đang xác thực link chia sẻ với host…' })
              } else if (state === 'reconnecting') {
                setGuestStatus({ kind: 'reconnecting', endpoint, message: 'Mất kết nối host — đang thử lại có giới hạn…' })
              } else if (state === 'error') {
                void (async () => {
                  const code = /handshake refused: (share_[a-z_]+)/.exec(detail ?? '')?.[1]
                  if (code) {
                    connection.dispose()
                    if (guestConnectionRef.current === connection) guestConnectionRef.current = null
                  }
                  if (code === 'share_expired') {
                    endGuestContext('expired', 'Link chia sẻ đã hết hạn. Xin chủ phiên tạo link mới.')
                    return
                  }
                  if (code === 'share_revoked') {
                    endGuestContext('revoked', 'Chủ phiên đã thu hồi link chia sẻ. Xin chủ phiên gửi link mới.')
                    return
                  }
                  if (code === 'share_invalid' && offer.needPass) {
                    setGuestPass('')
                    setGuestPassOpen(true)
                    setGuestStatus({ kind: 'error', code: 'wrong_pass', message: 'Mật khẩu không đúng. Kiểm tra lại rồi thử lần nữa.' })
                    return
                  }
                  if (code === 'share_pass_required') {
                    setGuestPassOpen(true)
                    setGuestStatus({ kind: 'error', code: 'pass_required', message: 'Host yêu cầu mật khẩu. Nhập mật khẩu rồi thử lại.' })
                    return
                  }
                  if (code === 'share_rate_limited') {
                    setGuestStatus({ kind: 'error', code: 'rate_limited', message: 'Host đang giới hạn lượt thử mật khẩu. Chờ một lúc rồi bấm Kết nối lại.' })
                    return
                  }
                  if (code === 'share_invalid') {
                    endGuestContext('broken_link', 'Host từ chối link chia sẻ. Xin người gửi gửi lại link gốc.')
                    return
                  }
                  if (needsLna) {
                    const currentPermission = await queryLocalNetworkPermission()
                    if (currentPermission !== 'granted') {
                      const message = currentPermission === 'denied'
                        ? 'Quyền “Mạng cục bộ” bị chặn. Cho phép trong cài đặt trang, rồi bấm Kết nối.'
                        : 'Chrome chưa cấp quyền “Mạng cục bộ”. Bấm Kết nối để thử lại bằng thao tác rõ ràng.'
                      setGuestStatus({ kind: 'permission', message, endpoint, permission: currentPermission })
                      return
                    }
                  }
                  if (index + 1 < candidates.length) {
                    connection.dispose()
                    if (guestConnectionRef.current === connection) guestConnectionRef.current = null
                    setGuestStatus({ kind: 'reconnecting', message: 'Endpoint này không phản hồi — đang chuyển sang endpoint dự phòng…', endpoint: candidates[index + 1] })
                    window.setTimeout(() => { void startCandidate(index + 1) }, 300)
                    return
                  }
                  setGuestStatus({ kind: 'error', code: 'retry_exhausted', message: `Host offline hoặc gateway không truy cập được (${detail ?? 'kết nối thất bại'}). Đã thử hết endpoint; kiểm tra host/mạng rồi bấm Kết nối lại.` })
                })()
              }
            },
          },
        })
        guestConnectionRef.current?.dispose()
        guestConnectionRef.current = connection
        setGuestConnection(connection)
        setGuestStatus({ kind: 'connecting', endpoint, message: `Đang kết nối tới ${offer.hostName}…` })
        connection.start()
      } catch (error) {
        setGuestStatus({ kind: 'error', code: 'retry_exhausted', message: `Không tạo được kết nối guest: ${error instanceof Error ? error.message : String(error)}. Mở lại link gốc rồi thử lại.` })
      } finally {
        guestStartingRef.current = false
      }
    }

    await startCandidate(startIndex)
  }, [endGuestContext, guestEntry, guestPass, socketFactory])

  const onGuestError = useCallback((code: string, message?: string) => {
    if (code === 'share_expired') return endGuestContext('expired', 'Link chia sẻ đã hết hạn. Xin chủ phiên tạo link mới.')
    if (code === 'share_revoked') return endGuestContext('revoked', 'Chủ phiên đã thu hồi link chia sẻ. Xin chủ phiên gửi link mới.')
    if (code === 'not_found') return endGuestContext('session_deleted', 'Phiên được chia sẻ đã bị xoá khỏi host. Xin chủ phiên tạo link cho phiên còn tồn tại.')
    setGuestStatus({ kind: 'error', code: 'retry_exhausted', message: message ?? 'Không mở được phiên chia sẻ. Kiểm tra kết nối host rồi thử lại.' })
  }, [endGuestContext])

  const closeHost = useCallback((hostId: string) => {
    connectionsByHost.current.get(hostId)?.dispose()
    connectionsByHost.current.delete(hostId)
    setConnStates((s) => ({ ...s, [hostId]: { state: 'closed', detail: null } }))
    syncConnections()
  }, [syncConnections])

  useEffect(() => {
    mounted.current = true
    if (guestEntry) {
      if (window.location.hash.startsWith('#s=')) {
        history.replaceState({ ...(history.state ?? {}), liWebGuestShare: true }, '', window.location.pathname + window.location.search)
      }
      if (guestEntry.kind === 'offer' && guestEntry.source === 'fragment') {
        try {
          saveGuestOffer(guestEntry.offer)
          markGuestTab(guestEntry.offer.exp)
        } catch {
          setGuestStatus({ kind: 'error', code: 'retry_exhausted', message: 'Không thể lưu ngữ cảnh chia sẻ trong tab; hãy giữ link gốc để mở lại nếu cần.' })
        }
      } else if (guestEntry.kind === 'error') {
        clearGuestOffer()
        if (guestEntry.code !== 'broken_link') clearGuestTabMarker()
      }
      return () => {
        mounted.current = false
        guestAutoStartedRef.current = false
        guestConnectionRef.current?.dispose()
        guestConnectionRef.current = null
      }
    }

    void refreshHosts().then(async (list) => {
      // Chrome requires a user gesture for the first public→local connection while permission
      // is prompt. Never start restored host sockets on page load until that permission is granted.
      const permission = pagePolicy().secure ? await queryLocalNetworkPermission() : 'granted'
      if (!mounted.current) return
      for (const host of list) {
        if (permission === 'granted') {
          // Restore each host independently; one unreachable host never blocks the others.
          void connectHost(host.hostId)
        } else {
          showLocalNetworkPermission(host.hostId, permission)
        }
      }
    }).catch(() => undefined)

    // Pair offer pre-fill from the URL fragment; clear it immediately because the token is
    // single-use and should not survive a reload in browser history.
    const offer = pairFromFragment(window.location.hash)
    if (offer) {
      setPairText(`https://li.quoc.app/#pair=${window.location.hash.slice('#pair='.length)}`)
      setDialogTab('pair')
      setDialogOpen(true)
      history.replaceState(null, '', window.location.pathname + window.location.search)
    }

    return () => {
      mounted.current = false
      for (const conn of connectionsByHost.current.values()) conn.dispose()
      connectionsByHost.current.clear()
    }
  }, [connectHost, guestEntry, refreshHosts, showLocalNetworkPermission])

  useEffect(() => {
    if (guestEntry?.kind !== 'offer' || guestEntry.offer.needPass || guestAutoStartedRef.current) return
    guestAutoStartedRef.current = true
    void connectGuest(false)
    return () => { guestAutoStartedRef.current = false }
  }, [connectGuest, guestEntry])

  useEffect(() => {
    if (guestEntry?.kind !== 'offer') return
    const remaining = guestEntry.offer.exp - Date.now()
    if (remaining <= 0) {
      endGuestContext('expired', 'Link chia sẻ đã hết hạn. Xin chủ phiên tạo link mới.')
      return
    }
    const timer = window.setTimeout(() => endGuestContext('expired', 'Link chia sẻ đã hết hạn. Xin chủ phiên tạo link mới.'), remaining)
    return () => window.clearTimeout(timer)
  }, [endGuestContext, guestEntry])

  const doPair = useCallback(
    async (text: string) => {
      setPairError(null)
      setPairSuccess(null)
      const parsed = parsePairLink(text)
      if (!parsed.ok) {
        setPairError(parsed.error)
        return
      }
      const offer: PairOffer = parsed.offer
      try {
        await store.pairWith(offer, parsed.endpoint, (o) => createDeviceKey(deviceKeys, o))
        await refreshHosts()
        setPairText('')
        setPairSuccess(`Đã ghép nối với ${offer.hostName}. Đang xác thực host…`)
        // Pass the one-time token in memory to the first Noise-IK handshake. It is never stored.
        await connectHost(offer.hostId, offer.pairToken)
        // Handshake started: drop the user straight into the workbench.
        setDialogOpen(false)
      } catch (error) {
        setPairError(error instanceof Error ? error.message : String(error))
      }
    },
    [store, deviceKeys, refreshHosts, connectHost],
  )

  const doForget = useCallback(
    async (hostId: string) => {
      closeHost(hostId)
      await store.forget(hostId)
      if (activeHostId === hostId) setActiveHost(null)
      setConnStates((s) => {
        const { [hostId]: _removed, ...rest } = s
        void _removed
        return rest
      })
      setForgetTarget(null)
      await refreshHosts()
    },
    [activeHostId, closeHost, setActiveHost, store, refreshHosts],
  )

  const openDialog = useCallback((tab: 'hosts' | 'pair' | 'settings' = 'hosts') => {
    setHostPickerOpen(false)
    setForgetTarget(null)
    setDialogTab(tab)
    setDialogOpen(true)
  }, [])

  const closeDialog = useCallback(() => {
    setDialogOpen(false)
    setForgetTarget(null)
  }, [])

  useEffect(() => {
    if (!hostPickerOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !hostPickerRef.current?.contains(event.target)) setHostPickerOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setHostPickerOpen(false)
      hostPickerTriggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    hostMenuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus()
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [hostPickerOpen])

  useEffect(() => {
    if (dialogOpen && dialogTab === 'pair') pairTextRef.current?.focus()
  }, [dialogOpen, dialogTab])

  useEffect(() => {
    if (forgetTarget) forgetConfirmRef.current?.focus()
  }, [forgetTarget])

  const policy = pagePolicy()

  const hostStateView = useCallback((cs: HostStateView | undefined) => {
    const connecting = cs?.state === 'connecting' || cs?.state === 'handshaking' || cs?.state === 'reconnecting'
    const dotClass = cs?.permissionDenied || cs?.state === 'error' || cs?.state === 'closed' ? 'error' : cs?.state === 'online' ? 'online' : connecting || cs?.permissionRequired ? 'connecting' : ''
    const label = cs?.permissionRequired ? 'Cần quyền mạng nội bộ'
      : cs?.state === 'online' ? 'Trực tuyến'
        : cs?.state === 'reconnecting' ? 'Đang kết nối lại…'
          : cs?.state === 'connecting' || cs?.state === 'handshaking' ? 'Đang kết nối…'
            : cs?.state === 'error' ? 'Không kết nối được'
              : cs?.state === 'closed' ? 'Đã ngắt'
                : 'Chưa kết nối'
    return { dotClass, label }
  }, [])

  const hostsPanel = (
    <section className="host-dialog-section" aria-labelledby="hosts-heading">
      <h2 id="hosts-heading">Máy chủ đã ghép nối</h2>
      {hosts.length === 0 ? (
        <div className="empty">Chưa có host đã ghép nối.</div>
      ) : (
        hosts.map((host) => {
          const cs = connStates[host.hostId]
          const { dotClass, label } = hostStateView(cs)
          const online = cs?.state === 'online'
          return (
            <div key={host.hostId} className="host-row">
              <span className={`host-dot ${dotClass}`} aria-hidden="true" />
              <div className="host-main">
                <div className="host-name">{host.hostName}</div>
                {/* Online hosts stay quiet: the green dot carries the state (owner UAT 2026-11-24). */}
                {(cs?.permissionRequired || cs?.detail || (cs && cs.state !== 'online')) && (
                  <div className="host-meta" title={cs?.detail ?? undefined}>
                    {cs?.permissionRequired ? cs.detail
                      : online ? (cs?.detail ?? null)
                        : cs?.detail ? `${label} · ${cs.detail}` : label}
                  </div>
                )}
              </div>
              {!online && <button onClick={() => void connectHost(host.hostId)}>Kết nối</button>}
              {online && <button onClick={() => closeHost(host.hostId)}>Đóng tạm</button>}
              {forgetTarget === host.hostId ? (
                <div className="forget-confirm" role="alertdialog" aria-label={`Xác nhận quên ${host.hostName}`}>
                  <span className="notice">Xoá khoá thiết bị của trình duyệt này cho {host.hostName}?</span>
                  <button ref={forgetConfirmRef} className="danger" onClick={() => void doForget(host.hostId)}>Quên host</button>
                  <button onClick={() => { setForgetTarget(null); forgetTriggerRef.current?.focus() }}>Huỷ</button>
                </div>
              ) : (
                <button className="danger" aria-label={`Quên ${host.hostName}`} onClick={(event) => { forgetTriggerRef.current = event.currentTarget; setForgetTarget(host.hostId) }}>Quên</button>
              )}
            </div>
          )
        })
      )}
    </section>
  )

  const pairPanel = (
    <section className="host-dialog-section" aria-labelledby="pair-heading">
      <h2 id="pair-heading">Ghép nối host mới</h2>
      <QrScanner onResult={(text) => void doPair(text)} onError={(message) => setPairError(`Camera: ${message}`)} />
      <textarea
        ref={pairTextRef}
        value={pairText}
        onChange={(e) => setPairText(e.target.value)}
        placeholder="pidesk://pair#… hoặc https://li.quoc.app/#pair=…"
        aria-label="Pair link"
      />
      {pairError && <p className="notice error" role="alert">{pairError}</p>}
      {pairSuccess && <p className="notice success" role="status">{pairSuccess}</p>}
      <div className="pair-actions">
        <button className="primary" disabled={!pairText.trim()} onClick={() => void doPair(pairText)}>Ghép nối</button>
        {!policy.secure && <span className="notice">HTTP dev cho phép ws:// nội bộ; bản HTTPS production chỉ dùng wss:// qua Tailscale Serve.</span>}
      </div>
    </section>
  )

  const activeHost = hosts.find((host) => host.hostId === activeHostId)
  const activeConnection = connections.find((connection) => connection.hostId === activeHostId)
  const activeHostName = activeHost?.hostName ?? activeConnection?.conn.hello?.hostName ?? activeHostId ?? 'Chọn host'
  const activeHostState = hostStateView(activeHostId ? connStates[activeHostId] : undefined)

  const hostPicker = (
    <div className="host-picker" ref={hostPickerRef}>
      <button
        ref={hostPickerTriggerRef}
        className="host-trigger"
        aria-label={`Host: ${activeHostName}`}
        aria-haspopup="menu"
        aria-expanded={hostPickerOpen}
        onClick={() => setHostPickerOpen((open) => !open)}
      >
        <span className={`host-dot ${activeHostState.dotClass}`} role="img" aria-label={activeHostState.label} />
        <span className="host-label">{activeHostName}</span>
        <ChevronDown className="host-chevron" size={16} aria-hidden="true" />
      </button>
      {hostPickerOpen && (
        <div
          ref={hostMenuRef}
          className="host-menu"
          role="menu"
          aria-label="Chọn host"
          onKeyDown={(event) => {
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'))
            const current = Math.max(0, items.indexOf(document.activeElement as HTMLButtonElement))
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setHostPickerOpen(false)
              hostPickerTriggerRef.current?.focus()
            } else if (items.length && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
              event.preventDefault()
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
              items[next].focus()
            }
          }}
        >
          <p className="menu-heading">Host đã ghép</p>
          {hosts.map((host) => {
            const state = connStates[host.hostId]
            const { dotClass, label } = hostStateView(state)
            return (
              <button
                key={host.hostId}
                className="host-option"
                role="menuitemradio"
                aria-checked={host.hostId === activeHostId}
                onClick={() => {
                  // Deliberate selection: persists li-web-last-host (auto-selection must not).
                  useWorkbench.getState().chooseHost(host.hostId)
                  void connectHost(host.hostId)
                  setHostPickerOpen(false)
                  hostPickerTriggerRef.current?.focus()
                }}
              >
                <span className={`host-dot ${dotClass}`} aria-hidden="true" />
                <span className="host-option-copy">
                  <strong>{host.hostName}</strong>
                  {!(state?.state === 'online' && !state?.detail && !state?.permissionRequired) && (
                    <small>{state?.permissionRequired ? state.detail : state?.state === 'online' ? (state?.detail ?? null) : state?.detail ? `${label} · ${state.detail}` : label}</small>
                  )}
                </span>
              </button>
            )
          })}
          <button className="menu-add" role="menuitem" onClick={() => { hostPickerTriggerRef.current?.focus(); openDialog('settings') }}>
            Cài đặt
          </button>
          <button className="menu-add" role="menuitem" onClick={() => {
            setHostPickerOpen(false)
            hostPickerTriggerRef.current?.focus()
            window.dispatchEvent(new Event(OPEN_INSPECTOR_SETTINGS_EVENT))
          }}>
            Cài đặt phiên
          </button>
          <button className="menu-add" role="menuitem" onClick={() => { hostPickerTriggerRef.current?.focus(); openDialog('pair') }}>
            + Thêm host
          </button>
        </div>
      )}
    </div>
  )

  const connected = connections.length > 0
  const localNetworkPermissionNeeded = hosts.some((host) => connStates[host.hostId]?.permissionRequired)
  const localNetworkPermissionDenied = hosts.some((host) => connStates[host.hostId]?.permissionDenied)
  const settingsPanel = (
    <div className="host-settings">
      <div className="settings-row">
        <span>Giao diện</span>
        <div className="settings-theme-choice" role="radiogroup" aria-label="Giao diện">
          <button type="button" role="radio" aria-checked={theme === 'light'} onClick={() => changeTheme('light')}>Sáng</button>
          <button type="button" role="radio" aria-checked={theme === 'dark'} onClick={() => changeTheme('dark')}>Tối</button>
        </div>
      </div>
    </div>
  )
  const dialogBody = dialogTab === 'hosts' ? hostsPanel : dialogTab === 'pair' ? pairPanel : settingsPanel

  if (guestEntry) {
    if (guestEntry.kind === 'offer' && guestConnection && guestEverOnline) {
      const guest: WorkbenchGuest = {
        sessionKey: guestEntry.offer.sessionKey,
        sessionLabel: guestEntry.offer.sessionLabel,
        mode: guestEntry.offer.mode,
        status: guestStatus,
        passRequired: guestEntry.offer.needPass && guestStatus.kind === 'error' &&
          (guestStatus.code === 'wrong_pass' || guestStatus.code === 'pass_required' || guestStatus.code === 'rate_limited') && guestPassOpen,
        passValue: guestPass,
        onPassChange: setGuestPass,
        onConnectWithPass: (pass) => { void connectGuest(true, pass) },
        onInvalid: onGuestError,
        onReconnect: () => {
          if (guestConnection.state === 'error' && guestStatus.kind !== 'permission') guestConnection.start()
          else void connectGuest(true, guestPass)
        },
      }
      return <div className="li-web-root connected"><Workbench connections={[{ hostId: guestEntry.offer.hostId, conn: guestConnection }]} guest={guest} /></div>
    }
    return (
      <div className="li-web-root empty-root">
        <GuestGate
          entry={guestEntry}
          status={guestStatus}
          pass={guestPass}
          passOpen={guestPassOpen}
          onPassChange={setGuestPass}
          onClosePass={() => { setGuestPassOpen(false); setGuestPass('') }}
          onOpenPass={() => setGuestPassOpen(true)}
          onConnect={() => void connectGuest(true, guestPass)}
        />
      </div>
    )
  }

  return (
    <div className={connected ? 'li-web-root connected' : 'li-web-root empty-root'}>
      {connected ? (
        <Workbench connections={connections} hostPicker={hostPicker} />
      ) : (
        <main className="empty-state">
          <div className="empty-state-inner">
            <h2>{hosts.length === 0 ? 'Chưa có host được ghép nối' : 'Host chưa kết nối'}</h2>
            <p>{hosts.length === 0 ? 'Thêm một host LiX để mở phiên và tiếp tục công việc.' : localNetworkPermissionDenied ? 'Quyền Mạng cục bộ đang bị chặn. Mở Cài đặt trang cho li.quoc.app → Mạng cục bộ → Cho phép, rồi mở Quản lý host và bấm Kết nối.' : localNetworkPermissionNeeded ? 'Host cần quyền Mạng cục bộ. Mở Quản lý host, bấm Kết nối và nếu trình duyệt hỏi thì chọn Cho phép.' : 'Một host đã ghép nối nhưng chưa kết nối được. Mở quản lý host để thử lại.'}</p>
            <button type="button" onClick={() => openDialog(hosts.length === 0 ? 'pair' : 'hosts')}>
              {hosts.length === 0 ? 'Thêm host' : 'Quản lý host'}
            </button>
          </div>
        </main>
      )}
      <ModalDialog open={dialogOpen} onClose={closeDialog} label="Hosts & ghép nối">
        <div className="host-manager-panel">
          <h2 className="host-dialog-title">Host</h2>
          <div
            className="dialog-tabs"
            role="tablist"
            aria-label="Quản lý host"
            onKeyDown={(event) => {
              const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
              const current = tabs.indexOf(event.target as HTMLButtonElement)
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
              tabs[next].focus()
              setDialogTab((['hosts', 'pair', 'settings'] as const)[next])
            }}
          >
            <button id="host-tab-list" type="button" role="tab" aria-controls="host-tab-panel" aria-selected={dialogTab === 'hosts'} tabIndex={dialogTab === 'hosts' ? 0 : -1} onClick={() => setDialogTab('hosts')}>Đã ghép nối</button>
            <button id="host-tab-pair" type="button" role="tab" aria-controls="host-tab-panel" aria-selected={dialogTab === 'pair'} tabIndex={dialogTab === 'pair' ? 0 : -1} onClick={() => setDialogTab('pair')}>Ghép nối mới</button>
            <button id="host-tab-settings" type="button" role="tab" aria-controls="host-tab-panel" aria-selected={dialogTab === 'settings'} tabIndex={dialogTab === 'settings' ? 0 : -1} onClick={() => setDialogTab('settings')}>Cài đặt</button>
          </div>
          <div id="host-tab-panel" className="dialog-body" role="tabpanel" tabIndex={0} aria-labelledby={dialogTab === 'hosts' ? 'host-tab-list' : dialogTab === 'pair' ? 'host-tab-pair' : 'host-tab-settings'}>
            {dialogBody}
          </div>
        </div>
      </ModalDialog>
    </div>
  )
}
