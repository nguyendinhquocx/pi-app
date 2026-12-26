import { useCallback, useEffect, useRef, useState } from 'react'
import { SHARE_PASS_MIN_LENGTH, SHARE_PUBLIC_FEATURE, SHARE_TAILNET_FEATURE, type ShareSummary } from '@shared/remote'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import { ModalDialog } from '../hosts/ModalDialog'
import { DisconnectedError, RpcRejectedError, type HostConnection } from '../transport/host-connection'
import { ShareRowItem, shareModeLabel } from './ShareRowItem'

type View = 'loading' | 'create' | 'list' | 'result'
type Mode = ShareSummary['mode']
type Minutes = 60 | 1440 | 10080

const EXPIRY: { value: Minutes; label: string }[] = [
  { value: 60, label: '1 giờ' },
  { value: 1440, label: '24 giờ' },
  { value: 10080, label: '7 ngày' },
]
const OFFLINE = 'Mất kết nối — đang thử lại…'
const UNCERTAIN = 'Chưa rõ link đã tạo chưa. Nó có thể hiện muộn; thấy link lạ thì thu hồi.'
const LIST_REFRESH_MS = 5000

/** The guest page follows the theme the owner is using; a query keeps older links parsable. */
const withTheme = (link: string): string =>
  link.replace('/#s=', `/?t=${document.documentElement.classList.contains('dark') ? 'dark' : 'light'}#s=`)

export const isLiveShare = (share: ShareSummary, now: number): boolean => share.revokedAt === undefined && share.exp > now

/** Known host refusals in plain words; anything else gets the action's own short sentence. */
function errorText(error: unknown, fallback: string): string {
  if (error instanceof RpcRejectedError) {
    if (error.rpcError.message === 'share_quota') return 'Đã đủ 20 link. Thu hồi bớt rồi tạo tiếp.'
    if (error.rpcError.message === 'device_not_operator') return 'Thiết bị này không còn quyền tạo link.'
    if (error.rpcError.message === 'no_web_endpoint') return 'Máy này chưa có đường kết nối cho link chia sẻ.'
    if (error.rpcError.code === 'rate_limited') return 'Tạo quá nhanh. Thử lại sau một phút.'
  }
  return fallback
}

/** The request may have reached the host: never retry on the owner's behalf. */
const isUncertain = (error: unknown): boolean =>
  error instanceof DisconnectedError || (error instanceof Error && !(error instanceof RpcRejectedError) && /timed out/.test(error.message))

/**
 * Per-session share sheet: create, one-time result, live links. The link and password live only
 * in component state and are dropped with it; nothing is stored or logged.
 */
export function ShareDialog({ conn, sessionKey, title, hadShare, onClose, onShares, onSessionGone }: {
  conn: HostConnection
  sessionKey: string
  title: string
  /** The rail showed a live link when the dialog was opened. */
  hadShare: boolean
  onClose(): void
  onShares(shares: ShareSummary[]): void
  /** The session was deleted elsewhere: the owner surface reports it and closes the sheet. */
  onSessionGone(): void
}) {
  const features = conn.hello?.features ?? []
  const isPublic = features.includes(SHARE_PUBLIC_FEATURE)
  const reachable = isPublic || features.includes(SHARE_TAILNET_FEATURE)
  const target = normalizeSessionFileKey(sessionKey)

  const [view, setView] = useState<View>('loading')
  const [online, setOnline] = useState(conn.online)
  const [shares, setShares] = useState<ShareSummary[]>([])
  const [now, setNow] = useState(Date.now())
  const [mode, setMode] = useState<Mode>('viewer')
  const [minutes, setMinutes] = useState<Minutes>(1440)
  const [pass, setPass] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [result, setResult] = useState<{ link: string; mode: Mode; minutes: Minutes } | null>(null)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [taken, setTaken] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<View>('loading')
  viewRef.current = view
  const uncertainRef = useRef(false)
  const creatingRef = useRef(false)
  const aliveRef = useRef(true)
  /** Bumped by every list request and mutation; an older response is dropped. */
  const listSeqRef = useRef(0)

  const live = shares.filter((share) => normalizeSessionFileKey(share.sessionKey) === target && isLiveShare(share, now))

  const apply = useCallback((all: ShareSummary[]) => {
    setShares(all)
    setNow(Date.now())
    onShares(all)
    return all.filter((share) => normalizeSessionFileKey(share.sessionKey) === target && isLiveShare(share, Date.now()))
  }, [onShares, target])

  const refresh = useCallback(async () => {
    const seq = ++listSeqRef.current
    const listed = await conn.request('share.list', {})
    if (!aliveRef.current || seq !== listSeqRef.current) return null
    return apply(listed.shares)
  }, [apply, conn])

  useEffect(() => {
    aliveRef.current = true
    const unsubscribe = conn.subscribeState((state) => {
      setOnline(state === 'online')
      if (state === 'online' && viewRef.current === 'list') void refresh().catch(() => undefined)
    })
    void refresh()
      .then((mine) => {
        if (!aliveRef.current || mine === null) return
        if (mine.length > 0) setView('list')
        else {
          if (hadShare) setNote('Không còn link nào.')
          setView('create')
        }
      })
      .catch((e) => {
        if (!aliveRef.current) return
        // Offline already has its own line.
        if (conn.online) setError(errorText(e, 'Không tải được danh sách link.'))
        setView('create')
      })
    return () => {
      aliveRef.current = false
      unsubscribe()
    }
  }, [conn, hadShare, refresh])

  useEffect(() => {
    if (view !== 'list') return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    const poll = setInterval(() => { if (conn.online) void refresh().catch(() => undefined) }, LIST_REFRESH_MS)
    return () => { clearInterval(tick); clearInterval(poll) }
  }, [conn, refresh, view])

  // Links that ended elsewhere: go back to the form, unless a late create may still land.
  useEffect(() => {
    if (view === 'list' && live.length === 0 && !uncertainRef.current) {
      setNote('Không còn link nào.')
      setView('create')
    }
  }, [live.length, view])

  // Initial focus follows the job of each screen; the shell would otherwise park it on "×".
  useEffect(() => {
    const timer = setTimeout(() => bodyRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus(), 0)
    return () => clearTimeout(timer)
  }, [view])

  const requestCloseRef = useRef<() => void>(() => undefined)
  requestCloseRef.current = () => {
    if (creatingRef.current) return
    if (view === 'result' && !taken && !confirmClose) setConfirmClose(true)
    else onClose()
  }
  const requestClose = useCallback(() => requestCloseRef.current(), [])

  const openCreate = () => {
    uncertainRef.current = false
    setMode('viewer')
    setMinutes(1440)
    setPass('')
    setShowPass(false)
    setError(null)
    setNote(null)
    setView('create')
  }

  const passShort = mode === 'operator' && pass.length < SHARE_PASS_MIN_LENGTH

  const create = async () => {
    if (creatingRef.current || passShort || !conn.online) return
    creatingRef.current = true
    setCreating(true)
    setError(null)
    setNote(null)
    try {
      const made = await conn.request('share.create', { sessionKey, mode, expMinutes: minutes, ...(mode === 'operator' ? { pass } : {}) })
      if (!aliveRef.current) return
      listSeqRef.current++
      apply([made.share, ...shares.filter((share) => share.id !== made.share.id)])
      setPass('')
      setResult({ link: withTheme(made.link), mode, minutes })
      setCopied(false)
      setCopyFailed(false)
      setTaken(false)
      setConfirmClose(false)
      setView('result')
    } catch (e) {
      if (!aliveRef.current) return
      if (isUncertain(e)) {
        uncertainRef.current = true
        setNote(UNCERTAIN)
        setView('list')
        void refresh().catch(() => undefined)
      } else if (e instanceof RpcRejectedError && e.rpcError.message === 'session_not_found') {
        onSessionGone()
      } else {
        setError(errorText(e, 'Không tạo được link. Thử lại.'))
      }
    } finally {
      creatingRef.current = false
      if (aliveRef.current) setCreating(false)
    }
  }

  const revoke = async (shareId: string) => {
    if (revokingId) return
    setRevokingId(shareId)
    setRowErrors({})
    try {
      const answer = await conn.request('share.revoke', { shareId })
      if (!answer.ok) {
        setRowErrors({ [shareId]: 'Link không còn hoặc đã được thu hồi.' })
        return
      }
      if (!aliveRef.current) return
      listSeqRef.current++
      const mine = apply(shares.map((share) => (share.id === shareId ? { ...share, revokedAt: Date.now() } : share)))
      if (mine.length === 0) openCreate()
      void refresh().catch(() => undefined)
    } catch (e) {
      if (aliveRef.current) setRowErrors({ [shareId]: errorText(e, 'Không thu hồi được link. Thử lại.') })
    } finally {
      if (aliveRef.current) setRevokingId(null)
    }
  }

  const copy = async () => {
    if (!result) return
    try {
      await navigator.clipboard.writeText(result.link)
      setCopied(true)
      setCopyFailed(false)
      setTaken(true)
      setConfirmClose(false)
      setTimeout(() => { if (aliveRef.current) setCopied(false) }, 2000)
    } catch {
      setCopyFailed(true)
    }
  }

  const send = async () => {
    if (!result) return
    try {
      await navigator.share({ url: result.link })
      setTaken(true)
      setConfirmClose(false)
    } catch {
      // Cancelled or unsupported: the link stays on screen.
    }
  }

  const heading = view === 'result' ? 'Link đã sẵn sàng' : `Chia sẻ "${title}"`
  const tailnetOnly = reachable && !isPublic && <p className="share-note">Chỉ mở được trong tailnet</p>

  return (
    <ModalDialog open onClose={requestClose} label={heading}>
      <h2 className="host-dialog-title share-title">{heading}</h2>
      <div className="dialog-body share-body" ref={bodyRef}>
        {!online && <p className="share-note" role="status">{OFFLINE}</p>}
        {!reachable ? (
          <p className="share-note">Máy này chưa có đường kết nối cho link chia sẻ.</p>
        ) : view === 'loading' ? (
          <p className="share-note" role="status">Đang tải…</p>
        ) : view === 'create' ? (
          <form className="share-form" onSubmit={(event) => { event.preventDefault(); void create() }}>
            {note && <p className="share-note" role="status">{note}</p>}
            <fieldset className="share-choices" aria-label="Quyền" disabled={creating}>
              {(['viewer', 'operator'] as const).map((value) => (
                <label key={value} className="share-choice">
                  <input type="radio" name="share-mode" checked={mode === value} data-autofocus={value === 'viewer' || undefined} onChange={() => { setMode(value); setError(null) }} />
                  <span>{shareModeLabel(value)}</span>
                </label>
              ))}
            </fieldset>
            <fieldset className="share-field" disabled={creating}>
              <legend>Hết hạn sau</legend>
              <div className="share-choices">
                {EXPIRY.map((option) => (
                  <label key={option.value} className="share-choice">
                    <input type="radio" name="share-expiry" checked={minutes === option.value} onChange={() => setMinutes(option.value)} />
                    <span>{option.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            {mode === 'operator' && (
              <div className="share-field">
                <div className="share-field-head">
                  <label htmlFor="share-pass">Mật khẩu</label>
                  <button type="button" className="share-text-button" aria-pressed={showPass} onClick={() => setShowPass((v) => !v)}>{showPass ? 'Ẩn' : 'Hiện'}</button>
                </div>
                <input id="share-pass" className="share-input" type={showPass ? 'text' : 'password'} autoComplete="new-password" maxLength={200} value={pass} disabled={creating} onChange={(event) => setPass(event.target.value)} />
                {pass.length > 0 && passShort && <p className="share-note">Tối thiểu {SHARE_PASS_MIN_LENGTH} ký tự</p>}
                <p className="share-note" role="note">Người có link và mật khẩu có thể ra lệnh agent đọc, sửa file và chạy lệnh trên máy này.</p>
              </div>
            )}
            {tailnetOnly}
            {error && <p className="notice error" role="alert">{error}</p>}
            <button type="submit" className="share-primary" disabled={creating || passShort || !online} aria-busy={creating}>
              {creating ? 'Đang tạo…' : mode === 'operator' ? 'Tạo link chỉnh sửa' : 'Tạo link'}
            </button>
          </form>
        ) : view === 'result' && result ? (
          <div className="share-form">
            <p className="share-link">{result.link}</p>
            <div className="share-actions">
              <button type="button" className="share-primary" data-autofocus onClick={() => void copy()}>{copied ? 'Đã copy' : 'Copy link'}</button>
              {typeof navigator.share === 'function' && <button type="button" className="share-text-button" onClick={() => void send()}>Gửi…</button>}
            </div>
            <span className="share-sr" aria-live="polite">{copied ? 'Đã copy' : ''}</span>
            {copyFailed && <p className="notice error" role="alert">Không copy được, hãy bôi đen link và copy tay.</p>}
            <p className="share-note">{shareModeLabel(result.mode)} · hết hạn sau {EXPIRY.find((o) => o.value === result.minutes)!.label}</p>
            <p className="share-note">Link chỉ hiện một lần.</p>
            {result.mode === 'operator' && <p className="share-note">Gửi mật khẩu bằng kênh khác.</p>}
            {tailnetOnly}
            {confirmClose ? (
              <div className="share-confirm" role="group" aria-label="Xác nhận đóng">
                <span>Link chưa được copy. Đóng luôn?</span>
                <button type="button" className="share-text-button" autoFocus onClick={() => setConfirmClose(false)}>Quay lại</button>
                <button type="button" className="share-text-button" onClick={onClose}>Đóng</button>
              </div>
            ) : (
              <div className="share-footer">
                <button type="button" className="share-text-button" onClick={() => { if (taken) { setResult(null); setView('list') } else setConfirmClose(true) }}>Xong</button>
              </div>
            )}
          </div>
        ) : (
          <div className="share-form">
            {note && <p className="share-note" role="status">{note}</p>}
            <ul className="share-list">
              {live.map((share, index) => (
                <ShareRowItem key={share.id} share={share} now={now} online={online} busy={revokingId !== null} revoking={revokingId === share.id} error={rowErrors[share.id]} autoFocus={index === 0} onRevoke={() => void revoke(share.id)} />
              ))}
            </ul>
            <div className="share-actions">
              <button type="button" className="share-text-button" disabled={!online} onClick={openCreate}>Tạo link mới</button>
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  )
}
