import { randomBytes } from 'node:crypto'
import type { RawData, WebSocket } from 'ws'
import {
  makeErr,
  makeEvt,
  makeOk,
  makePong,
  parseFrame,
  type HandshakeErrorCode,
  type RemoteEvent,
  type Role,
  type TurnPatch,
} from '@shared/remote'
import { HandshakeError, SecureChannel, hostFinishHs2, hostOpenHs1 } from '@shared/remote/crypto'
import { base64UrlEncode } from '@shared/remote'
import type { AuthStore } from './auth-store'
import { isValidShareId, type ShareStore } from './share-store'
import { RpcFail } from './errors'
import type { RemoteHostPort } from './host-port'
import type { RemoteRpc, RpcCaller } from './rpc'
import type { SessionHub } from './session-hub'

export const HANDSHAKE_TIMEOUT_MS = 10_000
export const IDLE_TIMEOUT_MS = 75_000
export const PATCH_FLUSH_MS = 60
const MAX_BUFFERED = 8 * 1024 * 1024

export type ConnectionDeps = {
  auth: AuthStore
  shares: ShareStore
  isPublicIngress: boolean
  sessionExists: (sessionKey: string) => Promise<boolean>
  isShareActive?: (shareId: string) => boolean
  isShareRateLimited: (shareId: string) => boolean
  onShareHandshakeFailure: (shareId: string) => void
  onShareHandshakeSuccess: (shareId: string) => void
  registerShareConnection: (conn: RemoteConnection, shareId: string) => boolean
  hub: SessionHub
  rpc: RemoteRpc
  port: RemoteHostPort
  hostName: () => string
  onHandshakeFailure: () => void
  onClosed: (conn: RemoteConnection) => void
}

/**
 * One phone connection: plaintext `hs1`/`hs2` JSON text frames, then only encrypted binary
 * frames. Any decryption failure, protocol violation or slow consumer closes the socket;
 * the client reconnects and resumes from its cursor.
 */
export class RemoteConnection implements RpcCaller {
  readonly id = `c_${base64UrlEncode(randomBytes(6))}`
  deviceId = ''
  /** Set only for guest-share handshakes; never persisted as a DeviceRecord. */
  shareId = ''
  private shareMode: Role | null = null
  /** Per-connection typed questionnaire compatibility, set by host.hello. */
  uiKinds: readonly string[] = []
  /** Debug fields (spec T5 UAT): set at construction/upgrade so the host log can attribute cycles. */
  remoteIp = ''
  handshakePath = ''
  private channel: SecureChannel | null = null
  private handshaking = false
  private closed = false
  private handshakeTimer: ReturnType<typeof setTimeout> | null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly patchBuffer = new Map<string, TurnPatch[]>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly ws: WebSocket,
    private readonly deps: ConnectionDeps,
  ) {
    this.handshakeTimer = setTimeout(() => this.close(4000, 'handshake timeout'), HANDSHAKE_TIMEOUT_MS)
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary))
    ws.on('close', (code, reason) => {
      if (!this.closed) this.deps.port.log('info', `[remote] socket close code=${code} reason=${String(reason).slice(0, 80) || '(none)'} from=${this.remoteIp}`)
      this.cleanup()
    })
    ws.on('error', (err) => {
      this.deps.port.log('warn', `[remote] socket error: ${err instanceof Error ? err.message : String(err)}`)
      this.close(1011, 'socket error')
    })
  }

  get ready(): boolean {
    return !!this.channel && !this.closed
  }

  role(): Role {
    if (this.shareId) return this.shareMode ?? 'viewer'
    return this.deps.auth.device(this.deviceId)?.role ?? 'viewer'
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.close(4001, 'idle'), IDLE_TIMEOUT_MS)
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.closed) return
    const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
    if (!this.channel) {
      if (isBinary) return this.failHandshake('bad')
      // One handshake at a time per socket: a second hs1 while verify() is in flight is a
      // protocol violation — answering it could register this connection under two shares.
      if (this.handshaking) return this.failHandshake('bad')
      this.handshaking = true
      void this.handshake(bytes.toString('utf8')).finally(() => { this.handshaking = false })
      return
    }
    if (!isBinary) return this.close(4002, 'plaintext after handshake')
    let raw: unknown
    try {
      raw = this.channel.decrypt(new Uint8Array(bytes))
    } catch {
      return this.close(4002, 'decrypt failed')
    }
    this.touch()
    const frame = parseFrame(raw)
    if (!frame) return this.close(4003, 'bad frame')
    if (frame.k === 'ping') return this.send(makePong(frame.id))
    if (frame.k !== 'req') return
    this.deps.port.log('info', `[remote] rpc ${frame.m}`)
    void this.deps.rpc.dispatch(this, frame.m, frame.p).then(
      (result) => this.send(makeOk(frame.id, result)),
      (error: unknown) => {
        if (error instanceof RpcFail) return this.send(makeErr(frame.id, error.code, error.message, error.retryable))
        this.deps.port.log('error', `[remote] ${frame.m} failed: ${error instanceof Error ? error.message : String(error)}`)
        this.send(makeErr(frame.id, 'internal', error instanceof Error ? error.message : 'internal error', true))
      },
    )
  }

  private async handshake(text: string): Promise<void> {
    const { auth, hub } = this.deps
    let msg: unknown
    try {
      msg = JSON.parse(text)
    } catch {
      return this.failHandshake('bad')
    }
    try {
      const opened = hostOpenHs1(auth.hostKey(), msg)
      const { pair, share: sharePayload } = opened.payload
      // hs1 share IDs are attacker-controlled; bound them before any per-share Map key access.
      if (sharePayload && !isValidShareId(sharePayload.id)) return this.failHandshake('share_invalid')
      if (pair !== undefined && sharePayload !== undefined) {
        this.deps.onShareHandshakeFailure(sharePayload.id)
        return this.failHandshake('share_invalid')
      }
      if (this.deps.isPublicIngress && !sharePayload) return this.failHandshake('unpaired')

      let deviceId: string
      let role: Role
      let guestShareId: string | undefined
      if (sharePayload) {
        if (this.deps.isShareRateLimited(sharePayload.id)) return this.failHandshake('share_rate_limited')
        const verified = await this.deps.shares.verify(
          sharePayload.id,
          sharePayload.token,
          sharePayload.pass,
          this.deps.sessionExists,
        )
        if (!verified.ok) {
          this.deps.onShareHandshakeFailure(sharePayload.id)
          return this.failHandshake(verified.code)
        }
        if (this.closed) return
        if (!this.deps.registerShareConnection(this, verified.share.id)) {
          const current = this.deps.shares.get(verified.share.id)
          if (!current) return this.failHandshake('share_invalid')
          if (current.revokedAt !== undefined) return this.failHandshake('share_revoked')
          if (!this.deps.shares.isActive(verified.share.id)) return this.failHandshake('share_expired')
          // Capacity rejection is not an authentication failure; don't poison the per-share fail bucket.
          return this.failHandshake('share_rate_limited')
        }
        if (!this.deps.shares.markUsed(verified.share.id)) {
          const current = this.deps.shares.get(verified.share.id)
          return this.failHandshake(current?.revokedAt !== undefined ? 'share_revoked' : 'share_expired')
        }
        deviceId = `guest_${verified.share.id}`
        role = verified.share.mode
        guestShareId = verified.share.id
      } else {
        let device = auth.findDevice(opened.clientStatic)
        if (pair) {
          const r = auth.consumePairToken(pair)
          if (r === 'ok') device = auth.registerDevice(opened.clientStatic, opened.payload.name, opened.payload.platform)
          else {
            this.deps.port.log('warn', `[remote] handshake pair token rejected (${r}, hasDevice=${Boolean(device)})`)
            if (!device || device.revokedAt) return this.failHandshake(r)
          }
        } else if (!device) {
          this.deps.port.log('warn', '[remote] handshake refused: no device record and no pair token')
          return this.failHandshake('unpaired')
        }
        if (device.revokedAt) return this.failHandshake('revoked')
        deviceId = device.id
        role = device.role
      }

      const { msg: hs2, keys } = hostFinishHs2(auth.hostKey(), opened, {
        deviceId,
        hostId: auth.config.hostId,
        hostName: this.deps.hostName(),
        epoch: hub.epoch,
        role,
      })
      if (this.closed) return
      this.ws.send(JSON.stringify(hs2))
      this.channel = SecureChannel.forHost(keys)
      this.deviceId = deviceId
      if (guestShareId) {
        this.shareId = guestShareId
        this.shareMode = role
      } else {
        auth.touchDevice(deviceId)
      }
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
      this.touch()
      this.deps.port.log('info', `[remote] ${guestShareId ? 'guest' : 'device'} ${deviceId} connected from ${this.remoteIp} via ${this.handshakePath}`)
      if (guestShareId) this.deps.onShareHandshakeSuccess(guestShareId)
    } catch (error) {
      this.failHandshake(error instanceof HandshakeError ? error.code : 'bad')
    }
  }

  private failHandshake(code: HandshakeErrorCode): void {
    this.deps.onHandshakeFailure()
    if (!this.closed) {
      try {
        this.ws.send(JSON.stringify({ t: 'hs_err', code }))
      } catch {
        /* closing anyway */
      }
    }
    this.close(4004, code)
  }

  private send(frame: object): void {
    if (!this.channel || this.closed) return
    if (this.ws.bufferedAmount > MAX_BUFFERED) return this.close(4005, 'slow consumer')
    this.ws.send(this.channel.encrypt(frame), { binary: true })
  }

  sendEvent(event: RemoteEvent, payload: unknown): void {
    if (event === 'turn.patch') return
    this.send(makeEvt(event, payload))
  }

  queuePatches(sessionKey: string, patches: TurnPatch[]): void {
    if (!this.ready || !patches.length) return
    const buf = this.patchBuffer.get(sessionKey) ?? []
    for (const p of patches) {
      const last = buf[buf.length - 1]
      // Coalesce streaming text: one append per (turn, ref) per flush window. The merged patch keeps
      // its first seq and covers through `seqTo`, so clients still see a gap-free sequence.
      if (p.op === 'text.append' && last?.op === 'text.append' && last.turnId === p.turnId && last.ref === p.ref && (last.seqTo ?? last.seq) + 1 === p.seq) {
        buf[buf.length - 1] = { ...last, seqTo: p.seq, delta: last.delta + p.delta }
      } else buf.push(p)
    }
    this.patchBuffer.set(sessionKey, buf)
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushPatches(), PATCH_FLUSH_MS)
  }

  private flushPatches(): void {
    this.flushTimer = null
    // Recheck at flush time, not only at queue time: the share may have expired
    // between queueing and this timer firing (the socket may live until the next sweep).
    if (this.shareId && this.deps.isShareActive && !this.deps.isShareActive(this.shareId)) {
      this.patchBuffer.clear()
      return
    }
    for (const [sessionKey, patches] of this.patchBuffer) {
      if (patches.length) this.send(makeEvt('turn.patch', { sessionKey, patches }))
    }
    this.patchBuffer.clear()
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    this.deps.port.log('info', `[remote] conn closed code=${code} reason=${reason.slice(0, 80) || '(none)'}`)
    try {
      this.ws.close(code, reason.slice(0, 120))
    } catch {
      /* already gone */
    }
    this.cleanup()
  }

  private cleanup(): void {
    this.closed = true
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer)
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.handshakeTimer = this.idleTimer = this.flushTimer = null
    this.patchBuffer.clear()
    this.deps.hub.detach(this)
    this.deps.onClosed(this)
  }
}
