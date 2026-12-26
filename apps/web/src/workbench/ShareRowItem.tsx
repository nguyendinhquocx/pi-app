import { useState } from 'react'
import type { ShareSummary } from '@shared/remote'

export const shareModeLabel = (mode: ShareSummary['mode']): string => (mode === 'viewer' ? 'Chỉ xem' : 'Chỉnh sửa')

/** Coarse remaining time; the caller ticks `now` locally, the host is never polled for it. */
export function formatShareRemaining(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes >= 24 * 60) return `còn ${Math.floor(minutes / (24 * 60))} ngày`
  if (minutes >= 60) return `còn ${Math.floor(minutes / 60)} giờ`
  return `còn ${Math.max(1, minutes)} phút`
}

/** One live guest link with in-place revoke confirmation (session dialog and host-wide list). */
export function ShareRowItem({ share, now, title, online, busy, revoking, error, autoFocus, onRevoke }: {
  share: ShareSummary
  now: number
  /** Session name; omitted inside the per-session dialog. */
  title?: string
  online: boolean
  busy: boolean
  revoking: boolean
  error?: string
  autoFocus?: boolean
  onRevoke(): void
}) {
  const [confirming, setConfirming] = useState(false)
  const mode = shareModeLabel(share.mode)
  return (
    <li className="share-row">
      {title && <strong className="share-row-title">{title}</strong>}
      <div className="share-row-line">
        <span className="share-row-mode">{mode}</span>
        <span className="share-row-meta">{formatShareRemaining(share.exp - now)}</span>
        {!confirming && (
          <button type="button" className="share-text-button" data-autofocus={autoFocus || undefined} disabled={!online || busy} aria-label={`Thu hồi link ${mode}`} onClick={() => setConfirming(true)}>Thu hồi</button>
        )}
      </div>
      {share.guestCount > 0 && <span className="share-row-meta">{share.guestCount} khách đang xem</span>}
      {confirming && (
        <div className="share-confirm" role="group" aria-label={`Xác nhận thu hồi link ${mode}`}>
          <span>Thu hồi và ngắt khách?</span>
          <button type="button" className="share-text-button" autoFocus onClick={() => setConfirming(false)}>Huỷ</button>
          <button type="button" className="share-text-button danger-text" disabled={!online || busy} aria-busy={revoking} onClick={onRevoke}>{revoking ? 'Đang thu hồi…' : 'Thu hồi'}</button>
        </div>
      )}
      {error && <p className="notice error" role="alert">{error}</p>}
    </li>
  )
}
