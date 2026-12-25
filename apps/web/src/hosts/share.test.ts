import { afterEach, describe, expect, it } from 'vitest'
import { encodeShareLink, type ShareOffer } from '@shared/remote'
import { clearGuestOffer, clearGuestTabMarker, guestTabNeedsOriginalLink, GUEST_OFFER_STORAGE_KEY, markGuestTab, parseShareFragment, readStoredShareOffer, saveGuestOffer } from './share'

const offer: ShareOffer = {
  v: 1,
  hostId: 'host_guest',
  hostName: 'Guest Host',
  hostPub: 'a'.repeat(43),
  endpoints: ['wss://lii.quoc.app/ws', 'wss://desk.tail1234.ts.net/ws'],
  shareId: 'share_1',
  shareToken: 'share-token-abcdefghijklmnop',
  sessionKey: 'project/session.jsonl',
  mode: 'operator',
  needPass: true,
  exp: 2_000_000_000_000,
  sessionLabel: 'Release session',
}

const storage = {
  getItem: (key: string) => sessionStorage.getItem(key),
  setItem: (key: string, value: string) => sessionStorage.setItem(key, value),
  removeItem: (key: string) => sessionStorage.removeItem(key),
}

afterEach(() => { clearGuestOffer(storage); clearGuestTabMarker(localStorage) })

describe('web guest share context', () => {
  it('parses a valid #s fragment and retains the complete re-handshake offer', () => {
    const fragment = new URL(encodeShareLink(offer)).hash
    const parsed = parseShareFragment(fragment, 1_900_000_000_000, { secure: true })
    expect(parsed).toMatchObject({ kind: 'offer', source: 'fragment', offer })
    if (parsed?.kind === 'offer') saveGuestOffer(parsed.offer, storage)
    const stored = readStoredShareOffer(storage, 1_900_000_000_000)
    expect(stored).toMatchObject({ kind: 'offer', source: 'session', offer })
    expect(sessionStorage.getItem(GUEST_OFFER_STORAGE_KEY)).toContain(offer.shareToken)
    expect(sessionStorage.getItem(GUEST_OFFER_STORAGE_KEY)).not.toContain('pass')
  })

  it('distinguishes malformed, expired, and endpoint-less guest offers', () => {
    expect(parseShareFragment('#s=not+base64', 1, { secure: true })).toMatchObject({ kind: 'error', code: 'broken_link' })
    expect(parseShareFragment(new URL(encodeShareLink({ ...offer, exp: 99 })).hash, 100, { secure: true })).toMatchObject({ kind: 'error', code: 'expired' })
    expect(parseShareFragment(new URL(encodeShareLink({ ...offer, endpoints: ['ws://example.com:47900'] })).hash, 1, { secure: true })).toMatchObject({ kind: 'error', code: 'no_endpoint' })
  })

  it('scopes the missing-context marker to the tab (sessionStorage), never the whole origin', () => {
    markGuestTab(2_000, sessionStorage)
    expect(guestTabNeedsOriginalLink(sessionStorage, 1_000)).toBe(true)
    expect(guestTabNeedsOriginalLink(sessionStorage, 2_001)).toBe(false)
    expect(localStorage.getItem('li-web-guest-tab-marker')).toBeNull()
    // Defaults are tab-scoped too: a fresh tab (empty sessionStorage) must not see the marker.
    markGuestTab(2_000)
    expect(guestTabNeedsOriginalLink(sessionStorage, 1_000)).toBe(true)
    expect(guestTabNeedsOriginalLink(localStorage, 1_000)).toBe(false)
    sessionStorage.clear()
    expect(guestTabNeedsOriginalLink(sessionStorage, 1_000)).toBe(false)
  })

  it('clears an expired stored offer and rejects malformed tab state', () => {
    saveGuestOffer({ ...offer, exp: 99 }, storage)
    expect(readStoredShareOffer(storage, 100)).toMatchObject({ kind: 'error', code: 'expired' })
    sessionStorage.setItem(GUEST_OFFER_STORAGE_KEY, '{bad')
    expect(readStoredShareOffer(storage, 100)).toMatchObject({ kind: 'error', code: 'broken_link' })
  })
})
