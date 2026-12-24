import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { base64UrlDecode, decodePairLink, type OpenResult, type PairOffer, type TurnPatch } from '@shared/remote'
import { HandshakeError, generateKeyPair } from '@shared/remote/crypto'
import { RemoteGateway, hostAddresses, lanAddresses } from '../gateway'
import { AuthStore } from '../auth-store'
import { remoteTap } from '../tap'
import { FakeHost } from '../testing/fake-host'
import { NodeRemoteClient, RemoteRpcError } from '../testing/node-client'

let host: FakeHost
let gw: RemoteGateway
let session: string
const clients: NodeRemoteClient[] = []

async function offer(): Promise<PairOffer> {
  const link = gw.regeneratePairing()!.link
  return decodePairLink(link)!
}

async function pairNew(name = 'phone'): Promise<NodeRemoteClient> {
  const o = await offer()
  const c = new NodeRemoteClient(generateKeyPair(), name)
  await c.connect(o.endpoints[0], base64UrlDecode(o.hostPub), o.pairToken)
  clients.push(c)
  return c
}

async function reconnect(c: NodeRemoteClient): Promise<NodeRemoteClient> {
  const o = await offer()
  const next = new NodeRemoteClient(c.identity, c.name)
  await next.connect(o.endpoints[0], base64UrlDecode(o.hostPub))
  clients.push(next)
  return next
}

const patchesOf = (c: NodeRemoteClient): TurnPatch[] =>
  c.events.filter((e) => e.m === 'turn.patch').flatMap((e) => (e.p as { patches: TurnPatch[] }).patches)

/** iss_20261121165413 F-03: strictly longer than the hub's ANNOUNCE_PENDING_MS (10 min). */
const ANNOUNCE_LEASE_FOR_TEST_MS = 11 * 60_000

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms))

beforeEach(async () => {
  host = new FakeHost({ projects: ['/work/pi-app', '/work/secret'] })
  host.store.set('remote', { enabled: true, port: 47900, hostId: 'h_test', devices: [], projects: ['/work/pi-app'] })
  session = host.addSession('/work/pi-app', '修复登录', [
    { user: '查 401', answer: '是并发刷新。', tools: [{ name: 'read', args: { path: 'src/auth.ts' }, output: 'code' }] },
    { user: '修一下', answer: '修好了。' },
  ])
  host.addSession('/work/secret', '机密', [{ user: 'x', answer: 'y' }])
  gw = new RemoteGateway(host)
  gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
  await gw.start({ port: 0, host: '127.0.0.1' })
  host.sink = gw.sink
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()))
  await gw.stop()
  host.dispose()
})

describe('pairing and authentication', () => {
  it('pairs with a fresh token, then reconnects without one', async () => {
    const c = await pairNew()
    expect(c.hello).toMatchObject({ hostId: 'h_test', role: 'operator', epoch: gw.hub.epoch })
    const hello = await c.call('host.hello', { app: { name: 't', version: '1', platform: 'node' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    expect(hello).toMatchObject({ hostName: 'fake-desktop', deviceId: c.hello!.deviceId })
    await c.close()
    const again = await reconnect(c)
    expect(again.hello!.deviceId).toBe(c.hello!.deviceId)
  })

  it('a used, replaced or expired token is refused; unknown devices are unpaired', async () => {
    const o = await offer()
    await new NodeRemoteClient(generateKeyPair()).connect(o.endpoints[0], base64UrlDecode(o.hostPub), o.pairToken).then((h) => h)
    const second = new NodeRemoteClient(generateKeyPair())
    await expect(second.connect(o.endpoints[0], base64UrlDecode(o.hostPub), o.pairToken)).rejects.toMatchObject({ code: 'pair_used' })

    const old = await offer()
    const fresh = await offer()
    await expect(new NodeRemoteClient(generateKeyPair()).connect(fresh.endpoints[0], base64UrlDecode(fresh.hostPub), old.pairToken)).rejects.toMatchObject({ code: 'pair_used' })

    await expect(new NodeRemoteClient(generateKeyPair()).connect(fresh.endpoints[0], base64UrlDecode(fresh.hostPub))).rejects.toBeInstanceOf(HandshakeError)
  })

  it('expired token', async () => {
    let now = Date.now()
    await gw.stop()
    gw = new RemoteGateway(host, () => now)
    gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
    await gw.start({ port: 0, host: '127.0.0.1' })
    const o = decodePairLink(gw.regeneratePairing()!.link)!
    now += 6 * 60_000
    await expect(new NodeRemoteClient(generateKeyPair()).connect(o.endpoints[0], base64UrlDecode(o.hostPub), o.pairToken)).rejects.toMatchObject({ code: 'pair_expired' })
  })

  it('loopback peers (a local frpc / ssh tunnel) are not locked out by failed handshakes', async () => {
    const o = await offer()
    for (let i = 0; i < 25; i++) {
      await expect(new NodeRemoteClient(generateKeyPair()).connect(o.endpoints[0], base64UrlDecode(o.hostPub))).rejects.toBeInstanceOf(HandshakeError)
    }
    await pairNew()
  })

  it('revoked devices are disconnected and refused', async () => {
    const c = await pairNew()
    expect(gw.revokeDevice(c.hello!.deviceId)).toBe(true)
    await settle()
    expect(c.closeCode).toBe(4006)
    await expect(reconnect(c)).rejects.toMatchObject({ code: 'revoked' })
  })

  it('only hs1/hs2 travel as text; everything after is binary ciphertext', async () => {
    const c = await pairNew()
    await c.call('project.list', {})
    await c.call('session.open', { sessionKey: session })
    const text = c.rawFrames.filter((f) => !f.binary)
    expect(text).toHaveLength(1)
    expect(JSON.parse(text[0].bytes.toString()).t).toBe('hs2')
    for (const f of c.rawFrames.filter((x) => x.binary)) expect(f.bytes.includes(Buffer.from('修复登录'))).toBe(false)
  })

  it('plaintext or tampered frames after the handshake close the socket', async () => {
    const c = await pairNew()
    c.sendRaw('{"v":1,"k":"req","id":"x","m":"project.list","p":{}}', false)
    await settle()
    expect(c.closeCode).toBe(4002)
    const d = await pairNew()
    d.sendRaw(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]), true)
    await settle()
    expect(d.closeCode).toBe(4002)
  })
})

describe('sessions', () => {
  it('lists only whitelisted projects and refuses others', async () => {
    const c = await pairNew()
    expect((await c.call('project.list', {})).projects).toEqual([{ id: '/work/pi-app', name: 'pi-app' }])
    const { sessions } = await c.call('session.watchList', {})
    expect(sessions.map((s) => s.title)).toEqual(['修复登录'])
    const secret = [...host.sessions.keys()].find((k) => k.includes('secret'))!
    await expect(c.call('session.open', { sessionKey: secret })).rejects.toMatchObject({ err: { code: 'forbidden' } })
    await expect(c.call('session.watchList', { projectId: '/work/secret' })).rejects.toBeInstanceOf(RemoteRpcError)
  })

  it('serializes session summary updatedAt as integer milliseconds for Kotlin Long clients', async () => {
    const existing = host.sessions.get(session)!
    existing.row.updatedAt = 1_794_745_900_123.4568
    const c = await pairNew()
    const { sessions } = await c.call('session.watchList', {})
    const summary = sessions.find((row) => row.title === '修复登录')
    if (!summary) throw new Error('summary missing')
    expect(Number.isInteger(summary.updatedAt)).toBe(true)
    expect(summary.updatedAt).toBe(1_794_745_900_123)
  })

  it('pushes row-only rename and deletion updates to list watchers', async () => {
    const c = await pairNew()
    await c.call('session.watchList', {})
    const row = host.sessions.get(session)!.row
    host.sessions.get(session)!.row = { ...row, title: 'renamed session', updatedAt: row.updatedAt + 1 }
    await gw.hub.listSummaries()
    const renamed = await c.waitFor((event) => event.m === 'sessions.update' &&
      ((event.p as { sessions?: Array<{ title: string }> }).sessions ?? []).some((s) => s.title === 'renamed session'))
    expect((renamed.p as { sessions: Array<{ title: string }> }).sessions[0].title).toBe('renamed session')

    host.sessions.delete(session)
    await gw.hub.listSummaries()
    const removed = await c.waitFor((event) => event.m === 'sessions.update' &&
      ((event.p as { removed?: string[] }).removed ?? []).includes(session))
    expect((removed.p as { removed: string[] }).removed).toContain(session)
  })

  it('uses one canonical session key across Windows inbox, open, and live patches', async () => {
    const existing = host.sessions.get(session)!
    host.sessions.delete(session)
    const windowsFile = 'C:\\Users\\quocn\\.pi\\agent\\sessions\\win-session.jsonl'
    existing.row = { ...existing.row, sessionFile: windowsFile }
    host.sessions.set(windowsFile, existing)
    session = windowsFile

    const c = await pairNew()
    const { sessions } = await c.call('session.watchList', {})
    const summary = sessions.find((row) => row.sessionKey.includes('win-session'))!
    const opened = (await c.call('session.open', { sessionKey: windowsFile })) as OpenResult
    const expected = 'C:/Users/quocn/.pi/agent/sessions/win-session.jsonl'

    expect(summary.sessionKey).toBe(expected)
    expect(opened.sessionKey).toBe(expected)
    expect(opened.turns).toHaveLength(2)

    // A canonical client key must still resolve to the raw Windows path for host/SDK I/O.
    host.capabilities[windowsFile] = ['pi-ui']
    const caps = await c.call('capability.list', { sessionKey: expected })
    expect(caps.capabilities.find((row) => row.id === 'pi-ui')?.enabled).toBe(true)

    gw.sink.settingsChanged('capabilities', windowsFile)
    const settings = await c.waitFor((event) => event.m === 'settings.changed')
    expect((settings.p as { sessionKey: string }).sessionKey).toBe(expected)

    await c.call('session.watchList', {})
    await host.playRun(windowsFile, 'live Windows run', { ask: true })
    const evt = await c.waitFor((event) => event.m === 'turn.patch')
    expect((evt.p as { sessionKey: string }).sessionKey).toBe(expected)
    const ui = await c.waitFor((event) => event.m === 'ui.request')
    expect((ui.p as { sessionKey: string }).sessionKey).toBe(expected)
    await c.call('ui.respond', { id: (ui.p as { id: string }).id, result: { cancelled: false, answers: [] } })
    const dismiss = await c.waitFor((event) => event.m === 'ui.dismiss')
    expect((dismiss.p as { sessionKey: string }).sessionKey).toBe(expected)
    const inboxUpdate = await c.waitFor((event) => event.m === 'sessions.update')
    expect((inboxUpdate.p as { sessions: Array<{ sessionKey: string }> }).sessions[0].sessionKey).toBe(expected)
  })

  it.skipIf(process.platform !== 'win32')('resolves a canonical session key to its native path before rows are warm', async () => {
    const existing = host.sessions.get(session)!
    host.sessions.delete(session)
    const windowsFile = 'C:\\Users\\quocn\\.pi\\agent\\sessions\\cold-session.jsonl'
    existing.row = { ...existing.row, sessionFile: windowsFile }
    host.sessions.set(windowsFile, existing)
    session = windowsFile

    const c = await pairNew()
    const opened = (await c.call('session.open', { sessionKey: 'C:/Users/quocn/.pi/agent/sessions/cold-session.jsonl' })) as OpenResult
    expect(opened.sessionKey).toBe('C:/Users/quocn/.pi/agent/sessions/cold-session.jsonl')
    expect(opened.turns).toHaveLength(2)
  })

  it.skipIf(process.platform !== 'win32')('resolves a canonical Windows key to native host I/O before rows are warm', async () => {
    const existing = host.sessions.get(session)!
    host.sessions.delete(session)
    const windowsFile = 'C:\\Users\\quocn\\.pi\\agent\\sessions\\cold-session.jsonl'
    existing.row = { ...existing.row, sessionFile: windowsFile }
    host.sessions.set(windowsFile, existing)
    session = windowsFile

    const c = await pairNew()
    const opened = (await c.call('session.open', { sessionKey: 'C:/Users/quocn/.pi/agent/sessions/cold-session.jsonl' })) as OpenResult
    expect(opened.sessionKey).toBe('C:/Users/quocn/.pi/agent/sessions/cold-session.jsonl')
    expect(opened.turns).toHaveLength(2)
  })

  it('canonicalizes the session keys returned by create and fork on Windows', async () => {
    const c = await pairNew()
    const createdRaw = 'C:\\Users\\quocn\\.pi\\agent\\sessions\\created.jsonl'
    host.createSession = async () => createdRaw
    const created = await c.call('session.create', { projectId: '/work/pi-app' })
    expect(created.sessionKey).toBe('C:/Users/quocn/.pi/agent/sessions/created.jsonl')

    const opened = (await c.call('session.open', { sessionKey: session })) as OpenResult
    const anchor = opened.turns!.at(-1)!.anchor
    const forkedRaw = 'C:\\Users\\quocn\\.pi\\agent\\sessions\\forked.jsonl'
    host.fork = async () => ({ sessionFile: forkedRaw, editorText: '修一下' })
    const forked = await c.call('session.fork', { sessionKey: session, anchor })
    expect(forked.sessionKey).toBe('C:/Users/quocn/.pi/agent/sessions/forked.jsonl')
  })

  it('opens a snapshot, streams a run, and replays from a cursor after reconnect', async () => {
    const c = await pairNew()
    const open = (await c.call('session.open', { sessionKey: session })) as OpenResult
    expect(open.kind).toBe('snapshot')
    expect(open.turns!.map((t) => t.answer)).toEqual(['是并发刷新。', '修好了。'])
    expect(open.turns![0].activity.counts.read).toBe(1)

    await c.call('turn.send', { sessionKey: session, text: '再跑一遍测试', mode: 'prompt', clientMessageId: 'm_00000001' })
    await settle(200)
    const patches = patchesOf(c)
    expect(patches.map((p) => p.op)).toContain('turn.settle')
    const seqs = patches.map((p) => p.seq)
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs)
    const lastSeq = seqs[seqs.length - 1]

    // Reconnect with the cursor of the middle of the run → replay of the remainder.
    await c.close()
    const d = await reconnect(c)
    const replay = (await d.call('session.open', { sessionKey: session, cursor: { epoch: open.epoch, seq: seqs[2] } })) as OpenResult
    expect(replay.kind).toBe('replay')
    expect(replay.patches!.map((p) => p.seq)[0]).toBe(seqs[3])
    expect(replay.seq).toBe(lastSeq)

    // A foreign epoch forces a snapshot with a resync reason.
    const resync = (await d.call('session.open', { sessionKey: session, cursor: { epoch: 'e_other', seq: 3 } })) as OpenResult
    expect(resync).toMatchObject({ kind: 'snapshot', resync: 'epoch_changed' })
    expect(resync.turns!.at(-1)!.answer).toBe('全部通过，没有回归。')
  })

  it('coalesced text appends keep a gap-free sequence via seqTo', async () => {
    const c = await pairNew()
    await c.call('session.open', { sessionKey: session })
    await host.playRun(session, 'go') // synchronous: every append lands in one flush window
    await settle(200)
    const patches = patchesOf(c)
    const merged = patches.find((p) => p.op === 'text.append' && p.seqTo !== undefined)
    expect(merged).toBeDefined()
    let expected = patches[0].seq
    for (const p of patches) {
      expect(p.seq).toBe(expected)
      expected = (p.op === 'text.append' && p.seqTo !== undefined ? p.seqTo : p.seq) + 1
    }
  })

  it('turn.send is idempotent per clientMessageId and forwards session capabilities', async () => {
    host.capabilities[session] = ['pi-ui']
    const c = await pairNew()
    const a = await c.call('turn.send', { sessionKey: session, text: '补充', mode: 'steer', clientMessageId: 'm_dupe0001' })
    const b = await c.call('turn.send', { sessionKey: session, text: '补充', mode: 'steer', clientMessageId: 'm_dupe0001' })
    expect(a).toEqual({ accepted: true })
    expect(b).toEqual({ accepted: true, duplicate: true })
    expect(host.calls.sent).toEqual([{ sessionFile: session, text: '补充', mode: 'steer', capabilities: ['pi-ui'] }])
  })

  it('dequeue and abort pull queued messages back', async () => {
    const c = await pairNew()
    ;(host as unknown as { sessions: Map<string, { running: boolean }> }).sessions.get(session)!.running = true
    await c.call('turn.send', { sessionKey: session, text: '先改测试', mode: 'steer', clientMessageId: 'm_queue001' })
    await c.call('turn.send', { sessionKey: session, text: '再更新文档', mode: 'followUp', clientMessageId: 'm_queue002' })
    expect(await c.call('turn.dequeue', { sessionKey: session })).toEqual({ restored: ['先改测试', '再更新文档'] })
    expect(await c.call('turn.dequeue', { sessionKey: session })).toEqual({ restored: [] })
    await c.call('turn.send', { sessionKey: session, text: '最后提交', mode: 'followUp', clientMessageId: 'm_queue003' })
    // Truthful abort: wasRunning/stopped carry the explicit facts; aborted stays true only when a
    // running turn actually stopped (spec T2 no-ambiguous-success).
    expect(await c.call('turn.abort', { sessionKey: session })).toEqual({ aborted: true, wasRunning: true, stopped: true, restored: ['最后提交'] })
    expect(host.calls.aborted).toEqual([session])
  })

  it('lists slash commands for the session project', async () => {
    const c = await pairNew()
    const r = (await c.call('command.list', { sessionKey: session })) as { commands: { name: string; category: string }[] }
    expect(r.commands.map((x) => x.name)).toContain('/skill:pdf')
    expect(new Set(r.commands.map((x) => x.category))).toEqual(new Set(['prompt', 'skill', 'extension']))
  })

  it('browses and searches project files', async () => {
    const c = await pairNew()
    const root = (await c.call('file.list', { sessionKey: session, path: '.' })) as { entries: { name: string; dir: boolean }[] }
    expect(root.entries.map((e) => e.name)).toEqual(['docs', 'src', 'package.json', 'README.md'])
    const src = (await c.call('file.list', { sessionKey: session, path: 'src' })) as { entries: { path: string }[] }
    expect(src.entries.map((e) => e.path)).toEqual(['src/main', 'src/auth.ts', 'src/index.ts'])
    await expect(c.call('file.list', { sessionKey: session, path: '../etc' })).rejects.toMatchObject({ err: { code: 'not_found' } })
    const found = (await c.call('file.search', { sessionKey: session, query: 'AUTH' })) as { entries: { path: string }[] }
    expect(found.entries.map((e) => e.path)).toEqual(['src/auth.ts'])
  })

  it('reviews the working tree: file list, then one file\'s lines', async () => {
    const c = await pairNew()
    gw.setDeviceRole(c.hello!.deviceId, 'viewer')
    const list = await c.call('review.diff', { sessionKey: session, scope: 'git' })
    expect(list.branch).toBe('main')
    expect(list.file).toBeUndefined()
    expect(list.files).toEqual([
      { path: 'src/auth.ts', add: 4, del: 2, status: 'modified' },
      { path: 'docs/设计 说明.md', add: 3, del: 0, status: 'added' },
      { path: 'assets/logo.png', add: 0, del: 0, status: 'binary' },
    ])
    const one = await c.call('review.diff', { sessionKey: session, scope: 'git', path: 'src/auth.ts' })
    expect(one.file!.lines.slice(0, 3)).toEqual([
      { k: 'ctx', o: 10, n: 10, s: '  const now = Date.now()' },
      { k: 'del', o: 11, s: '  if (token.exp < now) return renew(token)' },
      { k: 'add', n: 11, s: '  // Refresh 30 s early so in-flight requests never carry an expired token.' },
    ])
    expect(one.file!.lines.filter((l) => l.k === 'gap')).toEqual([{ k: 'gap', s: 'export function logout() {' }])
    expect(one.file!.lines.find((l) => l.s === '  store.clear({ keepDevice: true })')).toEqual({ k: 'add', n: 42, s: '  store.clear({ keepDevice: true })' })
    await expect(c.call('review.diff', { sessionKey: session, scope: 'git', path: 'nope.ts' })).rejects.toMatchObject({ err: { code: 'not_found' } })
  })

  it('reviews what one turn changed', async () => {
    const s2 = host.addSession('/work/pi-app', '改动', [
      {
        user: '改一下',
        answer: '好了',
        tools: [
          { name: 'edit', args: { path: 'src/a.ts', edits: [{ oldText: 'x', newText: 'y' }] }, output: 'ok', details: { diff: '  4 keep\n-5 old line\n+5 new line\n    ...\n 20 tail' } },
          { name: 'write', args: { path: 'src/b.ts', content: 'one\ntwo' }, output: 'ok' },
          { name: 'edit', args: { path: 'src/c.ts', edits: [{ oldText: 'a\n', newText: 'b\nc\n' }] }, output: 'ok' },
        ],
      },
    ])
    const c = await pairNew()
    const open = (await c.call('session.open', { sessionKey: s2 })) as OpenResult
    const turnId = open.turns![0].id
    const list = await c.call('review.diff', { sessionKey: s2, scope: 'turn', turnId })
    expect(list.files).toEqual([
      { path: 'src/a.ts', add: 1, del: 1, status: 'modified' },
      { path: 'src/b.ts', add: 2, del: 0, status: 'added' },
      { path: 'src/c.ts', add: 2, del: 1, status: 'modified' },
    ])
    // No pi diff (edit pairs only): lines are synthesized without numbers.
    const c3 = await c.call('review.diff', { sessionKey: s2, scope: 'turn', turnId, path: 'src/c.ts' })
    expect(c3.file!.lines).toEqual([
      { k: 'del', s: 'a' },
      { k: 'add', s: 'b' },
      { k: 'add', s: 'c' },
    ])
    const a = await c.call('review.diff', { sessionKey: s2, scope: 'turn', turnId, path: 'src/a.ts' })
    expect(a.file!.lines).toEqual([
      { k: 'ctx', o: 4, s: 'keep' },
      { k: 'del', o: 5, s: 'old line' },
      { k: 'add', n: 5, s: 'new line' },
      { k: 'gap', s: '' },
      { k: 'ctx', o: 20, s: 'tail' },
    ])
    await expect(c.call('review.diff', { sessionKey: s2, scope: 'turn', turnId: 'nope' })).rejects.toMatchObject({ err: { code: 'not_found' } })
  })

  it('rewinds to before a user message and tells viewers to re-open', async () => {
    const c = await pairNew()
    const open = (await c.call('session.open', { sessionKey: session })) as { turns: { anchor: string; user: { text: string } }[] }
    const last = open.turns[open.turns.length - 1]
    expect(await c.call('turn.rewind', { sessionKey: session, anchor: last.anchor })).toEqual({ editorText: last.user.text })
    // Broadcast is async; a fixed sleep races under full-suite batch load — poll for the patch instead.
    await vi.waitFor(() => {
      expect(patchesOf(c).map((p) => p.op)).toContain('timeline.reset')
      expect(host.calls.settingsNotified).toContain('rewound')
    })
    const again = (await c.call('session.open', { sessionKey: session })) as { turns: unknown[] }
    expect(again.turns).toHaveLength(open.turns.length - 1)
  })

  it('lists branches after a rewind and switches back', async () => {
    const c = await pairNew()
    const open = (await c.call('session.open', { sessionKey: session })) as OpenResult
    const last = open.turns![open.turns!.length - 1]
    await c.call('turn.rewind', { sessionKey: session, anchor: last.anchor })
    await host.playRun(session, '换个思路')
    const { branches } = await c.call('session.branches', { sessionKey: session })
    expect(branches).toHaveLength(2)
    expect(branches[0]).toMatchObject({ current: true, title: '换个思路', turns: open.turns!.length })
    const old = branches.find((b) => !b.current)!
    expect(old).toMatchObject({ title: last.user.text, turns: open.turns!.length })
    expect(await c.call('session.switchBranch', { sessionKey: session, leafId: old.leafId })).toEqual({})
    await settle()
    expect(patchesOf(c).filter((p) => p.op === 'timeline.reset').length).toBeGreaterThanOrEqual(2)
    const again = (await c.call('session.open', { sessionKey: session })) as OpenResult
    expect(again.turns![again.turns!.length - 1].user.text).toBe(last.user.text)
    expect((await c.call('session.branches', { sessionKey: session })).branches.find((b) => b.current)!.leafId).toBe(old.leafId)
    await expect(c.call('session.switchBranch', { sessionKey: session, leafId: 'nope' })).rejects.toMatchObject({ err: { code: 'not_found' } })
  })

  it('forks before a message into a new session of the same project', async () => {
    const c = await pairNew()
    await c.call('session.watchList', {})
    const open = (await c.call('session.open', { sessionKey: session })) as OpenResult
    const last = open.turns![open.turns!.length - 1]
    const r = await c.call('session.fork', { sessionKey: session, anchor: last.anchor })
    expect(r.editorText).toBe(last.user.text)
    expect(r.sessionKey).not.toBe(session)
    const forked = (await c.call('session.open', { sessionKey: r.sessionKey })) as OpenResult
    expect(forked.turns).toHaveLength(open.turns!.length - 1)
    gw.setDeviceRole(c.hello!.deviceId, 'viewer')
    await expect(c.call('session.fork', { sessionKey: session, anchor: last.anchor })).rejects.toMatchObject({ err: { code: 'forbidden' } })
  })

  it('refuses to rewind while running', async () => {
    const c = await pairNew()
    await c.call('session.open', { sessionKey: session })
    const h = host as unknown as { emit(e: unknown): void; base(f: string): object }
    h.emit({ ...h.base(session), type: 'run', phase: 'running' })
    await expect(c.call('turn.rewind', { sessionKey: session, anchor: 'x' })).rejects.toMatchObject({ err: { code: 'busy' } })
  })

  it('reports context usage for the session panel', async () => {
    const c = await pairNew()
    const r = (await c.call('session.stats', { sessionKey: session })) as { context: { tokens: number; window: number; breakdown: unknown[] } }
    expect(r.context.window).toBe(200_000)
    expect(r.context.tokens).toBeGreaterThan(0)
    expect(r.context.breakdown).toHaveLength(4)
  })

  it('viewers cannot write', async () => {
    const c = await pairNew()
    gw.setDeviceRole(c.hello!.deviceId, 'viewer')
    await expect(c.call('turn.send', { sessionKey: session, text: 'x', mode: 'prompt', clientMessageId: 'm_viewer01' })).rejects.toMatchObject({ err: { code: 'forbidden' } })
    await expect(c.call('settings.cacheWarming.set', { mode: 'idle' })).rejects.toMatchObject({ err: { code: 'forbidden' } })
    expect((await c.call('session.open', { sessionKey: session })).kind).toBe('snapshot')
  })

  it('pages older turns by anchor and fetches tool detail', async () => {
    for (let i = 0; i < 25; i++) host.sessions.get(session)!.items.push({ id: `x${i}`, type: 'user-message', text: `q${i}`, sessionEntryId: `q${i}`, timestamp: 9e12 + i })
    const c = await pairNew()
    const open = (await c.call('session.open', { sessionKey: session })) as OpenResult
    expect(open.turns).toHaveLength(20)
    expect(open.hasOlder).toBe(true)
    const older = await c.call('turn.page', { sessionKey: session, before: open.turns![0].anchor, limit: 20 })
    expect(older.turns.map((t) => t.user.text).slice(0, 2)).toEqual(['查 401', '修一下'])
    expect(older.hasOlder).toBe(false)
    const toolCallId = older.turns[0].steps.find((s) => s.kind === 'tool')!
    const detail = await c.call('turn.toolDetail', { sessionKey: session, toolCallId: (toolCallId as { toolCallId: string }).toolCallId })
    expect(detail.node.template).toBe('read')
  })

  it('pushes inbox updates when a session runs', async () => {
    const c = await pairNew()
    await c.call('session.watchList', {})
    await host.playRun(session, 'go')
    const update = await c.waitFor((e) => e.m === 'sessions.update', 3000)
    expect((update.p as { sessions: Array<{ sessionKey: string }> }).sessions[0].sessionKey).toBe(session)
  })

  it('creates sessions in the background only in allowed projects', async () => {
    const c = await pairNew()
    const created = await c.call('session.create', { projectId: '/work/pi-app', capabilities: ['pi-ui', 'nope'] })
    expect(host.calls.created).toEqual([created.sessionKey])
    expect(host.capabilities[created.sessionKey]).toEqual(['pi-ui'])
    await expect(c.call('session.create', { projectId: '/work/secret' })).rejects.toMatchObject({ err: { code: 'forbidden' } })
  })

  // iss_20261121165413: the web workbench always calls session.watchList between create and
  // open (Workbench onCreate → refreshSessions → openSession). loadRows' freshness prune used to
  // drop the provisional announce row (the transcript file only appears with the first reply),
  // so the next session.open resolved no row and no sessionProject → forbidden.
  it('keeps a just-created session openable and listed across a watchList refresh (iss_20261121165413)', async () => {
    const c = await pairNew()
    const created = await c.call('session.create', { projectId: '/work/pi-app' })
    await c.call('session.watchList', {})
    const opened = await c.call('session.open', { sessionKey: created.sessionKey })
    expect(opened).toMatchObject({ kind: 'snapshot', turns: [] })
    const inbox = await c.call('session.watchList', {})
    expect(((inbox as { sessions?: Array<{ sessionKey: string }> }).sessions ?? (inbox as unknown as Array<{ sessionKey: string }>)).some((s) => s.sessionKey === created.sessionKey)).toBe(true)
  })

  it('still denies non-allowlisted sessions after a rows refresh (iss_20261121165413 negative)', async () => {
    const c = await pairNew()
    await c.call('session.watchList', {})
    const secretFile = [...host.sessions.values()].find((s) => s.row.projectId === '/work/secret')!.row.sessionFile
    await expect(c.call('session.open', { sessionKey: secretFile })).rejects.toMatchObject({ err: { code: 'forbidden' } })
    // A crafted wire key that merely looks like a transcript in a non-allowed project stays denied.
    await expect(c.call('session.open', { sessionKey: '/work/secret/crafted-iss-20261121165413.jsonl' })).rejects.toMatchObject({ err: { code: 'forbidden' } })
  })

  // iss_20261121165413 F-04: an announced session must be scoped to its own project in watchList
  // snapshots, exactly like disk rows — no cross-project provisional leak.
  it('scopes announced sessions to the requested project in watchList (iss_20261121165413 F-04)', async () => {
    await gw.stop()
    host.dispose()
    host = new FakeHost({ projects: ['/work/pi-app', '/work/other'] })
    host.store.set('remote', { enabled: true, port: 47900, hostId: 'h_test', devices: [], projects: ['/work/pi-app', '/work/other'] })
    host.addSession('/work/pi-app', 'old', [{ user: 'a', answer: 'b' }])
    gw = new RemoteGateway(host)
    gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
    await gw.start({ port: 0, host: '127.0.0.1' })
    host.sink = gw.sink

    const c = await pairNew()
    const created = await c.call('session.create', { projectId: '/work/other' })
    const scopedAway = await c.call('session.watchList', { projectId: '/work/pi-app' })
    expect(scopedAway.sessions.some((s) => s.sessionKey === created.sessionKey)).toBe(false)
    const scopedOwn = await c.call('session.watchList', { projectId: '/work/other' })
    expect(scopedOwn.sessions.some((s) => s.sessionKey === created.sessionKey)).toBe(true)
    const unscoped = await c.call('session.watchList', {})
    expect(unscoped.sessions.some((s) => s.sessionKey === created.sessionKey)).toBe(true)
  })

  // iss_20261121165413 F-03: once the announce lease expires without a transcript, loadRows prunes
  // the provisional row and session.open degrades to a clean authorization failure — no crash,
  // no resurrected access.
  it('expires the announce lease and then refuses the session gracefully (iss_20261121165413 F-03)', async () => {
    let now = Date.now()
    await gw.stop()
    gw = new RemoteGateway(host, () => now)
    gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
    await gw.start({ port: 0, host: '127.0.0.1' })
    host.sink = gw.sink

    const c = await pairNew()
    const created = await c.call('session.create', { projectId: '/work/pi-app' })
    const fresh = await c.call('session.open', { sessionKey: created.sessionKey })
    expect(fresh).toMatchObject({ kind: 'snapshot', turns: [] })
    now += ANNOUNCE_LEASE_FOR_TEST_MS
    await c.call('session.watchList', {})
    await expect(c.call('session.open', { sessionKey: created.sessionKey })).rejects.toMatchObject({ err: { code: 'forbidden' } })
  })

  it('a phone-created session opens empty, streams its first run, then tells the desktop list', async () => {
    const c = await pairNew()
    const { sessionKey } = await c.call('session.create', { projectId: '/work/pi-app' })
    const opened = await c.call('session.open', { sessionKey })
    expect(opened).toMatchObject({ kind: 'snapshot', turns: [] })
    expect(host.calls.sessionsNotified).toEqual([])
    await c.call('turn.send', { sessionKey, text: '你好', mode: 'prompt', clientMessageId: 'm-new-session-1' })
    await c.waitFor((e) => e.m === 'turn.patch' && JSON.stringify(e.p).includes('turn.settle'))
    expect(patchesOf(c).some((p) => p.op === 'turn.upsert')).toBe(true)
    expect(host.calls.sessionsNotified).toEqual(['/work/pi-app'])
    const models = await c.call('model.list', { sessionKey })
    expect(models.availableThinking.length).toBeGreaterThan(0)
  })

  it('stores uploaded attachments on the host and returns a prompt path', async () => {
    const c = await pairNew()
    const r = await c.call('attachment.upload', { name: 'IMG 1.jpg', mime: 'image/jpeg', data: Buffer.from('jpegbytes').toString('base64') })
    expect(r).toMatchObject({ name: 'IMG 1.jpg', size: 9 })
    expect(Buffer.from(host.attachments.get(r.path)!).toString()).toBe('jpegbytes')
    const back = await c.call('attachment.get', { path: r.path })
    expect(Buffer.from(back.data, 'base64').toString()).toBe('jpegbytes')
    await expect(c.call('attachment.get', { path: '/etc/passwd' })).rejects.toMatchObject({ err: { code: 'not_found' } })
  })

  it('never calls desktop-focus APIs', () => {
    expect(host.calls.forbidden).toEqual([])
  })
})

describe('extension UI', () => {
  it('first answer wins: remote answer dismisses desktop and other phones', async () => {
    const a = await pairNew('a')
    const b = await pairNew('b')
    await a.call('session.open', { sessionKey: session })
    await b.call('session.open', { sessionKey: session })
    void host.playRun(session, '问我一下', { ask: true })
    const req = await a.waitFor((e) => e.m === 'ui.request')
    const id = (req.p as { id: string }).id
    await b.waitFor((e) => e.m === 'ui.request')
    expect((await a.call('ui.respond', { id, result: { cancelled: false, answers: [] } })).accepted).toBe(true)
    expect((await b.call('ui.respond', { id, cancelled: true })).accepted).toBe(false)
    const dismiss = await b.waitFor((e) => e.m === 'ui.dismiss')
    expect(dismiss.p).toMatchObject({ id, by: 'remote' })
    expect(host.calls.responded).toHaveLength(1)
    expect(host.calls.dismissedDesktop).toEqual([id])
  })

  it('desktop answer dismisses phones; pending questions are part of the snapshot and inbox', async () => {
    const a = await pairNew()
    await a.call('session.watchList', {})
    remoteTap.uiRequest({ id: 'q1', method: 'confirm', title: '删除？', message: '3 个文件', sessionFile: session })
    // tap sink is the gateway (set on start)
    const open = (await a.call('session.open', { sessionKey: session })) as OpenResult
    expect(open.pendingUi.map((u) => u.id)).toEqual(['q1'])
    const upd = await a.waitFor((e) => e.m === 'sessions.update', 3000)
    expect((upd.p as { sessions: Array<{ status: string; preview?: string }> }).sessions[0]).toMatchObject({ status: 'needsInput', preview: '删除？' })
    remoteTap.uiResolved('q1', 'desktop')
    const d = await a.waitFor((e) => e.m === 'ui.dismiss')
    expect(d.p).toMatchObject({ id: 'q1', by: 'desktop' })
  })

  it('unknown request kinds are not forwarded', async () => {
    const a = await pairNew()
    await a.call('session.open', { sessionKey: session })
    remoteTap.uiRequest({ id: 'weird', method: 'custom', kind: 'something_new', sessionFile: session })
    await settle()
    expect(a.events.some((e) => e.m === 'ui.request')).toBe(false)
  })

  it('TUI requests are visible only to V1 clients and summaries stay generic', async () => {
    const v1 = await pairNew('v1')
    const legacy = await pairNew('legacy')
    await v1.call('host.hello', { app: { name: 'v1', version: '1', platform: 'test' }, caps: { templates: [], piUi: [], uiKinds: ['ask_user_question.v1'] } })
    await legacy.call('host.hello', { app: { name: 'legacy', version: '1', platform: 'test' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    await v1.call('session.open', { sessionKey: session })
    await legacy.call('session.open', { sessionKey: session })

    gw.ui.onTuiRequest(session, {
      ownerEpoch: 4, pathHash: 'tui-path-hash', sessionId: 'tui-session', leaseId: 'tui-lease', generation: 2,
    }, {
      requestId: 'tui-private-question',
      binding: { ownerEpoch: 4, pathHash: 'tui-path-hash', sessionId: 'tui-session', leaseId: 'tui-lease', generation: 2 },
      kind: 'ask_user_question',
      schemaVersion: 1,
      payload: { questions: [{ question: 'SENTINEL_PRIVATE_QUESTION', options: [{ label: 'SENTINEL_PRIVATE_OPTION' }] }] },
    })
    const uiEvent = await v1.waitFor((event) => event.m === 'ui.request')
    expect((uiEvent.p as { schemaVersion?: number; source?: string }).schemaVersion).toBe(1)
    await settle()
    expect(legacy.events.some((event) => event.m === 'ui.request')).toBe(false)

    const v1Snapshot = await v1.call('session.open', { sessionKey: session }) as OpenResult
    const legacySnapshot = await legacy.call('session.open', { sessionKey: session }) as OpenResult
    expect(v1Snapshot.pendingUi.map((item) => item.id)).toContain('tui-private-question')
    expect(legacySnapshot.pendingUi.map((item) => item.id)).not.toContain('tui-private-question')

    const v1List = await v1.call('session.watchList', {}) as { sessions: Array<{ sessionKey: string; preview?: string; pendingUiRequestId?: string; pendingUiSource?: string }> }
    const v1Summary = v1List.sessions.find((item) => item.sessionKey === session)
    expect(v1Summary).toMatchObject({ pendingUiRequestId: 'tui-private-question', pendingUiSource: 'tui-owner', preview: 'Li đang chờ câu trả lời' })
    expect(JSON.stringify(v1Summary)).not.toContain('SENTINEL_PRIVATE_')
    const legacyList = await legacy.call('session.watchList', {}) as { sessions: Array<{ sessionKey: string; status: string; preview?: string; pendingUiRequestId?: string }> }
    const legacySummary = legacyList.sessions.find((item) => item.sessionKey === session)
    expect(legacySummary?.pendingUiRequestId).toBeUndefined()
    expect(legacySummary?.status).not.toBe('needsInput')
  })

  it('authorizes ui.activity session before owner lookup and keeps worker-owned activity a no-op', async () => {
    const a = await pairNew('operator')
    const otherSession = host.addSession('/work/pi-app', 'activity-other-session')
    const forbiddenSession = host.addSession('/work/secret', 'activity-forbidden-session')
    gw.ui.onTuiRequest(session, {
      ownerEpoch: 4, pathHash: 'tui-activity-hash', sessionId: 'tui-session-activity', leaseId: 'tui-lease-activity', generation: 2,
    }, {
      requestId: 'tui-activity-question',
      binding: { ownerEpoch: 4, pathHash: 'tui-activity-hash', sessionId: 'tui-session-activity', leaseId: 'tui-lease-activity', generation: 2 },
      kind: 'ask_user_question',
      schemaVersion: 1,
      payload: { questions: [{ question: 'Activity?', options: [{ label: 'Yes' }] }] },
    })

    await expect(a.call('ui.activity', { id: 'tui-activity-question', sessionKey: otherSession })).resolves.toEqual({ accepted: false })
    await expect(a.call('ui.activity', { id: 'tui-activity-question', sessionKey: session })).resolves.toEqual({ accepted: false })
    await expect(a.call('ui.activity', { id: 'tui-activity-question', sessionKey: forbiddenSession }))
      .rejects.toMatchObject({ err: { code: 'forbidden' } })

    await a.call('session.open', { sessionKey: session })
    void host.playRun(session, 'worker UI activity', { ask: true })
    const workerRequest = await a.waitFor((event) => event.m === 'ui.request')
    const workerId = (workerRequest.p as { id: string }).id
    await expect(a.call('ui.activity', { id: workerId, sessionKey: session })).resolves.toEqual({ accepted: false })
  })

  it('authorizes before TUI route lookup and never falls back from legacy id-only to workerManager', async () => {
    const a = await pairNew('operator')
    await a.call('host.hello', { app: { name: 'test', version: '1', platform: 'test' }, caps: { templates: [], piUi: [], uiKinds: ['ask_user_question.v1'] } })
    await a.call('session.open', { sessionKey: session })
    const otherSession = host.addSession('/work/pi-app', 'other-session')
    gw.ui.onTuiRequest(session, {
      ownerEpoch: 4, pathHash: 'tui-path-hash-2', sessionId: 'tui-session-2', leaseId: 'tui-lease-2', generation: 2,
    }, {
      requestId: 'tui-auth-question',
      binding: { ownerEpoch: 4, pathHash: 'tui-path-hash-2', sessionId: 'tui-session-2', leaseId: 'tui-lease-2', generation: 2 },
      kind: 'ask_user_question',
      schemaVersion: 1,
      payload: { questions: [{ question: 'Question?', options: [{ label: 'Yes' }] }] },
    })

    await expect(a.call('ui.respond', {
      id: 'tui-auth-question', sessionKey: otherSession, submissionId: 'submit-1',
      result: { cancelled: false, answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] },
    })).resolves.toMatchObject({ accepted: false })
    await expect(a.call('ui.respond', { id: 'tui-auth-question', result: { cancelled: false, answers: [] } }))
      .rejects.toMatchObject({ err: { code: 'bad_request' } })
    expect(host.calls.responded).toEqual([])
    expect(host.calls.cancelled).toEqual([])
  })
})

describe('settings', () => {
  it('capabilities and cache warming round-trip and notify the desktop', async () => {
    const c = await pairNew()
    const list = await c.call('capability.list', { sessionKey: session })
    expect(list.capabilities.map((x) => [x.id, x.enabled, x.promptTokens])).toEqual([
      ['pi-ui', false, 2410],
      ['browser', false, 3100],
    ])
    expect(await c.call('capability.set', { sessionKey: session, id: 'pi-ui', on: true })).toEqual({ enabled: ['pi-ui'] })
    await expect(c.call('capability.set', { sessionKey: session, id: 'rm-rf', on: true })).rejects.toMatchObject({ err: { code: 'bad_request' } })
    expect(await c.call('settings.cacheWarming.set', { mode: 'idle' })).toEqual({ mode: 'idle' })
    expect(await c.call('settings.cacheWarming.get', {})).toEqual({ mode: 'idle' })
    expect(host.calls.settingsNotified).toEqual(['capabilities', 'cacheWarming'])
  })

  it('desktop setting changes reach connected phones', async () => {
    const c = await pairNew()
    remoteTap.settingsChanged('cacheWarming')
    const e = await c.waitFor((x) => x.m === 'settings.changed')
    expect(e.p).toEqual({ key: 'cacheWarming' })
  })

  it('rejects unknown methods and bad params', async () => {
    const c = await pairNew()
    await expect(c.call('session.setPendingBind' as never, {} as never)).rejects.toMatchObject({ err: { code: 'not_supported' } })
    await expect(c.call('turn.page', { sessionKey: session, before: 'x', limit: 999 })).rejects.toMatchObject({ err: { code: 'bad_request' } })
    expect(await c.ping()).toBeNull()
  })
})

describe('lanAddresses', () => {
  const nic = (address: string) => [{ address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null }] as never
  it('skips container, VPN and TUN adapters and orders home LAN first', () => {
    const out = lanAddresses({
      docker0: nic('172.17.0.1'),
      Meta: nic('198.18.0.1'),
      tun0: nic('10.8.0.2'),
      'br-1a2b': nic('172.18.0.1'),
      eth0: nic('10.0.0.5'),
      wlan0: nic('192.168.1.23'),
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] as never,
    })
    expect(out).toEqual(['192.168.1.23', '10.0.0.5'])
  })
  it('keeps mesh overlays after the LAN, but not proxy TUN fake-ips', () => {
    const out = hostAddresses({
      utun3: nic('100.101.7.8'), // Tailscale on macOS
      utun4: nic('198.18.0.1'), // Clash TUN on macOS
      tailscale0: nic('100.64.0.9'),
      zt5u4y: nic('10.147.17.3'), // ZeroTier
      wg0: nic('10.66.0.2'),
      docker0: nic('172.17.0.1'),
      wlan0: nic('192.168.1.23'),
    })
    expect(out).toEqual([
      { host: '192.168.1.23', kind: 'lan' },
      { host: '100.101.7.8', kind: 'tailscale' },
      { host: '100.64.0.9', kind: 'tailscale' },
      { host: '10.147.17.3', kind: 'overlay' },
      { host: '10.66.0.2', kind: 'overlay' },
    ])
  })
})

// ── T2: owner protocol surface, origin/host policy, terminal, files, session ops ──

import { originAllowed, hostHeaderAllowed } from '../gateway'

describe('upgrade origin and host policy', () => {
  it('allows no-Origin (native) and the approved PWA + localhost dev origins only', () => {
    expect(originAllowed(undefined)).toBe(true)
    expect(originAllowed('https://li.quoc.app')).toBe(true)
    expect(originAllowed('http://localhost:5173')).toBe(true)
    expect(originAllowed('http://127.0.0.1:5173')).toBe(true)
    expect(originAllowed('https://evil.example')).toBe(false)
    expect(originAllowed('https://li.quoc.app.evil.example')).toBe(false)
  })

  it('owner-set Serve hostname becomes a first-class origin, any listener port (T5)', () => {
    const serve = 'x.tailff3893.ts.net'
    expect(originAllowed('https://x.tailff3893.ts.net', serve)).toBe(true)
    expect(originAllowed('https://x.tailff3893.ts.net:10000', serve)).toBe(true)
    expect(originAllowed('http://x.tailff3893.ts.net:10000', serve)).toBe(false) // Serve is TLS-only
    expect(originAllowed('https://evil.example', serve)).toBe(false)
    expect(originAllowed('https://evil-x.tailff3893.ts.net', serve)).toBe(false)
  })

  it('advertises WSS only when the live host adapter confirms the active Serve route', () => {
    const serve = 'prodesk-home.tailff3893.ts.net'
    host.store.set('remote', {
      enabled: true,
      port: 47900,
      hostId: 'h_test',
      devices: [],
      projects: ['/work/pi-app'],
      serve: { hostname: serve, tcpPort: 8443 }, // persisted hints alone must not advertise a possibly stale endpoint
    })
    host.serveConfig = () => null
    const inactive = new RemoteGateway(host)
    inactive.endpointHosts = () => [{ host: '192.168.1.23', kind: 'lan' }]
    expect(inactive.endpoints()).not.toContain(`wss://${serve}/ws`)

    host.serveConfig = () => serve
    const active = new RemoteGateway(host)
    active.endpointHosts = () => [{ host: '192.168.1.23', kind: 'lan' }]
    expect(active.endpoints()).toContain(`wss://${serve}/ws`)
    expect(active.endpoints()).not.toContain(`wss://${serve}:8443`)
    const offer = decodePairLink(active.regeneratePairing()!.link)!
    expect(offer.endpoints).toContain(`wss://${serve}/ws`)
  })

  it('GET asset CORS follows the configured Serve Origin allowlist', async () => {
    await gw.stop()
    const serve = 'x.tailff3893.ts.net'
    host.store.set('remote', {
      enabled: true,
      port: 47900,
      hostId: 'h_test',
      devices: [],
      projects: ['/work/pi-app'],
      serve: { hostname: serve },
    })
    host.assetPath = () => resolve('node_modules/mermaid/dist/mermaid.min.js')
    gw = new RemoteGateway(host)
    gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
    await gw.start({ port: 0, host: '127.0.0.1' })
    host.sink = gw.sink

    const origin = `https://${serve}:10000`
    const allowed = await fetch(`http://127.0.0.1:${gw.boundPort}/assets/mermaid.min.js`, { headers: { origin } })
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get('access-control-allow-origin')).toBe(origin)

    const denied = await fetch(`http://127.0.0.1:${gw.boundPort}/assets/mermaid.min.js`, { headers: { origin: 'https://evil.example' } })
    expect(denied.status).toBe(200)
    expect(denied.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('AuthStore ignores fractional Serve ports and never logs unknown raw fields', () => {
    host.store.set('remote', {
      enabled: true,
      port: 47900,
      hostId: 'h_test',
      devices: [],
      projects: [],
      serve: { hostname: 'x.tailff3893.ts.net', tcpPort: 8443.5, token: 'do-not-log-this' },
    })
    const log = vi.spyOn(host, 'log')
    const auth = new AuthStore(host)
    expect(auth.config.serve).toEqual({ hostname: 'x.tailff3893.ts.net' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('do-not-log-this')
  })

  it('upgrades with a blocked Origin are refused with 403 before the handshake', async () => {
    const evil = await fetch(`http://127.0.0.1:${gw.boundPort}/ws`, {
      headers: { connection: 'upgrade', upgrade: 'websocket', origin: 'https://evil.example', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
    }).catch((e) => e)
    expect([403, 'fetch failed'].includes(evil.status ?? evil.message ?? '')).toBe(true)
  })

  it('host headers must be private/tailnet; public hostnames are refused', () => {
    expect(hostHeaderAllowed('127.0.0.1:47900')).toBe(true)
    expect(hostHeaderAllowed('192.168.1.23:47900')).toBe(true)
    expect(hostHeaderAllowed('pc.tail1234.ts.net')).toBe(true)
    expect(hostHeaderAllowed('li.quoc.app')).toBe(false)
    expect(hostHeaderAllowed('')).toBe(false)
    expect(hostHeaderAllowed(undefined)).toBe(false)
  })
})

describe('owner protocol surface (T2)', () => {
  it('host.hello carries the owner protocol version and the browser pair link', async () => {
    const c = await pairNew()
    // Pairing was consumed by pairNew: mint a fresh one so both links exist side by side.
    const native = gw.regeneratePairing()!
    const hello = await c.call('host.hello', { app: { name: 'probe', version: '0', platform: 'test' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    expect(hello.ownerProtocol).toBe(1)
    expect(String(hello.webPairLink)).toMatch(/^https:\/\/li\.quoc\.app\/#pair=/)
    // The web link and the native pidesk:// link carry the identical offer payload.
    const fromWeb = decodePairLink(String(hello.webPairLink))!
    const fromNative = decodePairLink(native.link)!
    expect(fromWeb).toEqual(fromNative)
  })

  it('abort without a running turn is truthful, not ambiguous success', async () => {
    const c = await pairNew()
    const r = await c.call('turn.abort', { sessionKey: session })
    expect(r).toEqual({ aborted: false, wasRunning: false, stopped: true, restored: [] })
  })

  it('file read/create/rename stay inside the project and round-trip', async () => {
    const c = await pairNew()
    const h = host as unknown as { fileBodies: Map<string, string> }
    h.fileBodies.set('src/auth.ts', 'export const K = 1\n')
    const read = await c.call('file.read', { sessionKey: session, path: 'src/auth.ts' })
    expect(read).toMatchObject({ content: 'export const K = 1\n', truncated: false })
    await expect(c.call('file.read', { sessionKey: session, path: '../escape.md' })).rejects.toThrow()
    const created = await c.call('file.create', { sessionKey: session, path: 'notes/new.md' })
    expect(created).toEqual({ path: 'notes/new.md' })
    const renamed = await c.call('file.rename', { sessionKey: session, path: 'notes/new.md', newName: 'first.md' })
    expect(renamed).toEqual({ path: 'notes/first.md' })
    await expect(c.call('file.rename', { sessionKey: session, path: 'notes/first.md', newName: '../evil' })).rejects.toThrow()
  })

  it('session rename/delete/clone round-trip through the host', async () => {
    const c = await pairNew()
    expect(await c.call('session.rename', { sessionKey: session, title: 'đổi tên' })).toEqual({ title: 'đổi tên' })
    const cloned = await c.call('session.clone', { sessionKey: session })
    expect(String(cloned.sessionKey)).toBeTruthy()
    expect(await c.call('session.delete', { sessionKey: cloned.sessionKey })).toEqual({ deleted: true })
  })

  it('skills/extensions/host status return metadata only (masked)', async () => {
    const c = await pairNew()
    const skills = await c.call('skills.list', { sessionKey: session })
    expect(skills.skills.every((s) => typeof s.name === 'string' && typeof s.enabled === 'boolean')).toBe(true)
    expect(await c.call('skills.setEnabled', { sessionKey: session, name: 'commit', on: false })).toEqual({ enabled: true })
    const exts = await c.call('extensions.list', {})
    expect(exts.extensions.every((e) => typeof e.name === 'string' && typeof e.loaded === 'boolean')).toBe(true)
    const status = await c.call('host.status', {})
    expect(status).toMatchObject({ appVersion: '0.7.13', sdkVersion: '1.3.0', ownerProtocol: 1 })
  })

  it('terminal lifecycle is per connection: open, write, resize, close', async () => {
    const c = await pairNew()
    const t = await c.call('terminal.open', { sessionKey: session, cols: 100, rows: 24 })
    expect(t.terminalId).toBeTruthy()
    await c.call('terminal.input', { terminalId: t.terminalId, data: 'ls\n' })
    const echoed = await c.waitFor((e) => e.m === 'terminal.data', 2000)
    expect((echoed.p as { terminalId: string; data: string }).data).toBe('ls\n')
    await c.call('terminal.resize', { terminalId: t.terminalId, cols: 80, rows: 20 })
    await c.call('terminal.close', { terminalId: t.terminalId })
    // Another connection may not drive a terminal it did not open.
    const other = await pairNew('other')
    await expect(other.call('terminal.input', { terminalId: t.terminalId, data: 'evil\n' })).rejects.toThrow()
    await expect(other.call('terminal.input', { terminalId: 'rt_missing', data: 'x\n' })).rejects.toThrow()
  })
})

describe('wire session key guard (realpath containment)', () => {
  it('unknown keys must look like real transcript paths', async () => {
    const c = await pairNew()
    // A warm host row resolves without the .jsonl suffix check (canonical host data)…
    const open = await c.call('session.open', { sessionKey: session })
    expect(open.sessionKey).toBeTruthy()
    // …but an unknown key is refused unless it is a .jsonl transcript path without traversal.
    const fakeJsonl = '/work/pi-app/.pi/agent/sessions/2026-01-01T00-00-00-000Z.jsonl'
    await expect(c.call('session.open', { sessionKey: fakeJsonl })).rejects.toThrow() // not an allowed project → forbidden
    await expect(c.call('session.open', { sessionKey: '/work/pi-app/.pi/../../etc/passwd' })).rejects.toThrow()
    await expect(c.call('session.open', { sessionKey: '/work/pi-app/.pi/settings.json' })).rejects.toThrow()
    await expect(c.call('session.open', { sessionKey: 'bad\u0000path.jsonl' })).rejects.toThrow()
  })
})
