import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalTranscriptPathHashSync, type OwnerUiBinding, type OwnerUiEvent, type OwnerUiReceipt } from '../tui-bridge-client'
import { UiRouter } from '../ui-router'
import { TuiOwnerSubscriptionManager } from '../tui-ui-subscriptions'
import { FakeHost } from '../testing/fake-host'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

async function createEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'lix-tui-ui-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const agentDir = join(root, 'agent')
  const bridgeDir = join(agentDir, 'owner-bridge')
  await mkdir(bridgeDir, { recursive: true })
  const sessionFile = join(root, 'session.jsonl')
  await writeFile(sessionFile, '{}\n', 'utf8')
  const pathHash = canonicalTranscriptPathHashSync(sessionFile)
  await writeFile(join(bridgeDir, `${pathHash}.json`), '{}', 'utf8')
  return { root, agentDir, sessionFile, pathHash }
}

function createUi() {
  const host = new FakeHost({ projects: ['/work/pi-app'] })
  const sessionFile = host.addSession('/work/pi-app', 'TUI session')
  const events: unknown[] = []
  const ui = new UiRouter(host, (_event, payload) => events.push(payload))
  return { host, sessionFile, events, ui }
}

function makeBinding(pathHash: string): OwnerUiBinding {
  return { pathHash, sessionId: 'owner-session', ownerEpoch: 4, leaseId: 'lease-4', generation: 8 }
}

function makeBridge(pathHash: string, options: { receiptCount?: number; failFirst?: boolean } = {}) {
  const binding = makeBinding(pathHash)
  let eventListener: ((event: OwnerUiEvent) => void) | undefined
  const connectionListeners = new Set<(connected: boolean) => void>()
  let calls = 0
  const subscribeUi = vi.fn(async (_sessionFile: string, onEvent: (event: OwnerUiEvent) => void) => {
    calls++
    if (options.failFirst && calls === 1) throw Object.assign(new Error('probe failed'), { code: 'owner_unavailable' })
    eventListener = onEvent
    return {
      supported: true as const,
      binding,
      connectionId: `conn-${calls}`,
      unsubscribe: () => { eventListener = undefined },
      snapshot: {
        supported: true as const,
        schemaVersion: 1 as const,
        ownerEpoch: binding.ownerEpoch,
        eventSeq: 5,
        snapshotId: 'snapshot-1',
        pendingRequest: {
          requestId: 'initial-question',
          binding,
          kind: 'ask_user_question',
          schemaVersion: 1,
          payload: { questions: [{ question: 'Should ship?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
        },
        receiptCount: options.receiptCount ?? 0,
      },
    }
  })
  const uiReceipts = vi.fn(async (_sessionFile: string, _snapshotId: string, cursor?: string) => {
    if (!options.receiptCount) return { receipts: [] as OwnerUiReceipt[] }
    if (!cursor) return {
      receipts: Array.from({ length: 32 }, (_, index) => ({ type: 'submission' as const, requestId: `old-${index}`, submissionId: `sub-${index}`, fingerprint: 'a'.repeat(64), outcome: 'invalid_result', binding, expiresAt: 9999999999999 })),
      nextCursor: '32',
    }
    return { receipts: [{ type: 'submission' as const, requestId: 'old-32', submissionId: 'sub-32', fingerprint: 'a'.repeat(64), outcome: 'invalid_result', binding, expiresAt: 9999999999999 }] }
  })
  const onConnectionState = vi.fn((_hash: string, listener: (connected: boolean) => void) => {
    connectionListeners.add(listener)
    return () => connectionListeners.delete(listener)
  })
  const retireConnection = vi.fn()
  return {
    bridge: { subscribeUi, uiReceipts, onConnectionState, retireConnection } as never,
    subscribeUi,
    uiReceipts,
    onConnectionState,
    retireConnection,
    emit(event: OwnerUiEvent) { eventListener?.(event) },
    disconnect() { for (const listener of connectionListeners) listener(false) },
    binding,
  }
}

describe('TuiOwnerSubscriptionManager', () => {
  it('reconciles at start, pages all snapshot receipts, shares one owner socket, and applies live events', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    const bridge = makeBridge(env.pathHash, { receiptCount: 33 })
    const manager = new TuiOwnerSubscriptionManager({
      bridge: bridge.bridge,
      ui,
      agentDir: () => env.agentDir,
      sessionFiles: async () => [env.sessionFile],
    })
    await manager.start()
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).map((r) => r.id)).toEqual(['initial-question']))
    expect(bridge.subscribeUi).toHaveBeenCalledTimes(1)
    expect(bridge.uiReceipts).toHaveBeenCalledTimes(2)
    expect(ui.pendingFor(env.sessionFile)).toEqual([])

    manager.onBridgeDiscoverySweep([env.pathHash])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(bridge.subscribeUi).toHaveBeenCalledTimes(1)

    bridge.emit({
      ownerEpoch: bridge.binding.ownerEpoch,
      seq: 6,
      event: {
        type: 'extension_ui_request',
        requestId: 'live-question',
        binding: bridge.binding,
        kind: 'ask_user_question',
        schemaVersion: 1,
        payload: { questions: [{ question: 'Live?', options: [{ label: 'Yes' }] }] },
      },
    })
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).map((r) => r.id)).toContain('live-question'))

    manager.onBridgeDiscoverySweep([])
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toEqual([]))
    manager.stop()
  })

  it('preserves pending UI across gateway suspend and restores it from the next snapshot', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    const bridge = makeBridge(env.pathHash)
    const manager = new TuiOwnerSubscriptionManager({
      bridge: bridge.bridge,
      ui,
      agentDir: () => env.agentDir,
      sessionFiles: async () => [env.sessionFile],
    })
    await manager.start()
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).map((r) => r.id)).toEqual(['initial-question']))
    manager.stop()
    expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).map((r) => r.id)).toEqual(['initial-question'])
    expect(ui.stateFor('initial-question', env.sessionFile)).toBe('UNKNOWN')

    await manager.start()
    await vi.waitFor(() => expect(bridge.subscribeUi).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(ui.stateFor('initial-question', env.sessionFile)).toBe('OPEN'))
    expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).map((r) => r.id)).toEqual(['initial-question'])
    manager.stop()
  })

  it('does not publish a late snapshot after the owner is removed during receipt-independent subscribe await', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    const binding = makeBinding(env.pathHash)
    let resolveSubscribe: ((value: {
      supported: true
      binding: OwnerUiBinding
      connectionId: string
      unsubscribe(): void
      snapshot: { supported: true; schemaVersion: 1; ownerEpoch: number; eventSeq: number; snapshotId: string; receiptCount: number; pendingRequest: Record<string, unknown> }
    }) => void) | undefined
    const unsubscribe = vi.fn()
    const subscribeUi = vi.fn(() => new Promise<Parameters<NonNullable<typeof resolveSubscribe>>[0]>((resolve) => { resolveSubscribe = resolve }))
    const bridge = {
      subscribeUi,
      uiReceipts: vi.fn(),
      onConnectionState: vi.fn(() => () => {}),
      retireConnection: vi.fn(),
    } as never
    let files = [env.sessionFile]
    const manager = new TuiOwnerSubscriptionManager({ bridge, ui, agentDir: () => env.agentDir, sessionFiles: async () => files })
    await manager.start()
    await vi.waitFor(() => expect(subscribeUi).toHaveBeenCalledOnce())

    files = [] // allowlist no longer includes the pending owner while subscribe is awaiting
    await manager.reconcile()
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toEqual([]))
    resolveSubscribe?.({
      supported: true,
      binding,
      connectionId: 'retired-connection',
      unsubscribe,
      snapshot: {
        supported: true,
        schemaVersion: 1,
        ownerEpoch: binding.ownerEpoch,
        eventSeq: 2,
        snapshotId: 'retired-snapshot',
        receiptCount: 0,
        pendingRequest: {
          requestId: 'late-question',
          binding,
          kind: 'ask_user_question',
          schemaVersion: 1,
          payload: { questions: [{ question: 'Late?', options: [{ label: 'Yes' }] }] },
        },
      },
    })
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce())
    expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toEqual([])
    manager.stop()
  })

  it('does not let an older asynchronous reconcile restore a vanished ad', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    let sessionFileCalls = 0
    let resolveOldRows: ((files: string[]) => void) | undefined
    const bridge = makeBridge(env.pathHash)
    const manager = new TuiOwnerSubscriptionManager({
      bridge: bridge.bridge,
      ui,
      agentDir: () => env.agentDir,
      sessionFiles: () => {
        sessionFileCalls++
        if (sessionFileCalls === 1) return Promise.resolve([env.sessionFile])
        return new Promise<string[]>((resolve) => { resolveOldRows = resolve })
      },
    })
    await manager.start()
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toHaveLength(1))

    const oldReconcile = manager.reconcile()
    await vi.waitFor(() => expect(resolveOldRows).toBeTypeOf('function'))
    manager.onBridgeDiscoveryChange([], [env.pathHash])
    resolveOldRows?.([env.sessionFile])
    await oldReconcile
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toEqual([])
    expect(bridge.subscribeUi).toHaveBeenCalledTimes(1)
    manager.stop()
  })

  it('keeps row refresh results when a slower row scan overlaps the next 3-second discovery sweep', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    const bridge = makeBridge(env.pathHash)
    let resolveRows: ((files: string[]) => void) | undefined
    let delayRows = false
    const manager = new TuiOwnerSubscriptionManager({
      bridge: bridge.bridge,
      ui,
      agentDir: () => env.agentDir,
      sessionFiles: async () => {
        if (!delayRows) return []
        return new Promise<string[]>((resolve) => { resolveRows = resolve })
      },
    })
    await manager.start()
    delayRows = true
    const rowRefresh = manager.reconcile()
    await vi.waitFor(() => expect(resolveRows).toBeTypeOf('function'))
    manager.onBridgeDiscoverySweep([env.pathHash])
    resolveRows?.([env.sessionFile])
    await rowRefresh
    await vi.waitFor(() => expect(bridge.subscribeUi).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toHaveLength(1))
    manager.stop()
  })

  it('does not throw on a dismiss event with a malformed embedded terminal receipt', async () => {
    const env = await createEnvironment()
    const { ui, events } = createUi()
    const bridge = makeBridge(env.pathHash)
    const manager = new TuiOwnerSubscriptionManager({
      bridge: bridge.bridge,
      ui,
      agentDir: () => env.agentDir,
      sessionFiles: async () => [env.sessionFile],
    })
    await manager.start()
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).map((r) => r.id)).toContain('initial-question'))
    bridge.emit({
      ownerEpoch: bridge.binding.ownerEpoch,
      seq: 6,
      event: {
        type: 'extension_ui_dismiss',
        requestId: 'initial-question',
        binding: bridge.binding,
        outcome: 'accepted',
        receipt: { type: 'terminal', requestId: 'initial-question', outcome: 'accepted', winningSubmissionId: 'submit-old' },
      },
    })
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toEqual([]))
    expect(events.at(-1)).toMatchObject({ source: 'tui-owner', outcome: 'answered_elsewhere' })
    manager.stop()
  })

  it('drops a receipt-page result when the owner socket dies while paging', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    const binding = makeBinding(env.pathHash)
    let resolvePage: ((value: { receipts: OwnerUiReceipt[] }) => void) | undefined
    let connectionListener: ((connected: boolean) => void) | undefined
    const unsubscribe = vi.fn()
    const fakeBridge = {
      subscribeUi: vi.fn(async () => ({
        supported: true as const,
        binding,
        connectionId: 'receipt-connection',
        unsubscribe,
        snapshot: {
          supported: true as const,
          schemaVersion: 1 as const,
          ownerEpoch: binding.ownerEpoch,
          eventSeq: 1,
          snapshotId: 'receipt-snapshot',
          receiptCount: 0,
          pendingRequest: {
            requestId: 'receipt-question',
            binding,
            kind: 'ask_user_question',
            schemaVersion: 1,
            payload: { questions: [{ question: 'Wait?', options: [{ label: 'Yes' }] }] },
          },
        },
      })),
      uiReceipts: vi.fn(() => new Promise<{ receipts: OwnerUiReceipt[] }>((resolve) => { resolvePage = resolve })),
      onConnectionState: vi.fn((_hash: string, listener: (connected: boolean) => void) => {
        connectionListener = listener
        return () => {}
      }),
      retireConnection: vi.fn(),
    }
    const manager = new TuiOwnerSubscriptionManager({ bridge: fakeBridge as never, ui, agentDir: () => env.agentDir, sessionFiles: async () => [env.sessionFile] })
    await manager.start()
    await vi.waitFor(() => expect(fakeBridge.uiReceipts).toHaveBeenCalledOnce())
    connectionListener?.(false)
    resolvePage?.({ receipts: [] })
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce())
    expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toEqual([])
    manager.stop()
  })

  it('resubscribes the manager after socket/owner-epoch rotation and applies only the fresh snapshot', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    let now = 100
    let epoch = 1
    let subscribeCalls = 0
    let connectionListener: ((connected: boolean) => void) | undefined
    const fakeBridge = {
      subscribeUi: vi.fn(async () => {
        subscribeCalls++
        const binding = { ...makeBinding(env.pathHash), ownerEpoch: epoch }
        return {
          supported: true as const,
          binding,
          connectionId: `epoch-connection-${subscribeCalls}`,
          unsubscribe: () => {},
          snapshot: {
            supported: true as const,
            schemaVersion: 1 as const,
            ownerEpoch: epoch,
            eventSeq: 1,
            snapshotId: `epoch-snapshot-${subscribeCalls}`,
            receiptCount: 0,
            pendingRequest: {
              requestId: 'epoch-question',
              binding,
              kind: 'ask_user_question',
              schemaVersion: 1,
              payload: { questions: [{ question: 'Rotate?', options: [{ label: 'Yes' }] }] },
            },
          },
        }
      }),
      uiReceipts: vi.fn(async () => ({ receipts: [] as OwnerUiReceipt[] })),
      onConnectionState: vi.fn((_hash: string, listener: (connected: boolean) => void) => {
        connectionListener = listener
        return () => {}
      }),
      retireConnection: vi.fn(),
    }
    const manager = new TuiOwnerSubscriptionManager({ bridge: fakeBridge as never, ui, agentDir: () => env.agentDir, sessionFiles: async () => [env.sessionFile], now: () => now })
    await manager.start()
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).map((r) => r.id)).toEqual(['epoch-question']))
    connectionListener?.(false)
    expect(ui.stateFor('epoch-question', env.sessionFile)).toBe('UNKNOWN')
    epoch = 2
    now += 3000
    manager.onBridgeDiscoverySweep([env.pathHash])
    await vi.waitFor(() => expect(subscribeCalls).toBe(2))
    await vi.waitFor(() => expect(ui.stateFor('epoch-question', env.sessionFile)).toBe('OPEN'))
    manager.stop()
  })

  it('uses 3/6/12/30/60-second backoff on the existing sweep instead of a new timer', async () => {
    const env = await createEnvironment()
    const { ui } = createUi()
    const bridge = makeBridge(env.pathHash, { failFirst: true })
    let now = 100
    const manager = new TuiOwnerSubscriptionManager({
      bridge: bridge.bridge,
      ui,
      agentDir: () => env.agentDir,
      sessionFiles: async () => [env.sessionFile],
      now: () => now,
    })
    await manager.start()
    await vi.waitFor(() => expect(bridge.subscribeUi).toHaveBeenCalledTimes(1))
    manager.onBridgeDiscoverySweep([env.pathHash])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(bridge.subscribeUi).toHaveBeenCalledTimes(1)

    now += 2999
    manager.onBridgeDiscoverySweep([env.pathHash])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(bridge.subscribeUi).toHaveBeenCalledTimes(1)
    now += 1
    manager.onBridgeDiscoverySweep([env.pathHash])
    await vi.waitFor(() => expect(bridge.subscribeUi).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1']).length).toBe(1))
    manager.stop()
  })

  it('fails closed on owner disappearance and preserves the source-specific dismiss path', async () => {
    const env = await createEnvironment()
    const { ui, events } = createUi()
    const bridge = makeBridge(env.pathHash)
    const manager = new TuiOwnerSubscriptionManager({
      bridge: bridge.bridge,
      ui,
      agentDir: () => env.agentDir,
      sessionFiles: async () => [env.sessionFile],
    })
    await manager.start()
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toHaveLength(1))
    bridge.disconnect()
    expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toHaveLength(1)
    manager.onBridgeDiscoverySweep([])
    await vi.waitFor(() => expect(ui.pendingFor(env.sessionFile, ['ask_user_question.v1'])).toHaveLength(0))
    expect(events.at(-1)).toMatchObject({ id: 'initial-question', source: 'tui-owner', outcome: 'owner_closed' })
    expect(bridge.retireConnection).toHaveBeenCalledWith(env.pathHash)
    manager.stop()
  })
})
