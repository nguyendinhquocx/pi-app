import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import { base64UrlEncode, encodePairLink, encodeShareLink, encodeWebPairLink, isPrivateHost, SHARE_PASS_MIN_LENGTH, SHARE_CREATE_FEATURE, SHARE_PUBLIC_FEATURE, SHARE_TAILNET_FEATURE, type Role } from '@shared/remote'
import { AssetStore } from './assets'
import { AuthStore, sameSecret, type DeviceRecord } from './auth-store'
import { RemoteConnection } from './connection'
import { ShareStore, type CreateShareInput, type ShareSummary } from './share-store'
import { RpcFail } from './errors'
import type { HostSessionRow, RemoteHostPort, RemoteTapSink } from './host-port'
import { RemoteRpc } from './rpc'
import { SessionHub, type HubClient } from './session-hub'
import { setRemoteTapSink } from './tap'
import { createPortTurnRouter, isTuiPromptInjectEnabled, TUI_INJECT_FEATURE, type TurnRouter, type TurnRouterDeps } from './turn-router'
import { UiRouter } from './ui-router'
import { getSharedBridgeClient } from './turn-router'
import type { BridgeClient } from './tui-bridge-client'
import { resolveActiveAgentDir } from '../agent-dir'
import { TuiOwnerSubscriptionManager } from './tui-ui-subscriptions'

export const REMOTE_FEATURES = ['capabilities', 'cacheWarming', 'sessionCreate', 'assets', 'ownerProtocol', 'terminal', 'files', 'sessionOps']
const HANDSHAKE_FAILS_PER_MIN = 20
export const GLOBAL_HANDSHAKES_PER_MIN = 120
export const SHARE_FAIL_LIMIT = 3
export const SHARE_FAIL_WINDOW_MS = 10 * 60_000
export const MAX_GUESTS_PER_SHARE = 3
export const SHARE_SWEEP_INTERVAL_MS = 30_000
/**
 * Wall-clock budget for a Serve-route refresh inside an admin request (SPEC-2026-12-01). Pair-panel
 * clients time out at 3s (2s over SSH), so the answer must never wait on a slow probe; the probe
 * keeps running in the background (single-flight) and the next request picks up its result.
 * Exported for the admin-suite budget tests.
 */
export const SERVE_PROBE_BUDGET_MS = 1_500

/**
 * Await `thunk` under a time budget, fail-soft: resolves when the thunk settles OR the budget
 * expires, whichever first; synchronous throws and rejections resolve instead of failing the
 * caller. Used for the optional `refreshServeConfig` hook on admin routes.
 */
export async function refreshWithBudget(thunk: () => Promise<void> | void, budgetMs: number): Promise<void> {
  let probe: Promise<void>
  try {
    probe = Promise.resolve(thunk())
  } catch {
    return // synchronous throw — nothing to await
  }
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, budgetMs)
    probe.then(finish, finish)
  })
}

const isLoopback = (ip: string): boolean => /^(::ffff:)?127\./.test(ip) || ip === '::1'
const MAX_PAYLOAD = 16 * 1024 * 1024

/**
 * WebSocket upgrade Origin policy (spec T2): browsers always send `Origin`; a native client does
 * not. A browser Origin must match the allowlist exactly (the static PWA + local dev); anything
 * else gets a 403 BEFORE the Noise-IK handshake ever runs. No-Origin requests proceed to the
 * handshake, which stays the real gate (host key + device key or one-shot pair token).
 */
const ALLOWED_ORIGINS = ['https://li.quoc.app']
const ALLOWED_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i

export function originAllowed(origin: string | undefined, serveHostname?: string): boolean {
  if (origin === undefined) return true // native clients (Android ws, curl) send no Origin header
  if (ALLOWED_ORIGINS.includes(origin)) return true
  if (ALLOWED_ORIGIN_RE.test(origin)) return true
  // The owner-approved Tailscale Serve hostname is a first-class PWA origin (spec T5 UAT):
  // the browser connects through Serve TLS (`https://<serve-host>[:<listener-port>]`), so any
  // port on exactly that hostname is same-host — the Serve gate itself is owner-controlled.
  if (serveHostname) {
    const normalized = serveHostname.replace(/^https?:\/\//i, '').replace(/\/.*/, '').toLowerCase()
    const m = /^https:\/\/([^/:]+)(?::\d+)?$/i.exec(origin)
    if (m && m[1].toLowerCase() === normalized) return true
  }
  return false
}

/**
 * Host-header policy: the upgrade must be addressed to a host the gateway actually serves —
 * Tailscale MagicDNS names, Tailscale/CGNAT IPs, LAN/private IPs or loopback. Public hostnames
 * (DNS-rebinding attempts) are refused before the handshake.
 */
export function hostHeaderAllowed(host: string | undefined): boolean {
  if (!host) return false
  const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!hostname) return false
  return isPrivateHost(hostname)
}

function hostNameFromHeader(host: string | undefined): string | undefined {
  if (!host) return undefined
  if (host.startsWith('[')) return /^\[([^\]]+)\](?::\d+)?$/.exec(host)?.[1]?.toLowerCase()
  const match = /^([^:]+)(?::\d+)?$/.exec(host)
  return match?.[1]?.replace(/\.$/, '').toLowerCase()
}

export function hostHeaderMatchesPublicEndpoint(host: string | undefined, publicEndpoint: string | undefined): boolean {
  const hostname = hostNameFromHeader(host)
  return !!hostname && !!publicEndpoint && hostname === publicEndpoint.toLowerCase().replace(/\.$/, '')
}

/** Public Host is admitted only when the proxy peer is loopback; Host alone never grants trust. */
export function isPublicIngress(peerAddress: string, host: string | undefined, publicEndpoint: string | undefined): boolean {
  return !!publicEndpoint && isLoopback(peerAddress) && hostHeaderMatchesPublicEndpoint(host, publicEndpoint)
}

/** Trust CF-Connecting-IP only on the already-validated public loopback-proxy lane. */
export function rateLimitAddress(peerAddress: string, cfConnectingIp: string | undefined, publicIngress: boolean): string {
  const forwarded = publicIngress ? cfConnectingIp?.trim() : undefined
  return forwarded && isIP(forwarded) ? forwarded : peerAddress
}

/**
 * Admin-plane peer rule (spec Li TUI pair panel T1): the three loopback forms a loopback peer can
 * present. Exported pure for tests — a real socket cannot present `::ffff:192.168.1.22`, so the
 * mapped-non-loopback denial is asserted on this helper while the handler uses it for real.
 * Deliberately NOT the broader `isLoopback` above (which also matches other `::ffff:127.*` forms).
 */
export function isLoopbackAddress(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

/** Admin-plane Host rule: loopback addressing only — NOT `hostHeaderAllowed()`, which accepts
 *  LAN / `*.ts.net` hosts and rejects `localhost`, both wrong for the admin plane. */
export const ADMIN_HOST_RE = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i
const ADMIN_BODY_LIMIT = 16 * 1024
const ADMIN_ID_RE = /^[A-Za-z0-9_-]+$/

export type GatewayDevice = Omit<DeviceRecord, 'pub'> & { fingerprint: string; online: boolean }

export type GatewayStatus = {
  enabled: boolean
  listening: boolean
  port: number
  error?: string
  endpoints: string[]
  endpointInfo: EndpointInfo[]
  hostId: string
  hostName: string
  hostKeyEphemeral: boolean
  pairing: { link: string; exp: number } | null
  devices: GatewayDevice[]
  projects: string[]
  trustedProjects: string[]
  /** Labels for temporary-chat sandboxes (the folder name is a random id). */
  projectInfo: Record<string, { label?: string; temporary?: boolean }>
}

export type EndpointKind = 'lan' | 'tailscale' | 'overlay'
export type EndpointInfo = { url: string; kind: EndpointKind }

/** Container bridges, proxy TUNs (Clash/mihomo, sing-box) and VM host-only nets: never reachable from the phone. */
const VIRTUAL_IF = /^(docker|br-|veth|virbr|vmnet|vboxnet|vethernet|tap|meta|clash|mihomo|nekoray|singbox|sing-box|lxc|lxd|podman|cni|flannel|kube)/i
/** Generic tunnels: only overlay addresses on them count (Tailscale's macOS `utun`, OpenVPN `tun`). */
const TUNNEL_IF = /^(tun|utun)/i
/** Mesh VPN adapters the phone can join too: any private address on them is reachable. */
const OVERLAY_IF = /^(tailscale|zt|zerotier|wg|wireguard|feth)/i

const isCgnat = (ip: string) => {
  const [a, b] = ip.split('.').map(Number)
  return a === 100 && b >= 64 && b <= 127
}

/**
 * Addresses for the pairing QR, best first: home Wi-Fi / Ethernet, then mesh overlays (Tailscale,
 * ZeroTier, WireGuard) for use away from the LAN. Proxy TUNs and container bridges are skipped: a
 * phone would spend a connect timeout on each before reaching a real address.
 */
export function hostAddresses(interfaces = networkInterfaces()): { host: string; kind: EndpointKind }[] {
  const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3)
  const lan: string[] = []
  const overlay = new Map<string, EndpointKind>()
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL_IF.test(name)) continue
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || !isPrivateHost(a.address) || a.address.startsWith('169.254.')) continue
      // 198.18.0.0/15 is the benchmark range TUN proxies hand out (Clash fake-ip).
      if (/^198\.1[89]\./.test(a.address)) continue
      const tailscale = isCgnat(a.address) || /^tailscale/i.test(name)
      if (tailscale || OVERLAY_IF.test(name)) overlay.set(a.address, tailscale ? 'tailscale' : 'overlay')
      else if (!TUNNEL_IF.test(name)) lan.push(a.address)
    }
  }
  const lanSorted = [...new Set(lan)].sort((a, b) => rank(a) - rank(b))
  return [...lanSorted.map((host) => ({ host, kind: 'lan' as const })), ...[...overlay].filter(([h]) => !lan.includes(h)).map(([host, kind]) => ({ host, kind }))]
}

/** LAN and overlay addresses for the pairing QR, best first. */
export function lanAddresses(interfaces = networkInterfaces()): string[] {
  return hostAddresses(interfaces).map((a) => a.host)
}

export class RemoteGateway {
  readonly auth: AuthStore
  readonly shares: ShareStore
  readonly ui: UiRouter
  readonly hub: SessionHub
  readonly tuiUiSubscriptions: TuiOwnerSubscriptionManager
  private readonly assets: AssetStore
  private readonly rpc: RemoteRpc
  private readonly conns = new Set<RemoteConnection>()
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private listenError: string | undefined
  private readonly failures = new Map<string, { count: number; since: number }>()
  private readonly shareFailures = new Map<string, { count: number; since: number }>()
  private readonly shareConnections = new Map<string, Set<RemoteConnection>>()
  private globalHandshakeWindow = { count: 0, since: 0 }
  private shareCreateTimes: number[] = []
  private readonly deviceShareEpoch = new Map<string, number>()
  private shareSweepTimer: ReturnType<typeof setInterval> | null = null
  private readonly shareSweepIntervalMs: number

  constructor(
    private readonly port: RemoteHostPort,
    private readonly now: () => number = Date.now,
    opts: { turnRouter?: TurnRouter; resolveSessionFence?: TurnRouterDeps['resolveSessionFence']; agentDir?: () => string; bridgeClient?: BridgeClient; shareSweepIntervalMs?: number } = {},
  ) {
    this.auth = new AuthStore(port, now)
    this.shares = new ShareStore(port, now, (id) => this.creatorAllowed(id))
    this.shareSweepIntervalMs = opts.shareSweepIntervalMs ?? SHARE_SWEEP_INTERVAL_MS
    const bridge = opts.bridgeClient ?? getSharedBridgeClient()
    this.ui = new UiRouter(port, (event, payload, sessionKey) => {
      const source = payload && typeof payload === 'object' ? (payload as { source?: unknown }).source : undefined
      const subscribers = this.hub.subscribersOf(sessionKey)
      for (const c of subscribers) {
        if (!this.guestSessionEventAllowed(c, sessionKey)) continue
        if (source === 'tui-owner' && !c.uiKinds?.includes('ask_user_question.v1')) continue
        c.sendEvent(event, payload)
      }
      this.hub.onUiChanged(sessionKey)
    }, bridge)
    this.hub = new SessionHub(port, this.ui, () => this.allowedProjects(), now, {
      agentDir: opts.agentDir,
      eventAllowed: (client, sessionKey) => this.guestSessionEventAllowed(client, sessionKey),
    })
    this.tuiUiSubscriptions = new TuiOwnerSubscriptionManager({
      bridge,
      ui: this.ui,
      agentDir: opts.agentDir ?? resolveActiveAgentDir,
      sessionFiles: async () => (await Promise.all(
        this.allowedProjects().map((projectId) => this.port.listSessions(projectId).catch(() => [])),
      )).flat().map((row) => row.sessionFile),
      now,
    })
    this.hub.setOwnerSubscriptionHooks({
      onDiscoveryChange: (appeared, vanished) => this.tuiUiSubscriptions.onBridgeDiscoveryChange(appeared, vanished),
      onDiscoverySweep: (livePathHashes) => this.tuiUiSubscriptions.onBridgeDiscoverySweep(livePathHashes),
      ensureSubscribed: (sessionFile) => this.tuiUiSubscriptions.ensureSubscribed(sessionFile),
      reconcile: () => this.tuiUiSubscriptions.reconcile(),
    })
    this.assets = new AssetStore(port)
    this.rpc = new RemoteRpc({
      port,
      hub: this.hub,
      ui: this.ui,
      hostId: () => this.auth.config.hostId,
      assets: () => this.assets.infos(),
      // Compute feature flags at each hello so endpoint changes are reflected immediately.
      features: () => [...REMOTE_FEATURES, ...(isTuiPromptInjectEnabled() ? [TUI_INJECT_FEATURE] : []), SHARE_CREATE_FEATURE, ...this.shareEndpointFeatures()],
      endpoints: () => this.endpoints(),
      ownerProtocol: () => this.port.hostStatus().ownerProtocol ?? null,
      webPairLink: () => this.webPairLink(),
      getShare: (shareId) => this.shares.get(shareId),
      isShareActive: (shareId) => this.isShareActive(shareId),
      shares: {
        list: () => this.shares.list((id) => this.guestCount(id)),
        revoke: (id) => this.revokeShare(id),
        create: async (caller, input) => {
          const { link, share } = await this.createShare(input, caller.deviceId)
          return { link, share }
        },
      },
      now,
      turnRouter: opts.turnRouter ?? createPortTurnRouter(port, bridge, { resolveSessionFence: opts.resolveSessionFence }),
    })
  }

  /** Guests receive session events only while their share is active and only for its exact session. */
  private guestSessionEventAllowed(client: HubClient, sessionKey: string): boolean {
    if (!client.shareId) return true
    const share = this.shares.get(client.shareId)
    return !!share && share.revokedAt === undefined && share.exp > this.now() &&
      normalizeSessionFileKey(share.sessionKey) === normalizeSessionFileKey(sessionKey)
  }

  /** Whitelisted projects the desktop still trusts. */
  allowedProjects(): string[] {
    const trusted = this.port.trustedProjects()
    const keys = new Set(this.auth.config.projects.map((p) => normalizeSessionFileKey(p).replace(/\/+$/, '')))
    return trusted.filter((t) => keys.has(normalizeSessionFileKey(t).replace(/\/+$/, '')))
  }

  get sink(): RemoteTapSink {
    return {
      appEvent: (event) => this.hub.onAppEvent(event),
      uiRequest: (request) => this.ui.onDesktopRequest(request),
      uiResolved: (id, by) => this.ui.onResolved(id, by),
      settingsChanged: (key, sessionFile) => {
        const sessionKey = sessionFile ? normalizeSessionFileKey(sessionFile) : undefined
        for (const c of this.conns) {
          if (!c.ready || c.shareId) continue
          c.sendEvent('settings.changed', { key, ...(sessionKey ? { sessionKey } : {}) })
        }
      },
    }
  }

  get listening(): boolean {
    return !!this.server?.listening
  }

  /** Port actually bound (differs from the configured one only when tests pass `port: 0`). */
  get boundPort(): number {
    const addr = this.server?.address()
    return addr && typeof addr === 'object' ? addr.port : this.auth.config.port
  }

  async start(opts: { port?: number; host?: string } = {}): Promise<void> {
    if (this.server) return
    this.auth.hostKey()
    // Materialize the admin token file at gateway start (re-created if deleted) so the local pair
    // panel can read it without any admin request ever having been made. Hide filesystem details:
    // startup errors are logged by the service boundary, and fs messages may include userData paths.
    try {
      this.port.adminToken?.()
    } catch {
      throw new Error('admin_token_unavailable')
    }
    await this.assets.warm()
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false })
    const server = createServer((req, res) => {
      // Keep unexpected HTTP-handler rejections inside the request boundary. Do not echo/log the
      // exception: filesystem errors can contain the userData/admin-token path.
      void this.onHttp(req, res).catch(() => {
        if (res.destroyed || res.writableEnded) return
        if (res.headersSent) {
          res.destroy()
          return
        }
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('internal server error')
      })
    })
    server.on('upgrade', (req, socket, head) => this.onUpgrade(wss, req, socket, head))
    await new Promise<void>((resolve, reject) => {
      const onError = (e: NodeJS.ErrnoException) => {
        server.off('listening', onListening)
        reject(e)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(opts.port ?? this.auth.config.port, opts.host ?? '0.0.0.0')
    }).catch((e: NodeJS.ErrnoException) => {
      this.listenError = e.code === 'EADDRINUSE' ? 'port_in_use' : e.code || e.message
      throw e
    })
    this.listenError = undefined
    this.server = server
    this.wss = wss
    if (this.shareSweepTimer) clearInterval(this.shareSweepTimer)
    this.shareSweepTimer = setInterval(() => this.sweepExpiredShares(), this.shareSweepIntervalMs)
    this.shareSweepTimer.unref?.()
    setRemoteTapSink(this.sink)
    void this.tuiUiSubscriptions.start()
    this.port.log('info', `[remote] gateway listening on :${this.boundPort}`)
  }

  async stop(): Promise<void> {
    setRemoteTapSink(null)
    this.tuiUiSubscriptions.stop()
    if (this.shareSweepTimer) clearInterval(this.shareSweepTimer)
    this.shareSweepTimer = null
    for (const c of [...this.conns]) c.close(1001, 'gateway stopped')
    this.conns.clear()
    // suspend, NOT dispose: the hub (and its app-level rows-refresh + watcher target) must survive
    // disable/enable and port changes — only final teardown may dispose.
    this.hub.suspend()
    this.auth.clearPairing()
    const server = this.server
    const wss = this.wss
    this.server = null
    this.wss = null
    wss?.close()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /**
   * Loopback peers are exempt: a local tunnel client (frpc, `ssh -R`) relays every remote phone from
   * 127.0.0.1, so one shared bucket would let anyone scanning the public port lock the owner out. The
   * handshake itself stays the gate (host key + device key or a one-shot pair token).
   */
  private rateLimited(ip: string): boolean {
    if (isLoopback(ip)) return false
    const f = this.failures.get(ip)
    if (!f) return false
    if (this.now() - f.since > 60_000) {
      this.failures.delete(ip)
      return false
    }
    return f.count >= HANDSHAKE_FAILS_PER_MIN
  }

  private recordFailure(ip: string): void {
    const f = this.failures.get(ip)
    if (!f || this.now() - f.since > 60_000) this.failures.set(ip, { count: 1, since: this.now() })
    else f.count++
  }

  private recordShareFailure(shareId: string): void {
    const f = this.shareFailures.get(shareId)
    if (!f || this.now() - f.since >= SHARE_FAIL_WINDOW_MS) this.shareFailures.set(shareId, { count: 1, since: this.now() })
    else f.count++
  }

  private shareRateLimited(shareId: string): boolean {
    const f = this.shareFailures.get(shareId)
    if (!f) return false
    if (this.now() - f.since >= SHARE_FAIL_WINDOW_MS) {
      this.shareFailures.delete(shareId)
      return false
    }
    return f.count >= SHARE_FAIL_LIMIT
  }

  private consumeGlobalHandshakeSlot(): boolean {
    if (this.now() - this.globalHandshakeWindow.since >= 60_000) this.globalHandshakeWindow = { count: 0, since: this.now() }
    if (this.globalHandshakeWindow.count >= GLOBAL_HANDSHAKES_PER_MIN) return false
    this.globalHandshakeWindow.count++
    return true
  }

  private registerShareConnection(conn: RemoteConnection, shareId: string): boolean {
    if (conn.shareId && conn.shareId !== shareId) return false
    if (!this.shares.isActive(shareId)) return false
    const connections = this.shareConnections.get(shareId) ?? new Set<RemoteConnection>()
    if (connections.size >= MAX_GUESTS_PER_SHARE) return false
    conn.shareId = shareId
    connections.add(conn)
    this.shareConnections.set(shareId, connections)
    return true
  }

  private unregisterShareConnection(conn: RemoteConnection): void {
    if (!conn.shareId) return
    const connections = this.shareConnections.get(conn.shareId)
    connections?.delete(conn)
    if (!connections?.size) this.shareConnections.delete(conn.shareId)
  }

  private guestCount(shareId: string): number {
    return this.shareConnections.get(shareId)?.size ?? 0
  }

  /** Synchronous active check exposed for the Task 3 dispatcher/side-effect recheck seam. */
  isShareActive(shareId: string): boolean {
    return this.shares.isActive(shareId)
  }

  /** Expired shares remain in storage for listing, but every live connection is closed on sweep. */
  sweepExpiredShares(): number {
    let kicked = 0
    for (const shareId of this.shares.expiredIds()) {
      const connections = this.shareConnections.get(shareId)
      if (!connections) continue
      for (const conn of [...connections]) {
        kicked++
        conn.close(4007, 'share_expired')
      }
    }
    const cutoff = this.now() - SHARE_FAIL_WINDOW_MS
    for (const [id, failure] of this.shareFailures) if (failure.since <= cutoff) this.shareFailures.delete(id)
    return kicked
  }

  private onUpgrade(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const peerIp = req.socket.remoteAddress ?? ''
    const isPublic = isPublicIngress(peerIp, req.headers.host, this.auth.config.publicEndpoint)
    const cfConnectingIp = req.headers['cf-connecting-ip']
    const ip = rateLimitAddress(peerIp, typeof cfConnectingIp === 'string' ? cfConnectingIp : undefined, isPublic)
    const path = (req.url ?? '').split('?')[0]
    // `/ws` is the canonical endpoint; `/` is accepted for the TLS-terminated TCP serve lane
    // (`wss://serve:8443` — TCP forwarding keeps whatever path the client used). A request to
    // any other path is a probe and gets a fast 404 before any handshake work.
    if (path !== '/ws' && path !== '/') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    // Origin + Host checks run BEFORE handleUpgrade: a mismatched browser context never reaches
    // the handshake and never opens a WebSocket frame.
    if (!originAllowed(req.headers.origin, this.serveHostname())) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    if (!hostHeaderAllowed(req.headers.host) && !(isPublic && path === '/ws')) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    if (isPublic && path !== '/ws') {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    if (this.rateLimited(ip) || !this.consumeGlobalHandshakeSlot()) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = new RemoteConnection(ws, {
        auth: this.auth,
        hub: this.hub,
        rpc: this.rpc,
        port: this.port,
        hostName: () => this.port.hostName(),
        isPublicIngress: isPublic,
        shares: this.shares,
        sessionExists: (sessionKey) => this.findShareSession(sessionKey).then((row) => !!row),
        isShareActive: (shareId) => this.isShareActive(shareId),
        isShareRateLimited: (shareId) => this.shareRateLimited(shareId),
        onShareHandshakeFailure: (shareId) => this.recordShareFailure(shareId),
        onShareHandshakeSuccess: (shareId) => this.shareFailures.delete(shareId),
        registerShareConnection: (conn, shareId) => this.registerShareConnection(conn, shareId),
        onHandshakeFailure: () => this.recordFailure(ip),
        onClosed: (c) => {
          this.unregisterShareConnection(c)
          this.conns.delete(c)
          // Kill any PTYs this connection opened so no host terminal outlives its client.
          this.rpc.detachTerminals(c.id)
        },
      })
      this.conns.add(conn)
      // Attribution for the host log (spec T5 UAT): which ingress path/IP each connection used.
      conn.remoteIp = ip
      conn.handshakePath = path
    })
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0]
    if (path.startsWith('/admin/')) return this.onAdmin(req, res, path)
    const m = /^\/assets\/([A-Za-z0-9._-]+)$/.exec(path)
    if (req.method === 'OPTIONS' && m) {
      // Preflight for the browser PWA; allow only the approved origins.
      const origin = req.headers.origin
      if (typeof origin === 'string' && originAllowed(origin, this.serveHostname())) {
        res.writeHead(204, {
          'access-control-allow-origin': origin,
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '86400',
          vary: 'Origin',
        })
        res.end()
        return
      }
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end('origin not allowed')
      return
    }
    if (req.method === 'GET' && m) {
      const asset = await this.assets.load(m[1])
      if (asset) {
        const origin = req.headers.origin
        const allowOrigin = typeof origin === 'string' && originAllowed(origin, this.serveHostname()) ? origin : undefined
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'content-length': String(asset.body.length),
          'cache-control': 'public, max-age=86400',
          'x-content-sha256': asset.info.sha256,
          ...(allowOrigin ? { 'access-control-allow-origin': allowOrigin, vary: 'Origin' } : {}),
        })
        res.end(asset.body)
        return
      }
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  }

  // ── Admin API v1 (spec Li TUI pair panel T1) ──

  /**
   * Local control plane for the Li TUI pair panel: status / regenerate / revoke. Every request
   * passes the same four gates in order — loopback peer, loopback Host header, Bearer admin
   * token, bounded JSON body — and a failing gate answers 403 without reflecting which one.
   * Deliberately shares nothing with the WS-lane policies: the Host rule and the peer rule here
   * are loopback-only (see ADMIN_HOST_RE / isLoopbackAddress), no CORS headers are ever set, and
   * nothing on this path is logged (tokens and responses carry pair secrets that must never
   * reach the host log).
   */
  private async onAdmin(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const deny = () => {
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end()
    }
    const methodNotAllowed = () => {
      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'method_not_allowed' }))
    }
    // Gate 1 — loopback peer.
    if (!isLoopbackAddress(req.socket.remoteAddress ?? '')) return deny()
    // Gate 2 — loopback Host header (DNS-rebinding defense-in-depth). A request must carry exactly
    // one Host header: Node merges duplicates into the first value, so `Host: localhost` followed by
    // `Host: evil.com` would pass the regex on `req.headers` — count the raw headers instead
    // (rawHeaders is a flat [name, value, …] array, hence the 2-step scan).
    let hostCount = 0
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === 'host') hostCount++
    if (hostCount !== 1 || !ADMIN_HOST_RE.test(req.headers.host ?? '')) return deny()
    // Gate 3 — Bearer token via constant-time compare; a length-mismatched token must 403, not crash.
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const expected = this.port.adminToken?.()
    if (!expected || !bearer || !sameSecret(bearer, expected)) return deny()
    // Gate 4 — bounded body for every POST, before any route-specific parsing.
    let body: string | null = null
    if (req.method === 'POST') {
      body = await this.readBoundedBody(req, ADMIN_BODY_LIMIT)
      if (body === null) {
        // Discard the oversized upload and answer 413: destroying the socket would RST away the
        // response itself. The connection closes normally once the discarded stream drains.
        req.resume()
        res.writeHead(413, { 'content-type': 'text/plain' })
        res.end()
        return
      }
    }
    if (path === '/admin/v1/status') {
      if (req.method !== 'GET') return methodNotAllowed()
      // Refresh the Serve route knowledge before building the payload (SPEC-2026-12-01): pair-panel
      // clients poll this route — a stale `serveHostname` here is what shipped ws-only pair links.
      await this.refreshServeConfigBounded()
      return this.respondJson(res, this.adminPayload())
    }
    if (path === '/admin/v1/regenerate') {
      if (req.method !== 'POST') return methodNotAllowed()
      // Contract says no body: a non-empty body is a client bug — reject it instead of ignoring it.
      if (body !== null && body.trim() !== '') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unexpected_body' }))
        return
      }
      // Refresh BEFORE burning the token: a client that times out mid-refresh must not lose the
      // old token without ever receiving the new one (ordering is part of the admin contract).
      await this.refreshServeConfigBounded()
      this.auth.newPairToken() // spends the previous token immediately
      return this.respondJson(res, this.adminPayload())
    }
    if (path === '/admin/v1/shares') {
      if (req.method === 'GET') {
        return this.respondJson(res, { shares: this.shares.list((id) => this.guestCount(id)) })
      }
      if (req.method !== 'POST') return methodNotAllowed()
      let parsed: unknown
      try {
        parsed = JSON.parse(body ?? '')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_json' }))
        return
      }
      const input = parsed && typeof parsed === 'object' ? parsed as { sessionKey?: unknown; mode?: unknown; pass?: unknown; expMinutes?: unknown } : {}
      if (typeof input.sessionKey !== 'string' || !input.sessionKey.trim()) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_session' }))
        return
      }
      if (input.mode !== 'viewer' && input.mode !== 'operator') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_mode' }))
        return
      }
      if (input.pass !== undefined && (typeof input.pass !== 'string' || input.pass.length === 0)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_pass' }))
        return
      }
      if (input.expMinutes !== undefined && (typeof input.expMinutes !== 'number' || !Number.isFinite(input.expMinutes))) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_expiry' }))
        return
      }
      try {
        const result = await this.createShare({ sessionKey: input.sessionKey, mode: input.mode, ...(typeof input.pass === 'string' ? { pass: input.pass } : {}), ...(typeof input.expMinutes === 'number' ? { expMinutes: input.expMinutes } : {}) })
        return this.respondJson(res, { link: result.link, share: { ...result.share, sessionLabel: result.sessionLabel } })
      } catch (error) {
        if (!(error instanceof RpcFail)) throw error
        res.writeHead(error.code === 'not_found' ? 404 : error.code === 'rate_limited' ? 429 : 400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: error.message }))
        return
      }
    }
    const shareRevoke = /^\/admin\/v1\/shares\/([A-Za-z0-9_-]+)$/.exec(path)
    if (shareRevoke) {
      if (req.method !== 'DELETE') return methodNotAllowed()
      const ok = this.revokeShare(shareRevoke[1])
      return this.respondJson(res, { ok })
    }
    if (path === '/admin/v1/revoke') {
      if (req.method !== 'POST') return methodNotAllowed()
      let parsed: unknown
      try {
        parsed = JSON.parse(body ?? '')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_json' }))
        return
      }
      const id = parsed && typeof parsed === 'object' ? (parsed as { id?: unknown }).id : undefined
      if (typeof id !== 'string' || !ADMIN_ID_RE.test(id)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_id' }))
        return
      }
      const ok = this.revokeDevice(id) // closes live connections with 4006 `revoked`
      return this.respondJson(res, { ...this.adminPayload(), ok })
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  }

  private respondJson(res: ServerResponse, payload: unknown): void {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }

  /** Resolve with the body up to `limit` bytes, or null once it exceeds the limit. */
  private readBoundedBody(req: IncomingMessage, limit: number): Promise<string | null> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let size = 0
      let settled = false
      req.on('data', (c: Buffer) => {
        if (settled) return
        size += c.length
        if (size > limit) {
          settled = true
          resolve(null)
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        if (settled) return
        settled = true
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
      req.on('error', () => {
        if (settled) return
        settled = true
        resolve(null)
      })
    })
  }

  /** Status + web pairing + serve hostname payload shared by the admin routes. */
  private adminPayload(): { v: 1; status: GatewayStatus; webPairing: { link: string; exp: number } | null; serveHostname: string | null } {
    const pairing = this.auth.currentPairing
    const link = pairing ? this.webPairLink() : null
    const status = this.status(this.auth.config.enabled)
    // Admin responses expose exactly one credential lane: the web pair link above. GatewayStatus
    // also carries `pairing` — the mobile link with the same one-shot token in a second format —
    // so it is stripped here: no admin response ever contains a mobile link (spec Task 1).
    return {
      v: 1,
      status: { ...status, pairing: null },
      webPairing: pairing && link ? { link, exp: pairing.exp } : null,
      serveHostname: this.adminServeHostname(),
    }
  }

  /** Best-effort Serve route refresh within the admin budget (SPEC-2026-12-01); never throws. */
  private async refreshServeConfigBounded(): Promise<void> {
    const hook = this.port.refreshServeConfig
    if (!hook) return
    await refreshWithBudget(hook, SERVE_PROBE_BUDGET_MS)
  }

  /** The Tailscale Serve hostname the phone actually connects to, parsed from the active `wss://<host>/ws` endpoint. */
  private adminServeHostname(): string | null {
    const tailscale = this.endpointInfo().filter((e) => e.kind === 'tailscale')
    const entry = tailscale.find((e) => e.url.endsWith('/ws')) ?? tailscale[0]
    const m = /^wss:\/\/([^/]+?)(?::\d+)?(?:\/|$)/.exec(entry?.url ?? '')
    return m ? m[1] : null
  }

  // ── Settings page operations ──

  private pairingEndpoints(): string[] {
    // The public endpoint is for ShareOffer only. Pair offers keep the existing private/tailnet lane.
    return this.endpointInfo().map((endpoint) => endpoint.url)
  }

  pairLink(): { link: string; exp: number } | null {
    const p = this.auth.currentPairing
    const endpoints = this.pairingEndpoints()
    if (!p || !endpoints.length) return null
    return {
      link: encodePairLink({
        v: 1,
        hostId: this.auth.config.hostId,
        hostName: this.port.hostName(),
        hostPub: base64UrlEncode(this.auth.hostKey().pub),
        endpoints,
        pairToken: p.token,
        exp: p.exp,
      }),
      exp: p.exp,
    }
  }

  /** Overridable for tests and the dev host (loopback). */
  endpointHosts: () => { host: string; kind: EndpointKind }[] = () => hostAddresses()
  /** This machine's Tailscale MagicDNS name (`pc.tail1234.ts.net`), found once the gateway starts. */
  tailnetName: string | null = null

  /** The Electron adapter reports only the active, exact Tailscale Serve route; tests/older adapters may use persisted config. */
  private serveHostname(): string | undefined {
    if (typeof this.port.serveConfig === 'function') return this.port.serveConfig() ?? undefined
    return this.auth.config.serve?.hostname
  }

  endpointInfo(): EndpointInfo[] {
    const hosts = this.endpointHosts()
    const all = this.tailnetName ? [...hosts, { host: this.tailnetName, kind: 'tailscale' as const }] : hosts
    const out = all.map(({ host, kind }) => ({ url: `ws://${host.includes(':') ? `[${host}]` : host}:${this.boundPort}`, kind }))
    // The Electron adapter reports only its exact active HTTPS /ws route. The persisted host/tcp
    // hint remains a compatibility fallback for older adapters that lack a live Serve reader.
    const serve = this.serveHostname()
    const legacyTcpPort = typeof this.port.serveConfig === 'function' ? undefined : this.auth.config.serve?.tcpPort
    if (serve && legacyTcpPort) out.push({ url: `wss://${serve}:${legacyTcpPort}`, kind: 'tailscale' })
    if (serve) out.push({ url: `wss://${serve}/ws`, kind: 'tailscale' })
    return out
  }

  endpoints(): string[] {
    const endpoints = this.endpointInfo().map((e) => e.url)
    const publicEndpoint = this.auth.config.publicEndpoint
    if (publicEndpoint) endpoints.push(`wss://${publicEndpoint}/ws`)
    return [...new Set(endpoints)]
  }

  /** Browser pairing link (https://li.quoc.app/#pair=…) for the current pairing, if any. */
  webPairLink(): string | null {
    const p = this.auth.currentPairing
    const endpoints = this.pairingEndpoints()
    if (!p || !endpoints.length) return null
    return encodeWebPairLink({
      v: 1,
      hostId: this.auth.config.hostId,
      hostName: this.port.hostName(),
      hostPub: base64UrlEncode(this.auth.hostKey().pub),
      endpoints,
      pairToken: p.token,
      exp: p.exp,
    })
  }

  regeneratePairing(): { link: string; exp: number } | null {
    this.auth.newPairToken()
    return this.pairLink()
  }

  private creatorAllowed(id: string): boolean {
    const device = this.auth.device(id)
    return !!device && device.revokedAt === undefined && device.role === 'operator'
  }

  private shareEndpointFeatures(): string[] {
    const endpoints = this.endpoints()
    const names = endpoints.flatMap((endpoint) => {
      try { const url = new URL(endpoint); return url.protocol === 'wss:' ? [url.hostname.toLowerCase()] : [] } catch { return [] }
    })
    return [
      ...(names.some((name) => name.endsWith('.ts.net') && name.length > '.ts.net'.length) ? [SHARE_TAILNET_FEATURE] : []),
      ...(this.auth.config.publicEndpoint?.toLowerCase() === 'lii.quoc.app' && names.includes('lii.quoc.app') ? [SHARE_PUBLIC_FEATURE] : []),
    ]
  }

  /** Offer endpoints a browser can actually open: a public host outside the CSP is left out. */
  private shareEndpoints(): string[] {
    const publicEndpoint = this.auth.config.publicEndpoint
    if (!publicEndpoint || publicEndpoint.toLowerCase() === 'lii.quoc.app') return this.endpoints()
    return this.endpoints().filter((url) => url !== `wss://${publicEndpoint}/ws`)
  }

  private async createShare(input: CreateShareInput, createdBy?: string): Promise<{ link: string; share: ShareSummary; sessionLabel: string }> {
    if (input.mode === 'operator' && (!input.pass || input.pass.length < SHARE_PASS_MIN_LENGTH)) throw new RpcFail('bad_request', 'pass_required')
    if (!this.shareEndpointFeatures().length) throw new RpcFail('not_supported', 'no_web_endpoint')
    const now = this.now()
    this.shareCreateTimes = this.shareCreateTimes.filter((time) => time > now - 60_000)
    if (this.shareCreateTimes.length >= 10) throw new RpcFail('rate_limited', 'share_rate_limited')
    this.shareCreateTimes.push(now)
    const epoch = createdBy ? this.deviceShareEpoch.get(createdBy) ?? 0 : 0
    if (createdBy && !this.creatorAllowed(createdBy)) throw new RpcFail('forbidden', 'device_not_operator')
    const session = await this.findShareSession(input.sessionKey)
    if (!session) throw new RpcFail('not_found', 'session_not_found')
    if (createdBy && ((this.deviceShareEpoch.get(createdBy) ?? 0) !== epoch || !this.creatorAllowed(createdBy))) throw new RpcFail('forbidden', 'device_not_operator')
    if (!this.shareEndpointFeatures().length) throw new RpcFail('not_supported', 'no_web_endpoint')
    let created: ReturnType<ShareStore['create']>
    try {
      created = this.shares.create({ ...input, sessionKey: normalizeSessionFileKey(session.sessionFile), ...(createdBy ? { createdBy } : {}) })
    } catch (error) {
      if (error instanceof Error && error.message === 'share_quota') throw new RpcFail('conflict', 'share_quota')
      throw error
    }
    const link = encodeShareLink({ v: 1, hostId: this.auth.config.hostId, hostName: this.port.hostName(), hostPub: base64UrlEncode(this.auth.hostKey().pub), endpoints: this.shareEndpoints(), shareId: created.share.id, shareToken: created.token, sessionKey: created.share.sessionKey, mode: created.share.mode, needPass: created.share.needPass, exp: created.share.exp, sessionLabel: session.title })
    return { link, share: created.share, sessionLabel: session.title }
  }

  private async findShareSession(sessionKey: string): Promise<HostSessionRow | null> {
    const target = normalizeSessionFileKey(sessionKey)
    for (const projectId of this.allowedProjects()) {
      const rows = await this.port.listSessions(projectId).catch(() => [])
      const match = rows.find((row) => normalizeSessionFileKey(row.sessionFile) === target)
      if (match && this.allowedProjects().includes(projectId)) return match
    }
    return null
  }

  revokeShare(id: string): boolean {
    const ok = this.shares.revoke(id)
    if (ok) for (const conn of [...(this.shareConnections.get(id) ?? [])]) conn.close(4006, 'share_revoked')
    return ok
  }

  private revokeDeviceShares(id: string): void {
    for (const shareId of this.shares.revokeByCreator(id)) {
      for (const conn of [...(this.shareConnections.get(shareId) ?? [])]) conn.close(4006, 'share_revoked')
    }
  }

  revokeDevice(id: string): boolean {
    const ok = this.auth.revokeDevice(id)
    this.deviceShareEpoch.set(id, (this.deviceShareEpoch.get(id) ?? 0) + 1)
    this.revokeDeviceShares(id)
    for (const c of [...this.conns]) if (c.deviceId === id) c.close(4006, 'revoked')
    return ok
  }

  removeDevice(id: string): boolean {
    const ok = this.auth.removeDevice(id)
    this.deviceShareEpoch.set(id, (this.deviceShareEpoch.get(id) ?? 0) + 1)
    this.revokeDeviceShares(id)
    for (const c of [...this.conns]) if (c.deviceId === id) c.close(4006, 'removed')
    return ok
  }

  setDeviceRole(id: string, role: Role): boolean {
    const ok = this.auth.setDeviceRole(id, role)
    if (ok && role === 'viewer') {
      this.deviceShareEpoch.set(id, (this.deviceShareEpoch.get(id) ?? 0) + 1)
      this.revokeDeviceShares(id)
    }
    return ok
  }

  status(enabled: boolean): GatewayStatus {
    const online = new Set([...this.conns].filter((c) => c.ready).map((c) => c.deviceId))
    return {
      enabled,
      listening: this.listening,
      port: this.auth.config.port,
      ...(this.listenError ? { error: this.listenError } : {}),
      endpoints: this.endpoints(),
      endpointInfo: this.endpointInfo(),
      hostId: this.auth.config.hostId,
      hostName: this.port.hostName(),
      hostKeyEphemeral: this.listening ? this.auth.hostKeyIsEphemeral : false,
      pairing: this.listening ? this.pairLink() : null,
      devices: this.auth.config.devices.map(({ pub, ...d }) => ({ ...d, fingerprint: pub.slice(0, 8), online: online.has(d.id) })),
      projects: this.auth.config.projects,
      trustedProjects: this.port.trustedProjects(),
      projectInfo: Object.fromEntries(
        this.port.trustedProjects().flatMap((p) => {
          const info = this.port.projectInfo?.(p)
          return info && (info.label || info.temporary) ? [[p, info]] : []
        }),
      ),
    }
  }
}
