import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { base64UrlDecode, decodePairLink, decodeShareLink, parseFrame, type Frame, type HandshakeErrorCode, type Hs1Payload, type Hs2Payload, type ShareOffer } from '@shared/remote'
import { HandshakeError, SecureChannel, clientFinishHs2, clientHs1, generateKeyPair, type KeyPair } from '@shared/remote/crypto'
import { RemoteGateway, GLOBAL_HANDSHAKES_PER_MIN, SHARE_FAIL_LIMIT, SHARE_FAIL_WINDOW_MS, SHARE_SWEEP_INTERVAL_MS, hostHeaderAllowed, isPublicIngress, rateLimitAddress } from '../gateway'
import { SHARE_MAX_TTL_MS, SHARE_MIN_TTL_MS, SHARE_SCRYPT_N, SHARE_SCRYPT_P, SHARE_SCRYPT_R, type ShareSummary } from '../share-store'
import { FakeHost } from '../testing/fake-host'
import { NodeRemoteClient } from '../testing/node-client'

let host: FakeHost
let gw: RemoteGateway
let session: string
let now: number
const clients: ShareNodeRemoteClient[] = []

/** Test subclass keeps NodeRemoteClient's real encrypted RPC/event path while allowing T1's share hs1 field. */
class ShareNodeRemoteClient extends NodeRemoteClient {
  private socket: WebSocket | null = null

  connectPayload(endpoint: string, hostPub: Uint8Array, payload: Omit<Hs1Payload, 's'>, hostHeader?: string): Promise<Hs2Payload> {
    const url = endpoint.endsWith('/ws') ? endpoint : `${endpoint.replace(/\/$/, '')}/ws`
    const ws = hostHeader
      ? new WebSocket(url, undefined, { headers: { Host: hostHeader } })
      : new WebSocket(url)
    this.socket = ws
    const internals = this as unknown as {
      ws: WebSocket | null
      channel: SecureChannel | null
      pending: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>
      onFrame(frame: Frame | null): void
    }
    internals.ws = ws
    const { msg, state } = clientHs1({ hostPub, clientStatic: this.identity, payload })
    return new Promise((resolve, reject) => {
      let settled = false
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        reject(error)
      }
      ws.on('open', () => ws.send(JSON.stringify(msg)))
      ws.on('message', (data, isBinary) => {
        const bytes = Buffer.from(data as Buffer)
        this.rawFrames.push({ binary: isBinary, bytes })
        if (!internals.channel) {
          try {
            const reply = JSON.parse(bytes.toString('utf8'))
            if (reply.t === 'hs_err') return fail(new HandshakeError(reply.code as HandshakeErrorCode))
            const finish = clientFinishHs2(state, reply)
            internals.channel = SecureChannel.forClient(finish.keys)
            this.hello = finish.payload
            settled = true
            resolve(finish.payload)
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)))
          }
          return
        }
        internals.onFrame(parseFrame(internals.channel.decrypt(new Uint8Array(bytes))))
      })
      ws.on('close', (code) => {
        this.closeCode = code
        for (const pending of internals.pending.values()) pending.reject(new Error(`socket closed (${code})`))
        internals.pending.clear()
        if (!internals.channel) fail(new Error(`closed during handshake (${code})`))
      })
      ws.on('error', (error) => {
        if (!internals.channel) fail(error)
      })
    })
  }

  waitForClose(): Promise<void> {
    if (!this.socket || this.socket.readyState === WebSocket.CLOSED) return Promise.resolve()
    return new Promise((resolve) => this.socket!.once('close', () => resolve()))
  }
}

type CreateShareResponse = { link: string; share: ShareSummary & { sessionLabel: string } }
type AdminResult = { status: number; body: unknown }

function newClient(identity = generateKeyPair()): ShareNodeRemoteClient {
  const client = new ShareNodeRemoteClient(identity, 'guest-test')
  clients.push(client)
  return client
}

function localEndpoint(): string {
  return `ws://127.0.0.1:${gw.boundPort}/ws`
}

async function admin(path: string, method = 'GET', body?: unknown): Promise<AdminResult> {
  const response = await fetch(`http://127.0.0.1:${gw.boundPort}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${host.adminSecret}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

/** Poll the real admin list until the live guest count matches (server unregister is async on socket close). */
async function expectGuestCount(shareId: string, expected: number): Promise<void> {
  for (let i = 0; i < 80; i++) {
    const listed = await admin('/admin/v1/shares')
    const found = (listed.body as { shares: ShareSummary[] }).shares.find((s) => s.id === shareId)
    if (found?.guestCount === expected) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const listed = await admin('/admin/v1/shares')
  expect((listed.body as { shares: ShareSummary[] }).shares.find((s) => s.id === shareId)?.guestCount).toBe(expected)
}

async function createShare(input: { mode?: 'viewer' | 'operator'; pass?: string; expMinutes?: number } = {}): Promise<{ response: CreateShareResponse; offer: ShareOffer }> {
  const result = await admin('/admin/v1/shares', 'POST', {
    sessionKey: session,
    mode: input.mode ?? 'viewer',
    ...(input.pass === undefined ? {} : { pass: input.pass }),
    ...(input.expMinutes === undefined ? {} : { expMinutes: input.expMinutes }),
  })
  expect(result.status).toBe(200)
  const response = result.body as CreateShareResponse
  const offer = decodeShareLink(response.link)
  if (!offer) throw new Error('share link was not encoded as a share offer')
  return { response, offer }
}

async function restartGateway(publicEndpoint?: string, opts?: { shareSweepIntervalMs?: number }): Promise<void> {
  await gw.stop()
  const current = host.store.get('remote') as Record<string, unknown>
  host.store.set('remote', { ...current, ...(publicEndpoint ? { publicEndpoint } : {}) })
  gw = new RemoteGateway(host, () => now, opts)
  gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
  await gw.start({ port: 0, host: '127.0.0.1' })
  host.sink = gw.sink
}

async function connectShare(offer: ShareOffer, pass?: string, hostHeader?: string): Promise<ShareNodeRemoteClient> {
  const client = newClient()
  await client.connectPayload(localEndpoint(), base64UrlDecode(offer.hostPub), {
    name: 'share-guest',
    platform: 'node-test',
    share: { id: offer.shareId, token: offer.shareToken, ...(pass === undefined ? {} : { pass }) },
  }, hostHeader)
  return client
}

beforeEach(async () => {
  now = Date.now()
  host = new FakeHost({ projects: ['/work/pi-app', '/work/secret'] })
  host.serveConfig = () => 'host.example.ts.net'
  host.store.set('remote', { enabled: true, port: 47900, hostId: 'h_share_test', devices: [], projects: ['/work/pi-app'] })
  session = host.addSession('/work/pi-app', 'share session', [{ user: 'question', answer: 'answer' }])
  host.addSession('/work/secret', 'private session', [{ user: 'private', answer: 'hidden' }])
  gw = new RemoteGateway(host, () => now)
  gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
  await gw.start({ port: 0, host: '127.0.0.1' })
  host.sink = gw.sink
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await gw.stop()
  host.dispose()
})

describe('ShareStore and admin shares API', () => {
  it('prunes only records expired or revoked over seven days on create and restart', async () => {
    const expired = gw.shares.create({ sessionKey: session, mode: 'viewer', expMinutes: 5 })
    const revoked = gw.shares.create({ sessionKey: session, mode: 'viewer', expMinutes: 10080 })
    gw.revokeShare(revoked.share.id)
    now += 7 * 24 * 60 * 60_000 + 1
    const active = gw.shares.create({ sessionKey: session, mode: 'viewer', expMinutes: 10080 })
    expect(gw.shares.get(revoked.share.id)).toBeUndefined()
    expect(gw.shares.get(expired.share.id)).toBeDefined() // only seven days since expiry counts
    now += 5 * 60_000
    await restartGateway()
    expect(gw.shares.get(expired.share.id)).toBeUndefined()
    expect(gw.shares.isActive(active.share.id)).toBe(true)
  })

  it('creates one-shot link metadata, persists only salted hashes, and lists without credentials', async () => {
    const pass = 'share-pass-not-for-storage-91'
    const { response, offer } = await createShare({ mode: 'operator', pass })
    expect(response.share).toMatchObject({ mode: 'operator', needPass: true, sessionKey: session, sessionLabel: 'share session', guestCount: 0 })
    expect(offer).toMatchObject({ shareId: response.share.id, mode: 'operator', needPass: true, sessionKey: session })
    expect(response.link).toMatch(/^https:\/\/li\.quoc\.app\/#s=/)
    expect(response.link).not.toContain(pass)

    const persisted = host.store.get('remote.shares') as Array<Record<string, unknown>>
    expect(persisted).toHaveLength(1)
    const stored = persisted[0]
    expect(stored).toMatchObject({
      id: offer.shareId,
      mode: 'operator',
      passN: SHARE_SCRYPT_N,
      passR: SHARE_SCRYPT_R,
      passP: SHARE_SCRYPT_P,
    })
    expect(SHARE_SCRYPT_N).toBe(2 ** 15)
    expect(typeof stored.passSalt).toBe('string')
    expect(typeof stored.passHash).toBe('string')
    expect(stored.passSalt).not.toBe(stored.tokenSalt)
    const storedText = JSON.stringify(persisted)
    expect(storedText).not.toContain(offer.shareToken)
    expect(storedText).not.toContain(pass)
    expect(storedText).not.toContain('shareToken')

    const list = await admin('/admin/v1/shares')
    expect(list.status).toBe(200)
    expect(JSON.stringify(list.body)).toContain(offer.shareId)
    expect(JSON.stringify(list.body)).not.toContain(offer.shareToken)
    expect(JSON.stringify(list.body)).not.toContain(pass)
    expect(JSON.stringify(list.body)).not.toContain('tokenHash')
    expect(JSON.stringify(list.body)).not.toContain('passHash')

    const logs = JSON.stringify(host.logs)
    expect(logs).not.toContain(offer.shareToken)
    expect(logs).not.toContain(pass)
  })

  it('clamps requested expiry, defaults to 24 hours, and survives gateway restart', async () => {
    const before = now
    const minimum = await createShare({ expMinutes: 1 })
    expect(minimum.response.share.exp).toBe(before + SHARE_MIN_TTL_MS)

    const maximum = await createShare({ expMinutes: 99_999 })
    expect(maximum.response.share.exp).toBe(before + SHARE_MAX_TTL_MS)

    const defaulted = await createShare()
    expect(defaulted.response.share.exp).toBe(before + 24 * 60 * 60_000)
    await restartGateway()
    const client = await connectShare(defaulted.offer)
    expect(client.hello).toMatchObject({ deviceId: `guest_${defaulted.offer.shareId}`, role: 'viewer' })
    expect(gw.shares.list().find((share) => share.id === defaulted.offer.shareId)?.lastUsedAt).toBe(now)
  })

  it('rejects operator creation without a pass and refuses a missing session', async () => {
    const noPass = await admin('/admin/v1/shares', 'POST', { sessionKey: session, mode: 'operator' })
    expect(noPass).toMatchObject({ status: 400, body: { error: 'pass_required' } })
    const missing = await admin('/admin/v1/shares', 'POST', { sessionKey: '/work/pi-app/.pi/sessions/deleted.jsonl', mode: 'viewer' })
    expect(missing).toMatchObject({ status: 404, body: { error: 'session_not_found' } })
  })

  it('revoke persists and kicks every live guest in under one second; delete response has no secret', async () => {
    const { offer } = await createShare()
    const client = await connectShare(offer)
    expect(gw.isShareActive(offer.shareId)).toBe(true)
    const started = Date.now()
    const revoked = await admin(`/admin/v1/shares/${offer.shareId}`, 'DELETE')
    await client.waitForClose()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(client.closeCode).toBe(4006)
    expect(revoked).toMatchObject({ status: 200, body: { ok: true } })
    expect(JSON.stringify(revoked.body)).not.toContain(offer.shareToken)
    expect(gw.isShareActive(offer.shareId)).toBe(false)
    const persisted = host.store.get('remote.shares') as Array<Record<string, unknown>>
    expect(persisted[0].revokedAt).toBe(now)
    await expect(connectShare(offer)).rejects.toMatchObject({ code: 'share_revoked' })
  })
})

describe('share handshake over the real gateway WebSocket', () => {
  it('authenticates a guest without creating a device and sends guest identity/role in hs2', async () => {
    const { offer } = await createShare({ mode: 'operator', pass: 'correct-pass' })
    const before = gw.auth.config.devices.length
    const client = await connectShare(offer, 'correct-pass')
    expect(client.hello).toMatchObject({ deviceId: `guest_${offer.shareId}`, role: 'operator' })
    expect(gw.auth.config.devices).toHaveLength(before)
    await expectGuestCount(offer.shareId, 1)
  })

  it('maps wrong token/pass, missing pass, and blocks after three consecutive failures', async () => {
    const { offer } = await createShare({ mode: 'operator', pass: 'actual-pass' })
    const wrongToken = { ...offer, shareToken: `${offer.shareToken[0] === 'A' ? 'B' : 'A'}${offer.shareToken.slice(1)}` }
    await expect(connectShare(wrongToken)).rejects.toMatchObject({ code: 'share_invalid' })
    await expect(connectShare(offer)).rejects.toMatchObject({ code: 'share_pass_required' })
    await expect(connectShare(offer, 'wrong-pass')).rejects.toMatchObject({ code: 'share_invalid' })
    await expect(connectShare(offer, 'actual-pass')).rejects.toMatchObject({ code: 'share_rate_limited' })
    const logs = JSON.stringify(host.logs)
    expect(logs).not.toContain(offer.shareToken)
    expect(logs).not.toContain(wrongToken.shareToken)
    expect(logs).not.toContain('actual-pass')
    expect(logs).not.toContain('wrong-pass')
  })

  it('rejects hs1 carrying both an empty pair credential and a share credential', async () => {
    const { offer } = await createShare()
    const client = newClient()
    await expect(client.connectPayload(localEndpoint(), base64UrlDecode(offer.hostPub), {
      name: 'share-guest', platform: 'node-test', pair: '',
      share: { id: offer.shareId, token: offer.shareToken },
    })).rejects.toMatchObject({ code: 'share_invalid' })
  })

  it('clears the per-share fail bucket after its 10-minute window', async () => {
    const { offer } = await createShare({ mode: 'operator', pass: 'actual-pass' })
    for (let i = 0; i < SHARE_FAIL_LIMIT; i++) await expect(connectShare(offer, 'wrong-pass')).rejects.toMatchObject({ code: 'share_invalid' })
    now += SHARE_FAIL_WINDOW_MS
    const client = await connectShare(offer, 'actual-pass')
    expect(client.hello?.deviceId).toBe(`guest_${offer.shareId}`)
  })

  it('returns invalid when the shared session has been deleted', async () => {
    const { offer } = await createShare()
    host.sessions.delete(session)
    await expect(connectShare(offer)).rejects.toMatchObject({ code: 'share_invalid' })
  })

  it('allows at most three guests per share and list reports live counts only', async () => {
    const { offer } = await createShare()
    const a = await connectShare(offer)
    const b = await connectShare(offer)
    const c = await connectShare(offer)
    const listed = await admin('/admin/v1/shares')
    expect((listed.body as { shares: ShareSummary[] }).shares[0].guestCount).toBe(3)
    for (let i = 0; i < SHARE_FAIL_LIMIT; i++) {
      await expect(connectShare(offer)).rejects.toMatchObject({ code: 'share_rate_limited' })
    }
    await a.close()
    const d = await connectShare(offer)
    expect(d.hello?.deviceId).toBe(`guest_${offer.shareId}`)
    await expectGuestCount(offer.shareId, 3)
    await b.close()
    await c.close()
    await expectGuestCount(offer.shareId, 1)
    await d.close()
    await expectGuestCount(offer.shareId, 0)
  })

  it('expiry sweep closes connected guests, and new handshakes report share_expired', async () => {
    const { offer } = await createShare({ expMinutes: 5 })
    const client = await connectShare(offer)
    now = offer.exp
    expect(gw.isShareActive(offer.shareId)).toBe(false)
    expect(SHARE_SWEEP_INTERVAL_MS).toBe(30_000)
    expect(gw.sweepExpiredShares()).toBe(1)
    await client.waitForClose()
    expect(client.closeCode).toBe(4007)
    await expect(connectShare(offer)).rejects.toMatchObject({ code: 'share_expired' })
  })

  it('public ingress accepts only a share; pair and device handshakes are rejected', async () => {
    await restartGateway('lii.quoc.app')
    expect(gw.endpoints()).toContain('wss://lii.quoc.app/ws')
    const { offer } = await createShare()
    expect(offer.endpoints).toContain('wss://lii.quoc.app/ws')

    const pair = decodePairLink(gw.regeneratePairing()!.link)!
    expect(pair.endpoints).not.toContain('wss://lii.quoc.app/ws')
    const webPairLink = gw.webPairLink()
    expect(webPairLink).toBeTruthy()
    expect(decodePairLink(webPairLink!)?.endpoints).not.toContain('wss://lii.quoc.app/ws')
    const pairClient = newClient()
    await expect(pairClient.connectPayload(localEndpoint(), base64UrlDecode(pair.hostPub), {
      name: 'pair-attempt', platform: 'node-test', pair: pair.pairToken,
    }, 'lii.quoc.app')).rejects.toMatchObject({ code: 'unpaired' })

    const pairedIdentity = generateKeyPair()
    const paired = newClient(pairedIdentity)
    await paired.connectPayload(localEndpoint(), base64UrlDecode(pair.hostPub), {
      name: 'paired-device', platform: 'node-test', pair: pair.pairToken,
    })
    await paired.close()
    const deviceReconnect = newClient(pairedIdentity)
    await expect(deviceReconnect.connectPayload(localEndpoint(), base64UrlDecode(pair.hostPub), {
      name: 'paired-device', platform: 'node-test',
    }, 'lii.quoc.app')).rejects.toMatchObject({ code: 'unpaired' })

    const guest = await connectShare(offer, undefined, 'lii.quoc.app')
    expect(guest.hello).toMatchObject({ deviceId: `guest_${offer.shareId}`, role: 'viewer' })
  })

  it('rejects non-loopback public Host and never trusts its spoofed CF-Connecting-IP', () => {
    expect(isPublicIngress('192.168.1.22', 'lii.quoc.app', 'lii.quoc.app')).toBe(false)
    expect(hostHeaderAllowed('lii.quoc.app')).toBe(false)
    expect(rateLimitAddress('192.168.1.22', '203.0.113.17', false)).toBe('192.168.1.22')
    expect(isPublicIngress('127.0.0.1', 'lii.quoc.app:443', 'lii.quoc.app')).toBe(true)
    expect(rateLimitAddress('127.0.0.1', '203.0.113.17', true)).toBe('203.0.113.17')
  })

  it('rejects a second hs1 on the same socket while the first handshake is in flight', async () => {
    const a = await createShare()
    const b = await createShare()
    const identity = generateKeyPair()
    const hs1For = (offer: ShareOffer) => clientHs1({
      hostPub: base64UrlDecode(offer.hostPub),
      clientStatic: identity,
      payload: { name: 'parallel-guest', platform: 'node-test', share: { id: offer.shareId, token: offer.shareToken } },
    }).msg
    // Hold the session lookup pending so the first handshake stays in flight deterministically.
    const internals = gw as unknown as Record<string, unknown>
    let releaseLookup!: (value: unknown) => void
    const lookupGate = new Promise<unknown>((resolve) => { releaseLookup = resolve })
    internals.findShareSession = () => lookupGate
    const ws = new WebSocket(localEndpoint())
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))
    try {
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
      ws.send(JSON.stringify(hs1For(a.offer)))
      ws.send(JSON.stringify(hs1For(b.offer)))
      const code = await Promise.race([
        closed,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('socket stayed open after parallel hs1')), 3000)),
      ])
      expect(code).toBeGreaterThanOrEqual(4000)
    } finally {
      releaseLookup(null)
      delete internals.findShareSession
    }
    await expectGuestCount(a.offer.shareId, 0)
    await expectGuestCount(b.offer.shareId, 0)
    const client = await connectShare(a.offer)
    expect(client.hello?.deviceId).toBe(`guest_${a.offer.shareId}`)
  })

  it('sweep timer kicks expired guests without a manual sweep and is cleared on stop', async () => {
    await restartGateway(undefined, { shareSweepIntervalMs: 25 })
    const { offer } = await createShare({ expMinutes: 5 })
    const client = await connectShare(offer)
    now = offer.exp
    await client.waitForClose()
    expect(client.closeCode).toBe(4007)
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')
    try {
      await restartGateway()
      expect(clearSpy.mock.calls.length).toBeGreaterThan(0)
    } finally {
      clearSpy.mockRestore()
    }
  })

  it('refuses a non-loopback peer with a public Host at the real upgrade handler', async () => {
    await restartGateway('lii.quoc.app')
    const internals = gw as unknown as {
      wss: unknown
      conns: Set<unknown>
      onUpgrade: (wss: unknown, req: unknown, socket: unknown, head: Buffer) => void
    }
    const socket = { end: vi.fn() }
    internals.onUpgrade(internals.wss, {
      socket: { remoteAddress: '192.168.1.22' },
      headers: { host: 'lii.quoc.app', 'cf-connecting-ip': '203.0.113.17' },
      url: '/ws',
    }, socket, Buffer.alloc(0))
    expect(socket.end).toHaveBeenCalledWith(expect.stringContaining('403'))
    expect(internals.conns.size).toBe(0)
  })

  it('enforces the global handshake flood budget even for loopback peers', async () => {
    expect(GLOBAL_HANDSHAKES_PER_MIN).toBe(120)
    // Fill the private process bucket directly so this test verifies the loopback bypass boundary
    // without opening 120 sockets and slowing unrelated remote tests.
    const internals = gw as unknown as { globalHandshakeWindow: { count: number; since: number } }
    internals.globalHandshakeWindow = { count: GLOBAL_HANDSHAKES_PER_MIN, since: now }
    const blocked = newClient()
    await expect(blocked.connectPayload(localEndpoint(), gw.auth.hostKey().pub, { name: 'flood-blocked', platform: 'node-test' }))
      .rejects.toThrow(/429/)
  })

  it('bounds attacker-controlled share IDs before per-share rate bookkeeping', async () => {
    const client = newClient()
    const oversizedId = `sh_${'A'.repeat(65_536)}`
    await expect(client.connectPayload(localEndpoint(), gw.auth.hostKey().pub, {
      name: 'oversized-id',
      platform: 'node-test',
      share: { id: oversizedId, token: 'A'.repeat(43) },
    })).rejects.toMatchObject({ code: 'share_invalid' })
    const internal = gw as unknown as { shareFailures: Map<string, unknown> }
    expect(internal.shareFailures.size).toBe(0)
  })

  it('rejects hs1 carrying both pair credentials and share payload fail-closed', async () => {
    const { offer } = await createShare()
    const pair = decodePairLink(gw.regeneratePairing()!.link)!
    const ambiguous = newClient()
    await expect(ambiguous.connectPayload(localEndpoint(), base64UrlDecode(offer.hostPub), {
      name: 'ambiguous', platform: 'node-test', pair: pair.pairToken,
      share: { id: offer.shareId, token: offer.shareToken },
    })).rejects.toMatchObject({ code: 'share_invalid' })
    expect(gw.auth.config.devices).toHaveLength(0)
  })
})
