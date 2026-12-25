import { decodeShareLink, ShareOfferSchema, WEB_SHARE_LINK_BASE, type ShareOffer } from '@shared/remote'
import { chooseShareEndpoints, pagePolicy, type EndpointPolicy } from '../transport/endpoint'

export const GUEST_OFFER_STORAGE_KEY = 'li-web-guest-share-offer'
const GUEST_TAB_MARKER_KEY = 'li-web-guest-tab-marker'

export type GuestEntry =
  | { kind: 'offer'; offer: ShareOffer; source: 'fragment' | 'session' }
  | { kind: 'error'; code: 'broken_link' | 'expired' | 'revoked' | 'session_deleted' | 'no_endpoint'; message: string }
  | null

export function parseShareFragment(hash: string, now = Date.now(), policy: EndpointPolicy = pagePolicy()): GuestEntry {
  if (!hash.startsWith('#s=')) return null
  try {
    const offer = decodeShareLink(`${WEB_SHARE_LINK_BASE}${hash.slice(3)}`)
    if (!offer) return { kind: 'error', code: 'broken_link', message: 'Đây không phải link chia sẻ hợp lệ. Xin người gửi gửi lại link gốc.' }
    if (offer.exp <= now) return { kind: 'error', code: 'expired', message: 'Link chia sẻ đã hết hạn. Xin chủ phiên tạo link mới.' }
    if (chooseShareEndpoints(offer.endpoints, policy).length === 0) {
      return { kind: 'error', code: 'no_endpoint', message: 'Link không có endpoint kết nối hợp lệ cho trang này. Xin chủ phiên tạo link mới.' }
    }
    return { kind: 'offer', offer, source: 'fragment' }
  } catch {
    return { kind: 'error', code: 'broken_link', message: 'Link chia sẻ bị hỏng. Xin người gửi gửi lại link gốc.' }
  }
}

/** Share offers are tab-scoped and intentionally omit the password/passphrase. */
export function readStoredShareOffer(storage: Pick<Storage, 'getItem'> = sessionStorage, now = Date.now()): GuestEntry {
  let raw: string | null
  try {
    raw = storage.getItem(GUEST_OFFER_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const offer = ShareOfferSchema.parse(JSON.parse(raw))
    if (offer.exp <= now) return { kind: 'error', code: 'expired', message: 'Link chia sẻ đã hết hạn. Xin chủ phiên tạo link mới.' }
    return { kind: 'offer', offer, source: 'session' }
  } catch {
    return { kind: 'error', code: 'broken_link', message: 'Thông tin chia sẻ trong tab không còn hợp lệ. Hãy mở lại link gốc.' }
  }
}

export function saveGuestOffer(offer: ShareOffer, storage: Pick<Storage, 'setItem'> = sessionStorage): void {
  storage.setItem(GUEST_OFFER_STORAGE_KEY, JSON.stringify(ShareOfferSchema.parse(offer)))
}

/** Tab-scoped non-secret expiry marker: only THIS tab (same-tab reload on the scrubbed URL)
 * treats a missing stored offer as a guest-recovery case. Fresh tabs have an empty
 * sessionStorage and restore paired hosts normally — never block operator entry. */
export function markGuestTab(exp: number, storage: Pick<Storage, 'setItem'> = sessionStorage): void {
  storage.setItem(GUEST_TAB_MARKER_KEY, String(exp))
}

export function guestTabNeedsOriginalLink(storage: Pick<Storage, 'getItem' | 'removeItem'> = sessionStorage, now = Date.now()): boolean {
  try {
    const raw = storage.getItem(GUEST_TAB_MARKER_KEY)
    if (!raw) return false
    const exp = Number(raw)
    if (!Number.isSafeInteger(exp) || exp <= now) {
      storage.removeItem(GUEST_TAB_MARKER_KEY)
      return false
    }
    return true
  } catch {
    return false
  }
}

export function clearGuestTabMarker(storage: Pick<Storage, 'removeItem'> = sessionStorage): void {
  try { storage.removeItem(GUEST_TAB_MARKER_KEY) } catch { /* private mode / unavailable storage */ }
}

export function clearGuestOffer(storage: Pick<Storage, 'removeItem'> = sessionStorage): void {
  try { storage.removeItem(GUEST_OFFER_STORAGE_KEY) } catch { /* private mode / unavailable storage */ }
}
