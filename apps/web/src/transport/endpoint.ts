import { isAllowedEndpoint, isPrivateHost } from '@shared/remote'

/** LiX desktop default gateway port (spec constant) — a wss URL pinning it is the raw lane. */
const DEFAULT_GATEWAY_PORT = 47900

/**
 * Endpoint policy for the browser PWA (spec T3).
 *
 * - An HTTPS page must never open `ws://` (mixed content, and the browser blocks it anyway —
 *   we refuse it ourselves so the error is actionable). Only `wss://` is allowed there.
 * - An HTTP page (local dev on localhost) may use both; `wss://` is preferred when offered.
 * - Every endpoint still has to pass the shared private-host guard (`*.ts.net`, CGNAT,
 *   RFC1918, loopback…) before anything else.
 */
export type EndpointPolicy = {
  /** True when the PWA runs in a secure context (production = HTTPS on li.quoc.app). */
  secure: boolean
}

export type EndpointChoice =
  | { ok: true; endpoint: string }
  | { ok: false; reason: 'no_valid_endpoint' | 'mixed_content' | 'offer_expired' }

export function pagePolicy(loc: Pick<Location, 'protocol'> = location): EndpointPolicy {
  return { secure: loc.protocol === 'https:' }
}

export type LocalNetworkPermission = PermissionState | 'unsupported'

/** Read Chrome's granular local-network permission without prompting or changing permission state. */
export async function queryLocalNetworkPermission(api?: Pick<Permissions, 'query'>): Promise<LocalNetworkPermission> {
  const permissions = api ?? (typeof navigator === 'undefined' ? undefined : navigator.permissions)
  if (!permissions?.query) return 'unsupported'
  try {
    const status = await permissions.query({ name: 'local-network' } as unknown as PermissionDescriptor)
    return status.state
  } catch {
    // Unsupported browsers must still get a user-gesture connection attempt.
    return 'unsupported'
  }
}

/** Rank endpoints: wss first (Serve TLS), then ws (explicit port). */
function rank(a: string, b: string): number {
  const aw = a.startsWith('wss:') ? 0 : 1
  const bw = b.startsWith('wss:') ? 0 : 1
  return aw - bw
}

/**
 * Serve-lane score (lower wins): 0 = owner-configured TLS-terminated TCP lane on a non-gateway
 * port (e.g. `wss://host:8443` — `tailscale serve --tls-terminated-tcp`); 0.5 = Serve HTTPS path
 * (`wss://host` or `:443`, the `/ws` HTTP proxy); 1 = raw gateway port (`:47900`, no TLS on the
 * tailnet side). Spec T5: the Serve HTTP proxy drops long-lived browser WebSocket streams, so
 * the TLS-TCP lane must outrank the `/ws` path even when the offer lists the path endpoint last.
 */
/**
 * Serve-lane score (lower wins): 0 = Serve HTTPS proxy path (`/ws` — no port or :443); 0.5 = any
 * other explicit port (owner-configured TLS-terminated TCP lane, e.g. `:8443`); 1 = raw gateway
 * port (`:47900`, no TLS on the tailnet side). Spec T5: the `/ws` HTTPS proxy carries both text
 * and binary WebSocket frames correctly end-to-end, while the TLS-TCP lane has proven flaky
 * from Chromium, so the proxy path is preferred when offered.
 */
function serveScore(e: string): number {
  const rest = e.slice('wss://'.length)
  const hasPath = /[/?#]/.test(rest)
  const hostPart = rest.split(/[/?#]/)[0] ?? ''
  const m = /^([^:]+)(?::(\d+))?$/.exec(hostPart)
  const port = m?.[2]
  if (hasPath && (!port || port === '443')) return 0
  if (!port || port === '443') return 0.5
  if (port === String(DEFAULT_GATEWAY_PORT)) return 1
  return 0.5
}

function isPrivateMappedIpv4(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (!match) return false
  const high = Number.parseInt(match[1], 16)
  const low = Number.parseInt(match[2], 16)
  return isPrivateHost(`${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`)
}

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost') || host === 'local' || host.endsWith('.local')
}

function isAllowedShareEndpoint(endpoint: string): boolean {
  // Bare trailing '?'/'#' parse to empty search/hash under WHATWG URL — check the raw string.
  if (endpoint.includes('?') || endpoint.includes('#')) return false
  if (isAllowedEndpoint(endpoint)) return true
  try {
    const url = new URL(endpoint)
    return (
      url.protocol === 'wss:' &&
      url.pathname === '/ws' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      !isPrivateHost(url.hostname) &&
      !isPrivateMappedIpv4(url.hostname) &&
      !isLocalHostname(url.hostname)
    )
  } catch {
    return false
  }
}

function isPublicShareEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname
    return !isPrivateHost(host) && !isPrivateMappedIpv4(host) && !isLocalHostname(host)
  } catch {
    return false
  }
}

function chooseEndpointWithGuard(
  endpoints: readonly string[],
  policy: EndpointPolicy,
  allowed: (endpoint: string) => boolean,
): EndpointChoice {
  const valid = [...endpoints].filter(allowed).sort(rank)
  const wss = valid.find((e) => e.startsWith('wss:')) ?? null
  const best = wss ? valid.filter((e) => e.startsWith('wss:')).sort((a, b) => serveScore(a) - serveScore(b))[0] : null
  if (policy.secure) {
    if (best) return { ok: true, endpoint: best }
    return { ok: false, reason: 'mixed_content' }
  }
  const first = valid[0]
  if (first) return { ok: true, endpoint: first }
  return { ok: false, reason: 'no_valid_endpoint' }
}

/** Pair/device path: public hosts remain rejected. */
export function chooseEndpoint(endpoints: readonly string[], policy: EndpointPolicy): EndpointChoice {
  return chooseEndpointWithGuard(endpoints, policy, isAllowedEndpoint)
}

/**
 * Share-offer path only: also permits public WSS endpoints whose exact path is `/ws`.
 * Public endpoints lead so guests outside the owner's private network do not waste the
 * first connection attempt on a tailnet/LAN address. The caller may try the remainder on
 * failure, subject to the browser's local-network permission gate.
 */
export function chooseShareEndpoints(endpoints: readonly string[], policy: EndpointPolicy): string[] {
  return [...new Set(endpoints.filter(isAllowedShareEndpoint))]
    .filter((endpoint) => !policy.secure || endpoint.startsWith('wss:'))
    .sort((a, b) => {
      const publicOrder = Number(!isPublicShareEndpoint(a)) - Number(!isPublicShareEndpoint(b))
      if (publicOrder) return publicOrder
      const protocolOrder = rank(a, b)
      if (protocolOrder) return protocolOrder
      return a.startsWith('wss:') ? serveScore(a) - serveScore(b) : 0
    })
}

/** Best share endpoint for callers that only need one candidate. */
export function chooseShareEndpoint(endpoints: readonly string[], policy: EndpointPolicy): EndpointChoice {
  const candidates = chooseShareEndpoints(endpoints, policy)
  if (candidates[0]) return { ok: true, endpoint: candidates[0] }
  return { ok: false, reason: policy.secure ? 'mixed_content' : 'no_valid_endpoint' }
}

/** Private/tailnet/LAN share endpoints can trigger Chrome's local-network access prompt. */
export function isShareLocalNetworkEndpoint(endpoint: string): boolean {
  return isAllowedEndpoint(endpoint)
}
