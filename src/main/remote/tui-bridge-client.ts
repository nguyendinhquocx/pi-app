/**
 * Host-side client for the Li TUI owner bridge (SPEC-2026-12-07-li-prompt-injection,
 * tasks T3 / spec sections A1 + B0 + B3).
 *
 * The host is the exclusive bridge client (spec assumption 2): one JSONL
 * loopback connection per TUI-owned session, authenticated with the per-session
 * token file published next to the discovery advertisement.
 *
 * Wire contract (frozen, spec A1 — the SDK lane implements the server side):
 * - Discovery: `<agentDir>/owner-bridge/<pathHash>.json` + `<pathHash>.token`.
 *   Advertisement v2: `{pid, port, tokenFingerprint, sessionId, writerState,
 *   protocolVersion: 2, pidStartIdentity, generation}` (+ optional rev6
 *   `attachmentStoreDir`, passed through untouched).
 * - Auth frame first: `{type:"auth", token}` →
 *   `{type:"auth_result", success, sessionId?, ownerEpoch?, error?}`.
 * - Requests: `{type:"owner.prompt", id, mode, text, source:"remote-inject",
 *   binding:{sessionId, pathHash, leaseId, ownerEpoch, generation}, images?}`
 *   and `{type:"owner.abort", id, source:"remote-inject", binding}`.
 * - Responses: `{type:"response", id, method, success, data?, error?{code,message}}`
 *   matching the real bridge `writeResponse` envelope.
 *
 * Safety invariants implemented here (spec B0/B3 + T3 acceptance):
 * - Probe has exactly four states: `absent` | `unsupported` | `unverified` |
 *   `verified-owner`. `unknown` is NEVER returned as verified: any doubt
 *   (identity mismatch/unprovable, malformed advertisement, auth failure,
 *   probe deadline) collapses to `unverified`.
 * - Probe deadline ≤ 2s covers identity lookup + connect + auth + status.
 * - PID-reuse defence: the live process-start identity of the advertised pid
 *   must match `pidStartIdentity` (Windows CIM creation time normalized like
 *   the SDK inventory; Linux `linux-v1:{bootId}:{startTicks}` per T2b).
 *   Verified cache keys on pid + start identity + discovery-file identity +
 *   generation, with a TTL and revalidation at every mutation; a stale entry
 *   is never trusted.
 * - Authorization (injected callback) runs BEFORE the dedupe-cache lookup.
 * - Dedupe state machine per spec: in-flight duplicate → `pending`,
 *   admitted duplicate → cached ack, fingerprint mismatch → `invalid_request`.
 *   Client fingerprint is sha256(mode + text + images): computable before
 *   probing, which is required to honour authorize-before-cache without probe
 *   side effects. The bridge still enforces its own binding-inclusive
 *   fingerprint for every request actually sent.
 * - Sent-but-unacknowledged is terminal `unknown_state`, retained ≥10 min and
 *   NEVER resent — including across reconnect/resync after token rotation or
 *   epoch change — and never evicted under cache pressure. Only a never-sent
 *   request (probe gate, or a connection already dead before write) may be
 *   retried by the caller with the same id.
 * - Wire sends are serialized per session, so response correlation by wire id
 *   (which carries no caller namespace) can never cross-talk; frames are
 *   matched by id AND method, `admissionState` is enum-validated, and any
 *   response that proves nothing collapses to `unknown_state`.
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { resolveActiveAgentDir } from '../agent-dir'

/** Bridge wire protocol this client speaks (spec A1 bumps the bridge 1 → 2). */
export const OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION = 2
/** Total probe budget: identity + connect + auth + status (spec B0: ≤2s). */
/**
 * Probe budget (connect+auth+status after identity). Raised from the spec's
 * 2s after T10 UAT (2026-12-13): under machine load the identity CIM spawn
 * alone takes 0.5-1.7s and probes timed out before connect, silently
 * demoting TUI-owned sends to the legacy worker path. Internal latency
 * budget only — wire contract unchanged.
 */
export const PROBE_DEADLINE_MS = 4_000
/** Per-request ack budget; exceeding it is `unknown_state`, never a retryguess. */
export const ACK_DEADLINE_MS = 5_000
/** How long a verified connection is trusted without live identity re-query. */
export const VERIFIED_TTL_MS = 30_000
/** Definitive bridge failures are replayed from cache for this long (spec A1). */
export const FAILED_RETENTION_MS = 60_000
/** Unknown-window retention floor (spec: min 10 minutes). */
export const UNKNOWN_RETENTION_MS = 10 * 60_000
/** Admitted acks retained for duplicate replay. */
export const ADMITTED_RETENTION_MS = 10 * 60_000
export const MAX_DEDUPE_ENTRIES = 500
/** Mirrors the bridge: a line over 1 MiB destroys the socket. */
const MAX_LINE_BYTES = 1024 * 1024
export const PROCESS_START_UNKNOWN = 'UNKNOWN'
const LINUX_IDENTITY_PREFIX = 'linux-v1:'

export type ProbeState = 'absent' | 'unsupported' | 'unverified' | 'verified-owner'

export interface BridgeBinding {
  sessionId: string
  pathHash: string
  leaseId: string
  ownerEpoch: number
  generation: number
}

export interface ProbeResult {
  state: ProbeState
  sessionFile: string
  pathHash: string
  /** Human/machine-readable reason for non-verified states; never sent on the wire. */
  reason?: string
  pid?: number
  port?: number
  protocolVersion?: number
  generation?: number
  sessionId?: string
  /** Present only when `state === 'verified-owner'`. */
  binding?: BridgeBinding
  /** Rev6 advertisement passthrough (host-owned attachment store dir), untouched. */
  attachmentStoreDir?: string
}

export type OwnerPromptMode = 'prompt' | 'steer' | 'followUp'

export interface BridgeImageRef {
  path: string
  sha256: string
  mime: string
  size: number
}

export interface OwnerPromptRequest {
  sessionFile: string
  /** Wire `id` and dedupe key: the host request id (= clientMessageId). */
  requestId: string
  mode: OwnerPromptMode
  text: string
  images?: BridgeImageRef[]
  /** Dedupe namespace (spec B3 key); defaults to `'host'`. */
  callerNamespace?: string
  /**
   * Per-call authorization, run AFTER the constructor-level callback and still
   * BEFORE any dedupe-cache lookup (spec B3). The Turn Router uses this to wire
   * the real hub/IPC authorization for the concrete caller of this one call —
   * a constructor-level callback cannot know which caller is asking.
   */
  authorize?: (req: OwnerPromptRequest) => void | Promise<void>
}

export type PromptOutcome =
  | { kind: 'admitted'; requestId: string; admissionState: string; pendingWork?: Record<string, number | boolean>; duplicate?: boolean }
  | { kind: 'aborted-before-start'; requestId: string; duplicate?: boolean }
  | { kind: 'pending'; requestId: string }

/**
 * Non-sending dedupe peek (see {@link BridgeClient.peekPrompt}): what the host
 * already knows about one request id, without touching the wire.
 */
/** Payload snapshot kept with a dedupe entry so peek-based replays can verify fingerprint equivalence. */
export interface PromptSnapshot {
  mode: OwnerPromptMode
  text: string
  images: BridgeImageRef[]
}

export type PromptPeek =
  | { state: 'in-flight' }
  | { state: 'admitted'; outcome: Extract<PromptOutcome, { kind: 'admitted' } | { kind: 'aborted-before-start' }>; snapshot: PromptSnapshot }
  | { state: 'failed'; code: string; message: string; snapshot: PromptSnapshot }
  | { state: 'unknown' }

export interface OwnerAbortRequest {
  sessionFile: string
  requestId?: string
  /** Per-call authorization, run before the wire send (see OwnerPromptRequest.authorize). */
  authorize?: (req: OwnerAbortRequest) => void | Promise<void>
}

export interface OwnerAbortOutcome {
  accepted: true
}

export type OwnerUiEvent = { ownerEpoch: number; seq: number; event: Record<string, unknown> }
export type OwnerUiBinding = BridgeBinding
export type OwnerUiReceipt = {
  type: 'submission' | 'terminal'
  requestId: string
  submissionId?: string
  fingerprint?: string
  outcome: string
  winningSubmissionId?: string
  binding: OwnerUiBinding
  expiresAt: number
}
export type OwnerUiSubscriptionSnapshot = {
  supported: true
  schemaVersion: 1
  ownerEpoch: number
  eventSeq: number
  snapshotId: string
  pendingRequest?: Record<string, unknown>
  receiptCount: number
}
export type OwnerUiSubscribeResult =
  | { supported: false }
  | { supported: true; snapshot: OwnerUiSubscriptionSnapshot; binding: OwnerUiBinding; connectionId: string; unsubscribe(): void }
export type OwnerUiResponseAck = {
  accepted: boolean
  status: string
  submissionId?: string
  fingerprint?: string
  binding?: OwnerUiBinding
  retryAfterMs?: number
  /** Process-local socket identity; never crosses the owner bridge or remote client wire. */
  connectionId?: string
}

/**
 * Live process-start identity lookup. Returns the canonical identity string
 * for `pid`, or `null` when the OS cannot prove one (dead, permission,
 * unsupported platform) — `null` always fails closed to `unverified`.
 */
export interface ProcessIdentityProvider {
  getStartIdentity(pid: number): Promise<string | null>
}

export interface BridgeClientOptions {
  /** Override the discovery directory (default `<agentDir>/owner-bridge`). */
  bridgeDir?: string
  identityProvider?: ProcessIdentityProvider
  /**
   * Client-level authorization, checked BEFORE any dedupe-cache lookup
   * (spec B3). Its errors propagate unchanged and touch neither cache nor wire.
   */
  authorizePrompt?: (req: OwnerPromptRequest) => void | Promise<void>
  authorizeAbort?: (req: OwnerAbortRequest) => void | Promise<void>
  probeDeadlineMs?: number
  ackDeadlineMs?: number
  verifiedTtlMs?: number
  failedRetentionMs?: number
  unknownRetentionMs?: number
  admittedRetentionMs?: number
  maxEntries?: number
  /** Injectable clock for TTL/retention bookkeeping (deadlines stay real-time). */
  now?: () => number
  /** Path-hash seam (defaults to canonicalTranscriptPathHash); tests use it to simulate slow canonicalization. */
  canonicalizePathHash?: (sessionFile: string) => Promise<string>
}

/** Coded client/bridge failure. `probeState` is set when the probe gate refused to send. */
export class BridgeClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly probeState?: ProbeState,
  ) {
    super(message)
    this.name = 'BridgeClientError'
  }
}

interface BridgeResponseFrame {
  type: 'response'
  id?: unknown
  method?: unknown
  success?: unknown
  data?: unknown
  error?: unknown
}

interface PendingWireRequest {
  id: string
  expectedMethod: string
  timer: ReturnType<typeof setTimeout>
  settled: boolean
  resolve: (frame: BridgeResponseFrame) => void
  reject: (err: Error) => void
  /** Runs exactly once when the socket dies/times out before a response. */
  onLost: () => void
}

interface LiveConnection {
  pathHash: string
  instanceId: string
  socket: Socket
  binding: BridgeBinding
  generation: number
  pid: number
  startIdentity: string
  discoveryIdentity: string
  verifiedAt: number
  expiresAt: number
  dead: boolean
  buffer: string
  pending: Map<string, PendingWireRequest>
  authPhase: boolean
  resolveAuth: ((ok: boolean) => void) | undefined
  uiListeners: Set<(event: OwnerUiEvent) => void>
}

type DedupeEntry =
  | { state: 'in-flight'; fingerprint: string; snapshot: PromptSnapshot }
  | { state: 'admitted'; fingerprint: string; outcome: Extract<PromptOutcome, { kind: 'admitted' } | { kind: 'aborted-before-start' }>; expiresAt: number; snapshot: PromptSnapshot }
  | { state: 'failed'; fingerprint: string; code: string; message: string; expiresAt: number; snapshot: PromptSnapshot }
  | { state: 'unknown'; fingerprint: string; expiresAt: number; snapshot: PromptSnapshot }

interface Advertisement {
  pid?: unknown
  port?: unknown
  tokenFingerprint?: unknown
  sessionId?: unknown
  writerState?: unknown
  protocolVersion?: unknown
  pidStartIdentity?: unknown
  generation?: unknown
  attachmentStoreDir?: unknown
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Canonical transcript identity string, replicating the SDK's
 * `canonicalTranscriptIdentityPath` (session-open-lease.ts): realpath first
 * (caller supplies the real path), Windows separator + case fold. The SDK
 * helper is not exported from the package entry yet (spec A5); swap this to
 * the SDK export when A5 lands — the algorithm is frozen by existing
 * discovery files on disk, so the outputs must stay identical.
 */
export function canonicalTranscriptIdentityString(realPath: string): string {
  return process.platform === 'win32' ? realPath.replace(/\//g, '\\').toLowerCase() : realPath
}

export function hashCanonicalIdentity(identity: string): string {
  return createHash('sha256').update(identity, 'utf8').digest('hex')
}

/** pathHash for a session file: `<bridgeDir>/<pathHash>.json` discovery name. */
export async function canonicalTranscriptPathHash(sessionFile: string): Promise<string> {
  let real = sessionFile
  try {
    real = await realpath(sessionFile)
  } catch {
    // Missing file: the SDK falls back to the raw path, and so do we.
  }
  return hashCanonicalIdentity(canonicalTranscriptIdentityString(real))
}

/** Synchronous twin of {@link canonicalTranscriptPathHash} for sync fence sites. */
export function canonicalTranscriptPathHashSync(sessionFile: string): string {
  let real = sessionFile
  try {
    real = realpathSync(sessionFile)
  } catch {
    // Missing file: same raw-path fallback as the async form.
  }
  return hashCanonicalIdentity(canonicalTranscriptIdentityString(real))
}

/**
 * Normalize a Windows process creation timestamp exactly like the SDK
 * inventory (`normalizeProcessStartUtc`, session-open-lease.ts): accepts CIM
 * DMTF (`20260105093000.123456+420`) and the fixed ISO form, returns
 * `YYYY-MM-DDTHH:mm:ss.ffffffZ`, or `UNKNOWN` when unprovable.
 */
export function normalizeWindowsProcessStartUtc(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return PROCESS_START_UNKNOWN
  const value = raw.trim()
  if (!value) return PROCESS_START_UNKNOWN

  const isoMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/)
  if (isoMatch) {
    const [year, month, day, hour, minute, second] = isoMatch.slice(1, 7).map(Number)
    if (!isValidProcessStartParts(year!, month!, day!, hour!, minute!, second!)) return PROCESS_START_UNKNOWN
    return value
  }

  const dmtf = value.match(
    /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})(?:([+-])(\d{3})|([+-])(\d{2})(\d{2})|Z)?$/,
  )
  if (dmtf) {
    const [, y, mo, d, h, mi, s, micros, signMinutes, offsetMinutesRaw, signHours, offH, offM] = dmtf
    const year = Number(y), month = Number(mo), day = Number(d)
    const hour = Number(h), minute = Number(mi), second = Number(s)
    if (!isValidProcessStartParts(year, month, day, hour, minute, second)) return PROCESS_START_UNKNOWN
    let offsetMinutes = 0
    if (signMinutes && offsetMinutesRaw) {
      const offset = Number(offsetMinutesRaw)
      if (offset > 999) return PROCESS_START_UNKNOWN
      offsetMinutes = (signMinutes === '+' ? 1 : -1) * offset
    } else if (signHours && offH && offM) {
      const hours = Number(offH)
      const minutes = Number(offM)
      if (hours > 23 || minutes > 59) return PROCESS_START_UNKNOWN
      offsetMinutes = (signHours === '+' ? 1 : -1) * (hours * 60 + minutes)
    }
    const localTime = new Date(0)
    localTime.setUTCFullYear(year, month - 1, day)
    localTime.setUTCHours(hour, minute, second, 0)
    const instant = new Date(localTime.getTime() - offsetMinutes * 60_000)
    if (Number.isNaN(instant.getTime()) || instant.getUTCFullYear() < 0 || instant.getUTCFullYear() > 9999) {
      return PROCESS_START_UNKNOWN
    }
    return formatProcessStartUtc(instant, micros!)
  }

  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return PROCESS_START_UNKNOWN
  return formatProcessStartUtc(parsed, '000000')
}

function isValidProcessStartParts(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  // 12 entries, mirroring the SDK table exactly (a dropped December entry once made every
  // December identity normalize to UNKNOWN and the probe fail closed — caught by interop test).
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!
  return day >= 1 && day <= daysInMonth
}

function formatProcessStartUtc(date: Date, micros: string): string {
  const pad = (input: number, width: number) => String(input).padStart(width, '0')
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}` +
    `T${pad(date.getUTCHours(), 2)}:${pad(date.getUTCMinutes(), 2)}:${pad(date.getUTCSeconds(), 2)}` +
    `.${micros}Z`
  )
}

/** Parse field 22 (starttime) from `/proc/<pid>/stat`, `comm`-safe. */
export function parseLinuxStartTicks(statContent: string): string | null {
  const close = statContent.lastIndexOf(')')
  if (close < 0) return null
  const rest = statContent.slice(close + 2).trim().split(/\s+/)
  // rest[0] is field 3 (state); starttime is field 22 → index 19.
  const ticks = rest[19]
  return ticks && /^\d+$/.test(ticks) ? ticks : null
}

/** Linux identity format frozen by spec A3/T2b: `linux-v1:{bootId}:{startTicks}`. */
export function formatLinuxV1Identity(bootId: string, startTicks: string): string {
  return `${LINUX_IDENTITY_PREFIX}${bootId}:${startTicks}`
}

/**
 * True when the live identity proves the advertised one. Linux identities
 * compare verbatim; Windows timestamps compare after SDK normalization so a
 * raw DMTF advertisement and an ISO live value (or vice versa) still match,
 * while any real difference (PID reuse) does not.
 */
export function processIdentitiesMatch(live: string | null, advertised: string): boolean {
  if (!live || !advertised) return false
  // Verbatim equality is proof for any format (linux-v1, future formats);
  // the SDK `UNKNOWN` sentinel is explicitly never proof.
  if (live === advertised && live !== PROCESS_START_UNKNOWN) return true
  if (advertised.startsWith(LINUX_IDENTITY_PREFIX) || live.startsWith(LINUX_IDENTITY_PREFIX)) {
    return false // verbatim check above already failed
  }
  const a = normalizeWindowsProcessStartUtc(advertised)
  const b = normalizeWindowsProcessStartUtc(live)
  return a !== PROCESS_START_UNKNOWN && a === b
}

/**
 * Collision-free wire id for one logical prompt: length-prefixed namespace +
 * requestId. Host dedupe keys by pathHash+namespace+requestId, but the BRIDGE
 * dedupes by session+wire-id only — so the wire id itself must carry the
 * namespace, or two namespaces sharing a requestId collide bridge-side and
 * a late ack can settle the wrong caller.
 */
function wireCallId(namespace: string, requestId: string): string {
  return `${namespace.length}:${namespace}:${requestId}`
}

/** Client-side dedupe fingerprint (see module doc for why binding is excluded). Image order is preserved: order can carry meaning. */
export function computePromptFingerprint(req: { mode: OwnerPromptMode; text: string; images?: BridgeImageRef[] }): string {
  const images = (req.images ?? []).map((img) => ({ path: img.path, sha256: img.sha256, mime: img.mime, size: img.size }))
  return createHash('sha256')
    .update(JSON.stringify({ mode: req.mode, text: req.text, images }), 'utf8')
    .digest('hex')
}

// ---------------------------------------------------------------------------
// Platform identity providers
// ---------------------------------------------------------------------------

const win32CimProvider: ProcessIdentityProvider = {
  getStartIdentity(pid: number): Promise<string | null> {
    // Node exposes no process-creation-time API; mirror the SDK inventory's
    // CIM query but asynchronously (never spawnSync — spec B0).
    const query =
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; ` +
      `if ($null -eq $p) { '__PI_PROCESS_NOT_FOUND__' } else { ` +
      `$p.CreationDate.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'") }`
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', query],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
        (error, stdout) => {
          if (error) return resolve(null)
          const line = String(stdout).split(/\r?\n/).find((c) => c.trim() !== '')?.trim()
          if (!line || line === '__PI_PROCESS_NOT_FOUND__') return resolve(null)
          const normalized = normalizeWindowsProcessStartUtc(line)
          resolve(normalized === PROCESS_START_UNKNOWN ? null : normalized)
        },
      )
    })
  },
}

const linuxProcProvider: ProcessIdentityProvider = {
  async getStartIdentity(pid: number): Promise<string | null> {
    try {
      const [statContent, bootIdRaw] = await Promise.all([
        readFile(`/proc/${Number(pid)}/stat`, 'utf8'),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ])
      const bootId = bootIdRaw.trim()
      const ticks = parseLinuxStartTicks(statContent)
      if (!bootId || !ticks) return null
      return formatLinuxV1Identity(bootId, ticks)
    } catch {
      // ENOENT (dead), permission, vanish-mid-read: all unprovable → fail closed.
      return null
    }
  },
}

const nullProvider: ProcessIdentityProvider = {
  getStartIdentity: () => Promise.resolve(null),
}

export const IDENTITY_CACHE_TTL_MS = 15_000

/**
 * Memoizes positive identity reads per pid for a short TTL. A pid's start
 * identity is immutable while it lives, so repeated probes (pre-probe +
 * inside-fence revalidation on every mutation) skip the CIM spawn. Safety:
 * a reused pid returns the stale identity, which then mismatches any fresh
 * discovery (fail-closed unverified) and, against a stale discovery, still
 * funnels into the live connect/auth/status proof. Nulls (dead/unprovable)
 * are never cached. Concurrent reads for one pid share one inner call.
 */
export function createCachingIdentityProvider(
  inner: ProcessIdentityProvider,
  ttlMs: number = IDENTITY_CACHE_TTL_MS,
  now: () => number = Date.now,
): ProcessIdentityProvider {
  const cache = new Map<number, { identity: string; expiresAt: number }>()
  const inFlight = new Map<number, Promise<string | null>>()
  return {
    getStartIdentity(pid: number): Promise<string | null> {
      const hit = cache.get(pid)
      if (hit && now() < hit.expiresAt) return Promise.resolve(hit.identity)
      const pending = inFlight.get(pid)
      if (pending) return pending
      const flight = inner.getStartIdentity(pid).then((identity) => {
        inFlight.delete(pid)
        if (identity !== null) cache.set(pid, { identity, expiresAt: now() + ttlMs })
        return identity
      }, () => { inFlight.delete(pid); return null })
      inFlight.set(pid, flight)
      return flight
    },
  }
}

export function createPlatformIdentityProvider(): ProcessIdentityProvider {
  if (process.platform === 'win32') return createCachingIdentityProvider(win32CimProvider)
  if (process.platform === 'linux') return createCachingIdentityProvider(linuxProcProvider)
  return nullProvider
}

// ---------------------------------------------------------------------------
// BridgeClient
// ---------------------------------------------------------------------------

export class BridgeClient {
  private readonly bridgeDir: string
  private readonly identityProvider: ProcessIdentityProvider
  private readonly authorizePrompt?: BridgeClientOptions['authorizePrompt']
  private readonly authorizeAbort?: BridgeClientOptions['authorizeAbort']
  private readonly probeDeadlineMs: number
  private readonly ackDeadlineMs: number
  private readonly verifiedTtlMs: number
  private readonly failedRetentionMs: number
  private readonly unknownRetentionMs: number
  private readonly admittedRetentionMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly canonicalizePathHash: (sessionFile: string) => Promise<string>

  private readonly connections = new Map<string, LiveConnection>()
  private readonly probing = new Map<string, Promise<ProbeResult>>()
  /** pathHashes whose in-flight probe is mutation-grade (live identity revalidated). */
  private readonly mutationProbing = new Set<string>()
  private readonly dedupe = new Map<string, DedupeEntry>()
  /** Per-session wire serialization: at most one prompt/abort in flight per bridge connection, so wire-id correlation can never cross-talk between caller namespaces. */
  private readonly wireSlots = new Map<string, Promise<void>>()
  private readonly connectionListeners = new Map<string, Set<(connected: boolean) => void>>()
  private closed = false

  constructor(options: BridgeClientOptions = {}) {
    this.bridgeDir = options.bridgeDir ?? join(resolveActiveAgentDir(), 'owner-bridge')
    this.identityProvider = options.identityProvider ?? createPlatformIdentityProvider()
    this.authorizePrompt = options.authorizePrompt
    this.authorizeAbort = options.authorizeAbort
    this.probeDeadlineMs = options.probeDeadlineMs ?? PROBE_DEADLINE_MS
    this.ackDeadlineMs = options.ackDeadlineMs ?? ACK_DEADLINE_MS
    this.verifiedTtlMs = options.verifiedTtlMs ?? VERIFIED_TTL_MS
    this.failedRetentionMs = options.failedRetentionMs ?? FAILED_RETENTION_MS
    this.unknownRetentionMs = options.unknownRetentionMs ?? UNKNOWN_RETENTION_MS
    this.admittedRetentionMs = options.admittedRetentionMs ?? ADMITTED_RETENTION_MS
    this.maxEntries = options.maxEntries ?? MAX_DEDUPE_ENTRIES
    this.now = options.now ?? (() => Date.now())
    this.canonicalizePathHash = options.canonicalizePathHash ?? canonicalTranscriptPathHash
  }

  /** Probe the TUI owner bridge for a session file (spec B0 four-state policy). */
  probe(sessionFile: string): Promise<ProbeResult> {
    return this.ensureVerified(sessionFile)
  }

  /**
   * Mutation-grade probe: never settles for the advisory TTL-cached connection —
   * the live process identity is revalidated before the caller acts (spec B0:
   * TTL + revalidate tại mutation). The Turn Router's mutation matrix and its
   * pre-forward ownership check both use this, never the advisory probe.
   */
  probeForMutation(sessionFile: string): Promise<ProbeResult> {
    return this.ensureVerified(sessionFile, { mutation: true })
  }

  /**
   * Peek the dedupe cache for one request WITHOUT sending. CONTRACT: the caller
   * must have authorized already (the Turn Router does, via its per-call
   * authorize callback) — this lookup deliberately sits before any probe, so
   * the router can refuse the legacy fallback for a request that was already
   * sent (unknown/admitted/failed) even when the bridge has since vanished.
   * Returns undefined when nothing is known (never sent, or retention expired).
   */
  async peekPrompt(sessionFile: string, callerNamespace: string, requestId: string): Promise<PromptPeek | undefined> {
    if (this.closed) return undefined
    let pathHash: string
    try {
      pathHash = await this.canonicalizePathHash(sessionFile)
    } catch {
      return undefined
    }
    this.pruneDedupe()
    const entry = this.dedupe.get(`${pathHash}\0${callerNamespace}\0${requestId}`)
    if (!entry) return undefined
    switch (entry.state) {
      case 'in-flight': return { state: 'in-flight' }
      case 'admitted': return { state: 'admitted', outcome: { ...entry.outcome, duplicate: true }, snapshot: entry.snapshot }
      case 'failed': return { state: 'failed', code: entry.code, message: entry.message, snapshot: entry.snapshot }
      case 'unknown': return { state: 'unknown' }
    }
  }

  /** Poll one dedupe entry until it leaves in-flight (or the settle budget runs out). */
  private async waitForDedupeSettle(key: string): Promise<DedupeEntry | undefined> {
    const deadline = Date.now() + this.ackDeadlineMs + this.probeDeadlineMs
    for (;;) {
      const current = this.dedupe.get(key)
      if (!current || current.state !== 'in-flight') return current
      if (Date.now() >= deadline) return current
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  /**
   * Send `owner.prompt` through the verified bridge connection, applying the
   * spec dedupe state machine. Authorization runs first; only then is the
   * dedupe cache consulted.
   */
  async prompt(req: OwnerPromptRequest): Promise<PromptOutcome> {
    if (!req.requestId || typeof req.text !== 'string') {
      throw new BridgeClientError('invalid_request', 'requestId and text are required')
    }
    if (req.mode !== 'prompt' && req.mode !== 'steer' && req.mode !== 'followUp') {
      throw new BridgeClientError('invalid_request', `invalid mode: ${String(req.mode)}`)
    }
    // 1) Authorization BEFORE any dedupe-cache lookup (spec B3).
    await this.authorizePrompt?.(req)
    await req.authorize?.(req)

    // One absolute probe deadline covers canonicalization + probe (identity,
    // connect, auth, status) — the 2s budget is never restarted mid-flight.
    const deadlineAt = Date.now() + this.probeDeadlineMs
    const namespace = req.callerNamespace ?? 'host'
    let pathHash: string
    try {
      pathHash = await raceDeadline(this.canonicalizePathHash(req.sessionFile), deadlineAt - Date.now())
    } catch {
      throw new BridgeClientError('owner_unavailable', 'probe deadline exceeded during path canonicalization', 'unverified')
    }
    const key = `${pathHash}\0${namespace}\0${req.requestId}`
    const fingerprint = computePromptFingerprint(req)
    this.pruneDedupe()
    let prior = this.dedupe.get(key)
    if (prior && prior.fingerprint !== fingerprint) {
      throw new BridgeClientError('invalid_request', 'requestId reused with a different payload fingerprint')
    }
    if (prior?.state === 'in-flight') {
      // Identical request already in flight: wait for ITS outcome instead of reporting a
      // premature success (legacy gateway dedupe awaits the first call the same way). The
      // wait is bounded; past it the outcome is genuinely not knowable yet → unknown_state.
      prior = await this.waitForDedupeSettle(key)
    }
    if (prior) {
      if (prior.state === 'in-flight') {
        throw new BridgeClientError('unknown_state', 'duplicate request still in flight; outcome not yet knowable, not resending')
      }
      if (prior.state === 'admitted') return { ...prior.outcome, duplicate: true }
      if (prior.state === 'failed') throw new BridgeClientError(prior.code, prior.message)
      throw new BridgeClientError('unknown_state', 'request outcome is unknown; not resending')
    }

    this.makeRoomForNewEntry()
    const entry: DedupeEntry = {
      state: 'in-flight',
      fingerprint,
      snapshot: { mode: req.mode, text: req.text, images: req.images ? [...req.images] : [] },
    }
    this.dedupe.set(key, entry)

    try {
      return await this.withWireSlot(pathHash, async () => {
        const probe = await this.ensureVerified(req.sessionFile, { mutation: true, pathHash, deadlineAt })
        const conn = probe.state === 'verified-owner' ? this.connections.get(pathHash) : undefined
        if (probe.state !== 'verified-owner' || !conn || conn.dead) {
          // Never sent: safe for the caller to retry later with the same id.
          this.dedupe.delete(key)
          throw new BridgeClientError(
            'owner_unavailable',
            `owner bridge not verified (probe=${probe.state}${probe.reason ? `: ${probe.reason}` : ''})`,
            probe.state,
          )
        }

        // Last-moment re-authorization: probe/slot waits happen after the early
        // authorize; a share revoked/expired meanwhile must not reach the wire.
        // Nothing was sent yet, so the dedupe entry is dropped (retryable, same id).
        try {
          await this.authorizePrompt?.(req)
          await req.authorize?.(req)
        } catch (err) {
          this.dedupe.delete(key)
          throw err
        }

        const payload = {
          type: 'owner.prompt' as const,
          id: wireCallId(namespace, req.requestId),
          mode: req.mode,
          text: req.text,
          source: 'remote-inject' as const,
          binding: { ...conn.binding },
          ...(req.images && req.images.length > 0 ? { images: req.images } : {}),
        }

        let frame: BridgeResponseFrame
        try {
          frame = await this.sendRequest(conn, payload, this.ackDeadlineMs, () => this.markUnknown(key, entry))
        } catch (err) {
          if (err instanceof BridgeRequestNotSentError) {
            // Connection died before any byte was written: never sent, retryable.
            this.dedupe.delete(key)
            throw new BridgeClientError('owner_unavailable', 'bridge connection closed before send', 'unverified')
          }
          // sendRequest already transitioned the entry to unknown via onLost when
          // the request had been handed to the socket; a timeout rejects here too
          // AFTER onLost ran. Definitive bridge errors arrive as frames, not throws.
          if (this.dedupe.get(key) === entry && (entry as DedupeEntry).state === 'in-flight') {
            this.markUnknown(key, entry)
          }
          throw err
        }
        return this.settlePromptFrame(key, entry, fingerprint, req.requestId, frame, pathHash)
      })
    } catch (err) {
      // Slot/probe plumbing failures before send must not strand the entry.
      if (this.dedupe.get(key) === entry && entry.state === 'in-flight' && !(err instanceof BridgeClientError)) {
        this.dedupe.delete(key)
      }
      throw err
    }
  }

  /** Classify an owner.prompt response frame: admitted / aborted-before-start / definitive failure / unknown. */
  private settlePromptFrame(
    key: string,
    entry: DedupeEntry,
    fingerprint: string,
    requestId: string,
    frame: BridgeResponseFrame,
    pathHash: string,
  ): PromptOutcome {
    const failAsUnknown = (message: string): never => {
      this.markUnknown(key, entry)
      throw new BridgeClientError('unknown_state', message)
    }
    if (frame.success === true) {
      const data = isRecord(frame.data) ? frame.data : undefined
      const admissionState = typeof data?.admissionState === 'string' ? data.admissionState : undefined
      if (admissionState === 'aborted_before_start') {
        const outcome: Extract<PromptOutcome, { kind: 'aborted-before-start' }> = { kind: 'aborted-before-start', requestId }
        this.dedupe.set(key, { state: 'admitted', fingerprint, outcome, expiresAt: this.now() + this.admittedRetentionMs, snapshot: entry.snapshot })
        return outcome
      }
      if (!admissionState || !ADMITTED_STATES.has(admissionState)) {
        // Missing/unknown/'pending' admissionState proves nothing about commit.
        return failAsUnknown(`unverifiable owner.prompt ack (admissionState=${String(admissionState)})`)
      }
      const outcome: Extract<PromptOutcome, { kind: 'admitted' }> = {
        kind: 'admitted',
        requestId,
        admissionState,
        ...(isRecord(data?.pendingWork) ? { pendingWork: data.pendingWork as Record<string, number | boolean> } : {}),
      }
      this.dedupe.set(key, { state: 'admitted', fingerprint, outcome, expiresAt: this.now() + this.admittedRetentionMs, snapshot: entry.snapshot })
      return outcome
    }
    if (frame.success !== false) return failAsUnknown('malformed owner.prompt response (success not boolean)')
    const parsed = parseBridgeError(frame)
    if (!parsed) return failAsUnknown('malformed owner.prompt error response')
    const { code, message } = parsed
    if (code === 'unknown_state') {
      // Bridge could not prove the outcome: NEVER cache as a 60s definitive
      // failure (that would make the id resendable). Pin as unknown (>=10min).
      this.markUnknown(key, entry)
      throw new BridgeClientError('unknown_state', message)
    }
    this.dedupe.set(key, { state: 'failed', fingerprint, code, message, expiresAt: this.now() + this.failedRetentionMs, snapshot: entry.snapshot })
    if (code === 'generation_stale' || code === 'not_owner') {
      // Binding snapshot is stale: force reconnect + resync on the next call.
      this.invalidateConnection(pathHash)
    }
    throw new BridgeClientError(code, message)
  }

  /** Send `owner.abort` (signal-accepted semantics, spec A1). Never returns a fake accepted. */
  async abort(req: OwnerAbortRequest): Promise<OwnerAbortOutcome> {
    await this.authorizeAbort?.(req)
    await req.authorize?.(req)
    const deadlineAt = Date.now() + this.probeDeadlineMs
    let pathHash: string
    try {
      pathHash = await raceDeadline(this.canonicalizePathHash(req.sessionFile), deadlineAt - Date.now())
    } catch {
      throw new BridgeClientError('owner_unavailable', 'probe deadline exceeded during path canonicalization', 'unverified')
    }
    // Abort runs on its OWN lane (spec A1): it must not wait behind a prompt
    // that is still awaiting its ack — early cancel is the whole point.
    const probe = await this.ensureVerified(req.sessionFile, { mutation: true, pathHash, deadlineAt })
    const conn = probe.state === 'verified-owner' ? this.connections.get(pathHash) : undefined
    if (probe.state !== 'verified-owner' || !conn || conn.dead) {
      throw new BridgeClientError(
        'owner_unavailable',
        `owner bridge not verified (probe=${probe.state}${probe.reason ? `: ${probe.reason}` : ''})`,
        probe.state,
      )
    }
    // Last-moment re-authorization (see prompt()): the probe wait must not let a
    // share revoked/expired in the meantime reach the wire.
    await this.authorizeAbort?.(req)
    await req.authorize?.(req)
    const payload = {
      type: 'owner.abort' as const,
      id: req.requestId && req.requestId.length > 0 ? `abort:${req.requestId}` : `abort-${randomUUID()}`,
      // The landed SDK bridge requires source:'remote-inject' on owner.abort too
      // (owner-bridge-server.ts #handleOwnerAbort) — omitting it is invalid_request
      // against the real bridge, verified by the SDK interop test.
      source: 'remote-inject' as const,
      binding: { ...conn.binding },
    }
    let frame: BridgeResponseFrame
    try {
      frame = await this.sendRequest(conn, payload, this.ackDeadlineMs, () => {
        // Abort has no dedupe entry; loss is surfaced by sendRequest's reject.
      })
    } catch (err) {
      if (err instanceof BridgeRequestNotSentError) {
        throw new BridgeClientError('owner_unavailable', 'bridge connection closed before send', 'unverified')
      }
      throw err // unknown_state on timeout/socket loss — never claim accepted
    }
    if (frame.success === true) {
      const data = isRecord(frame.data) ? frame.data : undefined
      if (data?.accepted !== true) {
        throw new BridgeClientError('unknown_state', 'malformed owner.abort ack (accepted !== true)')
      }
      return { accepted: true }
    }
    if (frame.success !== false) {
      throw new BridgeClientError('unknown_state', 'malformed owner.abort response (success not boolean)')
    }
    const parsed = parseBridgeError(frame)
    if (!parsed) throw new BridgeClientError('unknown_state', 'malformed owner.abort error response')
    if (parsed.code === 'generation_stale' || parsed.code === 'not_owner') this.invalidateConnection(pathHash)
    throw new BridgeClientError(parsed.code, parsed.message)
  }

  /** Subscribe to the typed ask-user stream on the existing per-owner socket. */
  async subscribeUi(sessionFile: string, onEvent: (event: OwnerUiEvent) => void): Promise<OwnerUiSubscribeResult> {
    const probe = await this.ensureVerified(sessionFile, { mutation: true })
    const conn = probe.state === 'verified-owner' ? this.connections.get(probe.pathHash) : undefined
    if (!conn || conn.dead) throw new BridgeClientError('owner_unavailable', 'owner bridge is not connected', probe.state)
    // owner.subscribe resets the server's event cursor and disables UI delivery.
    // Never renegotiate while another consumer (including an in-flight attempt)
    // owns this connection; that consumer must unsubscribe first.
    if (conn.uiListeners.size > 0) throw new BridgeClientError('rate_limited', 'owner UI subscription already active')
    // Each subscription owns a distinct listener identity, even when callers reuse
    // the same callback. A stale unsubscribe must never remove a newer reservation.
    const listener = (event: OwnerUiEvent) => onEvent(event)
    conn.uiListeners.add(listener)
    let active = true
    const unsubscribe = () => {
      if (!active) return
      active = false
      conn.uiListeners.delete(listener)
    }
    let frame: BridgeResponseFrame
    try {
      // UI subscription is layered on the versioned owner event stream. A status
      // probe authenticates the socket but does not subscribe it to that stream.
      const owner = await this.sendRequest(conn, {
        type: 'owner.subscribe',
        id: `owner-subscribe-${randomUUID()}`,
        protocolVersion: OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION,
      }, this.ackDeadlineMs, () => {})
      if (owner.success !== true) {
        const error = parseBridgeError(owner)
        if (error && ['unknown_method', 'not_supported', 'unsupported'].includes(error.code)) {
          unsubscribe()
          return { supported: false }
        }
      }
      const status = isRecord(owner.data) ? owner.data : undefined
      if (owner.success !== true || !status || status.protocolVersion !== OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION ||
        status.isOwner !== true || status.ownerKind !== 'tui' || status.sessionId !== conn.binding.sessionId ||
        status.pathHash !== conn.binding.pathHash || status.leaseId !== conn.binding.leaseId ||
        status.ownerEpoch !== conn.binding.ownerEpoch ||
        (status.generation !== undefined && status.generation !== conn.binding.generation)) {
        this.invalidateConnection(probe.pathHash)
        throw new BridgeClientError('generation_stale', 'owner.subscribe failed or owner binding changed')
      }
      frame = await this.sendRequest(conn, {
        type: 'owner.ui.subscribe',
        id: `ui-subscribe-${randomUUID()}`,
        capability: 'ask_user_question.v1',
      }, this.ackDeadlineMs, () => {})
    } catch (error) {
      unsubscribe()
      throw error
    }
    if (frame.success !== true) {
      unsubscribe()
      const parsed = parseBridgeError(frame)
      if (parsed && ['not_supported', 'unsupported', 'unknown_method'].includes(parsed.code)) return { supported: false }
      throw new BridgeClientError(parsed?.code ?? 'unknown_state', parsed?.message ?? 'malformed owner.ui.subscribe response')
    }
    const data = isRecord(frame.data) ? frame.data : undefined
    if (data?.supported === false || data?.status === 'unsupported') {
      unsubscribe()
      return { supported: false }
    }
    if (typeof data?.status === 'string') {
      unsubscribe()
      throw new BridgeClientError(data.status, `owner.ui.subscribe refused: ${data.status}`)
    }
    const snapshotId = data?.snapshotId
    const ownerEpoch = data?.ownerEpoch
    const eventSeq = data?.eventSeq
    const receiptCount = data?.receiptCount
    if (
      data?.supported !== true || data.schemaVersion !== 1 ||
      typeof snapshotId !== 'string' || !snapshotId ||
      typeof ownerEpoch !== 'number' || !Number.isInteger(ownerEpoch) ||
      typeof eventSeq !== 'number' || !Number.isInteger(eventSeq) || eventSeq < 0 ||
      typeof receiptCount !== 'number' || !Number.isInteger(receiptCount) || receiptCount < 0 ||
      (data.pendingRequest !== undefined && !isRecord(data.pendingRequest))
    ) {
      unsubscribe()
      throw new BridgeClientError('unknown_state', 'malformed owner.ui.subscribe snapshot')
    }
    if (ownerEpoch !== conn.binding.ownerEpoch) {
      unsubscribe()
      this.invalidateConnection(probe.pathHash)
      throw new BridgeClientError('generation_stale', 'owner epoch changed during UI subscription')
    }
    const snapshot: OwnerUiSubscriptionSnapshot = {
      supported: true,
      schemaVersion: 1,
      ownerEpoch,
      eventSeq,
      snapshotId,
      ...(isRecord(data.pendingRequest) ? { pendingRequest: data.pendingRequest } : {}),
      receiptCount,
    }
    this.notifyConnectionState(probe.pathHash, true)
    return { supported: true, snapshot, binding: { ...conn.binding }, connectionId: conn.instanceId, unsubscribe }
  }

  /** Read one immutable receipt page from the current connection snapshot. */
  async uiReceipts(
    sessionFile: string,
    snapshotId: string,
    cursor?: string,
    expected?: { ownerEpoch: number; eventSeq: number; receiptCount: number },
  ): Promise<{ receipts: OwnerUiReceipt[]; nextCursor?: string }> {
    const probe = await this.ensureVerified(sessionFile, { mutation: true })
    const conn = probe.state === 'verified-owner' ? this.connections.get(probe.pathHash) : undefined
    if (!conn || conn.dead) throw new BridgeClientError('owner_unavailable', 'owner bridge is not connected', probe.state)
    const frame = await this.sendRequest(conn, {
      type: 'owner.ui.receipts',
      id: `ui-receipts-${randomUUID()}`,
      snapshotId,
      ...(cursor ? { cursor } : {}),
      limit: 32,
    }, this.ackDeadlineMs, () => {})
    if (frame.success !== true) {
      const parsed = parseBridgeError(frame)
      throw new BridgeClientError(parsed?.code ?? 'unknown_state', parsed?.message ?? 'malformed owner.ui.receipts response')
    }
    const data = isRecord(frame.data) ? frame.data : undefined
    if (!Array.isArray(data?.receipts) || data.snapshotId !== snapshotId ||
      typeof data.ownerEpoch !== 'number' || !Number.isInteger(data.ownerEpoch) ||
      typeof data.eventSeq !== 'number' || !Number.isInteger(data.eventSeq) ||
      typeof data.receiptCount !== 'number' || !Number.isInteger(data.receiptCount) || data.receiptCount < 0 ||
      (expected && (data.ownerEpoch !== expected.ownerEpoch || data.eventSeq !== expected.eventSeq || data.receiptCount !== expected.receiptCount)) ||
      (data.nextCursor !== undefined && typeof data.nextCursor !== 'string')) {
      throw new BridgeClientError('unknown_state', 'malformed or mismatched owner.ui.receipts page')
    }
    const receipts: OwnerUiReceipt[] = []
    for (const raw of data.receipts) {
      if (!isRecord(raw) || typeof raw.requestId !== 'string' || (raw.type !== 'submission' && raw.type !== 'terminal') ||
        typeof raw.outcome !== 'string' || typeof raw.expiresAt !== 'number' || !Number.isInteger(raw.expiresAt) || raw.expiresAt < 0) {
        throw new BridgeClientError('unknown_state', 'malformed owner.ui receipt')
      }
      const binding = parseOwnerUiBinding(raw.binding)
      if (!binding) throw new BridgeClientError('unknown_state', 'owner.ui receipt binding is malformed')
      if (raw.type === 'submission' && (typeof raw.submissionId !== 'string' || typeof raw.fingerprint !== 'string')) {
        throw new BridgeClientError('unknown_state', 'owner.ui submission receipt is incomplete')
      }
      if (raw.winningSubmissionId !== undefined && typeof raw.winningSubmissionId !== 'string') {
        throw new BridgeClientError('unknown_state', 'owner.ui terminal receipt is malformed')
      }
      if (raw.fingerprint !== undefined && typeof raw.fingerprint !== 'string') {
        throw new BridgeClientError('unknown_state', 'owner.ui receipt fingerprint is malformed')
      }
      if (raw.type === 'terminal' && (raw.outcome === 'accepted' || raw.outcome === 'cancelled') &&
        (typeof raw.winningSubmissionId !== 'string' || typeof raw.fingerprint !== 'string')) {
        throw new BridgeClientError('unknown_state', 'owner.ui winning terminal receipt is incomplete')
      }
      if (raw.type === 'terminal' && (raw.winningSubmissionId === undefined) !== (raw.fingerprint === undefined)) {
        throw new BridgeClientError('unknown_state', 'owner.ui terminal receipt fingerprint is inconsistent')
      }
      receipts.push({ ...raw, binding } as OwnerUiReceipt)
    }
    return { receipts, ...(typeof data.nextCursor === 'string' ? { nextCursor: data.nextCursor } : {}) }
  }

  /** Submit or cancel one immutable TUI questionnaire payload. */
  async respondUi(input: {
    sessionFile: string
    requestId: string
    submissionId: string
    binding: OwnerUiBinding
    connectionId?: string
    authorize?: () => void | Promise<void>
    result: unknown
  }): Promise<OwnerUiResponseAck> {
    const probe = await this.ensureVerified(input.sessionFile, { mutation: true, pathHash: input.binding.pathHash })
    const conn = probe.state === 'verified-owner' ? this.connections.get(input.binding.pathHash) : undefined
    if (!conn || conn.dead) throw new BridgeClientError('owner_unavailable', 'owner bridge is not connected', probe.state)
    if (!sameBridgeBinding(conn.binding, input.binding)) throw new BridgeClientError('generation_stale', 'owner UI binding changed')
    if (input.connectionId && conn.instanceId !== input.connectionId) throw new BridgeClientError('unknown_state', 'owner UI connection was retired')
    const resultJson = safeJson(input.result)
    if (!resultJson || Buffer.byteLength(resultJson, 'utf8') > 384 * 1024 || !allStringValuesAtMost(input.result, 64 * 1024)) {
      throw new BridgeClientError('invalid_result', 'owner UI result exceeds the typed payload limits')
    }
    const payload = {
      type: 'owner.ui.respond',
      id: `ui-respond-${randomUUID()}`,
      requestId: input.requestId,
      submissionId: input.submissionId,
      binding: { ...input.binding },
      result: input.result,
    }
    const frameJson = safeJson(payload)
    if (!frameJson || Buffer.byteLength(frameJson, 'utf8') > 512 * 1024) {
      throw new BridgeClientError('invalid_result', 'owner UI frame exceeds the typed payload limits')
    }
    // Last-moment guard (guest share recheck): runs after probe, right before the wire send.
    try {
      await input.authorize?.()
    } catch {
      return { accepted: false, status: 'unauthorized' }
    }
    const frame = await this.sendRequest(conn, payload, this.ackDeadlineMs, () => {})
    if (frame.success === true) {
      const data = isRecord(frame.data) ? frame.data : undefined
      const status = typeof data?.status === 'string' ? data.status : ''
      if (status === 'accepted') {
        if (
          data?.requestId !== input.requestId || data.submissionId !== input.submissionId ||
          typeof data.fingerprint !== 'string' || !sameBindingRecord(data.binding, input.binding)
        ) throw new BridgeClientError('unknown_state', 'owner UI ack did not prove the submitted result')
        return { accepted: true, status, submissionId: input.submissionId, fingerprint: data.fingerprint, binding: { ...input.binding }, connectionId: conn.instanceId }
      }
      if (status === 'generation_stale' || status === 'not_owner') this.invalidateConnection(input.binding.pathHash)
      return {
        accepted: false,
        status: status || 'unknown_state',
        ...(typeof data?.retryAfterMs === 'number' ? { retryAfterMs: data.retryAfterMs } : {}),
        ...(typeof data?.submissionId === 'string' ? { submissionId: data.submissionId } : {}),
        ...(typeof data?.fingerprint === 'string' ? { fingerprint: data.fingerprint } : {}),
      }
    }
    const parsed = parseBridgeError(frame)
    if (!parsed) throw new BridgeClientError('unknown_state', 'malformed owner.ui.respond response')
    if (parsed.code === 'generation_stale' || parsed.code === 'not_owner') this.invalidateConnection(input.binding.pathHash)
    if (parsed.code === 'unknown_state') throw new BridgeClientError('unknown_state', parsed.message)
    return { accepted: false, status: parsed.code }
  }

  /** Control-only activity pulse: no question, answer, or note text crosses this method. */
  async activityUi(sessionFile: string, requestId: string, binding: OwnerUiBinding, authorize?: () => void | Promise<void>): Promise<boolean> {
    const probe = await this.ensureVerified(sessionFile, { mutation: true, pathHash: binding.pathHash })
    const conn = probe.state === 'verified-owner' ? this.connections.get(binding.pathHash) : undefined
    if (!conn || conn.dead || !sameBridgeBinding(conn.binding, binding)) return false
    try {
      await authorize?.()
    } catch {
      return false
    }
    const frame = await this.sendRequest(conn, {
      type: 'owner.ui.activity',
      id: `ui-activity-${randomUUID()}`,
      requestId,
      binding: { ...binding },
    }, this.ackDeadlineMs, () => {})
    if (frame.success !== true || !isRecord(frame.data)) return false
    if (frame.data.status === 'generation_stale' || frame.data.status === 'not_owner') this.invalidateConnection(binding.pathHash)
    return frame.data.status === 'accepted' && frame.data.requestId === requestId && sameBindingRecord(frame.data.binding, binding)
  }

  /** Retire the shared owner socket when a snapshot/event gap requires a fresh barrier. */
  retireConnection(pathHash: string): void {
    this.invalidateConnection(pathHash)
  }

  /** Observe connection retirement/recreation for one pathHash without opening another socket. */
  onConnectionState(pathHash: string, listener: (connected: boolean) => void): () => void {
    let listeners = this.connectionListeners.get(pathHash)
    if (!listeners) this.connectionListeners.set(pathHash, (listeners = new Set()))
    listeners.add(listener)
    const conn = this.connections.get(pathHash)
    if (conn && !conn.dead) listener(true)
    return () => {
      listeners?.delete(listener)
      if (!listeners?.size) this.connectionListeners.delete(pathHash)
    }
  }

  private notifyConnectionState(pathHash: string, connected: boolean): void {
    for (const listener of this.connectionListeners.get(pathHash) ?? []) {
      try { listener(connected) } catch { /* observers cannot break the bridge */ }
    }
  }

  /** Destroy all sockets (shutdown/tests). Pending prompts settle as unknown; in-flight probes abort. */
  close(): void {
    this.closed = true
    for (const conn of [...this.connections.values()]) this.destroyConnection(conn)
    this.connections.clear()
    this.probing.clear()
  }

  // -- probe / verify -------------------------------------------------------

  private ensureVerified(
    sessionFile: string,
    opts: { mutation?: boolean; pathHash?: string; deadlineAt?: number } = {},
  ): Promise<ProbeResult> {
    // startedAt is derived from the CALLER's absolute deadline when given, so
    // doProbe's remaining-budget math shares the caller's 2s window instead
    // of restarting it.
    const startedAt = opts.deadlineAt !== undefined ? opts.deadlineAt - this.probeDeadlineMs : Date.now()
    const run = (async (): Promise<ProbeResult> => {
      let pathHash = opts.pathHash
      if (!pathHash) {
        try {
          pathHash = await raceDeadline(this.canonicalizePathHash(sessionFile), startedAt + this.probeDeadlineMs - Date.now())
        } catch {
          return { sessionFile, pathHash: '', state: 'unverified', reason: 'probe deadline exceeded during path canonicalization' }
        }
      }
      for (;;) {
        const inFlight = this.probing.get(pathHash)
        if (!inFlight) break
        // A mutation must never settle for an advisory (TTL-cached) probe:
        // wait for it to finish, then run a mutation-grade probe.
        if (!opts.mutation || this.mutationProbing.has(pathHash)) {
          // Joining someone else's probe still honors THIS caller's deadline.
          try {
            return await raceDeadline(inFlight, startedAt + this.probeDeadlineMs - Date.now())
          } catch {
            return { sessionFile, pathHash, state: 'unverified', reason: 'probe deadline exceeded while waiting for in-flight probe' }
          }
        }
        try {
          await raceDeadline(inFlight.catch(() => undefined), startedAt + this.probeDeadlineMs - Date.now())
        } catch {
          return { sessionFile, pathHash, state: 'unverified', reason: 'probe deadline exceeded while waiting for in-flight probe' }
        }
      }
      const probeRun = this.doProbe(sessionFile, pathHash, startedAt, opts.mutation === true).finally(() => {
        if (this.probing.get(pathHash!) === probeRun) this.probing.delete(pathHash!)
        if (opts.mutation) this.mutationProbing.delete(pathHash!)
      })
      this.probing.set(pathHash, probeRun)
      if (opts.mutation) this.mutationProbing.add(pathHash)
      return probeRun
    })()
    return run
  }

  private async doProbe(sessionFile: string, pathHash: string, startedAt: number, mutation: boolean): Promise<ProbeResult> {
    const base: Pick<ProbeResult, 'sessionFile' | 'pathHash'> = { sessionFile, pathHash }
    const discoveryPath = join(this.bridgeDir, `${pathHash}.json`)
    const remainingMs = () => this.probeDeadlineMs - (Date.now() - startedAt)
    const closedResult = (): ProbeResult => ({ ...base, state: 'unverified', reason: 'client closed' })
    if (this.closed) return closedResult()

    let raw: string
    let discoveryIdentity: string
    try {
      const [content, st] = await raceDeadline(
        Promise.all([readFile(discoveryPath, 'utf8'), stat(discoveryPath)]),
        remainingMs(),
      )
      raw = content
      discoveryIdentity = `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`
    } catch (err) {
      this.invalidateConnection(pathHash)
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        // Windows collapses ENOTDIR into ENOENT: a bridgeDir that exists as a
        // regular file is a broken config (unverified), not "no bridge".
        // (On POSIX the same shape surfaces as ENOTDIR and lands below.)
        try {
          const dirStat = await stat(this.bridgeDir)
          if (!dirStat.isDirectory()) {
            return { ...base, state: 'unverified', reason: 'discovery directory is not a directory' }
          }
        } catch { /* directory itself missing → genuinely absent */ }
        return { ...base, state: 'absent', reason: 'no discovery file' }
      }
      return { ...base, state: 'unverified', reason: 'discovery unreadable or probe deadline exceeded' }
    }
    if (this.closed) return closedResult()

    let adv: Advertisement
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed)) throw new Error('advertisement is not an object')
      adv = parsed
    } catch {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'malformed discovery advertisement' }
    }

    const rawProtocol = adv.protocolVersion
    if (rawProtocol !== undefined && (typeof rawProtocol !== 'number' || !Number.isInteger(rawProtocol) || rawProtocol > OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION)) {
      // Newer-than-supported or malformed protocol is NOT `unsupported`:
      // that state means an older bridge (spec B0: protocol <2). Fail closed
      // as unverified with the reason visible.
      this.invalidateConnection(pathHash)
      return {
        ...base,
        state: 'unverified',
        reason: `unrecognized protocol version ${String(rawProtocol)} (supported: ${OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION})`,
        ...(typeof rawProtocol === 'number' ? { protocolVersion: rawProtocol } : {}),
        ...(typeof adv.pid === 'number' ? { pid: adv.pid } : {}),
        ...(typeof adv.sessionId === 'string' ? { sessionId: adv.sessionId } : {}),
      }
    }
    // Missing version = legacy v1 advertisement (wire contract of the old
    // bridge) → unsupported, same as an explicit older version.
    const protocolVersion = typeof rawProtocol === 'number' ? rawProtocol : 1
    if (protocolVersion !== OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION) {
      this.invalidateConnection(pathHash)
      return {
        ...base,
        state: 'unsupported',
        reason: `protocol ${protocolVersion} < ${OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION}`,
        protocolVersion,
        ...(typeof adv.pid === 'number' ? { pid: adv.pid } : {}),
        ...(typeof adv.sessionId === 'string' ? { sessionId: adv.sessionId } : {}),
      }
    }

    const pid = adv.pid
    const port = adv.port
    const generation = adv.generation
    const sessionId = adv.sessionId
    const pidStartIdentity = adv.pidStartIdentity
    const tokenFingerprint = adv.tokenFingerprint
    if (
      typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 ||
      typeof port !== 'number' || !Number.isInteger(port) || port <= 0 ||
      typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0 ||
      typeof sessionId !== 'string' || sessionId.length === 0 ||
      typeof pidStartIdentity !== 'string' || pidStartIdentity.length === 0 ||
      typeof tokenFingerprint !== 'string' || tokenFingerprint.length === 0
    ) {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'advertisement missing v2 fields', protocolVersion }
    }
    const attachmentStoreDir = typeof adv.attachmentStoreDir === 'string' ? adv.attachmentStoreDir : undefined
    const partial = {
      pid,
      port,
      protocolVersion,
      generation,
      sessionId,
      ...(attachmentStoreDir ? { attachmentStoreDir } : {}),
    }

    // Advisory fast path (polling probes only): live connection whose
    // discovery identity + generation still match and whose verified TTL has
    // not lapsed. Mutations never take this path — they revalidate the live
    // process identity below (spec B0: TTL + revalidate tại mutation).
    const existing = this.connections.get(pathHash)
    const existingUsable =
      existing && !existing.dead && !existing.socket.destroyed &&
      existing.generation === generation &&
      existing.discoveryIdentity === discoveryIdentity &&
      existing.pid === pid
    if (!mutation && existingUsable && existing && this.now() < existing.expiresAt) {
      return { ...base, state: 'verified-owner', binding: { ...existing.binding }, ...partial }
    }

    if (remainingMs() <= 0) {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'probe deadline exceeded before identity check', ...partial }
    }

    // Identity: live process start must prove the advertised identity.
    let liveIdentity: string | null
    try {
      liveIdentity = await raceDeadline(this.identityProvider.getStartIdentity(pid), remainingMs())
    } catch {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'probe deadline exceeded during identity check', ...partial }
    }
    if (!liveIdentity || !processIdentitiesMatch(liveIdentity, pidStartIdentity)) {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'pid start identity mismatch (dead or PID reuse)', ...partial }
    }
    if (this.closed) return closedResult()

    // Mutation revalidation: the existing socket may be reused only when the
    // freshly proven live identity also proves the identity this connection
    // was verified under (PID reuse with an untouched discovery file fails
    // here even inside the advisory TTL).
    if (mutation && existingUsable && existing && processIdentitiesMatch(liveIdentity, existing.startIdentity)) {
      existing.verifiedAt = this.now()
      existing.expiresAt = this.now() + this.verifiedTtlMs
      return { ...base, state: 'verified-owner', binding: { ...existing.binding }, ...partial }
    }

    // Token file must match the advertised fingerprint (stale/race guard).
    let token: string
    try {
      token = (await raceDeadline(readFile(join(this.bridgeDir, `${pathHash}.token`), 'utf8'), remainingMs())).trim()
    } catch {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'token file unreadable or probe deadline exceeded', ...partial }
    }
    if (!token || createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 32) !== tokenFingerprint) {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'token fingerprint mismatch', ...partial }
    }

    if (this.closed) return closedResult()
    if (remainingMs() <= 0) {
      this.invalidateConnection(pathHash)
      return { ...base, state: 'unverified', reason: 'probe deadline exceeded before connect', ...partial }
    }

    // Connect + auth + status inside the same 2s budget.
    const conn = this.createConnection(pathHash)
    try {
      await raceDeadline(
        new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => reject(err)
          conn.socket.once('error', onError)
          conn.socket.connect(port, '127.0.0.1', () => {
            conn.socket.off('error', onError)
            resolve()
          })
        }),
        remainingMs(),
      )
      conn.socket.write(`${JSON.stringify({ type: 'auth', token })}\n`)
      const authed = await raceDeadline(waitForAuth(conn), remainingMs())
      if (!authed) throw new Error('bridge auth refused')

      const statusId = `__probe_status_${randomUUID()}`
      const statusFrame = await this.sendRequest(
        conn,
        { type: 'owner.status', id: statusId },
        Math.max(remainingMs(), 1),
        () => {},
        true,
      )
      if (statusFrame.success !== true || !isRecord(statusFrame.data)) throw new Error('owner.status failed')
      const status = statusFrame.data
      if (typeof status.protocolVersion === 'number' && status.protocolVersion !== OWNER_BRIDGE_CLIENT_PROTOCOL_VERSION) {
        throw new Error('status protocol mismatch')
      }
      const leaseId = status.leaseId
      const ownerEpoch = status.ownerEpoch
      const statusSessionId = status.sessionId
      // Authority fields must corroborate the advertisement: this bridge must
      // actually own this session (writable), for this transcript, this pid.
      const authorityOk =
        status.isOwner === true &&
        status.ownerKind === 'tui' &&
        status.pathHash === pathHash &&
        (status.pid === undefined || status.pid === pid) &&
        (status.generation === undefined || status.generation === generation) &&
        statusSessionId === sessionId
      if (
        !authorityOk ||
        typeof leaseId !== 'string' || leaseId.length === 0 ||
        typeof ownerEpoch !== 'number' || !Number.isInteger(ownerEpoch)
      ) {
        throw new Error('owner.status binding incomplete/mismatched')
      }

      const binding: BridgeBinding = { sessionId, pathHash, leaseId, ownerEpoch, generation }
      conn.binding = binding
      conn.generation = generation
      conn.pid = pid
      conn.startIdentity = liveIdentity
      conn.discoveryIdentity = discoveryIdentity
      conn.verifiedAt = this.now()
      conn.expiresAt = this.now() + this.verifiedTtlMs
      conn.authPhase = false
      this.notifyConnectionState(pathHash, true)
      return { ...base, state: 'verified-owner', binding: { ...binding }, ...partial }
    } catch {
      this.destroyConnection(conn)
      if (this.connections.get(pathHash) === conn) this.connections.delete(pathHash)
      return { ...base, state: 'unverified', reason: 'connect/auth/status failed or probe deadline exceeded', ...partial }
    }
  }

  // -- connection bookkeeping ----------------------------------------------

  private createConnection(pathHash: string): LiveConnection {
    if (this.closed) throw new Error('client closed')
    const previous = this.connections.get(pathHash)
    if (previous) this.destroyConnection(previous)
    const socket = new Socket()
    socket.setEncoding('utf8')
    const conn: LiveConnection = {
      pathHash,
      instanceId: randomUUID(),
      socket,
      binding: { sessionId: '', pathHash, leaseId: '', ownerEpoch: 0, generation: -1 },
      generation: -1,
      pid: 0,
      startIdentity: '',
      discoveryIdentity: '',
      verifiedAt: 0,
      expiresAt: 0,
      dead: false,
      buffer: '',
      pending: new Map(),
      authPhase: true,
      resolveAuth: undefined,
      uiListeners: new Set(),
    }
    this.connections.set(pathHash, conn)
    socket.on('data', (chunk: string) => this.onSocketData(conn, chunk))
    socket.on('error', () => this.onSocketLost(conn))
    socket.on('close', () => this.onSocketLost(conn))
    return conn
  }

  private onSocketData(conn: LiveConnection, chunk: string): void {
    conn.buffer += chunk
    if (Buffer.byteLength(conn.buffer, 'utf8') > MAX_LINE_BYTES) {
      // Frame too large: the bridge destroys oversized sockets; mirror that.
      this.destroyConnection(conn)
      return
    }
    let newline = conn.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = conn.buffer.slice(0, newline).replace(/\r$/, '')
      conn.buffer = conn.buffer.slice(newline + 1)
      if (line.length > 0) this.onSocketLine(conn, line)
      newline = conn.buffer.indexOf('\n')
    }
  }

  private onSocketLine(conn: LiveConnection, line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return // garbled line: ignore, pending requests keep their deadlines
    }
    if (!isRecord(parsed)) return
    if (conn.authPhase && parsed.type === 'auth_result') {
      const resolve = conn.resolveAuth
      conn.resolveAuth = undefined
      resolve?.(parsed.success === true)
      return
    }
    if (parsed.type === 'owner_epoch_changed') {
      // This is an outer control frame, not an owner_event. The old socket/binding is retired
      // immediately so a later subscribe snapshot must arrive over a distinct connection.
      this.invalidateConnection(conn.pathHash)
      return
    }
    if (parsed.type === 'owner_event') {
      const ownerEpoch = parsed.owner_epoch
      const seq = parsed.seq
      if (typeof ownerEpoch !== 'number' || !Number.isInteger(ownerEpoch) || typeof seq !== 'number' || !Number.isInteger(seq) || !isRecord(parsed.event)) return
      const event: OwnerUiEvent = { ownerEpoch, seq, event: parsed.event }
      for (const listener of conn.uiListeners) {
        try { listener(event) } catch { /* event consumers cannot break wire dispatch */ }
      }
      return
    }
    if (parsed.type !== 'response' || typeof parsed.id !== 'string') return
    const pending = conn.pending.get(parsed.id)
    if (!pending) return
    // Method must match the pending request: a frame for another method
    // proves nothing about this request and must not settle it.
    if (parsed.method !== pending.expectedMethod) return
    conn.pending.delete(parsed.id)
    clearTimeout(pending.timer)
    if (!pending.settled) {
      pending.settled = true
      pending.resolve(parsed as unknown as BridgeResponseFrame)
    }
  }

  private onSocketLost(conn: LiveConnection): void {
    if (conn.dead) return
    conn.dead = true
    this.notifyConnectionState(conn.pathHash, false)
    conn.resolveAuth?.(false)
    conn.resolveAuth = undefined
    for (const pending of conn.pending.values()) {
      clearTimeout(pending.timer)
      if (!pending.settled) {
        pending.settled = true
        pending.onLost()
        pending.reject(new BridgeClientError('unknown_state', 'bridge connection lost with request in flight'))
      }
    }
    conn.pending.clear()
  }

  private destroyConnection(conn: LiveConnection): void {
    try {
      conn.socket.destroy()
    } catch {
      // already gone
    }
    this.onSocketLost(conn)
  }

  private invalidateConnection(pathHash: string): void {
    const conn = this.connections.get(pathHash)
    if (!conn) return
    this.connections.delete(pathHash)
    this.destroyConnection(conn)
  }

  // -- wire send ------------------------------------------------------------

  private sendRequest(
    conn: LiveConnection,
    payload: Record<string, unknown>,
    timeoutMs: number,
    onLost: () => void,
    internal = false,
  ): Promise<BridgeResponseFrame> {
    const id = String(payload.id ?? '')
    return new Promise<BridgeResponseFrame>((resolve, reject) => {
      if (conn.dead || conn.socket.destroyed || !conn.socket.writable) {
        // Nothing was written: callers may retry this request id safely.
        reject(internal ? new Error('connection dead') : new BridgeRequestNotSentError())
        return
      }
      const entry: PendingWireRequest = {
        id,
        expectedMethod: String(payload.type ?? ''),
        settled: false,
        resolve,
        reject,
        onLost,
        timer: setTimeout(() => {
          if (entry.settled) return
          entry.settled = true
          conn.pending.delete(id)
          onLost()
          reject(internal
            ? new Error('probe deadline exceeded during owner.status')
            : new BridgeClientError('unknown_state', 'owner bridge ack timeout; outcome unknown, not resending'))
        }, Math.max(timeoutMs, 1)),
      }
      entry.timer.unref?.()
      conn.pending.set(id, entry)
      try {
        conn.socket.write(`${JSON.stringify(payload)}\n`, (err) => {
          // Write callback error: bytes may already have been handed off, so
          // the outcome is unknown (never a safe retry), unless already settled.
          if (!err || entry.settled) return
          entry.settled = true
          clearTimeout(entry.timer)
          conn.pending.delete(id)
          onLost()
          reject(internal
            ? new Error('connection dead')
            : new BridgeClientError('unknown_state', 'bridge connection lost during send; outcome unknown'))
        })
      } catch {
        clearTimeout(entry.timer)
        conn.pending.delete(id)
        if (!entry.settled) {
          entry.settled = true
          onLost()
          reject(internal
            ? new Error('connection dead')
            : new BridgeClientError('unknown_state', 'bridge connection lost during send; outcome unknown'))
        }
      }
    })
  }

  // -- dedupe bookkeeping ---------------------------------------------------

  private markUnknown(key: string, expected: DedupeEntry): void {
    const current = this.dedupe.get(key)
    if (current !== expected || current.state !== 'in-flight') return
    this.dedupe.set(key, {
      state: 'unknown',
      fingerprint: current.fingerprint,
      expiresAt: this.now() + this.unknownRetentionMs,
      snapshot: current.snapshot,
    })
  }

  private pruneDedupe(): void {
    const now = this.now()
    for (const [key, entry] of this.dedupe) {
      if (entry.state !== 'in-flight' && entry.expiresAt <= now) this.dedupe.delete(key)
    }
  }

  private makeRoomForNewEntry(): void {
    this.pruneDedupe()
    if (this.dedupe.size < this.maxEntries) return
    // Fail closed when full: terminal entries are NEVER evicted before their
    // retention expires (evicting an admitted/failed id would reopen a
    // resend path if the bridge cache has rotated/expired). Only expired
    // entries (pruned above) free space; otherwise rate-limit new work.
    throw new BridgeClientError('rate_limited', 'bridge client dedupe cache is full (retention not yet expired)')
  }

  /** Serialize wire sends per session (pathHash): one prompt/abort in flight per connection. */
  private async withWireSlot<T>(pathHash: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.wireSlots.get(pathHash) ?? Promise.resolve()
    let release: () => void = () => {}
    const mine = new Promise<void>((resolve) => { release = resolve })
    const chained = prior.then(() => mine)
    this.wireSlots.set(pathHash, chained)
    await prior.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.wireSlots.get(pathHash) === chained) this.wireSlots.delete(pathHash)
    }
  }
}

function waitForAuth(conn: LiveConnection): Promise<boolean> {
  return new Promise((resolve) => {
    conn.resolveAuth = resolve
  })
}

function raceDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('deadline')), Math.max(ms, 1))
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseOwnerUiBinding(value: unknown): OwnerUiBinding | undefined {
  if (!isRecord(value) || typeof value.ownerEpoch !== 'number' || !Number.isInteger(value.ownerEpoch) ||
    typeof value.pathHash !== 'string' || typeof value.sessionId !== 'string' || typeof value.leaseId !== 'string' ||
    typeof value.generation !== 'number' || !Number.isInteger(value.generation)) return undefined
  return {
    ownerEpoch: value.ownerEpoch,
    pathHash: value.pathHash,
    sessionId: value.sessionId,
    leaseId: value.leaseId,
    generation: value.generation,
  }
}

function sameBindingRecord(value: unknown, expected: OwnerUiBinding): boolean {
  const binding = parseOwnerUiBinding(value)
  return !!binding && sameBridgeBinding(binding, expected)
}

function safeJson(value: unknown): string | undefined {
  try {
    const encoded = JSON.stringify(value)
    return typeof encoded === 'string' ? encoded : undefined
  } catch {
    return undefined
  }
}

function allStringValuesAtMost(value: unknown, maxBytes: number): boolean {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') <= maxBytes
  if (Array.isArray(value)) return value.every((item) => allStringValuesAtMost(item, maxBytes))
  if (isRecord(value)) return Object.entries(value).every(([key, item]) => Buffer.byteLength(key, 'utf8') <= maxBytes && allStringValuesAtMost(item, maxBytes))
  return true
}

function sameBridgeBinding(a: OwnerUiBinding, b: OwnerUiBinding): boolean {
  return a.ownerEpoch === b.ownerEpoch && a.pathHash === b.pathHash &&
    a.sessionId === b.sessionId && a.leaseId === b.leaseId && a.generation === b.generation
}

/** Admission states that prove the bridge committed the turn (spec A1). `pending` and anything else prove nothing. */
const ADMITTED_STATES = new Set(['scheduled', 'steered', 'followUp-queued', 'handled'])

/** Internal: request provably never reached the socket (connection already dead before write). */
class BridgeRequestNotSentError extends Error {
  constructor() {
    super('bridge request not sent')
    this.name = 'BridgeRequestNotSentError'
  }
}

/** Parse a definitive bridge error; `null` means the frame proves nothing (treat as unknown). */
function parseBridgeError(frame: BridgeResponseFrame): { code: string; message: string } | null {
  if (isRecord(frame.error) && typeof frame.error.code === 'string' && frame.error.code.length > 0) {
    return {
      code: frame.error.code,
      message: typeof frame.error.message === 'string' && frame.error.message ? frame.error.message : frame.error.code,
    }
  }
  return null
}
