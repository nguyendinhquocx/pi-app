import { describe, expect, it } from 'vitest'
import {
  base64UrlEncode,
  decodeShareLink,
  encodeShareLink,
  ShareOfferSchema,
  WEB_SHARE_LINK_BASE,
  type ShareOffer,
} from '../pairing'

const shareOffer: ShareOffer = {
  v: 1,
  hostId: 'h_1',
  hostName: '桌面',
  hostPub: base64UrlEncode(new Uint8Array(32).fill(8)),
  endpoints: ['wss://lii.quoc.app/ws'],
  shareId: 'share_1',
  shareToken: 'share_tok_abcdefghijklmnop',
  sessionKey: 'session_1',
  mode: 'viewer',
  needPass: false,
  exp: 1791205800000,
  sessionLabel: 'Current session',
}

describe('share link', () => {
  it.each(['viewer', 'operator'] as const)('round-trips strict offer with sessionKey and %s wire mode', (mode) => {
    const offer = { ...shareOffer, mode, needPass: mode === 'operator' }
    const link = encodeShareLink(offer)
    expect(link.startsWith(WEB_SHARE_LINK_BASE)).toBe(true)
    expect(link.slice(WEB_SHARE_LINK_BASE.length)).not.toMatch(/[+/=]/)
    expect(decodeShareLink(`  ${link}\n`)).toEqual(offer)
  })

  it('rejects extra fields, edit without pass, and malformed links while ignoring other links', () => {
    expect(ShareOfferSchema.safeParse({ ...shareOffer, extra: true }).success).toBe(false)
    expect(ShareOfferSchema.safeParse({ ...shareOffer, mode: 'edit' }).success).toBe(false)
    expect(ShareOfferSchema.safeParse({ ...shareOffer, mode: 'operator', needPass: false }).success).toBe(false)
    expect(ShareOfferSchema.safeParse({ ...shareOffer, sessionKey: '' }).success).toBe(false)
    expect(decodeShareLink('https://example.com/#s=anything')).toBeNull()
    expect(decodeShareLink('https://li.quoc.app/#pair=anything')).toBeNull()
    expect(() => decodeShareLink(`${WEB_SHARE_LINK_BASE}%%%`)).toThrow()
    // Forgiving atob spellings must not pass as canonical base64url share payloads.
    const validPayload = encodeShareLink(shareOffer).slice(WEB_SHARE_LINK_BASE.length)
    for (const bad of [
      `${validPayload.slice(0, 4)}+${validPayload.slice(5)}`,
      `${validPayload.slice(0, 4)}/${validPayload.slice(5)}`,
      `${validPayload.slice(0, 4)} ${validPayload.slice(5)}`,
      `${validPayload}=`,
      '',
    ]) {
      expect(() => decodeShareLink(WEB_SHARE_LINK_BASE + bad)).toThrow()
    }

    const incomplete = base64UrlEncode(new TextEncoder().encode('{"v":1}'))
    expect(() => decodeShareLink(WEB_SHARE_LINK_BASE + incomplete)).toThrow()
  })
})
