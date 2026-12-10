/**
 * Loopback fake TUI owner bridge (SPEC-2026-12-07 A1 wire) for router/gateway
 * integration tests: real TCP sockets + real discovery files, scripting knobs
 * for admission states, errors and socket drops. The richer T3 client suite
 * keeps its own copy (`tui-bridge-client.test.ts`); this one is the T4 subset.
 */

import { createHash } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

export interface FakeBridgeFrame {
  [key: string]: unknown
}

export class FakeBridge {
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
  /** Advertised rev6 attachment store (written into the discovery file when set). */
  attachmentStoreDir: string | undefined
  /** protocolVersion override for unsupported-bridge scenarios (0 = omit field). */
  omitProtocolVersion = false

  promptAdmissionState = 'scheduled'
  promptError: string | null = null
  dropSocketOnPrompt = false
  neverAckPrompt = false
  promptDelayMs = 0
  abortError: string | null = null
  dropSocketOnAbort = false
  statusIsOwner = true

  prompts: FakeBridgeFrame[] = []
  aborts: FakeBridgeFrame[] = []
  statusCalls = 0
  connections = 0
  private readonly sockets = new Set<Socket>()
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()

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

  /** Publish (or rewrite) the discovery advertisement + token for `pathHash`. */
  async writeDiscovery(bridgeDir: string, pathHash: string, overrides: Record<string, unknown> = {}): Promise<void> {
    const fingerprint = createHash('sha256').update(this.token, 'utf8').digest('hex').slice(0, 32)
    const adv: Record<string, unknown> = {
      pid: this.pid,
      port: this.port,
      tokenFingerprint: fingerprint,
      sessionId: this.sessionId,
      writerState: 'idle',
      generation: this.generation,
      pidStartIdentity: this.pidStartIdentity,
      ...(this.omitProtocolVersion ? {} : { protocolVersion: this.protocolVersion }),
      ...(this.attachmentStoreDir ? { attachmentStoreDir: this.attachmentStoreDir } : {}),
      ...overrides,
    }
    await writeFile(join(bridgeDir, `${pathHash}.json`), JSON.stringify(adv), 'utf8')
    await writeFile(join(bridgeDir, `${pathHash}.token`), `${this.token}\n`, 'utf8')
  }

  async removeDiscovery(bridgeDir: string, pathHash: string): Promise<void> {
    await rm(join(bridgeDir, `${pathHash}.json`), { force: true })
    await rm(join(bridgeDir, `${pathHash}.token`), { force: true })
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
          let parsed: FakeBridgeFrame
          try {
            parsed = JSON.parse(line) as FakeBridgeFrame
          } catch {
            parsed = {}
          }
          if (!authed && parsed.type === 'auth') {
            const ok = String(parsed.token ?? '') === this.token
            authed = ok
            this.write(socket, ok
              ? { type: 'auth_result', success: true, sessionId: this.sessionId, ownerEpoch: this.ownerEpoch }
              : { type: 'auth_result', success: false, error: { code: 'auth_failed', message: 'no' } })
            if (!ok) socket.destroy()
          } else if (parsed.type === 'owner.status') {
            this.statusCalls += 1
            this.write(socket, {
              type: 'response',
              id: parsed.id,
              method: 'owner.status',
              success: true,
              data: {
                protocolVersion: this.protocolVersion,
                strict: true,
                ownerKind: 'tui',
                leaseId: this.leaseId,
                ownerEpoch: this.ownerEpoch,
                writerState: 'idle',
                pid: this.pid,
                sessionId: this.sessionId,
                pathHash: this.statusPathHash,
                isOwner: this.statusIsOwner,
                idleForHandoff: false,
                pendingWork: {},
                uiPendingCount: 0,
              },
            })
          } else if (parsed.type === 'owner.prompt') {
            this.prompts.push(parsed)
            if (this.dropSocketOnPrompt) {
              socket.destroy()
            } else if (!this.neverAckPrompt) {
              this.later(this.promptDelayMs, () => {
                if (this.promptError) {
                  this.write(socket, {
                    type: 'response', id: parsed.id, method: 'owner.prompt', success: false,
                    error: { code: this.promptError, message: this.promptError },
                  })
                } else {
                  this.write(socket, {
                    type: 'response', id: parsed.id, method: 'owner.prompt', success: true,
                    data: { admissionState: this.promptAdmissionState, pendingWork: { agent_run: true } },
                  })
                }
              })
            }
          } else if (parsed.type === 'owner.abort') {
            this.aborts.push(parsed)
            if (this.dropSocketOnAbort) {
              socket.destroy()
            } else {
              this.later(0, () => {
                if (this.abortError) {
                  this.write(socket, {
                    type: 'response', id: parsed.id, method: 'owner.abort', success: false,
                    error: { code: this.abortError, message: this.abortError },
                  })
                } else {
                  this.write(socket, {
                    type: 'response', id: parsed.id, method: 'owner.abort', success: true, data: { accepted: true },
                  })
                }
              })
            }
          }
          newline = buffer.indexOf('\n')
        }
        newline = buffer.indexOf('\n')
      }
    })
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => {})
  }

  /** pathHash the fake reports from owner.status (tests set it per session file). */
  statusPathHash = ''
}
