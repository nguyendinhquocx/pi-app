import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { base64UrlDecode, decodePairLink, type PairOffer } from '@shared/remote'
import { generateKeyPair } from '@shared/remote/crypto'
import { RemoteGateway } from '../gateway'
import { BridgeClient, canonicalTranscriptPathHash, type ProbeResult, type ProcessIdentityProvider } from '../tui-bridge-client'
import { createPortTurnRouter, readImageFileBytes, TurnRouter, writeAttachmentFile } from '../turn-router'
import { FakeHost } from '../testing/fake-host'
import { FakeBridge } from '../testing/fake-bridge'
import { NodeRemoteClient } from '../testing/node-client'

/**
 * T4 gateway integration: real RemoteGateway RPC (pairing handshake included)
 * against FakeHost, with the Turn Router wired to a loopback fake v2 bridge.
 * Covers the 7-entry routing matrix on the RPC side, negotiate-by-hello,
 * flag-off legacy equivalence, and the server-side mutation matrix.
 */

let tmpDir: string
let bridgeDir: string
let host: FakeHost
let gw: RemoteGateway
let session: string
let bridge: FakeBridge
let bridgeClient: BridgeClient
const clients: NodeRemoteClient[] = []
const identities = new Map<number, string | null>()
const provider: ProcessIdentityProvider = {
  getStartIdentity: vi.fn(async (pid: number) => identities.get(pid) ?? null),
}

const FLAG = 'LI_TUI_PROMPT_INJECT'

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

async function startGateway(flagOn: boolean, turnRouter?: TurnRouter): Promise<void> {
  if (flagOn) process.env[FLAG] = '1'
  else delete process.env[FLAG]
  gw = new RemoteGateway(host, Date.now, {
    turnRouter: turnRouter ?? createPortTurnRouter(host, bridgeClient),
    // T5: hub writer-owner signals live under the agent dir; point it at the test tmp root
    // (bridgeDir = <tmpDir>/owner-bridge, leases = <tmpDir>/session-open-leases/leases).
    agentDir: () => tmpDir,
  })
  gw.endpointHosts = () => [{ host: '127.0.0.1', kind: 'lan' }]
  await gw.start({ port: 0, host: '127.0.0.1' })
  host.sink = gw.sink
}

async function publishBridge(): Promise<void> {
  const pathHash = await canonicalTranscriptPathHash(session)
  bridge.statusPathHash = pathHash
  await bridge.writeDiscovery(bridgeDir, pathHash)
}

async function lastAnchor(c: NodeRemoteClient): Promise<string> {
  const open = (await c.call('session.open', { sessionKey: session })) as { turns: Array<{ anchor: string }> }
  return open.turns[open.turns.length - 1].anchor
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'lix-router-gw-'))
  bridgeDir = join(tmpDir, 'owner-bridge')
  await mkdir(bridgeDir, { recursive: true })
  host = new FakeHost({ projects: ['/work/pi-app', '/work/secret'] })
  host.store.set('remote', { enabled: true, port: 47900, hostId: 'h_test', devices: [], projects: ['/work/pi-app'] })
  session = host.addSession('/work/pi-app', '修复登录', [
    { user: '查 401', answer: '是并发刷新。' },
    { user: '修一下', answer: '修好了。' },
  ])
  bridge = new FakeBridge()
  bridge.attachmentStoreDir = join(tmpDir, 'attachment-store')
  await bridge.start()
  identities.clear()
  identities.set(bridge.pid, bridge.pidStartIdentity)
  bridgeClient = new BridgeClient({ bridgeDir, identityProvider: provider, probeDeadlineMs: 800, ackDeadlineMs: 500 })
})

afterEach(async () => {
  delete process.env[FLAG]
  await Promise.all(clients.splice(0).map((c) => c.close()))
  if (gw) await gw.stop()
  bridgeClient.close()
  await bridge.stop()
  host.dispose()
  await rm(tmpDir, { recursive: true, force: true })
})

describe('negotiation via host.hello features', () => {
  it('flag on → hello advertises tuiInject; flag off → only the share feature is added', async () => {
    await startGateway(true)
    const c = await pairNew()
    const hello = await c.call('host.hello', { app: { name: 't', version: '1', platform: 'node' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    expect(hello.features).toContain('tuiInject')

    await gw.stop()
    clients.splice(0).forEach((x) => void x.close())
    await startGateway(false)
    const c2 = await pairNew()
    const hello2 = await c2.call('host.hello', { app: { name: 't', version: '1', platform: 'node' }, caps: { templates: [], piUi: [], uiKinds: [] } })
    expect(hello2.features).toEqual(['capabilities', 'cacheWarming', 'sessionCreate', 'assets', 'ownerProtocol', 'terminal', 'files', 'sessionOps', 'shareCreate'])
  })
})

describe('turn.send routing', () => {
  it('capped client + verified TUI → routed to bridge, worker untouched, disposition surfaced', async () => {
    await startGateway(true)
    await publishBridge()
    const c = await pairNew()
    const r = await c.call('turn.send', {
      sessionKey: session, text: 'via tui please', mode: 'prompt', clientMessageId: 'm_cap00001', clientCaps: ['tuiInject'],
    } as never)
    expect(r).toMatchObject({ accepted: true, tuiOwned: true, disposition: 'scheduled' })
    expect(host.calls.sent).toHaveLength(0)
    expect(bridge.prompts).toHaveLength(1)
    expect(bridge.prompts[0]).toMatchObject({ text: 'via tui please', source: 'remote-inject' })
  })

  it('old client shape (no caps field) → legacy worker path, bridge untouched, exact legacy result', async () => {
    await startGateway(true)
    await publishBridge()
    const c = await pairNew()
    const r = await c.call('turn.send', { sessionKey: session, text: 'legacy please', mode: 'prompt', clientMessageId: 'm_old00001' })
    expect(r).toEqual({ accepted: true })
    expect(host.calls.sent).toHaveLength(1)
    expect(bridge.prompts).toHaveLength(0)
  })

  it('flag off → capped client still takes the legacy path (no forward)', async () => {
    await startGateway(false)
    await publishBridge()
    const c = await pairNew()
    const r = await c.call('turn.send', {
      sessionKey: session, text: 'no inject today', mode: 'prompt', clientMessageId: 'm_off00001', clientCaps: ['tuiInject'],
    } as never)
    expect(r).toEqual({ accepted: true })
    expect(host.calls.sent).toHaveLength(1)
    expect(bridge.prompts).toHaveLength(0)
  })

  it('duplicate capped send replays from bridge dedupe (one wire prompt, duplicate:true)', async () => {
    await startGateway(true)
    await publishBridge()
    const c = await pairNew()
    const params = { sessionKey: session, text: 'once only', mode: 'prompt', clientMessageId: 'm_dup00001', clientCaps: ['tuiInject'] } as never
    await c.call('turn.send', params)
    const dup = (await c.call('turn.send', params)) as { duplicate?: boolean }
    expect(bridge.prompts).toHaveLength(1)
    expect(dup.duplicate).toBe(true)
    expect(host.calls.sent).toHaveLength(0)
  })

  it('web-uploaded image path in text is normalized into the bridge store before forward', async () => {
    await startGateway(true)
    await publishBridge()
    const c = await pairNew()
    const pngUpload = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-bytes')])
    const up = await c.call('attachment.upload', { name: 'shot.png', mime: 'image/png', data: pngUpload.toString('base64') })
    const r = await c.call('turn.send', {
      sessionKey: session, text: `look ${up.path}`, mode: 'prompt', clientMessageId: 'm_img00001', clientCaps: ['tuiInject'],
    } as never)
    expect(r).toMatchObject({ tuiOwned: true })
    expect(bridge.prompts).toHaveLength(1)
    const images = bridge.prompts[0].images as Array<{ path: string; sha256: string; mime: string; size: number }>
    expect(images).toHaveLength(1)
    expect(images[0].path.startsWith(bridge.attachmentStoreDir!)).toBe(true)
    expect(images[0]).toMatchObject({ mime: 'image/png', size: pngUpload.length })
    expect(images[0].sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(host.calls.bridgeAttachments).toEqual([images[0].path])
    expect(host.calls.sent).toHaveLength(0)
  })
})

describe('turn.abort routing', () => {
  it('capped abort → bridge control lane; worker abort/clearQueue untouched; truthful result', async () => {
    await startGateway(true)
    await publishBridge()
    const c = await pairNew()
    const r = await c.call('turn.abort', { sessionKey: session, clientCaps: ['tuiInject'] } as never)
    expect(r).toMatchObject({ aborted: false, tuiAbortAccepted: true, tuiOwned: true, restored: [] })
    expect((r as { wasRunning?: boolean }).wasRunning).toBeUndefined()
    expect(host.calls.aborted).toHaveLength(0)
    expect(bridge.aborts).toHaveLength(1)
    expect(bridge.aborts[0]).toMatchObject({ source: 'remote-inject' })
  })

  it('uncapped abort → legacy clearQueue+abort even on a TUI-owned session', async () => {
    await startGateway(true)
    await publishBridge()
    const c = await pairNew()
    await c.call('turn.abort', { sessionKey: session })
    expect(host.calls.aborted).toEqual([session])
    expect(bridge.aborts).toHaveLength(0)
  })

  it('capped abort lost after send → unknown_state and NO legacy fallback', async () => {
    await startGateway(true)
    await publishBridge()
    bridge.dropSocketOnAbort = true
    const c = await pairNew()
    await expect(c.call('turn.abort', { sessionKey: session, clientCaps: ['tuiInject'] } as never)).rejects.toMatchObject({ err: { code: 'unknown_state' } })
    expect(host.calls.aborted).toHaveLength(0)
    expect(bridge.aborts).toHaveLength(1)
  })
})

describe('server-side mutation matrix (TUI-owned ⇒ not_supported, any client)', () => {
  it('rewind/switchBranch/fork/dequeue/model/thinking/capability/rename all refused with no side effects', async () => {
    await startGateway(true)
    const c = await pairNew()
    const anchor = await lastAnchor(c)
    // Create a branch through the legacy path BEFORE the bridge appears.
    await c.call('turn.rewind', { sessionKey: session, anchor })
    const { branches } = await c.call('session.branches', { sessionKey: session })
    const otherLeaf = branches.find((b) => !b.current)!.leafId
    const itemsBefore = host.sessions.get(session)!.items.length
    const titleBefore = host.sessions.get(session)!.row.title

    await publishBridge()
    const refused = { err: { code: 'not_supported' } }
    await expect(c.call('turn.rewind', { sessionKey: session, anchor })).rejects.toMatchObject(refused)
    await expect(c.call('session.switchBranch', { sessionKey: session, leafId: otherLeaf })).rejects.toMatchObject(refused)
    await expect(c.call('session.fork', { sessionKey: session, anchor })).rejects.toMatchObject(refused)
    await expect(c.call('turn.dequeue', { sessionKey: session })).rejects.toMatchObject(refused)
    await expect(c.call('model.set', { sessionKey: session, modelId: 'openai/gpt-6' })).rejects.toMatchObject(refused)
    await expect(c.call('thinking.set', { sessionKey: session, level: 'low' })).rejects.toMatchObject(refused)
    await expect(c.call('capability.set', { sessionKey: session, id: 'pi-ui', on: true })).rejects.toMatchObject(refused)
    await expect(c.call('session.rename', { sessionKey: session, title: 'hacked' })).rejects.toMatchObject(refused)

    // No side effects landed.
    expect(host.sessions.get(session)!.items.length).toBe(itemsBefore)
    expect(host.sessions.get(session)!.row.title).toBe(titleBefore)
    const models = await c.call('model.list', { sessionKey: session })
    expect(models.current).toBe('anthropic/sonnet-5')
    expect(models.thinking).toBe('high')
    const caps = await c.call('capability.list', { sessionKey: session })
    expect(caps.capabilities.find((x) => x.id === 'pi-ui')?.enabled).toBe(false)
    expect(bridge.prompts).toHaveLength(0)
  })

  it('capability.set barrier: TUI claims ownership after the first probe → refused, config untouched', async () => {
    // Probe 1 (outer) says absent; by the in-fence re-probe the session is
    // verified TUI-owned. The config write must not land.
    let probes = 0
    const stubBridge = {
      probeForMutation: async (file: string): Promise<ProbeResult> => {
        probes += 1
        const hash = await canonicalTranscriptPathHash(file)
        return probes === 1
          ? { state: 'absent', sessionFile: file, pathHash: hash }
          : { state: 'verified-owner', sessionFile: file, pathHash: hash, sessionId: 'tui-late' }
      },
      prompt: () => { throw new Error('unused') },
      abort: () => { throw new Error('unused') },
    }
    const router = new TurnRouter({
      bridge: stubBridge,
      readImageBytes: (p) => readImageFileBytes(p),
      writeAttachment: (bytes, name, dir) => writeAttachmentFile(bytes, name, dir),
      resolveSessionFence: () => ({ pathHash: 'a'.repeat(64), agentDir: join(tmpDir, 'agent-fence') }),
    })
    await startGateway(true, router)
    const c = await pairNew()
    await expect(c.call('capability.set', { sessionKey: session, id: 'pi-ui', on: true })).rejects.toMatchObject({ err: { code: 'not_supported' } })
    const caps = await c.call('capability.list', { sessionKey: session })
    expect(caps.capabilities.find((x: { id: string }) => x.id === 'pi-ui')?.enabled).toBe(false)
    expect(probes).toBeGreaterThanOrEqual(2)
  })

  it('flag off → mutations run legacy even when a bridge discovery exists', async () => {
    await startGateway(false)
    await publishBridge()
    const c = await pairNew()
    expect(await c.call('model.set', { sessionKey: session, modelId: 'openai/gpt-6' })).toEqual({ model: 'openai/gpt-6' })
    expect(await c.call('session.rename', { sessionKey: session, title: 'renamed ok' })).toEqual({ title: 'renamed ok' })
  })

  it('ownership removed mid-flight (discovery deleted) → mutation proceeds legacy', async () => {
    await startGateway(true)
    await publishBridge()
    const pathHash = await canonicalTranscriptPathHash(session)
    await bridge.removeDiscovery(bridgeDir, pathHash)
    const c = await pairNew()
    expect(await c.call('model.set', { sessionKey: session, modelId: 'openai/gpt-6' })).toEqual({ model: 'openai/gpt-6' })
  })
})

describe('capability-gated ack dispositions (T5)', () => {
  it.each([
    ['steered', 'steer'],
    ['followUp-queued', 'followUp'],
    ['handled', 'prompt'],
  ])('bridge admissionState %s → disposition surfaced verbatim to capped client', async (admissionState, mode) => {
    await startGateway(true)
    await publishBridge()
    bridge.promptAdmissionState = admissionState
    const c = await pairNew()
    const r = await c.call('turn.send', {
      sessionKey: session, text: 'ack matrix', mode, clientMessageId: `m_ack_${admissionState}`.replace(/[^a-zA-Z0-9_]/g, '_'), clientCaps: ['tuiInject'],
    } as never)
    expect(r).toMatchObject({ accepted: true, tuiOwned: true, disposition: admissionState })
    expect(host.calls.sent).toHaveLength(0)
  })

  it('bridge admissionState aborted_before_start → disposition aborted_before_start surfaced to capped client', async () => {
    await startGateway(true)
    await publishBridge()
    bridge.promptAdmissionState = 'aborted_before_start'
    const c = await pairNew()
    const r = await c.call('turn.send', {
      sessionKey: session, text: 'aborted in preflight', mode: 'prompt', clientMessageId: 'm_aborted001', clientCaps: ['tuiInject'],
    } as never)
    expect(r).toMatchObject({ accepted: true, tuiOwned: true, disposition: 'aborted_before_start' })
    expect(host.calls.sent).toHaveLength(0)
  })

  it('bridge busy error → error code busy, worker untouched (no silent fallback)', async () => {
    await startGateway(true)
    await publishBridge()
    bridge.promptError = 'busy'
    const c = await pairNew()
    await expect(c.call('turn.send', {
      sessionKey: session, text: 'while running', mode: 'prompt', clientMessageId: 'm_busy0001', clientCaps: ['tuiInject'],
    } as never)).rejects.toMatchObject({ err: { code: 'busy' } })
    expect(bridge.prompts).toHaveLength(1)
    expect(host.calls.sent).toHaveLength(0)
  })

  it('bridge ack timeout → terminal unknown_state (never converted, never resent to worker)', async () => {
    await startGateway(true)
    await publishBridge()
    bridge.neverAckPrompt = true
    const c = await pairNew()
    await expect(c.call('turn.send', {
      sessionKey: session, text: 'lost ack', mode: 'prompt', clientMessageId: 'm_lostack1', clientCaps: ['tuiInject'],
    } as never)).rejects.toMatchObject({ err: { code: 'unknown_state' } })
    expect(bridge.prompts).toHaveLength(1)
    expect(host.calls.sent).toHaveLength(0)
  })

  it('unverifiable admissionState (pending) → unknown_state, never a bare accepted ack', async () => {
    await startGateway(true)
    await publishBridge()
    bridge.promptAdmissionState = 'pending'
    const c = await pairNew()
    await expect(c.call('turn.send', {
      sessionKey: session, text: 'pending proof', mode: 'prompt', clientMessageId: 'm_pend0001', clientCaps: ['tuiInject'],
    } as never)).rejects.toMatchObject({ err: { code: 'unknown_state' } })
    expect(host.calls.sent).toHaveLength(0)
  })
})

describe('session.writerOwners (T5)', () => {
  async function writeTuiLease(ownerEpoch: number): Promise<void> {
    const pathHash = await canonicalTranscriptPathHash(session)
    const leases = join(tmpDir, 'session-open-leases', 'leases')
    await mkdir(leases, { recursive: true })
    await writeFile(join(leases, 'lease-1.json'), JSON.stringify({
      lease_id: 'lease-1', session_id: bridge.sessionId, path_hash: pathHash, runtime: 'desktop', build_hash: 'b',
      opened_at: '2026-12-10T00:00:00.000000Z', pid: bridge.pid, process_start_utc: bridge.pidStartIdentity,
      lease_state: 'open', owner_kind: 'tui', owner_epoch: ownerEpoch, writer_state: 'idle',
    }), 'utf8')
  }

  it('no bridge, no lease → kind none / bridgeState absent', async () => {
    await startGateway(true)
    const c = await pairNew()
    const r = await c.call('session.writerOwners', { sessionKey: session })
    expect(r).toMatchObject({ kind: 'none', bridgeState: 'absent' })
  })

  it('corroborated TUI → kind tui + verified-owner; result carries no token/fingerprint material', async () => {
    await startGateway(true)
    await publishBridge()
    await writeTuiLease(4)
    const c = await pairNew()
    const r = (await c.call('session.writerOwners', { sessionKey: session })) as Record<string, unknown>
    expect(r).toMatchObject({ kind: 'tui', pid: bridge.pid, ownerEpoch: 4, bridgeState: 'verified-owner', protocolVersion: 2 })
    const wire = JSON.stringify(r)
    expect(wire).not.toContain(bridge.token)
    expect(wire.toLowerCase()).not.toContain('token')
    expect(wire.toLowerCase()).not.toContain('fingerprint')
  })

  it('viewer role may poll writerOwners (read-only hint)', async () => {
    await startGateway(true)
    await publishBridge()
    await writeTuiLease(4)
    const c = await pairNew()
    gw.setDeviceRole(c.hello!.deviceId, 'viewer')
    const r = await c.call('session.writerOwners', { sessionKey: session })
    expect(r).toMatchObject({ kind: 'tui' })
  })

  it('session in a non-allowed project → forbidden (same authorization as other reads)', async () => {
    await startGateway(true)
    const secret = host.addSession('/work/secret', 'secret one', [{ user: 'hi', answer: 'yo' }])
    const c = await pairNew()
    await expect(c.call('session.writerOwners', { sessionKey: secret })).rejects.toMatchObject({ err: { code: 'forbidden' } })
  })
})
