import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgeClient, canonicalTranscriptPathHashSync } from '../tui-bridge-client'
import { TuiOwnerSubscriptionManager } from '../tui-ui-subscriptions'
import { UiRouter } from '../ui-router'
import { FakeHost } from '../testing/fake-host'

// Opt-in: bundle the actual Li source to an isolated temporary ESM file and supply its
// absolute path in LI_OWNER_BRIDGE_TEST_BUNDLE. Never connects to an existing owner.
const bundle = process.env.LI_OWNER_BRIDGE_TEST_BUNDLE
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

describe.skipIf(!bundle)('real Li owner bridge + LiX UI subscription', () => {
  it('registers before subscription, delivers a snapshot and sends a valid answer to the owner callback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lix-real-owner-ui-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const agentDir = join(root, 'agent')
    const sessionFile = join(root, 'session.jsonl')
    await mkdir(agentDir, { recursive: true })
    await writeFile(sessionFile, '{"type":"session"}\n')
    const pathHash = canonicalTranscriptPathHashSync(sessionFile)
    // Use Node's loader for the temporary bundle, not Vite's project-root resolver.
    const { OwnerBridgeServer } = createRequire(import.meta.url)(bundle!)
    const server = new OwnerBridgeServer(agentDir, { attachmentStoreDir: join(root, 'attachments') })
    const session = {
      getSessionId: () => 'isolated-session', getSessionFile: () => sessionFile, isPersisted: () => true,
      getOwnerStatus: () => ({ protocolVersion: 2, strict: true, ownerKind: 'tui', leaseId: 'isolated-lease', ownerEpoch: 1,
        writerState: 'idle', pid: process.pid, sessionId: 'isolated-session', pathHash, isOwner: true,
        idleForHandoff: true, pendingWork: {}, uiPendingCount: 1 }),
      subscribe: () => () => {}, beginSessionHandoff: () => ({ ok: false, code: 'writer_conflict', message: 'test' }),
      cancelSessionHandoff: () => ({ ok: true }), confirmSessionHandoffClaim: async () => ({ ok: false, code: 'writer_conflict', message: 'test' }),
      signalAbort: () => {}, waitForIdle: async () => {}, submitUserTurn: async () => { throw new Error('unexpected prompt') },
    }
    await server.start(session)
    cleanups.push(() => server.close())
    const applied = vi.fn(() => true)
    expect(server.registerRemoteQuestion('isolated-question', {
      kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Ready?', header: 'Ready', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }] },
      onRemoteResult: applied, onRemoteActivity: () => {},
    })).toBe(true)
    const advertisement = JSON.parse(await readFile(join(agentDir, 'owner-bridge', `${pathHash}.json`), 'utf8'))
    const bridge = new BridgeClient({ bridgeDir: join(agentDir, 'owner-bridge'), identityProvider: { getStartIdentity: async () => advertisement.pidStartIdentity }, probeDeadlineMs: 25000, ackDeadlineMs: 10000 })
    cleanups.push(async () => bridge.close())
    const host = new FakeHost()
    const events: string[] = []
    const ui = new UiRouter(host, (event) => events.push(event), bridge)
    const manager = new TuiOwnerSubscriptionManager({ bridge, ui, agentDir: () => agentDir, sessionFiles: async () => [sessionFile] })
    cleanups.push(async () => manager.stop())
    await manager.start()
    await vi.waitFor(() => expect(ui.pendingFor(sessionFile, ['ask_user_question.v1']).map((request) => request.id)).toEqual(['isolated-question']), { timeout: 30000 })
    expect(events).toContain('ui.request')
    // A second consumer must not reset the real server's stream cursor.
    await expect(bridge.subscribeUi(sessionFile, () => {})).rejects.toMatchObject({ code: 'rate_limited' })
    const response = await ui.respondFromRemote({ id: 'isolated-question', sessionKey: sessionFile, submissionId: 'isolated-submission', result: { cancelled: false, answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] } }, sessionFile, 'tui-owner')
    expect(response).toEqual({ accepted: true, status: 'accepted' })
    expect(applied).toHaveBeenCalledOnce()
    expect(applied).toHaveBeenCalledWith({ answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] })

    // Also cover a question opened after the owner stream is already subscribed.
    const liveApplied = vi.fn(() => true)
    expect(server.registerRemoteQuestion('live-question', {
      kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Again?', header: 'Again', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }] },
      onRemoteResult: liveApplied, onRemoteActivity: () => {},
    })).toBe(true)
    await vi.waitFor(() => expect(ui.pendingFor(sessionFile, ['ask_user_question.v1']).map((request) => request.id)).toEqual(['live-question']), { timeout: 10000 })
    const liveResponse = await ui.respondFromRemote({ id: 'live-question', sessionKey: sessionFile, submissionId: 'live-submission', result: { cancelled: false, answers: [{ questionIndex: 0, kind: 'option', value: 'No' }] } }, sessionFile, 'tui-owner')
    expect(liveResponse).toEqual({ accepted: true, status: 'accepted' })
    expect(liveApplied).toHaveBeenCalledOnce()
  }, 60000)
})
