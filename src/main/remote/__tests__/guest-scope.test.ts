import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { base64UrlDecode, decodePairLink, HelloResultSchema, REMOTE_METHODS, parseFrame, type Frame, type HandshakeErrorCode, type Hs1Payload, type Hs2Payload, type RemoteEvent, type RemoteMethod, type Role, type ShareOffer, type TurnPatch } from '@shared/remote'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import { HandshakeError, SecureChannel, clientFinishHs2, clientHs1, generateKeyPair, type KeyPair } from '@shared/remote/crypto'
import { RemoteGateway } from '../gateway'
import { RpcFail } from '../errors'
import { FakeHost } from '../testing/fake-host'
import { NodeRemoteClient, RemoteRpcError } from '../testing/node-client'
import type { ShareSummary } from '../share-store'

type CreateShareResponse = { link: string; share: ShareSummary }
type RpcCallerForTest = {
  id: string
  deviceId: string
  shareId: string
  role: () => Role
  uiKinds: readonly string[]
  sendEvent: (event: RemoteEvent, payload: unknown) => void
  queuePatches: (sessionKey: string, patches: TurnPatch[]) => void
  close: (code?: number, reason?: string) => void
}
type Dispatch = (caller: RpcCallerForTest, method: string, params: unknown) => Promise<unknown>

let host: FakeHost
let gw: RemoteGateway
let session: string
let otherSession: string
let now: number
let callerSeq = 0
const clients: ScopeNodeRemoteClient[] = []

/** Keep the real shared crypto + encrypted RPC/event path while allowing the T1 share hs1 field. */
class ScopeNodeRemoteClient extends NodeRemoteClient {
  private socket: WebSocket | null = null

  connectPayload(endpoint: string, hostPub: Uint8Array, payload: Omit<Hs1Payload, 's'>): Promise<Hs2Payload> {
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

function newClient(identity = generateKeyPair()): ScopeNodeRemoteClient {
  const client = new ScopeNodeRemoteClient(identity, 'guest-scope-test')
  clients.push(client)
  return client
}

function localEndpoint(): string {
  return `ws://127.0.0.1:${gw.boundPort}/ws`
}

async function admin(path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: unknown }> {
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

async function createShare(mode: Role = 'viewer', sessionKey = session): Promise<{ response: CreateShareResponse; offer: ShareOffer }> {
  const result = await admin('/admin/v1/shares', 'POST', { sessionKey, mode, ...(mode === 'operator' ? { pass: 'guest-scope-test-pass' } : {}) })
  expect(result.status).toBe(200)
  const response = result.body as CreateShareResponse
  const { decodeShareLink } = await import('@shared/remote')
  const offer = decodeShareLink(response.link)
  if (!offer) throw new Error('share link was not encoded as a share offer')
  return { response, offer }
}

async function connectShare(offer: ShareOffer): Promise<ScopeNodeRemoteClient> {
  const client = newClient()
  await client.connectPayload(localEndpoint(), base64UrlDecode(offer.hostPub), {
    name: 'scope-guest',
    platform: 'node-test',
    share: { id: offer.shareId, token: offer.shareToken, ...(offer.needPass ? { pass: 'guest-scope-test-pass' } : {}) },
  })
  return client
}

function rpcDispatch(): Dispatch {
  return (gw as unknown as { rpc: { dispatch: Dispatch } }).rpc.dispatch.bind((gw as unknown as { rpc: object }).rpc)
}

function fakeCaller(shareId: string, mode: Role, id = `test-${shareId}-${++callerSeq}`): RpcCallerForTest {
  return {
    id,
    deviceId: `guest_${shareId}`,
    shareId,
    role: () => mode,
    uiKinds: [],
    sendEvent: () => undefined,
    queuePatches: () => undefined,
    close: () => undefined,
  }
}

function liveGuestConnection(shareId: string): RpcCallerForTest {
  const conns = (gw as unknown as { conns: Set<RpcCallerForTest> }).conns
  const connection = [...conns].find((candidate) => candidate.shareId === shareId)
  if (!connection) throw new Error(`guest connection not found: ${shareId}`)
  return connection
}

async function callUnknown(client: NodeRemoteClient, method: string, params: unknown): Promise<unknown> {
  return (client as unknown as { call(method: string, params: unknown): Promise<unknown> }).call(method, params)
}

function errorCode(error: unknown): string | undefined {
  return error instanceof RpcFail ? error.code : error instanceof RemoteRpcError ? error.err.code : undefined
}

const COMMON_GUEST_METHODS = new Set<RemoteMethod>([
  'host.hello', 'session.open', 'session.close', 'session.writerOwners', 'session.stats',
  'session.branches', 'turn.page', 'turn.toolDetail', 'model.list', 'attachment.get',
])
const EDIT_GUEST_METHODS = new Set<RemoteMethod>([
  'turn.send', 'turn.abort', 'turn.rewind', 'turn.dequeue', 'session.switchBranch',
  'model.set', 'thinking.set', 'ui.respond', 'ui.cancel', 'ui.activity',
])
const HELLO_PARAMS = {
  app: { name: 'pi-remote', version: 'test', platform: 'node-test' },
  caps: { templates: [], piUi: [], uiKinds: ['ask_user_question.v1'] },
}

beforeEach(async () => {
  now = Date.now()
  callerSeq = 0
  host = new FakeHost({ projects: ['/work/pi-app', '/work/secret'] })
  host.store.set('remote', { enabled: true, port: 47900, hostId: 'h_guest_scope_test', devices: [], projects: ['/work/pi-app'] })
  session = host.addSession('/work/pi-app', 'shared session', [
    { user: 'first user turn', answer: 'first answer', tools: [{ name: 'read', args: { path: 'src/index.ts' }, output: 'file contents' }] },
    { user: 'second user turn', answer: 'second answer' },
  ])
  otherSession = host.addSession('/work/pi-app', 'other session', [{ user: 'other private prompt', answer: 'other private answer' }])
  host.serveConfig = () => 'host.example.ts.net'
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

describe('guest RPC scope', () => {
  it('admits exactly the common and edit allowlists in viewer/operator modes; everything else is forbidden', async () => {
    const dispatch = rpcDispatch()
    const methods = Object.keys(REMOTE_METHODS) as RemoteMethod[]

    for (const mode of ['viewer', 'operator'] as const) {
      const { offer } = await createShare(mode)
      for (const method of methods) {
        const caller = fakeCaller(offer.shareId, mode, `matrix-${mode}-${method}`)
        const allowed = COMMON_GUEST_METHODS.has(method) || (mode === 'operator' && EDIT_GUEST_METHODS.has(method))
        let failure: unknown
        try {
          await dispatch(caller, method, {})
        } catch (error) {
          failure = error
        }
        expect(errorCode(failure), `${mode} ${method}`).toBe(allowed ? 'bad_request' : 'forbidden')
      }
    }

    const { offer } = await createShare('viewer')
    const unknown = await dispatch(fakeCaller(offer.shareId, 'viewer', 'unknown-method'), 'not.a.remote.method', {}).catch((error: unknown) => error)
    expect(errorCode(unknown)).toBe('forbidden')
  })

  it('allows session-scoped calls when they name the exact ShareOffer session', async () => {
    const dispatch = rpcDispatch()
    let sequence = 0
    const cases: Array<{ mode: Role; method: RemoteMethod; params: (sessionKey: string, anchors: string[], toolCallId: string, uiId: string) => Record<string, unknown> }> = [
      { mode: 'viewer', method: 'session.open', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'viewer', method: 'session.close', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'viewer', method: 'session.writerOwners', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'viewer', method: 'session.stats', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'viewer', method: 'session.branches', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'viewer', method: 'turn.page', params: (sessionKey, anchors) => ({ sessionKey, before: anchors[1], limit: 1 }) },
      { mode: 'viewer', method: 'turn.toolDetail', params: (sessionKey, _anchors, toolCallId) => ({ sessionKey, toolCallId }) },
      { mode: 'viewer', method: 'model.list', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'operator', method: 'turn.send', params: (sessionKey) => ({ sessionKey, text: 'in-scope prompt', mode: 'followUp', clientMessageId: `in-scope-${++sequence}` }) },
      { mode: 'operator', method: 'turn.abort', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'operator', method: 'turn.rewind', params: (sessionKey, anchors) => ({ sessionKey, anchor: anchors[1] }) },
      { mode: 'operator', method: 'turn.dequeue', params: (sessionKey) => ({ sessionKey }) },
      { mode: 'operator', method: 'session.switchBranch', params: (sessionKey) => ({ sessionKey, leafId: 'missing-branch' }) },
      { mode: 'operator', method: 'model.set', params: (sessionKey) => ({ sessionKey, modelId: 'anthropic/sonnet-5' }) },
      { mode: 'operator', method: 'thinking.set', params: (sessionKey) => ({ sessionKey, level: 'low' }) },
      { mode: 'operator', method: 'ui.respond', params: (sessionKey, _anchors, _toolCallId, uiId) => ({ id: uiId, sessionKey, confirmed: true }) },
      { mode: 'operator', method: 'ui.cancel', params: (sessionKey, _anchors, _toolCallId, uiId) => ({ id: uiId, sessionKey }) },
      { mode: 'operator', method: 'ui.activity', params: (sessionKey, _anchors, _toolCallId, uiId) => ({ id: uiId, sessionKey }) },
    ]

    for (const testCase of cases) {
      now += 7_000 // This unrelated scope matrix creates more than ten links.
      const file = host.addSession('/work/pi-app', `scope-positive-${++sequence}`, [
        { user: 'first turn', answer: 'first answer', tools: [{ name: 'read', args: { path: 'src/index.ts' }, output: 'contents' }] },
        { user: 'second turn', answer: 'second answer' },
      ])
      const { offer } = await createShare(testCase.mode, file)
      const anchors = host.sessions.get(file)!.items.filter((item) => item.type === 'user-message').map((item) => item.sessionEntryId!)
      const toolCallId = host.sessions.get(file)!.items.find((item) => item.type === 'tool-call')!.toolCallId!
      const uiId = `ui-shared-${sequence}`
      if (testCase.method === 'ui.respond' || testCase.method === 'ui.cancel') {
        gw.ui.onDesktopRequest({ sessionFile: file, id: uiId, method: 'confirm', title: 'Shared', message: 'Continue?' })
      }
      const caller = fakeCaller(offer.shareId, testCase.mode, `positive-${testCase.method}-${sequence}`)
      const params = testCase.params(offer.sessionKey, anchors, toolCallId, uiId)
      const result = await dispatch(caller, testCase.method, params).then(() => undefined, (error: unknown) => error)
      expect(errorCode(result), `${testCase.mode} ${testCase.method}`).not.toBe('forbidden')
    }
  })

  it('binds every session-key method to the ShareOffer session and resolves ui.respond/ui.cancel routes before forwarding', async () => {
    const dispatch = rpcDispatch()
    const viewerShare = (await createShare('viewer')).offer
    const editorShare = (await createShare('operator')).offer
    const userAnchors = host.sessions.get(session)!.items.filter((item) => item.type === 'user-message').map((item) => item.sessionEntryId!)
    const toolCallId = host.sessions.get(session)!.items.find((item) => item.type === 'tool-call')!.toolCallId!
    const mismatchCases: Array<{ mode: Role; shareId: string; method: RemoteMethod; params: Record<string, unknown> }> = []
    for (const mode of ['viewer', 'operator'] as const) {
      const share = mode === 'viewer' ? viewerShare : editorShare
      for (const [method, params] of [
        ['session.open', { sessionKey: otherSession }],
        ['session.close', { sessionKey: otherSession }],
        ['session.writerOwners', { sessionKey: otherSession }],
        ['session.stats', { sessionKey: otherSession }],
        ['session.branches', { sessionKey: otherSession }],
        ['turn.page', { sessionKey: otherSession, before: userAnchors[1], limit: 1 }],
        ['turn.toolDetail', { sessionKey: otherSession, toolCallId }],
        ['model.list', { sessionKey: otherSession }],
      ] as Array<[RemoteMethod, Record<string, unknown>]>) mismatchCases.push({ mode, shareId: share.shareId, method, params })
    }
    for (const [method, params] of [
      ['turn.send', { sessionKey: otherSession, text: 'must not send', mode: 'prompt', clientMessageId: 'scope-other-send' }],
      ['turn.abort', { sessionKey: otherSession }],
      ['turn.rewind', { sessionKey: otherSession, anchor: userAnchors[1] }],
      ['turn.dequeue', { sessionKey: otherSession }],
      ['session.switchBranch', { sessionKey: otherSession, leafId: 'missing' }],
      ['model.set', { sessionKey: otherSession, modelId: 'anthropic/sonnet-5' }],
      ['thinking.set', { sessionKey: otherSession, level: 'low' }],
      ['ui.respond', { id: 'no-ui', sessionKey: otherSession, confirmed: true }],
      ['ui.cancel', { id: 'no-ui', sessionKey: otherSession }],
      ['ui.activity', { id: 'no-ui', sessionKey: otherSession }],
    ] as Array<[RemoteMethod, Record<string, unknown>]>) mismatchCases.push({ mode: 'operator', shareId: editorShare.shareId, method, params })

    for (const testCase of mismatchCases) {
      const caller = fakeCaller(testCase.shareId, testCase.mode, `scope-${testCase.method}-${mismatchCases.indexOf(testCase)}`)
      await expect(dispatch(caller, testCase.method, testCase.params), `${testCase.mode} ${testCase.method}`)
        .rejects.toMatchObject({ code: 'forbidden' })
    }
    const alternateSessionKey = session.replace(/\//g, '\\')
    expect(normalizeSessionFileKey(alternateSessionKey)).toBe(normalizeSessionFileKey(session))
    await expect(dispatch(fakeCaller(viewerShare.shareId, 'viewer', 'scope-noncanonical-session-key'), 'session.open', {
      sessionKey: alternateSessionKey,
    })).rejects.toMatchObject({ code: 'forbidden' })

    gw.ui.onDesktopRequest({ sessionFile: session, id: 'ui-shared-worker', method: 'confirm', title: 'Shared session', message: 'public' })
    await expect(dispatch(fakeCaller(editorShare.shareId, 'operator', 'ui-shared-respond'), 'ui.respond', {
      id: 'ui-shared-worker', sessionKey: session, confirmed: true,
    })).resolves.toMatchObject({ accepted: true })
    gw.ui.onDesktopRequest({ sessionFile: session, id: 'ui-shared-cancel', method: 'confirm', title: 'Shared session', message: 'cancel me' })
    await expect(dispatch(fakeCaller(editorShare.shareId, 'operator', 'ui-shared-cancel-call'), 'ui.cancel', {
      id: 'ui-shared-cancel', sessionKey: session,
    })).resolves.toMatchObject({ accepted: true })

    gw.ui.onDesktopRequest({ sessionFile: otherSession, id: 'ui-other-worker', method: 'confirm', title: 'Other session', message: 'private' })
    for (const method of ['ui.respond', 'ui.cancel'] as const) {
      await expect(dispatch(fakeCaller(editorShare.shareId, 'operator', `resolved-${method}`), method, {
        id: 'ui-other-worker', sessionKey: session, ...(method === 'ui.respond' ? { confirmed: true } : {}),
      })).rejects.toMatchObject({ code: 'forbidden' })
    }

    const binding = { ownerEpoch: 4, pathHash: 'guest-scope-tui-path', sessionId: 'guest-scope-tui-session', leaseId: 'guest-scope-tui-lease', generation: 2 }
    gw.ui.onTuiRequest(session, binding, {
      requestId: 'guest-scope-tui-question', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] },
    })
    await expect(dispatch(fakeCaller(editorShare.shareId, 'operator', 'tui-activity-shared'), 'ui.activity', {
      id: 'guest-scope-tui-question', sessionKey: session,
    })).resolves.toMatchObject({ accepted: expect.any(Boolean) })
    await expect(dispatch(fakeCaller(editorShare.shareId, 'operator', 'tui-missing-submission'), 'ui.respond', {
      id: 'guest-scope-tui-question', sessionKey: session, result: { cancelled: false, answers: [] },
    })).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('serves only attachment paths referenced by the shared session timeline', async () => {
    const sharedPath = await host.saveAttachment(Buffer.from('shared-image'), 'shared.png')
    const sharedTextPath = await host.saveAttachment(Buffer.from('shared-note'), 'notes.txt')
    const punctuatedTextPath = await host.saveAttachment(Buffer.from('punctuated-note'), 'notes-punct.txt')
    const privatePath = await host.saveAttachment(Buffer.from('private-image'), 'private.png')
    host.sessions.get(session)!.items[0].text = `Please inspect ${sharedPath}\n\"${sharedTextPath}\"\nSee ${punctuatedTextPath}).`
    host.sessions.get(otherSession)!.items[0].text = `Do not expose ${privatePath}`
    const { offer } = await createShare('viewer')
    const dispatch = rpcDispatch()
    const caller = fakeCaller(offer.shareId, 'viewer', 'attachment-ref-set')

    await expect(dispatch(caller, 'attachment.get', { path: sharedPath })).resolves.toEqual({
      mime: 'image/jpeg', data: Buffer.from('shared-image').toString('base64'),
    })
    await expect(dispatch(caller, 'attachment.get', { path: sharedTextPath })).resolves.toMatchObject({
      data: Buffer.from('shared-note').toString('base64'),
    })
    await expect(dispatch(caller, 'attachment.get', { path: punctuatedTextPath })).resolves.toMatchObject({
      data: Buffer.from('punctuated-note').toString('base64'),
    })
    await expect(dispatch(caller, 'attachment.get', { path: privatePath })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('disconnects a guest after three scope violations within the connection window', async () => {
    const { offer } = await createShare('viewer')
    const client = await connectShare(offer)
    await expect(client.call('project.list', {})).rejects.toMatchObject({ err: { code: 'forbidden' } })
    await expect(client.call('session.watchList', {})).rejects.toMatchObject({ err: { code: 'forbidden' } })
    const third = client.call('review.diff', { sessionKey: session, scope: 'git' }).catch(() => undefined)
    await client.waitForClose()
    await third
    expect(client.closeCode).toBe(4008)
  })

  it('forgets scope violations after the minute window using the gateway clock', async () => {
    const { offer } = await createShare('viewer')
    const caller = fakeCaller(offer.shareId, 'viewer', 'scope-violation-window')
    const close = vi.fn()
    caller.close = close
    const dispatch = rpcDispatch()
    const violate = () => dispatch(caller, 'project.list', {}).catch((error: unknown) => error)

    expect(errorCode(await violate())).toBe('forbidden')
    expect(errorCode(await violate())).toBe('forbidden')
    now += 60_001
    expect(errorCode(await violate())).toBe('forbidden')
    expect(close).not.toHaveBeenCalled()
    expect(errorCode(await violate())).toBe('forbidden')
    expect(errorCode(await violate())).toBe('forbidden')
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('guest hello and event isolation', () => {
  it('returns schema-valid restricted hello to guests while preserving device hello payload behavior', async () => {
    const { offer } = await createShare('viewer')
    const pair = decodePairLink(gw.regeneratePairing()!.link)!
    const device = newClient()
    await device.connectPayload(localEndpoint(), base64UrlDecode(pair.hostPub), {
      name: 'paired-device', platform: 'node-test', pair: pair.pairToken,
    })
    gw.regeneratePairing()
    const deviceHelloBefore = await device.call('host.hello', HELLO_PARAMS)
    expect(HelloResultSchema.parse(deviceHelloBefore)).toEqual(deviceHelloBefore)
    expect(deviceHelloBefore).toMatchObject({ endpoints: gw.endpoints(), webPairLink: expect.any(String) })

    const guest = await connectShare(offer)
    const guestHello = await guest.call('host.hello', HELLO_PARAMS)
    expect(HelloResultSchema.parse(guestHello)).toEqual(guestHello)
    expect(guestHello).toMatchObject({
      hostId: 'h_guest_scope_test', hostName: 'fake-desktop', version: '0.0.0-test',
      epoch: gw.hub.epoch, deviceId: `guest_${offer.shareId}`, role: 'viewer', assets: [],
    })
    expect(guestHello).not.toHaveProperty('webPairLink')
    expect(guestHello).not.toHaveProperty('endpoints')
    expect(guestHello).not.toHaveProperty('ownerProtocol')
    await guest.call('session.open', { sessionKey: offer.sessionKey })

    expect(await device.call('host.hello', HELLO_PARAMS)).toEqual(deviceHelloBefore)
  })

  it('bootstraps from session.open alone with snapshot turns and pendingUi', async () => {
    gw.ui.onDesktopRequest({ sessionFile: session, id: 'bootstrap-ui', method: 'confirm', title: 'Bootstrap?', message: 'pending' })
    const { offer } = await createShare('viewer')
    const guest = await connectShare(offer)
    await guest.call('host.hello', HELLO_PARAMS)
    const opened = await guest.call('session.open', { sessionKey: offer.sessionKey }) as {
      kind?: string
      turns?: unknown
      pendingUi?: Array<{ id?: string }>
    }
    expect(opened.kind).toBe('snapshot')
    expect(JSON.stringify(opened.turns ?? '')).toContain('first user turn')
    expect(opened.pendingUi).toContainEqual(expect.objectContaining({ id: 'bootstrap-ui' }))
  })

  it('drops other-session patches/UI and all settings events, but passes shared-session patches/UI', async () => {
    const { offer } = await createShare('viewer')
    const guest = await connectShare(offer)
    await guest.call('host.hello', HELLO_PARAMS)
    await guest.call('session.open', { sessionKey: offer.sessionKey })

    const conn = liveGuestConnection(offer.shareId)
    await gw.hub.authorize(otherSession)
    const hubInternals = gw.hub as unknown as {
      entries: Map<string, { subscribers: Set<unknown> }>
      listWatchers: Map<unknown, { projectId?: string }>
      dirty: Set<string>
      flushList: () => void
    }
    hubInternals.entries.get(normalizeSessionFileKey(otherSession))!.subscribers.add(conn)
    hubInternals.listWatchers.set(conn, { projectId: '/work/pi-app' })
    hubInternals.dirty.add(normalizeSessionFileKey(session))
    hubInternals.flushList()
    expect(guest.events.some((event) => event.m === 'sessions.update')).toBe(false)

    await host.playRun(otherSession, 'private session activity', { ask: true })
    gw.sink.settingsChanged('capabilities', session)
    gw.sink.settingsChanged('cacheWarming')
    expect(guest.events.some((event) => event.m === 'settings.changed')).toBe(false)

    await host.playRun(session, 'shared session activity', { ask: true })
    await guest.waitFor((event) => event.m === 'turn.patch' && (event.p as { sessionKey?: string }).sessionKey === session)
    await guest.waitFor((event) => event.m === 'ui.request' && (event.p as { sessionKey?: string }).sessionKey === session)

    expect(guest.events.some((event) => event.m === 'settings.changed')).toBe(false)
    expect(guest.events.some((event) => event.m === 'turn.patch' && (event.p as { sessionKey?: string }).sessionKey === otherSession)).toBe(false)
    expect(guest.events.some((event) => event.m === 'ui.request' && (event.p as { sessionKey?: string }).sessionKey === otherSession)).toBe(false)
  })
})

describe('share-active rechecks', () => {
  it('does not start a send if the share expires after dispatch but before the host side-effect boundary', async () => {
    const { offer } = await createShare('operator')
    const guest = await connectShare(offer)
    const authorized = deferred<void>()
    const releaseAuthorization = deferred<void>()
    const originalAuthorize = gw.hub.authorize.bind(gw.hub)
    let pauseOnce = true
    vi.spyOn(gw.hub, 'authorize').mockImplementation(async (sessionKey) => {
      const result = await originalAuthorize(sessionKey)
      if (pauseOnce) {
        pauseOnce = false
        authorized.resolve()
        await releaseAuthorization.promise
      }
      return result
    })

    const pending = guest.call('turn.send', { sessionKey: offer.sessionKey, text: 'must not reach host', mode: 'prompt', clientMessageId: 'expire-before-side-effect' })
      .catch((error: unknown) => error)
    await authorized.promise
    now = offer.exp
    releaseAuthorization.resolve()
    const result = await pending

    expect(errorCode(result)).toBe('share_expired')
    expect(host.calls.sent).toHaveLength(0)
  })

  it('lets an already-started send finish after revoke, but rejects every new send', async () => {
    const { offer } = await createShare('operator')
    const guest = await connectShare(offer)
    const sendStarted = deferred<void>()
    const releaseSend = deferred<void>()
    const originalSend = host.send.bind(host)
    host.send = async (sessionFile, text, mode, capabilities) => {
      if (text === 'already started') {
        sendStarted.resolve()
        await releaseSend.promise
      }
      await originalSend(sessionFile, text, mode, capabilities)
    }

    const alreadyStarted = guest.call('turn.send', {
      sessionKey: offer.sessionKey, text: 'already started', mode: 'prompt', clientMessageId: 'revoke-after-start',
    }).catch((error: unknown) => error)
    await sendStarted.promise
    const connection = liveGuestConnection(offer.shareId)
    expect(gw.revokeShare(offer.shareId)).toBe(true)
    releaseSend.resolve()
    await guest.waitForClose()
    await alreadyStarted
    await vi.waitFor(() => expect(host.calls.sent.filter((call) => call.text === 'already started')).toHaveLength(1))

    const dispatch = rpcDispatch()
    await expect(dispatch(connection, 'turn.send', {
      sessionKey: offer.sessionKey, text: 'new after revoke', mode: 'prompt', clientMessageId: 'new-after-revoke',
    })).rejects.toMatchObject({ code: 'share_revoked' })
    expect(host.calls.sent.filter((call) => call.text === 'new after revoke')).toHaveLength(0)
  })

  it('does not abort after the share is revoked while clearQueue is pending', async () => {
    const { offer } = await createShare('operator')
    const guest = await connectShare(offer)
    const clearStarted = deferred<void>()
    const releaseClear = deferred<void>()
    const fake = host as unknown as {
      clearQueue: (sessionFile: string) => Promise<string[]>
      abort: (sessionFile: string) => Promise<{ wasRunning: boolean; stopped: boolean }>
    }
    const originalAbort = fake.abort.bind(host)
    let abortCalls = 0
    fake.clearQueue = async () => {
      clearStarted.resolve()
      await releaseClear.promise
      return ['queued text']
    }
    fake.abort = async (sessionFile: string) => {
      abortCalls += 1
      return originalAbort(sessionFile)
    }
    const connection = liveGuestConnection(offer.shareId)
    const pending = guest.call('turn.abort', { sessionKey: offer.sessionKey }).catch((error: unknown) => error)
    await clearStarted.promise
    expect(gw.revokeShare(offer.shareId)).toBe(true)
    releaseClear.resolve()
    const result = await pending
    expect(result).toBeInstanceOf(Error)
    expect(abortCalls).toBe(0)
    const dispatch = rpcDispatch()
    await expect(dispatch(connection, 'turn.abort', { sessionKey: offer.sessionKey })).rejects.toMatchObject({ code: 'share_revoked' })
    expect(abortCalls).toBe(0)
  })

  it('does not deliver queued patches after the share expires', async () => {
    const { offer } = await createShare('viewer')
    const guest = await connectShare(offer)
    await guest.call('host.hello', HELLO_PARAMS)
    await guest.call('session.open', { sessionKey: offer.sessionKey })
    const conn = liveGuestConnection(offer.shareId)
    conn.queuePatches(session, [{ seq: 424242, sessionKey: session, turnId: 't-exp', op: 'text.append', text: 'after expiry' } as unknown as TurnPatch])
    now = offer.exp
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(guest.events.some((event) => event.m === 'turn.patch')).toBe(false)
  })

  it('rejects a send after expiry before the handler reaches the host port', async () => {
    const { offer } = await createShare('operator')
    const guest = await connectShare(offer)
    now = offer.exp
    await expect(guest.call('turn.send', {
      sessionKey: offer.sessionKey, text: 'expired send', mode: 'prompt', clientMessageId: 'send-after-expiry',
    })).rejects.toMatchObject({ err: { code: 'share_expired' } })
    expect(host.calls.sent.filter((call) => call.text === 'expired send')).toHaveLength(0)
  })
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
