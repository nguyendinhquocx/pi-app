import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerSlot } from '../worker-manager-types'

const mocks = vi.hoisted(() => ({
  fork: vi.fn(),
  runtime: { mode: 'host' as 'host' | 'wsl', distro: null as string | null },
}))
vi.mock('../config-store', () => ({ configStore: { get: vi.fn(() => undefined) } }))
vi.mock('../session-file-meta', () => ({
  readSessionMetaFromFile: vi.fn(async () => ({ cwd: '/workspace', sessionId: 'a' })),
  sessionFilePathForFs: (file: string) => file,
}))
vi.mock('../wsl/runtime-config', () => ({
  getAgentRuntimeConfig: () => mocks.runtime,
  isWslRuntimeActive: () => mocks.runtime.mode === 'wsl',
}))
vi.mock('../worker-pool-config', () => ({
  readMaxSessionWorkers: () => 6,
  readSessionWorkerIdleTimeoutMinutes: () => 0,
}))
vi.mock('../worker-manager-pool', async (original) => ({
  ...(await original<typeof import('../worker-manager-pool')>()),
  forkWorkerForCwd: mocks.fork,
}))

import { WorkerManager } from '../worker-manager'
import { attachWorkerHandlers } from '../worker-manager-pool'
import { WorkerOwnerConflictError } from '../worker-owner-conflict'
import { clearSessionLeafOverride, noteSessionOwnerEpoch, setSessionLeafOverride } from '../session-leaf-override'
import { normalizeSessionKey } from '../worker-session-key'

type Message = Record<string, unknown>
type Handler = (message: Message, reply: (response: Message) => void) => void
type Internals = { pool: Map<string, WorkerSlot>; foregroundPoolKey: string | null }

const key = (file: string) => normalizeSessionKey(file)

function makeSlot(file: string, handler: Handler): WorkerSlot & { fireMessage(m: Message): void } {
  let listener: (message: Message) => void = () => {}
  const slot: WorkerSlot & { fireMessage(m: Message): void } = {
    fireMessage: (m) => listener?.(m),
    poolKey: key(file),
    cwd: '/workspace',
    sessionFile: key(file),
    runtime: { mode: 'host', distro: null },
    worker: {
      kind: 'utilityProcess',
      postMessage: vi.fn((message: Message) => handler(message, (response) => queueMicrotask(() => listener(response)))),
      onMessage: (cb) => {
        listener = cb as (message: Message) => void
      },
      onExit: vi.fn(),
      onStdout: vi.fn(),
      onStderr: vi.fn(),
      kill: vi.fn(),
    },
    pendingRequests: new Map(),
    requestCounter: 0,
    initResolver: null,
    initRejecter: null,
    initPromise: null,
    agentTurnActive: false,
    lastIdleAt: Date.now(),
    lastForegroundAt: Date.now(),
    sdkFallback: false,
    autoRestartEnabled: true,
    stopping: false,
  }
  attachWorkerHandlers(slot, slot.worker, { mainWindow: null, onAppEvent: vi.fn(), onSlotExit: vi.fn() })
  return slot
}

const loadDone = (extra: Message = {}): Handler => (message, reply) => {
  if (message.type === 'loadSession') {
    reply({ requestId: message.requestId, type: 'loadSession-done', sessionId: 's', leafId: 'disk-leaf', ownerEpoch: (message as { ownerEpoch?: number }).ownerEpoch ?? (extra as { ownerEpoch?: number }).ownerEpoch, ...extra })
    return
  }
  reply({ requestId: message.requestId, type: `${message.type}-done` })
}

const posted = (slot: WorkerSlot, type: string) =>
  (slot.worker.postMessage as ReturnType<typeof vi.fn>).mock.calls.filter(([message]) => (message as Message).type === type)

function setupCold(initResult: Record<string, unknown>, handler: Handler) {
  mocks.fork.mockImplementation(async (_cwd: string, options?: { poolKey: string; sessionFile?: string }) => {
    const slot = makeSlot(options!.poolKey, handler)
    // forkWorkerForCwd is mocked, so the host-side init promise is constructed here
    // exactly like the real one: resolved by the init-done reply (or timeout).
    const init = new Promise<Record<string, unknown>>((resolve, reject) => {
      slot.initResolver = resolve as unknown as (r: import('../worker-manager-types').WorkerInitResult) => void
      slot.initRejecter = reject as unknown as (e: Error) => void
    })
    slot.initPromise = init as unknown as Promise<import('../worker-manager-types').WorkerInitResult>
    queueMicrotask(() => slot.initResolver?.(initResult as unknown as import('../worker-manager-types').WorkerInitResult))
    return { slot, init }
  })
  const manager = new WorkerManager()
  const state = manager as unknown as Internals
  return { manager, state }
}

beforeEach(() => {
  mocks.fork.mockReset()
  mocks.runtime = { mode: 'host', distro: null }
  clearSessionLeafOverride()
})
afterEach(() => {
  clearSessionLeafOverride()
  vi.useRealTimers()
})

describe('SPEC T3 single-init cold path sequence contract', () => {
  it('init payload carries the sessionFile for the single-init bind', async () => {
    const { manager } = setupCold({ sessionId: 'cold', ownerEpoch: 5, leafId: 'disk-leaf' }, loadDone({ ownerEpoch: 5 }))
    await manager.ensureSessionWorker('/sessions/b.jsonl', '/workspace')
    const initOpts = mocks.fork.mock.calls[0]?.[1] as { sessionFile?: string }
    expect(initOpts.sessionFile).toBe(normalizeSessionKey('/sessions/b.jsonl'))
  })

  it('leaf branch: changed=false with a caller leaf sends exactly ONE loadSession carrying the leaf', async () => {
    const { manager } = setupCold({ sessionId: 'cold', ownerEpoch: 5, leafId: 'disk-leaf' }, loadDone({ ownerEpoch: 5 }))
    const slot = await manager.ensureSessionWorker('/sessions/b.jsonl', '/workspace', { leafId: 'caller-leaf' })
    expect(slot.epochChanged).toBe(false)
    const pool = (manager as unknown as Internals).pool
    const workerSlot = pool.get(key('/sessions/b.jsonl'))!
    const loads = posted(workerSlot, 'loadSession')
    expect(loads).toHaveLength(1)
    expect((loads[0]![0] as Message).leafId).toBe('caller-leaf')
    expect((loads[0]![0] as Message).forceReload).toBeUndefined()
  })

  it('no-leaf branch: changed=false without a caller leaf sends ZERO loadSession RPCs', async () => {
    const { manager } = setupCold({ sessionId: 'cold', ownerEpoch: 5, leafId: 'disk-leaf' }, loadDone({ ownerEpoch: 5 }))
    const slot = await manager.ensureSessionWorker('/sessions/b.jsonl', '/workspace')
    expect(slot.coldBound).toBe(true)
    expect(slot.epochChanged).toBe(false)
    const workerSlot = (manager as unknown as Internals).pool.get(key('/sessions/b.jsonl'))!
    expect(posted(workerSlot, 'loadSession')).toHaveLength(0)
  })

  it('epoch branch: cached prevEpoch older than init epoch drops the leaf and force-reloads canonical', async () => {
    // A stale cached override + a stale cached epoch exist before the fork (handoff window).
    setSessionLeafOverride('/sessions/b.jsonl', 'stale-leaf')
    noteSessionOwnerEpoch('/sessions/b.jsonl', 3)
    const { manager } = setupCold({ sessionId: 'cold', ownerEpoch: 9, leafId: 'disk-leaf' }, loadDone({ ownerEpoch: 9 }))
    const slot = await manager.ensureSessionWorker('/sessions/b.jsonl', '/workspace')
    expect(slot.epochChanged).toBe(true)
    const workerSlot = (manager as unknown as Internals).pool.get(key('/sessions/b.jsonl'))!
    const loads = posted(workerSlot, 'loadSession')
    expect(loads).toHaveLength(1)
    const payload = loads[0]![0] as Message
    // Canonical reload: forceReload flag, NO leaf override — the stale tip must not leak.
    expect(payload.forceReload).toBe(true)
    expect(payload.leafId).toBeUndefined()
  })

  it('cold fork into a writer-owned session surfaces the typed owner conflict', async () => {
    mocks.fork.mockImplementation(async (_cwd: string, options?: { poolKey: string }) => {
      const slot = makeSlot(options!.poolKey, loadDone({ ownerEpoch: 5 }))
      const conflict = new WorkerOwnerConflictError('writer_conflict', 'writer_conflict: pid 42 owns this session', 42)
      const init = new Promise<never>((resolve, reject) => {
        slot.initResolver = resolve as never
        slot.initRejecter = reject as never
      })
      slot.initPromise = init as unknown as Promise<import('../worker-manager-types').WorkerInitResult>
      queueMicrotask(() => {
        // attachWorkerHandlers maps a typed init error reply onto the conflict error.
        slot.fireMessage({ type: 'error', error: conflict.message, code: conflict.code, ownerPid: conflict.ownerPid })
      })
      return { slot, init }
    })
    const manager = new WorkerManager()
    await expect(manager.ensureSessionWorker('/sessions/b.jsonl', '/workspace')).rejects.toBeInstanceOf(WorkerOwnerConflictError)
    expect((manager as unknown as Internals).pool.size).toBe(0)
  })

  it('epoch handoff between idle binds: public loadSession notes the new epoch and force-reloads without a leaf', async () => {
    // Existing slot already bound; the cached epoch is stale (another process claimed ownership).
    const sk = normalizeSessionKey('/sessions/b.jsonl')
    noteSessionOwnerEpoch(sk, 3)
    let firstLoad = true
    const handler: Handler = (message, reply) => {
      if (message.type === 'loadSession') {
        if (firstLoad) {
          firstLoad = false
          reply({ requestId: message.requestId, type: 'loadSession-done', sessionId: 's', leafId: 'old-leaf', ownerEpoch: 8 })
          return
        }
        reply({ requestId: message.requestId, type: 'loadSession-done', sessionId: 's', leafId: 'disk-leaf' })
        return
      }
      reply({ requestId: message.requestId, type: `${message.type}-done` })
    }
    const existing = makeSlot(sk, handler)
    const manager = new WorkerManager()
    const state = manager as unknown as Internals
    state.pool.set(sk, existing)
    state.foregroundPoolKey = sk
    const result = await manager.loadSession('/sessions/b.jsonl')
    expect(result.leafId).toBe('disk-leaf')
    // The slot must be the existing one — no cold fork for a live bound worker.
    expect(mocks.fork).toHaveBeenCalledTimes(0)
    const loads = posted(existing, 'loadSession')
    expect(loads).toHaveLength(2)
    // First load carried the (stale) cached leaf; the epoch-changed reload must NOT.
    expect((loads[0]![0] as Message).leafId).toBeUndefined()
    expect((loads[1]![0] as Message).forceReload).toBe(true)
    expect((loads[1]![0] as Message).leafId).toBeUndefined()
  })
})
