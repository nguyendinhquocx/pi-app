import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { base64UrlDecode, decodePairLink, decodeShareLink, parseFrame, REMOTE_METHODS, type Frame, type HandshakeErrorCode, type Hs2Payload, type ShareOffer } from '@shared/remote'
import { HandshakeError, SecureChannel, clientFinishHs2, clientHs1, generateKeyPair } from '@shared/remote/crypto'
import { RemoteGateway } from '../gateway'
import { FakeHost } from '../testing/fake-host'
import { NodeRemoteClient } from '../testing/node-client'

let host: FakeHost
let gw: RemoteGateway
let sessionKey: string
const clients: NodeRemoteClient[] = []

class ShareNodeRemoteClient extends NodeRemoteClient {
  private socket: WebSocket | null = null

  connectShare(endpoint: string, hostPub: Uint8Array, share: { id: string; token: string; pass?: string }): Promise<Hs2Payload> {
    const url = endpoint.endsWith('/ws') ? endpoint : `${endpoint.replace(/\/$/, '')}/ws`
    const ws = new WebSocket(url)
    this.socket = ws
    const internals = this as unknown as {
      ws: WebSocket | null
      channel: SecureChannel | null
      pending: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>
      onFrame(frame: Frame | null): void
    }
    internals.ws = ws
    const { msg, state } = clientHs1({ hostPub, clientStatic: this.identity, payload: {
      name: this.name,
      platform: 'node-test',
      share: { id: share.id, token: share.token, ...(share.pass === undefined ? {} : { pass: share.pass }) },
    } })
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
      ws.on('error', (error) => { if (!internals.channel) fail(error) })
    })
  }

  waitForClose(): Promise<void> {
    if (!this.socket || this.socket.readyState === WebSocket.CLOSED) return Promise.resolve()
    return new Promise((resolve) => this.socket!.once('close', () => resolve()))
  }
}

function endpoint(): string {
  return `ws://127.0.0.1:${gw.boundPort}/ws`
}

async function admin(path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`http://127.0.0.1:${gw.boundPort}${path}`, {
    method,
    headers: { authorization: `Bearer ${host.adminSecret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function pair(name: string): Promise<NodeRemoteClient> {
  const offer = decodePairLink(gw.regeneratePairing()!.link)!
  const client = new NodeRemoteClient(generateKeyPair(), name)
  await client.connect(endpoint(), base64UrlDecode(offer.hostPub), offer.pairToken)
  clients.push(client)
  return client
}

async function createShare(mode: 'viewer' | 'operator', pass?: string): Promise<ShareOffer> {
  const result = await admin('/admin/v1/shares', 'POST', { sessionKey, mode, ...(pass === undefined ? {} : { pass }) })
  expect(result.status).toBe(200)
  const offer = decodeShareLink((result.body as { link: string }).link)
  if (!offer) throw new Error('share link was not encoded as a share offer')
  return offer
}

beforeEach(async () => {
  host = new FakeHost({ projects: ['/work/pi-app'] })
  host.store.set('remote', { enabled: true, port: 47900, hostId: 'h_share_operator', devices: [], projects: ['/work/pi-app'] })
  sessionKey = host.addSession('/work/pi-app', 'share target', [{ user: 'question', answer: 'answer' }])
  host.serveConfig = () => 'host.example.ts.net'
  gw = new RemoteGateway(host)
  gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
  await gw.start({ port: 0, host: '127.0.0.1' })
  host.sink = gw.sink
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await gw.stop()
  host.dispose()
})

describe('share operator RPC', () => {
  it('creates with strict old list schema, validates session, password and endpoints at request time', async () => {
    const operator = await pair('creator')
    const params = { sessionKey, mode: 'viewer' as const, expMinutes: 60 as const }
    const hello = await operator.call('host.hello', { app: { name: 'test', version: '1', platform: 'node' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    expect(hello.features).toContain('shareCreate')
    expect(hello.features).toContain('shareTailnet')
    const created = await operator.call('share.create', params)
    expect(decodeShareLink(created.link)?.sessionKey).toBe(sessionKey)
    expect(REMOTE_METHODS['share.list'].result.safeParse(await operator.call('share.list', {})).success).toBe(true)
    expect((host.store.get('remote.shares') as Array<{ createdBy?: string }>)[0].createdBy).toBe(operator.hello!.deviceId)
    await expect(operator.call('share.create', { ...params, mode: 'operator' })).rejects.toMatchObject({ err: { code: 'bad_request' } })
    await expect(operator.call('share.create', { ...params, mode: 'operator', pass: 'short' })).rejects.toBeTruthy()
    await expect(operator.call('share.create', { ...params, sessionKey: '/outside/secret.jsonl' })).rejects.toMatchObject({ err: { code: 'not_found' } })
    host.serveConfig = () => null
    await expect(operator.call('share.create', params)).rejects.toMatchObject({ err: { code: 'not_supported' } })
    const noEndpoint = await admin('/admin/v1/shares', 'POST', params)
    expect(noEndpoint.body).toMatchObject({ error: 'no_web_endpoint' })
    const nextHello = await operator.call('host.hello', { app: { name: 'test', version: '1', platform: 'node' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    expect(nextHello.features).not.toContain('shareTailnet')
  })

  it('advertises public only for the configured CSP public endpoint', async () => {
    await gw.stop()
    const config = host.store.get('remote') as Record<string, unknown>
    host.store.set('remote', { ...config, publicEndpoint: 'lii.quoc.app' })
    host.serveConfig = () => null
    gw = new RemoteGateway(host)
    gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
    await gw.start({ port: 0, host: '127.0.0.1' })
    const operator = await pair('public-creator')
    const hello = await operator.call('host.hello', { app: { name: 'test', version: '1', platform: 'node' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    expect(hello.features).toContain('sharePublic')
    expect(hello.features).not.toContain('shareTailnet')
    const result = await operator.call('share.create', { sessionKey, mode: 'viewer', expMinutes: 60 })
    expect(decodeShareLink(result.link)?.endpoints).toContain('wss://lii.quoc.app/ws')
  })

  it.each(['revoke', 'remove', 'downgrade'] as const)('%s permanently revokes creator links and closes live guests', async (action) => {
    const operator = await pair('creator')
    const created = await operator.call('share.create', { sessionKey, mode: 'viewer', expMinutes: 60 })
    const offer = decodeShareLink(created.link)!
    const guest = new ShareNodeRemoteClient(generateKeyPair(), 'live-guest')
    await guest.connectShare(endpoint(), base64UrlDecode(offer.hostPub), { id: offer.shareId, token: offer.shareToken })
    clients.push(guest)
    const id = operator.hello!.deviceId
    if (action === 'revoke') gw.revokeDevice(id)
    else if (action === 'remove') gw.removeDevice(id)
    else gw.setDeviceRole(id, 'viewer')
    await guest.waitForClose()
    expect(guest.closeCode).toBe(4006)
    if (action === 'downgrade') gw.setDeviceRole(id, 'operator')
    else gw.auth.registerDevice(operator.identity.pub, 'creator', 'node')
    expect(gw.shares.get(offer.shareId)?.revokedAt).toBeTypeOf('number')
    const retry = new ShareNodeRemoteClient(generateKeyPair(), 'retry')
    clients.push(retry)
    await expect(retry.connectShare(endpoint(), base64UrlDecode(offer.hostPub), { id: offer.shareId, token: offer.shareToken })).rejects.toMatchObject({ code: 'share_revoked' })
  })

  it('rechecks caller after an asynchronous session lookup, even after rights are restored', async () => {
    const operator = await pair('creator')
    const id = operator.hello!.deviceId
    const original = host.listSessions.bind(host)
    let release!: () => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    host.listSessions = async (project) => { entered(); await gate; return original(project) }
    const pending = operator.call('share.create', { sessionKey, mode: 'viewer', expMinutes: 60 })
    await waiting
    gw.setDeviceRole(id, 'viewer')
    gw.setDeviceRole(id, 'operator')
    release()
    await expect(pending).rejects.toMatchObject({ err: { code: 'forbidden' } })
    expect(gw.shares.list()).toHaveLength(0)
  })

  it.each(['gateway-revoke', 'persisted-downgrade'] as const)('rejects guest handshake after %s during session lookup', async (action) => {
    const operator = await pair('creator')
    const created = await operator.call('share.create', { sessionKey, mode: 'viewer', expMinutes: 60 })
    const offer = decodeShareLink(created.link)!
    const original = host.listSessions.bind(host)
    let release!: () => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    host.listSessions = async (project) => { entered(); await gate; return original(project) }
    const guest = new ShareNodeRemoteClient(generateKeyPair(), 'race-guest')
    clients.push(guest)
    const pending = guest.connectShare(endpoint(), base64UrlDecode(offer.hostPub), { id: offer.shareId, token: offer.shareToken })
    await waiting
    if (action === 'gateway-revoke') gw.revokeDevice(operator.hello!.deviceId)
    else gw.auth.setDeviceRole(operator.hello!.deviceId, 'viewer') // simulate crash boundary before share cleanup
    release()
    await expect(pending).rejects.toMatchObject({ code: 'share_revoked' })
    expect(gw.shares.get(offer.shareId)?.revokedAt).toBeTypeOf('number')
  })

  it('revokes invalid creators during restart while retaining old unowned links', async () => {
    const operator = await pair('creator')
    const created = await operator.call('share.create', { sessionKey, mode: 'viewer', expMinutes: 60 })
    const old = gw.shares.create({ sessionKey, mode: 'viewer' })
    // Simulate a crash after auth persistence but before share cleanup.
    gw.auth.setDeviceRole(operator.hello!.deviceId, 'viewer')
    await gw.stop()
    gw = new RemoteGateway(host)
    gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
    await gw.start({ port: 0, host: '127.0.0.1' })
    expect(gw.shares.get(created.share.id)?.revokedAt).toBeTypeOf('number')
    expect(gw.shares.isActive(old.share.id)).toBe(true)
    gw.setDeviceRole(operator.hello!.deviceId, 'operator')
    expect(gw.shares.isActive(created.share.id)).toBe(false)
  })

  it('enforces shared rate and atomic live quota', async () => {
    const operator = await pair('creator')
    for (let i = 0; i < 19; i++) gw.shares.create({ sessionKey, mode: 'viewer' })
    const params = { sessionKey, mode: 'viewer' as const, expMinutes: 60 as const }
    const results = await Promise.allSettled([operator.call('share.create', params), operator.call('share.create', params)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(gw.shares.list().filter((s) => !s.revokedAt && s.exp > Date.now())).toHaveLength(20)
  })

  it('limits creation attempts across RPC and admin', async () => {
    const operator = await pair('creator')
    const params = { sessionKey, mode: 'viewer' as const, expMinutes: 60 as const }
    for (let i = 0; i < 9; i++) await operator.call('share.create', params)
    expect((await admin('/admin/v1/shares', 'POST', params)).status).toBe(200)
    await expect(operator.call('share.create', params)).rejects.toMatchObject({ err: { code: 'rate_limited' } })
  })

  it('denies share.list and share.revoke to viewer devices and even operator-mode guests', async () => {
    const viewer = await pair('viewer-device')
    expect(gw.setDeviceRole(viewer.hello!.deviceId, 'viewer')).toBe(true)
    await expect(viewer.call('share.create', { sessionKey, mode: 'viewer', expMinutes: 60 })).rejects.toMatchObject({ err: { code: 'forbidden' } })
    await expect(viewer.call('share.list', {})).rejects.toMatchObject({ err: { code: 'forbidden' } })
    await expect(viewer.call('share.revoke', { shareId: 'sh_not_real_1' })).rejects.toMatchObject({ err: { code: 'forbidden' } })

    const guestOffer = await createShare('operator', 'secret-passphrase')
    const guest = new ShareNodeRemoteClient(generateKeyPair(), 'operator-guest')
    await guest.connectShare(endpoint(), base64UrlDecode(guestOffer.hostPub), { id: guestOffer.shareId, token: guestOffer.shareToken, pass: 'secret-passphrase' })
    clients.push(guest)
    expect(guest.hello).toMatchObject({ role: 'operator', deviceId: `guest_${guestOffer.shareId}` })
    await expect(guest.call('share.create', { sessionKey, mode: 'viewer', expMinutes: 60 })).rejects.toMatchObject({ err: { code: 'forbidden' } })
    await expect(guest.call('share.list', {})).rejects.toMatchObject({ err: { code: 'forbidden' } })
    await expect(guest.call('share.revoke', { shareId: guestOffer.shareId })).rejects.toBeTruthy() // third violation closes the guest
  })

  it('lets a paired operator list safe summaries and revoke through the gateway, kicking live guests', async () => {
    const operator = await pair('operator-device')
    const pass = 'operator-panel-passphrase'
    const shareResult = await admin('/admin/v1/shares', 'POST', { sessionKey, mode: 'operator', pass })
    expect(shareResult.status).toBe(200)
    const offer = decodeShareLink((shareResult.body as { link: string }).link)!
    const guest = new ShareNodeRemoteClient(generateKeyPair(), 'live-guest')
    await guest.connectShare(endpoint(), base64UrlDecode(offer.hostPub), { id: offer.shareId, token: offer.shareToken, pass })
    clients.push(guest)

    const listed = await operator.call('share.list', {})
    expect(listed.shares).toHaveLength(1)
    expect(listed.shares[0]).toMatchObject({ id: offer.shareId, mode: 'operator', needPass: true, guestCount: 1 })
    expect(JSON.stringify(listed)).not.toContain(offer.shareToken)
    expect(JSON.stringify(listed)).not.toContain(pass)
    expect(JSON.stringify(listed)).not.toContain('tokenHash')
    expect(JSON.stringify(listed)).not.toContain('passHash')

    const revoked = await operator.call('share.revoke', { shareId: offer.shareId })
    await guest.waitForClose()
    expect(revoked).toEqual({ ok: true })
    expect(guest.closeCode).toBe(4006)
    expect(JSON.stringify(revoked)).not.toContain(offer.shareToken)
    expect(JSON.stringify(revoked)).not.toContain(pass)
    const afterRevoke = await operator.call('share.list', {})
    expect(afterRevoke.shares[0].revokedAt).toBeTypeOf('number')
    expect(afterRevoke.shares[0].guestCount).toBe(0)
  })
})
