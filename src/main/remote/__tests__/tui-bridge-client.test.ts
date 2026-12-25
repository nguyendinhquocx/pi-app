import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BridgeClient,
  BridgeClientError,
  canonicalTranscriptIdentityString,
  canonicalTranscriptPathHash,
  computePromptFingerprint,
  formatLinuxV1Identity,
  hashCanonicalIdentity,
  normalizeWindowsProcessStartUtc,
  parseLinuxStartTicks,
  processIdentitiesMatch,
  createCachingIdentityProvider,
  PROBE_DEADLINE_MS,
  ACK_DEADLINE_MS,
  type OwnerPromptRequest,
  type ProcessIdentityProvider,
} from '../tui-bridge-client'

/**
 * T3 acceptance suite: a loopback fake bridge implementing the frozen v2 wire
 * (spec A1) over real discovery files in a temp agent dir. Deadlines are real
 * but short; TTL/retention use the injectable clock.
 */

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await settle(10)
  }
}

class FakeBridge {
  server: Server | undefined
  port = 0
  token = 'token-A'
  generation = 1
  ownerEpoch = 7
  leaseId = 'lease-1'
  sessionId = 'sess-1'
  protocolVersion = 2
  pidStartIdentity = '2026-01-05T02:30:00.123456Z'
  pid = process.pid

  authDelayMs = 0
  promptDelayMs = 0
  /** Per-text ack delay override (cross-namespace late-ack scenarios). */
  promptDelayByText: Record<string, number> = {}
  promptError: string | null = null
  promptErrorOnce: string | null = null
  promptAdmissionState = 'scheduled'
  promptPendingWork: Record<string, number | boolean> | undefined
  malformedAck = false
  dropSocketOnPrompt = false
  neverAckPrompt = false
  abortDelayMs = 0
  abortError: string | null = null
  ownerSubscribeCalls = 0
  ownerSubscribeWrongLease = false
  ownerSubscribeUnsupported = false
  ownerSubscribeDelayMs = 0
  uiSubscribeUnsupported = false
  uiEventBeforeSubscribeAck: Record<string, unknown> | undefined
  uiRespondFingerprint = 'a'.repeat(64)
  uiRequests: Array<Record<string, unknown>> = []
  uiSubscribeCalls = 0
  uiReceiptCalls = 0
  uiRespondCalls: Array<Record<string, unknown>> = []
  uiActivityCalls: Array<Record<string, unknown>> = []
  // review-fix knobs: status authority + malformed frames
  pathHashValue = ''
  statusIsOwner = true
  statusPathHashOverride: string | undefined
  malformedSuccess = false
  errorWithoutCode = false
  wrongMethod = false

  connections = 0
  authAttempts: string[] = []
  statusCalls = 0
  prompts: Array<Record<string, unknown>> = []
  aborts: Array<Record<string, unknown>> = []
  sockets = new Set<Socket>()
  private timers = new Set<ReturnType<typeof setTimeout>>()

  async start(): Promise<void> {
    this.server = createServer((socket) => this.onSocket(socket))
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(0, '127.0.0.1', () => resolve())
    })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('fake bridge did not bind')
    this.port = address.port
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    this.server = undefined
  }

  rotate(): void {
    this.token = 'token-B'
    this.generation += 1
    this.ownerEpoch += 1
    this.leaseId = 'lease-2'
    // Like the real bridge updateSession: old client socket is ended.
    for (const s of this.sockets) s.destroy()
  }

  private later(ms: number, fn: () => void): void {
    if (ms <= 0) return fn()
    const t = setTimeout(() => {
      this.timers.delete(t)
      fn()
    }, ms)
    this.timers.add(t)
  }

  private write(socket: Socket, value: unknown): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`)
  }

  emitOwnerEvent(seq: number, event: Record<string, unknown>): void {
    const socket = [...this.sockets][0]
    if (socket) this.write(socket, { type: 'owner_event', owner_epoch: this.ownerEpoch, seq, event })
  }

  rotateOwnerEpoch(): void {
    const socket = [...this.sockets][0]
    const previous = this.ownerEpoch
    this.ownerEpoch++
    if (socket) this.write(socket, { type: 'owner_epoch_changed', previous_epoch: previous, owner_epoch: this.ownerEpoch, resync_required: true })
  }

  private statusData(): Record<string, unknown> {
    return {
      protocolVersion: this.protocolVersion,
      strict: true,
      ownerKind: 'tui',
      leaseId: this.leaseId,
      ownerEpoch: this.ownerEpoch,
      writerState: 'idle',
      pid: this.pid,
      sessionId: this.sessionId,
      pathHash: this.statusPathHashOverride ?? this.pathHashValue,
      isOwner: this.statusIsOwner,
      idleForHandoff: false,
      pendingWork: {},
      uiPendingCount: 0,
    }
  }

  private onSocket(socket: Socket): void {
    this.sockets.add(socket)
    this.connections += 1
    socket.setEncoding('utf8')
    let buffer = ''
    let authed = false
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (line.length > 0) {
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(line)
          } catch {
            newline = buffer.indexOf('\n')
            continue
          }
          if (!authed && parsed.type === 'auth') {
            const token = String(parsed.token ?? '')
            this.authAttempts.push(token)
            this.later(this.authDelayMs, () => {
              const ok = token === this.token
              authed = ok
              this.write(socket, ok
                ? { type: 'auth_result', success: true, sessionId: this.sessionId, ownerEpoch: this.ownerEpoch }
                : { type: 'auth_result', success: false, error: { code: 'auth_failed', message: 'no' } })
              if (!ok) socket.destroy()
            })
            newline = buffer.indexOf('\n')
            continue
          }
          if (parsed.type === 'owner.status') {
            this.statusCalls += 1
            this.write(socket, { type: 'response', id: parsed.id, method: 'owner.status', success: true, data: this.statusData() })
          } else if (parsed.type === 'owner.prompt') {
            this.prompts.push(parsed)
            if (this.dropSocketOnPrompt) {
              socket.destroy()
            } else if (!this.neverAckPrompt) {
              this.later(this.promptDelayByText[String(parsed.text ?? '')] ?? this.promptDelayMs, () => {
                const once = this.promptErrorOnce
                if (once) this.promptErrorOnce = null
                const code = once ?? this.promptError
                const method = this.wrongMethod ? 'owner.status' : 'owner.prompt'
                if (code) {
                  this.write(socket, {
                    type: 'response', id: parsed.id, method, success: false,
                    error: this.errorWithoutCode ? { message: code } : { code, message: code },
                  })
                } else if (this.malformedAck || this.malformedSuccess) {
                  this.write(socket, {
                    type: 'response', id: parsed.id, method,
                    success: this.malformedSuccess ? 'yes' : true,
                    data: {},
                  })
                } else {
                  this.write(socket, {
                    type: 'response',
                    id: parsed.id,
                    method,
                    success: true,
                    data: {
                      admissionState: this.promptAdmissionState,
                      ...(this.promptPendingWork ? { pendingWork: this.promptPendingWork } : {}),
                    },
                  })
                }
              })
            }
          } else if (parsed.type === 'owner.abort') {
            this.aborts.push(parsed)
            this.later(this.abortDelayMs, () => {
              if (this.abortError) {
                this.write(socket, { type: 'response', id: parsed.id, method: 'owner.abort', success: false, error: { code: this.abortError, message: this.abortError } })
              } else {
                this.write(socket, { type: 'response', id: parsed.id, method: 'owner.abort', success: true, data: { accepted: true } })
              }
            })
          } else if (parsed.type === 'owner.subscribe') {
            this.ownerSubscribeCalls++
            this.later(this.ownerSubscribeDelayMs, () => this.write(socket, this.ownerSubscribeUnsupported
              ? { type: 'response', id: parsed.id, method: parsed.type, success: false, error: { code: 'unknown_method', message: 'unsupported' } }
              : { type: 'response', id: parsed.id, method: parsed.type, success: true,
                data: { ...this.statusData(), ...(this.ownerSubscribeWrongLease ? { leaseId: 'wrong-lease' } : {}) } }))
          } else if (parsed.type === 'owner.ui.subscribe') {
            this.uiSubscribeCalls++
            if (this.uiSubscribeUnsupported) {
              this.write(socket, { type: 'response', id: parsed.id, method: parsed.type, success: false, error: { code: 'not_supported', message: 'unsupported' } })
            } else {
              if (this.uiEventBeforeSubscribeAck) this.emitOwnerEvent(6, this.uiEventBeforeSubscribeAck)
              this.write(socket, {
                type: 'response', id: parsed.id, method: parsed.type, success: true,
                data: { supported: true, schemaVersion: 1, ownerEpoch: this.ownerEpoch, eventSeq: 5, snapshotId: 'snap-1', receiptCount: 0 },
              })
            }
          } else if (parsed.type === 'owner.ui.receipts') {
            this.uiReceiptCalls++
            this.write(socket, { type: 'response', id: parsed.id, method: parsed.type, success: true, data: {
              snapshotId: parsed.snapshotId,
              ownerEpoch: this.ownerEpoch,
              eventSeq: 5,
              receiptCount: 0,
              receipts: [],
            } })
          } else if (parsed.type === 'owner.ui.respond') {
            this.uiRespondCalls.push(parsed)
            this.write(socket, {
              type: 'response', id: parsed.id, method: parsed.type, success: true,
              data: {
                status: 'accepted', requestId: parsed.requestId, submissionId: parsed.submissionId,
                fingerprint: this.uiRespondFingerprint, binding: parsed.binding,
              },
            })
          } else if (parsed.type === 'owner.ui.activity') {
            this.uiActivityCalls.push(parsed)
            this.write(socket, { type: 'response', id: parsed.id, method: parsed.type, success: true, data: { status: 'accepted', requestId: parsed.requestId, binding: parsed.binding } })
          }
          newline = buffer.indexOf('\n')
        }
        newline = buffer.indexOf('\n')
      }
    })
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => {})
  }
}

let tmpDir: string
let bridgeDir: string
let sessionFile: string
let pathHash: string
let bridge: FakeBridge
let clockNow: number
const identities = new Map<number, string | null>()
let identityCalls = 0
let authorizeImpl: ((req: OwnerPromptRequest) => void | Promise<void>) | undefined
let abortAuthorizeImpl: ((req: { sessionFile: string }) => void | Promise<void>) | undefined

const provider: ProcessIdentityProvider = {
  getStartIdentity: vi.fn(async (pid: number) => {
    identityCalls += 1
    return identities.get(pid) ?? null
  }),
}

function makeClient(overrides: ConstructorParameters<typeof BridgeClient>[0] = {}): BridgeClient {
  return new BridgeClient({
    bridgeDir,
    identityProvider: provider,
    probeDeadlineMs: 400,
    ackDeadlineMs: 300,
    verifiedTtlMs: 30_000,
    now: () => clockNow,
    authorizePrompt: (req) => authorizeImpl?.(req),
    authorizeAbort: (req) => abortAuthorizeImpl?.(req),
    ...overrides,
  })
}

async function writeDiscovery(overrides: Record<string, unknown> = {}): Promise<void> {
  const fingerprint = createHash('sha256').update(bridge.token, 'utf8').digest('hex').slice(0, 32)
  const adv = {
    pid: bridge.pid,
    port: bridge.port,
    tokenFingerprint: fingerprint,
    sessionId: bridge.sessionId,
    writerState: 'idle',
    protocolVersion: bridge.protocolVersion,
    pidStartIdentity: bridge.pidStartIdentity,
    generation: bridge.generation,
    ...overrides,
  }
  await writeFile(join(bridgeDir, `${pathHash}.json`), JSON.stringify(adv), 'utf8')
  await writeFile(join(bridgeDir, `${pathHash}.token`), `${bridge.token}\n`, 'utf8')
}

function promptReq(overrides: Partial<OwnerPromptRequest> = {}): OwnerPromptRequest {
  return { sessionFile, requestId: 'req-1', mode: 'prompt', text: 'hello tui', ...overrides }
}

const codeOf = (err: unknown): string => (err instanceof BridgeClientError ? err.code : String(err))

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'lix-bridge-client-'))
  bridgeDir = join(tmpDir, 'owner-bridge')
  await mkdir(bridgeDir, { recursive: true })
  sessionFile = join(tmpDir, 'session.jsonl')
  await writeFile(sessionFile, '{"type":"session"}\n', 'utf8')
  pathHash = await canonicalTranscriptPathHash(sessionFile)
  bridge = new FakeBridge()
  bridge.pathHashValue = pathHash
  await bridge.start()
  identities.clear()
  identities.set(bridge.pid, bridge.pidStartIdentity)
  identityCalls = 0
  clockNow = 1_000_000
  authorizeImpl = undefined
  abortAuthorizeImpl = undefined
})

afterEach(async () => {
  await bridge.stop()
  await rm(tmpDir, { recursive: true, force: true })
})

describe('exported constants', () => {
  it('probe deadline is 4s and ack deadline is 5s (spec B0; probe raised after T10 UAT load timeouts)', () => {
    expect(PROBE_DEADLINE_MS).toBe(4_000)
    expect(ACK_DEADLINE_MS).toBe(5_000)
  })

  it('identity cache memoizes positive reads per pid within TTL and never caches nulls', async () => {
    let calls = 0
    let clock = 1_000_000
    let next: string | null = '2026-01-01T00:00:00.000000Z'
    const inner: ProcessIdentityProvider = {
      getStartIdentity: async () => { calls++; return next },
    }
    const provider = createCachingIdentityProvider(inner, 15_000, () => clock)
    await expect(provider.getStartIdentity(4242)).resolves.toBe('2026-01-01T00:00:00.000000Z')
    await expect(provider.getStartIdentity(4242)).resolves.toBe('2026-01-01T00:00:00.000000Z')
    expect(calls).toBe(1)
    clock += 15_001
    next = '2026-01-02T00:00:00.000000Z'
    await expect(provider.getStartIdentity(4242)).resolves.toBe('2026-01-02T00:00:00.000000Z')
    expect(calls).toBe(2)
    clock += 15_001
    next = null
    await expect(provider.getStartIdentity(4242)).resolves.toBeNull()
    await expect(provider.getStartIdentity(4242)).resolves.toBeNull()
    expect(calls).toBe(4)
  })
})

describe('pure helpers', () => {
  it('canonical identity folds case/separators on win32 and hashes utf8 sha256', () => {
    if (process.platform === 'win32') {
      expect(canonicalTranscriptIdentityString('C:/Users/X/Sess.JSONL')).toBe('c:\\users\\x\\sess.jsonl')
    }
    const identity = canonicalTranscriptIdentityString('C:\\Users\\X\\Sess.JSONL')
    const expected = createHash('sha256').update(identity, 'utf8').digest('hex')
    expect(hashCanonicalIdentity(identity)).toBe(expected)
    expect(expected).toMatch(/^[0-9a-f]{64}$/)
  })

  it('normalizeWindowsProcessStartUtc handles DMTF offsets and ISO, rejects garbage', () => {
    expect(normalizeWindowsProcessStartUtc('20260105093000.123456+420')).toBe('2026-01-05T02:30:00.123456Z')
    // SDK DMTF semantics: a 3-digit signed offset is total minutes (-050 → -50m).
    expect(normalizeWindowsProcessStartUtc('20260105093000.000000-050')).toBe('2026-01-05T10:20:00.000000Z')
    expect(normalizeWindowsProcessStartUtc('2026-01-05T02:30:00.123456Z')).toBe('2026-01-05T02:30:00.123456Z')
    // Regression (T4 interop): the host days-in-month table once had 11 entries — every
    // December identity normalized to UNKNOWN. August has 31 days, September 30.
    expect(normalizeWindowsProcessStartUtc('2026-12-10T11:22:01.039599Z')).toBe('2026-12-10T11:22:01.039599Z')
    expect(normalizeWindowsProcessStartUtc('2026-08-31T02:30:00.123456Z')).toBe('2026-08-31T02:30:00.123456Z')
    expect(normalizeWindowsProcessStartUtc('2026-09-31T02:30:00.123456Z')).toBe('UNKNOWN')
    expect(normalizeWindowsProcessStartUtc('2026-12-32T02:30:00.123456Z')).toBe('UNKNOWN')
    expect(normalizeWindowsProcessStartUtc('20261305093000.000000+000')).toBe('UNKNOWN')
    expect(normalizeWindowsProcessStartUtc(null)).toBe('UNKNOWN')
    expect(normalizeWindowsProcessStartUtc('')).toBe('UNKNOWN')
    expect(normalizeWindowsProcessStartUtc('garbage')).toBe('UNKNOWN')
  })

  it('parseLinuxStartTicks is comm-safe and format is linux-v1:{bootId}:{startTicks}', () => {
    const rest = ['S', ...Array.from({ length: 18 }, (_, i) => String(i + 1)), '987654']
    const stat = `1234 (weird (proc) name) ${rest.join(' ')}`
    expect(parseLinuxStartTicks(stat)).toBe('987654')
    expect(parseLinuxStartTicks('1234 (node) S 1 2')).toBeNull()
    expect(parseLinuxStartTicks('nonsense')).toBeNull()
    expect(formatLinuxV1Identity('boot-1', '987654')).toBe('linux-v1:boot-1:987654')
  })

  it('processIdentitiesMatch: windows normalized equality, PID reuse mismatch, linux verbatim', () => {
    expect(processIdentitiesMatch('2026-01-05T02:30:00.123456Z', '20260105093000.123456+420')).toBe(true)
    expect(processIdentitiesMatch('2026-01-05T02:30:00.123456Z', '20260105093000.999999+420')).toBe(false)
    expect(processIdentitiesMatch(null, '20260105093000.123456+420')).toBe(false)
    expect(processIdentitiesMatch('linux-v1:b:1', 'linux-v1:b:1')).toBe(true)
    expect(processIdentitiesMatch('linux-v1:b:2', 'linux-v1:b:1')).toBe(false)
  })

  it('prompt fingerprint preserves image order', () => {
    const a = { mode: 'prompt' as const, text: 'hi', images: [
      { path: '/b.png', sha256: 'b', mime: 'image/png', size: 2 },
      { path: '/a.png', sha256: 'a', mime: 'image/png', size: 1 },
    ] }
    const b = { mode: 'prompt' as const, text: 'hi', images: [a.images[1], a.images[0]] }
    expect(computePromptFingerprint(a)).toBe(computePromptFingerprint(a))
    expect(computePromptFingerprint(a)).not.toBe(computePromptFingerprint(b))
    expect(computePromptFingerprint({ ...a, text: 'other' })).not.toBe(computePromptFingerprint(a))
  })
})

describe('probe states', () => {
  it('absent: no discovery file, no connection attempted', async () => {
    const client = makeClient()
    const result = await client.probe(sessionFile)
    expect(result.state).toBe('absent')
    expect(result.pathHash).toBe(pathHash)
    expect(bridge.connections).toBe(0)
    client.close()
  })

  it('unsupported: protocol 1 and protocol-missing (v1 shape) never connect', async () => {
    const client = makeClient()
    await writeDiscovery({ protocolVersion: 1 })
    expect((await client.probe(sessionFile)).state).toBe('unsupported')
    await writeDiscovery({ protocolVersion: undefined })
    // JSON.stringify drops undefined → v1-shaped advertisement.
    expect((await client.probe(sessionFile)).state).toBe('unsupported')
    expect(bridge.connections).toBe(0)
    client.close()
  })

  it('unverified: identity mismatch, unprovable identity, malformed advertisement', async () => {
    const client = makeClient()
    await writeDiscovery()
    identities.set(bridge.pid, '2026-01-07T02:30:00.123456Z')
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    identities.set(bridge.pid, null)
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    identities.set(bridge.pid, bridge.pidStartIdentity)
    await writeFile(join(bridgeDir, `${pathHash}.json`), '{not json', 'utf8')
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    expect(bridge.connections).toBe(0)
    client.close()
  })

  it('unverified on probe timeout: never guessed verified, deadline enforced', async () => {
    bridge.authDelayMs = 1500
    await writeDiscovery()
    const client = makeClient({ probeDeadlineMs: 300 })
    const started = Date.now()
    const result = await client.probe(sessionFile)
    const elapsed = Date.now() - started
    expect(result.state).toBe('unverified')
    expect(elapsed).toBeLessThan(1200)
    expect(bridge.connections).toBe(1)
    client.close()
  })

  it('verified-owner: binding complete; cache serves within TTL without re-query', async () => {
    await writeDiscovery()
    const client = makeClient()
    const result = await client.probe(sessionFile)
    expect(result.state).toBe('verified-owner')
    expect(result.binding).toEqual({
      sessionId: 'sess-1',
      pathHash,
      leaseId: 'lease-1',
      ownerEpoch: 7,
      generation: 1,
    })
    expect(bridge.authAttempts).toEqual(['token-A'])
    const callsAfterFirst = identityCalls
    const again = await client.probe(sessionFile)
    expect(again.state).toBe('verified-owner')
    expect(identityCalls).toBe(callsAfterFirst)
    expect(bridge.connections).toBe(1)
    client.close()
  })

  it('PID reuse: advisory probe may serve TTL cache, but mutation always revalidates live identity', async () => {
    await writeDiscovery()
    const client = makeClient()
    expect((await client.probe(sessionFile)).state).toBe('verified-owner')
    const callsAfterFirst = identityCalls
    // Same pid number, new process: live identity differs from advertisement.
    identities.set(bridge.pid, '2026-01-08T02:30:00.123456Z')
    // Advisory poll inside TTL: cached answer, no provider call (spec B0 TTL).
    expect((await client.probe(sessionFile)).state).toBe('verified-owner')
    expect(identityCalls).toBe(callsAfterFirst)
    // Mutation inside TTL: revalidate → mismatch → refuse, nothing sent.
    const err = await client.prompt(promptReq()).catch((e: unknown) => e)
    expect(codeOf(err)).toBe('owner_unavailable')
    expect(err).toMatchObject({ probeState: 'unverified' })
    expect(identityCalls).toBeGreaterThan(callsAfterFirst)
    expect(bridge.prompts).toHaveLength(0)
    // The stale connection was evicted: advisory probe now reprobes → unverified.
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    client.close()
  })

  it('discovery rewrite (new owner, same pid number) forces reprobe inside TTL', async () => {
    await writeDiscovery()
    const client = makeClient()
    expect((await client.probe(sessionFile)).state).toBe('verified-owner')
    // Owner process died; a new bridge (same pid number) advertises a new identity.
    bridge.pidStartIdentity = '2026-01-06T02:30:00.123456Z'
    identities.set(bridge.pid, '2026-01-06T02:30:00.123456Z')
    await writeDiscovery()
    await settle(20) // ensure a distinct mtime for the discovery identity
    await writeDiscovery()
    const result = await client.probe(sessionFile)
    expect(result.state).toBe('verified-owner')
    expect(bridge.connections).toBe(2)
    client.close()
  })
})

describe('owner.prompt dedupe state machine', () => {
  it('happy path: admitted ack, exact A1 wire shape, duplicate returns cached ack without resend', async () => {
    await writeDiscovery()
    const client = makeClient()
    const outcome = await client.prompt(promptReq())
    expect(outcome).toEqual({ kind: 'admitted', requestId: 'req-1', admissionState: 'scheduled' })
    expect(bridge.prompts).toHaveLength(1)
    expect(bridge.prompts[0]).toEqual({
      type: 'owner.prompt',
      id: '4:host:req-1',
      mode: 'prompt',
      text: 'hello tui',
      source: 'remote-inject',
      binding: { sessionId: 'sess-1', pathHash, leaseId: 'lease-1', ownerEpoch: 7, generation: 1 },
    })
    const dup = await client.prompt(promptReq())
    expect(dup).toEqual({ ...outcome, duplicate: true })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('in-flight duplicate waits for the first outcome instead of reporting pending success', async () => {
    await writeDiscovery()
    bridge.promptDelayMs = 250
    const client = makeClient({ ackDeadlineMs: 1000 })
    const first = client.prompt(promptReq())
    await waitFor(() => bridge.prompts.length === 1)
    const dup = await client.prompt(promptReq())
    expect(dup).toEqual({ kind: 'admitted', requestId: 'req-1', admissionState: 'scheduled', duplicate: true })
    expect(await first).toMatchObject({ kind: 'admitted', admissionState: 'scheduled' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('fingerprint mismatch on same requestId is invalid_request, nothing resent', async () => {
    await writeDiscovery()
    const client = makeClient()
    await client.prompt(promptReq())
    await expect(client.prompt(promptReq({ text: 'different' }))).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(client.prompt(promptReq({ mode: 'steer' }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('last-moment authorization rejection after probe sends nothing and leaves the request retryable', async () => {
    await writeDiscovery()
    const client = makeClient()
    let calls = 0
    authorizeImpl = () => {
      calls += 1
      if (calls > 1) throw new Error('share_revoked-test')
    }
    await expect(client.prompt(promptReq({ requestId: 'req-guard' }))).rejects.toThrow('share_revoked-test')
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(bridge.prompts).toHaveLength(0)
    authorizeImpl = undefined
    await expect(client.prompt(promptReq({ requestId: 'req-guard' }))).resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('authorization runs BEFORE dedupe lookup and before any wire send', async () => {
    await writeDiscovery()
    const client = makeClient()
    await client.prompt(promptReq())
    expect(bridge.prompts).toHaveLength(1)
    let authorizeCalls = 0
    authorizeImpl = () => {
      authorizeCalls += 1
      throw new Error('denied-by-test')
    }
    // Would be a cached admitted ack if cache were consulted first.
    await expect(client.prompt(promptReq())).rejects.toThrow('denied-by-test')
    expect(authorizeCalls).toBe(1)
    expect(bridge.prompts).toHaveLength(1)
    // Fresh id denied → no wire send, no cache poisoning.
    await expect(client.prompt(promptReq({ requestId: 'req-2' }))).rejects.toThrow('denied-by-test')
    expect(bridge.prompts).toHaveLength(1)
    authorizeImpl = undefined
    await expect(client.prompt(promptReq({ requestId: 'req-2' }))).resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.prompts).toHaveLength(2)
    client.close()
  })

  it('images pass through on the wire and participate in the fingerprint', async () => {
    await writeDiscovery()
    const client = makeClient()
    const images = [{ path: '/store/a.png', sha256: 'abc', mime: 'image/png', size: 123 }]
    await client.prompt(promptReq({ images }))
    expect(bridge.prompts[0].images).toEqual(images)
    await expect(
      client.prompt(promptReq({ images: [{ ...images[0], sha256: 'different' }] })),
    ).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('steered disposition and pendingWork pass through untouched', async () => {
    await writeDiscovery()
    bridge.promptAdmissionState = 'steered'
    bridge.promptPendingWork = { queue: 1, running: true }
    const client = makeClient()
    const outcome = await client.prompt(promptReq({ mode: 'steer' }))
    expect(outcome).toEqual({ kind: 'admitted', requestId: 'req-1', admissionState: 'steered', pendingWork: { queue: 1, running: true } })
    client.close()
  })

  it('definitive bridge error is cached 60s, then may be resent', async () => {
    await writeDiscovery()
    bridge.promptError = 'busy'
    const client = makeClient()
    await expect(client.prompt(promptReq({ mode: 'prompt' }))).rejects.toMatchObject({ code: 'busy' })
    await expect(client.prompt(promptReq({ mode: 'prompt' }))).rejects.toMatchObject({ code: 'busy' })
    expect(bridge.prompts).toHaveLength(1)
    bridge.promptError = null
    clockNow += 61_000
    await expect(client.prompt(promptReq({ mode: 'prompt' }))).resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.prompts).toHaveLength(2)
    client.close()
  })
})

describe('unknown is terminal', () => {
  it('ack timeout surfaces unknown_state and the prompt is never resent', async () => {
    await writeDiscovery()
    bridge.promptDelayMs = 1500
    const client = makeClient({ ackDeadlineMs: 300 })
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
    bridge.promptDelayMs = 0
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'unknown_state' })
    await settle(50)
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('socket drop after send is unknown_state, never auto-resent', async () => {
    await writeDiscovery()
    bridge.dropSocketOnPrompt = true
    const client = makeClient()
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'unknown_state' })
    bridge.dropSocketOnPrompt = false
    await writeDiscovery()
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('malformed success ack (no admissionState) is unknown, not admitted', async () => {
    await writeDiscovery()
    bridge.malformedAck = true
    const client = makeClient()
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'unknown_state' })
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('never-sent (unverified probe) is NOT unknown: same id succeeds after identity is fixed', async () => {
    await writeDiscovery()
    identities.set(bridge.pid, '2026-01-07T02:30:00.123456Z')
    const client = makeClient()
    const err = await client.prompt(promptReq()).catch((e: unknown) => e)
    expect(codeOf(err)).toBe('owner_unavailable')
    expect(err).toMatchObject({ probeState: 'unverified' })
    expect(bridge.prompts).toHaveLength(0)
    identities.set(bridge.pid, bridge.pidStartIdentity)
    await expect(client.prompt(promptReq())).resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('unsupported probe blocks prompt with probeState=unsupported and sends nothing', async () => {
    await writeDiscovery({ protocolVersion: 1 })
    const client = makeClient()
    const err = await client.prompt(promptReq()).catch((e: unknown) => e)
    expect(codeOf(err)).toBe('owner_unavailable')
    expect(err).toMatchObject({ probeState: 'unsupported' })
    expect(bridge.prompts).toHaveLength(0)
    expect(bridge.connections).toBe(0)
    client.close()
  })
})

describe('typed owner UI bridge', () => {
  it('last-moment authorize guard blocks respond/activity wire sends', async () => {
    await writeDiscovery()
    const client = makeClient()
    const subscription = await client.subscribeUi(sessionFile, () => {})
    expect(subscription.supported).toBe(true)
    if (!subscription.supported) throw new Error('expected UI capability')
    const denied = () => { throw new Error('share_revoked-test') }
    await expect(client.respondUi({
      sessionFile, requestId: 'ask-1', submissionId: 'submission-1', binding: subscription.binding,
      result: { cancelled: false, answers: [] }, authorize: denied,
    })).resolves.toMatchObject({ accepted: false, status: 'unauthorized' })
    expect(bridge.uiRespondCalls).toHaveLength(0)
    await expect(client.activityUi(sessionFile, 'ask-1', subscription.binding, denied)).resolves.toBe(false)
    expect(bridge.uiActivityCalls).toHaveLength(0)
    subscription.unsubscribe()
    client.close()
  })

  it('subscribes, pages receipts, forwards typed response/activity on the same socket, and receives events', async () => {
    await writeDiscovery()
    const client = makeClient()
    const seen: unknown[] = []
    bridge.uiEventBeforeSubscribeAck = { type: 'extension_ui_request', requestId: 'ask-1' }
    const subscription = await client.subscribeUi(sessionFile, (event) => seen.push(event))
    expect(subscription.supported).toBe(true)
    if (!subscription.supported) throw new Error('expected UI capability')
    expect(subscription.snapshot).toMatchObject({ schemaVersion: 1, ownerEpoch: 7, eventSeq: 5, snapshotId: 'snap-1', receiptCount: 0 })
    const receipts = await client.uiReceipts(sessionFile, subscription.snapshot.snapshotId)
    expect(receipts).toEqual({ receipts: [] })

    await waitFor(() => seen.length === 1)
    expect(seen[0]).toMatchObject({ ownerEpoch: 7, seq: 6, event: { type: 'extension_ui_request', requestId: 'ask-1' } })

    const response = await client.respondUi({
      sessionFile,
      requestId: 'ask-1',
      submissionId: 'submission-1',
      binding: subscription.binding,
      result: { cancelled: false, answers: [] },
    })
    expect(response).toMatchObject({ accepted: true, status: 'accepted', submissionId: 'submission-1', fingerprint: 'a'.repeat(64), binding: subscription.binding })
    expect(bridge.uiRespondCalls[0]).toMatchObject({
      type: 'owner.ui.respond', requestId: 'ask-1', submissionId: 'submission-1', binding: subscription.binding,
      result: { cancelled: false, answers: [] },
    })
    await expect(client.activityUi(sessionFile, 'ask-1', subscription.binding)).resolves.toBe(true)
    expect(bridge.uiActivityCalls[0]).toMatchObject({ type: 'owner.ui.activity', requestId: 'ask-1', binding: subscription.binding })
    expect(bridge.connections).toBe(1)
    expect(bridge.ownerSubscribeCalls).toBe(1)
    expect(bridge.uiSubscribeCalls).toBe(1)
    expect(bridge.uiReceiptCalls).toBe(1)
    subscription.unsubscribe()
    client.close()
  })

  it('retires and resubscribes after the real outer owner_epoch_changed frame', async () => {
    await writeDiscovery()
    const client = makeClient()
    const states: boolean[] = []
    const unsubscribe = client.onConnectionState(pathHash, (connected) => states.push(connected))
    const first = await client.subscribeUi(sessionFile, () => {})
    expect(first.supported).toBe(true)
    bridge.rotateOwnerEpoch()
    await waitFor(() => states.includes(false))
    const second = await client.subscribeUi(sessionFile, () => {})
    expect(second.supported).toBe(true)
    if (!second.supported) throw new Error('expected UI capability after epoch rotation')
    expect(second.snapshot.ownerEpoch).toBe(bridge.ownerEpoch)
    expect(second.connectionId).not.toBe(first.supported ? first.connectionId : '')
    expect(bridge.connections).toBe(2)
    unsubscribe()
    if (first.supported) first.unsubscribe()
    second.unsubscribe()
    client.close()
  })

  it('refuses an overlapping subscriber without resetting the first cursor', async () => {
    await writeDiscovery()
    const client = makeClient()
    const seen: unknown[] = []
    const first = await client.subscribeUi(sessionFile, (event) => seen.push(event))
    expect(first.supported).toBe(true)
    await expect(client.subscribeUi(sessionFile, () => {})).rejects.toMatchObject({ code: 'rate_limited' })
    expect(bridge.ownerSubscribeCalls).toBe(1)
    expect(bridge.uiSubscribeCalls).toBe(1)
    bridge.emitOwnerEvent(6, { type: 'extension_ui_request', requestId: 'after-overlap' })
    await waitFor(() => seen.length === 1)
    expect(seen[0]).toMatchObject({ seq: 6, event: { requestId: 'after-overlap' } })
    if (first.supported) first.unsubscribe()
    client.close()
  })

  it('keeps the new reservation when an old unsubscribe is called twice with a reused callback', async () => {
    await writeDiscovery()
    const client = makeClient()
    const seen: unknown[] = []
    const callback = (event: unknown) => seen.push(event)
    const first = await client.subscribeUi(sessionFile, callback)
    if (!first.supported) throw new Error('expected first subscription')
    first.unsubscribe()
    const second = await client.subscribeUi(sessionFile, callback)
    if (!second.supported) throw new Error('expected second subscription')
    first.unsubscribe()
    await expect(client.subscribeUi(sessionFile, () => {})).rejects.toMatchObject({ code: 'rate_limited' })
    expect(bridge.ownerSubscribeCalls).toBe(2)
    bridge.emitOwnerEvent(6, { type: 'extension_ui_request', requestId: 'still-subscribed' })
    await waitFor(() => seen.length === 1)
    expect(seen[0]).toMatchObject({ event: { requestId: 'still-subscribed' } })
    second.unsubscribe()
    client.close()
  })

  it('blocks a second consumer while the first handshake is in flight', async () => {
    await writeDiscovery()
    bridge.ownerSubscribeDelayMs = 100
    const client = makeClient({ ackDeadlineMs: 1000 })
    const firstPromise = client.subscribeUi(sessionFile, () => {})
    await waitFor(() => bridge.ownerSubscribeCalls === 1)
    await expect(client.subscribeUi(sessionFile, () => {})).rejects.toMatchObject({ code: 'rate_limited' })
    const first = await firstPromise
    expect(first.supported).toBe(true)
    expect(bridge.ownerSubscribeCalls).toBe(1)
    expect(bridge.uiSubscribeCalls).toBe(1)
    if (first.supported) first.unsubscribe()
    client.close()
  })

  it('releases the reservation after an owner handshake timeout and permits a fresh retry', async () => {
    await writeDiscovery()
    bridge.ownerSubscribeDelayMs = 180
    const client = makeClient({ ackDeadlineMs: 80 })
    await expect(client.subscribeUi(sessionFile, () => {})).rejects.toMatchObject({ code: 'unknown_state' })
    bridge.ownerSubscribeDelayMs = 0
    const retry = await client.subscribeUi(sessionFile, () => {})
    expect(retry.supported).toBe(true)
    expect(bridge.ownerSubscribeCalls).toBe(2)
    if (retry.supported) retry.unsubscribe()
    client.close()
  })

  it('treats an old bridge without owner.subscribe as local-only', async () => {
    await writeDiscovery()
    bridge.ownerSubscribeUnsupported = true
    const client = makeClient()
    await expect(client.subscribeUi(sessionFile, () => {})).resolves.toEqual({ supported: false })
    expect(bridge.ownerSubscribeCalls).toBe(1)
    expect(bridge.uiSubscribeCalls).toBe(0)
    client.close()
  })

  it('rejects a changed owner binding before attempting UI subscription', async () => {
    await writeDiscovery()
    bridge.ownerSubscribeWrongLease = true
    const client = makeClient()
    await expect(client.subscribeUi(sessionFile, () => {})).rejects.toMatchObject({ code: 'generation_stale' })
    expect(bridge.ownerSubscribeCalls).toBe(1)
    expect(bridge.uiSubscribeCalls).toBe(0)
    client.close()
  })

  it('treats an old bridge without owner.ui.subscribe as local-only', async () => {
    await writeDiscovery()
    bridge.uiSubscribeUnsupported = true
    const client = makeClient()
    await expect(client.subscribeUi(sessionFile, () => {})).resolves.toEqual({ supported: false })
    expect(bridge.connections).toBe(1)
    expect(bridge.uiSubscribeCalls).toBe(1)
    client.close()
  })
})

describe('owner.abort', () => {
  it('happy path returns accepted:true with full binding on the wire', async () => {
    await writeDiscovery()
    const client = makeClient()
    await expect(client.abort({ sessionFile })).resolves.toEqual({ accepted: true })
    expect(bridge.aborts).toHaveLength(1)
    expect(bridge.aborts[0].type).toBe('owner.abort')
    expect(bridge.aborts[0].binding).toEqual({
      sessionId: 'sess-1', pathHash, leaseId: 'lease-1', ownerEpoch: 7, generation: 1,
    })
    client.close()
  })

  it('last-moment authorization rejection after probe sends no abort', async () => {
    await writeDiscovery()
    const client = makeClient()
    let calls = 0
    abortAuthorizeImpl = () => {
      calls += 1
      if (calls > 1) throw new Error('share_revoked-test')
    }
    await expect(client.abort({ sessionFile })).rejects.toThrow('share_revoked-test')
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(bridge.aborts).toHaveLength(0)
    client.close()
  })

  it('ack timeout is unknown_state, never a guessed accepted', async () => {
    await writeDiscovery()
    bridge.abortDelayMs = 1500
    const client = makeClient({ ackDeadlineMs: 300 })
    await expect(client.abort({ sessionFile })).rejects.toMatchObject({ code: 'unknown_state' })
    client.close()
  })

  it('unverified probe blocks abort and sends nothing', async () => {
    await writeDiscovery()
    identities.set(bridge.pid, null)
    const client = makeClient()
    const err = await client.abort({ sessionFile }).catch((e: unknown) => e)
    expect(codeOf(err)).toBe('owner_unavailable')
    expect(err).toMatchObject({ probeState: 'unverified' })
    expect(bridge.aborts).toHaveLength(0)
    client.close()
  })

  it('generation_stale invalidates the connection; next call resyncs with a fresh auth', async () => {
    await writeDiscovery()
    bridge.abortError = 'generation_stale'
    const client = makeClient()
    await expect(client.abort({ sessionFile })).rejects.toMatchObject({ code: 'generation_stale' })
    const authsBefore = bridge.authAttempts.length
    bridge.abortError = null
    const probe = await client.probe(sessionFile)
    expect(probe.state).toBe('verified-owner')
    expect(bridge.authAttempts.length).toBe(authsBefore + 1)
    client.close()
  })
})

describe('reconnect / resync', () => {
  it('rotate during in-flight: old prompt unknown + never replayed; new prompt uses rotated binding', async () => {
    await writeDiscovery()
    bridge.promptDelayMs = 1500
    const client = makeClient({ ackDeadlineMs: 5000 })
    const inFlight = client.prompt(promptReq({ requestId: 'rot-1', text: 'before rotate' }))
    const inFlightExpectation = expect(inFlight).rejects.toMatchObject({ code: 'unknown_state' })
    await waitFor(() => bridge.prompts.length === 1)
    bridge.rotate()
    await writeDiscovery()
    await inFlightExpectation
    bridge.promptDelayMs = 0
    // Same id: terminal unknown, the committed-once text is NOT replayed.
    await expect(client.prompt(promptReq({ requestId: 'rot-1', text: 'before rotate' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
    // New id: reconnected with rotated token, resynced binding (generation/epoch/lease).
    const outcome = await client.prompt(promptReq({ requestId: 'rot-2', text: 'after rotate' }))
    expect(outcome).toMatchObject({ kind: 'admitted' })
    expect(bridge.authAttempts).toContain('token-B')
    const sent = bridge.prompts[1]
    expect(sent.text).toBe('after rotate')
    expect(sent.binding).toEqual({
      sessionId: 'sess-1', pathHash, leaseId: 'lease-2', ownerEpoch: 8, generation: 2,
    })
    expect(bridge.prompts.map((p) => p.text)).toEqual(['before rotate', 'after rotate'])
    client.close()
  })

  it('prompt generation_stale is definitive for that request and forces resync next call', async () => {
    await writeDiscovery()
    const client = makeClient()
    bridge.promptErrorOnce = 'generation_stale'
    await expect(client.prompt(promptReq({ requestId: 'gs-1' }))).rejects.toMatchObject({ code: 'generation_stale' })
    const authsBefore = bridge.authAttempts.length
    await expect(client.prompt(promptReq({ requestId: 'gs-2' }))).resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.authAttempts.length).toBe(authsBefore + 1)
    client.close()
  })

  it('cache full of pinned in-flight entries refuses new work with rate_limited', async () => {
    await writeDiscovery()
    bridge.neverAckPrompt = true
    const client = makeClient({ maxEntries: 2, ackDeadlineMs: 5000 })
    const p1 = client.prompt(promptReq({ requestId: 'pin-1' }))
    await waitFor(() => bridge.prompts.length === 1)
    // Serialized behind pin-1 on the wire slot, but already pinned in dedupe.
    const p2 = client.prompt(promptReq({ requestId: 'pin-2' }))
    const p1Expect = expect(p1).rejects.toMatchObject({ code: 'unknown_state' })
    const p2Expect = expect(p2).rejects.toMatchObject({ code: 'owner_unavailable' })
    await settle(80)
    await expect(client.prompt(promptReq({ requestId: 'pin-3' }))).rejects.toMatchObject({ code: 'rate_limited' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
    await p1Expect
    await p2Expect
  })
})

describe('review regressions', () => {
  it('unknown entries are never evicted under cache pressure (no replay path)', async () => {
    await writeDiscovery()
    const client = makeClient({ maxEntries: 2, ackDeadlineMs: 300 })
    bridge.promptDelayMs = 1500
    await expect(client.prompt(promptReq({ requestId: 'u-1', text: 'u-text' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    bridge.promptDelayMs = 0
    await client.prompt(promptReq({ requestId: 'a-1', text: 'a-text' }))
    // Cache full of unexpired entries [unknown u-1, admitted a-1]: new work
    // fails closed rate_limited — nothing is evicted early, so no resend
    // path reopens for any id.
    await expect(client.prompt(promptReq({ requestId: 'a-2', text: 'b-text' })))
      .rejects.toMatchObject({ code: 'rate_limited' })
    await expect(client.prompt(promptReq({ requestId: 'u-1', text: 'u-text' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts.filter((p) => p.text === 'u-text')).toHaveLength(1)
    expect(bridge.prompts.filter((p) => p.text === 'b-text')).toHaveLength(0)
    client.close()
  })

  it('admitted entries are NOT evicted before retention; expiry frees space', async () => {
    await writeDiscovery()
    const client = makeClient({ maxEntries: 2, admittedRetentionMs: 50 })
    await client.prompt(promptReq({ requestId: 'e-1' }))
    await client.prompt(promptReq({ requestId: 'e-2' }))
    // Full of unexpired admitted entries: fail closed, no early eviction.
    await expect(client.prompt(promptReq({ requestId: 'e-3' })))
      .rejects.toMatchObject({ code: 'rate_limited' })
    expect(bridge.prompts).toHaveLength(2)
    // Duplicate of a retained admitted id still answers from cache.
    await expect(client.prompt(promptReq({ requestId: 'e-1' })))
      .resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.prompts).toHaveLength(2)
    clockNow += 100 // past admitted retention (50ms): prune frees the slots
    await expect(client.prompt(promptReq({ requestId: 'e-3' })))
      .resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.prompts).toHaveLength(3)
    client.close()
  })

  it('two caller namespaces sharing a requestId serialize on the wire without cross-talk', async () => {
    await writeDiscovery()
    bridge.promptDelayMs = 150
    const client = makeClient({ ackDeadlineMs: 2000 })
    const pA = client.prompt(promptReq({ requestId: 'shared', callerNamespace: 'rpc' }))
    const pB = client.prompt(promptReq({ requestId: 'shared', callerNamespace: 'ipc' }))
    await expect(pA).resolves.toMatchObject({ kind: 'admitted' })
    await expect(pB).resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.prompts).toHaveLength(2)
    expect(bridge.authAttempts).toHaveLength(1)
    client.close()
  })

  it('abort runs on its own lane: not blocked behind a prompt awaiting ack', async () => {
    await writeDiscovery()
    bridge.promptDelayMs = 400
    const client = makeClient({ ackDeadlineMs: 2000 })
    const order: string[] = []
    const p = client.prompt(promptReq({ requestId: 'x' })).then(() => { order.push('prompt') })
    const a = client.abort({ sessionFile, requestId: 'x' }).then(() => { order.push('abort') })
    await Promise.all([p, a])
    // Abort reached the bridge and settled BEFORE the slow prompt ack.
    expect(order).toEqual(['abort', 'prompt'])
    expect(bridge.prompts).toHaveLength(1)
    expect(bridge.aborts).toHaveLength(1)
    // Distinct, collision-free wire ids per lane/namespace.
    expect(bridge.prompts[0].id).toBe('4:host:x')
    expect(bridge.aborts[0].id).toBe('abort:x')
    client.close()
  })

  it('bridge admissionState pending/bogus is unverifiable → unknown_state, never admitted', async () => {
    await writeDiscovery()
    const client = makeClient()
    bridge.promptAdmissionState = 'pending'
    await expect(client.prompt(promptReq({ requestId: 'pend-1' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    bridge.promptAdmissionState = 'bogus-state'
    await expect(client.prompt(promptReq({ requestId: 'bogus-1' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    await expect(client.prompt(promptReq({ requestId: 'pend-1' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(2)
    client.close()
  })

  it('aborted_before_start is its own terminal outcome, cached like admitted', async () => {
    await writeDiscovery()
    bridge.promptAdmissionState = 'aborted_before_start'
    const client = makeClient()
    await expect(client.prompt(promptReq({ requestId: 'abs-1' })))
      .resolves.toEqual({ kind: 'aborted-before-start', requestId: 'abs-1' })
    await expect(client.prompt(promptReq({ requestId: 'abs-1' })))
      .resolves.toEqual({ kind: 'aborted-before-start', requestId: 'abs-1', duplicate: true })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('malformed success flag and code-less error are unknown_state, not definitive', async () => {
    await writeDiscovery()
    const client = makeClient()
    bridge.malformedSuccess = true
    await expect(client.prompt(promptReq({ requestId: 'mf-1' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    bridge.malformedSuccess = false
    bridge.promptError = 'busy'
    bridge.errorWithoutCode = true
    await expect(client.prompt(promptReq({ requestId: 'mf-2' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    await expect(client.prompt(promptReq({ requestId: 'mf-2' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(2)
    client.close()
  })

  it('response with wrong method does not settle the pending request (deadline → unknown)', async () => {
    await writeDiscovery()
    bridge.wrongMethod = true
    const client = makeClient({ ackDeadlineMs: 300 })
    await expect(client.prompt(promptReq({ requestId: 'wm-1' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('status authority fields must corroborate ownership (isOwner/pathHash)', async () => {
    await writeDiscovery()
    const client = makeClient()
    bridge.statusIsOwner = false
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    bridge.statusIsOwner = true
    bridge.statusPathHashOverride = 'wrong-hash'
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    bridge.statusPathHashOverride = undefined
    expect((await client.probe(sessionFile)).state).toBe('verified-owner')
    client.close()
  })

  it('discovery path being a directory is unverified, not absent', async () => {
    const client = makeClient()
    await mkdir(join(bridgeDir, `${pathHash}.json`))
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    client.close()
  })

  it('not_owner is definitive for that request and forces resync on the next call', async () => {
    await writeDiscovery()
    const client = makeClient()
    bridge.promptErrorOnce = 'not_owner'
    await expect(client.prompt(promptReq({ requestId: 'no-1' })))
      .rejects.toMatchObject({ code: 'not_owner' })
    const authsBefore = bridge.authAttempts.length
    await expect(client.prompt(promptReq({ requestId: 'no-2' })))
      .resolves.toMatchObject({ kind: 'admitted' })
    expect(bridge.authAttempts.length).toBe(authsBefore + 1)
    client.close()
  })

  it('close() during probe aborts it: no socket created afterwards, prompt refuses', async () => {
    await writeDiscovery()
    let releaseIdentity: ((v: string | null) => void) | undefined
    const blockingProvider: ProcessIdentityProvider = {
      getStartIdentity: () => new Promise<string | null>((resolve) => { releaseIdentity = resolve }),
    }
    const client = makeClient({ identityProvider: blockingProvider, probeDeadlineMs: 5000 })
    const probingPromise = client.probe(sessionFile)
    await settle(80)
    client.close()
    releaseIdentity?.(bridge.pidStartIdentity)
    const result = await probingPromise
    expect(result.state).toBe('unverified')
    expect(bridge.connections).toBe(0)
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'owner_unavailable' })
    expect(bridge.prompts).toHaveLength(0)
  })
})

describe('post-handoff review fixes', () => {
  it('ENOTDIR discovery path is unverified, not absent', async () => {
    const fileAsDir = join(tmpDir, 'not-a-dir')
    await writeFile(fileAsDir, 'x', 'utf8')
    const client = makeClient({ bridgeDir: fileAsDir })
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    client.close()
  })

  it('protocol newer than supported or malformed is unverified, not unsupported', async () => {
    await writeDiscovery({ protocolVersion: 3 })
    const client = makeClient()
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    await writeDiscovery({ protocolVersion: 'two' })
    expect((await client.probe(sessionFile)).state).toBe('unverified')
    client.close()
  })

  it('bridge error code unknown_state pins the entry as unknown (never resendable)', async () => {
    await writeDiscovery()
    const client = makeClient({ failedRetentionMs: 40 })
    bridge.promptError = 'unknown_state'
    await expect(client.prompt(promptReq({ requestId: 'uc-1' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
    clockNow += 1000 // past failed retention: a definitive-failed entry would be pruned and resent
    await expect(client.prompt(promptReq({ requestId: 'uc-1' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
    client.close()
  })

  it('late ack from namespace A cannot settle namespace B sharing a requestId', async () => {
    await writeDiscovery()
    bridge.promptDelayByText = { 'A-text': 2000, 'B-text': 1200 }
    const client = makeClient({ ackDeadlineMs: 1500 })
    await expect(client.prompt(promptReq({ requestId: 'shared', callerNamespace: 'rpc', text: 'A-text' })))
      .rejects.toMatchObject({ code: 'unknown_state' })
    // A timed out at ~1500ms; its late ack lands at ~2000ms while B (sent
    // right after, own ack at ~2700ms) is still pending on the same socket.
    const outcomeB = await client.prompt(promptReq({ requestId: 'shared', callerNamespace: 'ipc', text: 'B-text' }))
    expect(outcomeB).toMatchObject({ kind: 'admitted', requestId: 'shared' })
    expect(bridge.prompts.map((p) => p.id)).toEqual(['3:rpc:shared', '3:ipc:shared'])
    expect(bridge.prompts.map((p) => p.text)).toEqual(['A-text', 'B-text'])
    client.close()
  }, 15000)

  it('one absolute probe budget spans slow canonicalization + probe (no restart)', async () => {
    await writeDiscovery()
    bridge.authDelayMs = 800
    const client = makeClient({
      probeDeadlineMs: 1000,
      canonicalizePathHash: async (p) => { await settle(700); return canonicalTranscriptPathHash(p) },
    })
    const started = Date.now()
    await expect(client.prompt(promptReq())).rejects.toMatchObject({ code: 'owner_unavailable' })
    expect(Date.now() - started).toBeLessThan(1400)
    expect(bridge.prompts).toHaveLength(0)
    client.close()
  })
})
