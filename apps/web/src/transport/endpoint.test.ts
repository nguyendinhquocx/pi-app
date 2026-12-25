import { describe, expect, it, vi } from 'vitest'
import { decodePairLink, encodeWebPairLink } from '@shared/remote'
import { chooseEndpoint, chooseShareEndpoint, chooseShareEndpoints, isShareLocalNetworkEndpoint, pagePolicy, queryLocalNetworkPermission } from './endpoint'

describe('endpoint policy (spec T3)', () => {
  const WSS_SERVE = 'wss://pc.tail1234.ts.net/ws'
  const WS_CGNAT = 'ws://100.64.0.2:47900/ws'
  const WSS_CGNAT = 'wss://100.64.0.2:8443/ws'
  const WS_PUBLIC = 'ws://example.com:47900' // public host → shared guard rejects
  const WSS_PUBLIC = 'wss://li.quoc.app/ws' // public host → shared guard rejects

  it('HTTPS page: wss only; ws endpoints are refused as mixed content', () => {
    const policy = { secure: true }
    expect(chooseEndpoint([WSS_SERVE], policy)).toEqual({ ok: true, endpoint: WSS_SERVE })
    const r = chooseEndpoint([WS_CGNAT], policy)
    expect(r).toEqual({ ok: false, reason: 'mixed_content' })
    // Mixed list: wss preferred, ws never selected on HTTPS.
    expect(chooseEndpoint([WS_CGNAT, WSS_SERVE, WS_CGNAT], policy)).toEqual({ ok: true, endpoint: WSS_SERVE })
  })

  it('HTTPS page: Serve-shaped wss wins over a raw-gateway-port wss even when offered first (T5)', () => {
    const policy = { secure: true }
    // Real-host offer order: raw gateway wss first, Serve wss last.
    expect(chooseEndpoint(['wss://pc.tail1234.ts.net:47900', WSS_SERVE], policy)).toEqual({ ok: true, endpoint: WSS_SERVE })
    // The /ws HTTPS proxy path is the preferred lane; the TLS-TCP serve port outranks only the raw port.
    expect(chooseEndpoint(['wss://pc.tail1234.ts.net:47900', 'wss://pc.tail1234.ts.net:8443', WSS_SERVE], policy)).toEqual({
      ok: true,
      endpoint: WSS_SERVE,
    })
    expect(chooseEndpoint(['wss://pc.tail1234.ts.net:47900', 'wss://pc.tail1234.ts.net:8443'], policy)).toEqual({
      ok: true,
      endpoint: 'wss://pc.tail1234.ts.net:8443',
    })
    // Explicit 443 IS Serve — keep it.
    expect(chooseEndpoint(['wss://pc.tail1234.ts.net:443/ws'], policy)).toEqual({ ok: true, endpoint: 'wss://pc.tail1234.ts.net:443/ws' })
    // No Serve-shaped endpoint → raw-port wss is still the best wss available.
    expect(chooseEndpoint(['wss://pc.tail1234.ts.net:47900'], policy)).toEqual({ ok: true, endpoint: 'wss://pc.tail1234.ts.net:47900' })
  })

  it('HTTP (dev) page: both protocols allowed, wss preferred when offered', () => {
    const policy = { secure: false }
    expect(chooseEndpoint([WS_CGNAT], policy)).toEqual({ ok: true, endpoint: WS_CGNAT })
    expect(chooseEndpoint([WS_CGNAT, WSS_SERVE], policy)).toEqual({ ok: true, endpoint: WSS_SERVE })
  })

  it('public endpoints are rejected by default, but the share path allows only public wss /ws', () => {
    expect(chooseEndpoint([WS_PUBLIC], { secure: false })).toEqual({ ok: false, reason: 'no_valid_endpoint' })
    expect(chooseEndpoint([WSS_PUBLIC], { secure: true })).toEqual({ ok: false, reason: 'mixed_content' })
    expect(chooseShareEndpoint([WSS_PUBLIC], { secure: true })).toEqual({ ok: true, endpoint: WSS_PUBLIC })
    expect(chooseShareEndpoint([WSS_SERVE], { secure: true })).toEqual({ ok: true, endpoint: WSS_SERVE })
    // LAN regression on the share path (ws dev + wss): private endpoints stay selectable.
    expect(chooseShareEndpoint(['ws://192.168.1.5:47900/ws'], { secure: false })).toEqual({ ok: true, endpoint: 'ws://192.168.1.5:47900/ws' })
    expect(chooseShareEndpoint(['wss://192.168.1.5:8443/ws'], { secure: true })).toEqual({ ok: true, endpoint: 'wss://192.168.1.5:8443/ws' })
    for (const endpoint of [
      'wss://li.quoc.app/other',
      'wss://li.quoc.app/ws?redirect=elsewhere',
      'wss://li.quoc.app/ws#fragment',
      'wss://li.quoc.app/ws?',
      'wss://li.quoc.app/ws#',
      'wss://user:pass@li.quoc.app/ws',
      'wss://li.quoc.app/ws/',
      'wss://li.quoc.app/WS',
      'wss://localhost/ws',
      'wss://[::ffff:10.0.0.1]/ws',
    ]) {
      expect(chooseShareEndpoint([endpoint], { secure: true }), endpoint).toEqual({ ok: false, reason: 'mixed_content' })
    }
    expect(chooseShareEndpoint([WS_PUBLIC], { secure: false })).toEqual({ ok: false, reason: 'no_valid_endpoint' })
  })

  it('share candidates prefer the public lane and keep private fallbacks behind the LNA guard', () => {
    const privateEndpoint = 'wss://pc.tail1234.ts.net/ws'
    const candidates = chooseShareEndpoints([privateEndpoint, WSS_PUBLIC, 'ws://192.168.1.9:47900/ws'], { secure: true })
    expect(candidates).toEqual([WSS_PUBLIC, privateEndpoint])
    expect(isShareLocalNetworkEndpoint(WSS_PUBLIC)).toBe(false)
    expect(isShareLocalNetworkEndpoint(privateEndpoint)).toBe(true)
    expect(chooseShareEndpoints([privateEndpoint, WSS_PUBLIC], { secure: false })[0]).toBe(WSS_PUBLIC)
  })

  it('pair link carrying a public endpoint decodes, but pair choice still rejects it while share choice allows', () => {
    const link = encodeWebPairLink({
      v: 1,
      hostId: 'h_1',
      hostName: 'Host',
      hostPub: 'a'.repeat(43),
      endpoints: [WSS_PUBLIC],
      pairToken: 'pair-token-1234567890',
      exp: 1791205800000,
    })
    const offer = decodePairLink(link)
    expect(offer?.endpoints).toEqual([WSS_PUBLIC])
    expect(chooseEndpoint(offer!.endpoints, { secure: true })).toEqual({ ok: false, reason: 'mixed_content' })
    expect(chooseShareEndpoint(offer!.endpoints, { secure: true })).toEqual({ ok: true, endpoint: WSS_PUBLIC })
  })

  it('reads the granular local-network permission and falls back safely', async () => {
    const deniedApi = { query: vi.fn().mockResolvedValue({ state: 'denied' }) }
    await expect(queryLocalNetworkPermission(deniedApi as unknown as Permissions)).resolves.toBe('denied')
    expect(deniedApi.query).toHaveBeenCalledWith({ name: 'local-network' })

    const unsupportedApi = { query: vi.fn().mockRejectedValue(new Error('unsupported permission name')) }
    await expect(queryLocalNetworkPermission(unsupportedApi as unknown as Permissions)).resolves.toBe('unsupported')
  })

  it('pagePolicy follows the page protocol', () => {
    expect(pagePolicy({ protocol: 'https:' })).toEqual({ secure: true })
    expect(pagePolicy({ protocol: 'http:' })).toEqual({ secure: false })
  })
})
