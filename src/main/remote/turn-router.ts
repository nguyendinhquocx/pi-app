/**
 * Host Turn Router (SPEC-2026-12-07 rev6, task T4 / spec section B1+B2+B3).
 *
 * Sits in front of every prompt/abort entry point (gateway RPC + desktop IPC)
 * and decides, per call, whether the session is owned by the Li TUI through a
 * *verified* owner bridge:
 *
 * - flag off (`LI_TUI_PROMPT_INJECT` unset) or caller without the negotiated
 *   `tuiInject` cap → the caller runs its legacy worker path untouched
 *   (`{ routed: false }`, byte-identical behavior);
 * - bridge probe `absent`/`unsupported`/`unverified` → legacy path (the lease
 *   guard stays authoritative; a foreign TUI lease still surfaces as
 *   `writer_conflict` from the worker bind, exactly as today);
 * - `verified-owner` → forward through the shared {@link BridgeClient}. A
 *   request that was never sent (probe lost the race inside the client) may
 *   still fall back to the legacy path; anything sent-but-unacknowledged is
 *   terminal (`unknown_state`) and NEVER falls back — the legacy path could
 *   double-send into a session the TUI already admitted.
 *
 * Authorization is real and early: the caller's authorize callback (gateway =
 * `hub.authorize`, desktop IPC = local policy) runs before the ownership
 * probe here AND again inside `BridgeClient.prompt`, whose own
 * authorize-before-dedupe-cache guarantee closes the end-to-end ordering
 * (spec B3). The router itself never touches the dedupe cache.
 *
 * Images (rev6): image file paths referenced in the prompt text (web uploads
 * already return a host path; desktop clipboard temp paths and `@file`
 * references are absolute paths) are copied into the bridge-advertised
 * attachment store and forwarded as `{path, sha256, mime, size}` refs — raw
 * bytes never cross the bridge. Unreadable/oversized/non-image references are
 * a definitive `invalid_request` before anything is sent. The prompt text is
 * forwarded unchanged (the TUI admits the image blocks alongside it).
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { withForeignLeaseGuardAsync, type ForeignLeaseCheckInput } from '@shared/foreign-lease'
import type { RemoteHostPort } from './host-port'
import {
  BridgeClient,
  BridgeClientError,
  canonicalTranscriptPathHashSync,
  type BridgeImageRef,
  type OwnerAbortRequest,
  type OwnerPromptMode,
  type OwnerPromptRequest,
  type ProbeResult,
  type PromptOutcome,
  type PromptPeek,
  type PromptSnapshot,
} from './tui-bridge-client'

/** Feature string negotiated through `host.hello` (spec B2). */
export const TUI_INJECT_FEATURE = 'tuiInject'
export const TUI_PROMPT_INJECT_ENV = 'LI_TUI_PROMPT_INJECT'
/** Same per-turn image ceiling the bridge enforces (rev6). */
export const MAX_TURN_IMAGES = 4
export const MAX_TURN_IMAGE_BYTES = 10 * 1024 * 1024

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false
  const v = value.toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

/** Feature flag (spec B1): `LI_TUI_PROMPT_INJECT=1` enables TUI routing; default off. */
export function isTuiPromptInjectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnvFlag(env[TUI_PROMPT_INJECT_ENV])
}

/** The slice of BridgeClient the router needs (structural, for tests). */
export interface BridgeClientLike {
  probeForMutation(sessionFile: string): Promise<ProbeResult>
  prompt(req: OwnerPromptRequest): Promise<PromptOutcome>
  abort(req: OwnerAbortRequest): Promise<{ accepted: true }>
  /** Optional pre-probe dedupe peek; absent on test stubs = skip the pre-check. */
  peekPrompt?(sessionFile: string, callerNamespace: string, requestId: string): Promise<PromptPeek | undefined>
}

export interface ImageBytes {
  bytes: Uint8Array
  name: string
  mime?: string
}

export interface TurnRouterDeps {
  bridge?: BridgeClientLike
  enabled?: () => boolean
  /** Read one referenced image wherever it currently lives (host attachment dir, disk, …). */
  readImageBytes: (path: string) => Promise<ImageBytes | null>
  /** Copy normalized bytes into the bridge-advertised attachment store; resolves to the stored path. */
  writeAttachment: (bytes: Uint8Array, name: string, dir: string) => Promise<string>
  /**
   * Cross-process mutation fence coordinates (SDK identity guard + lease
   * registry under the agent dir). When wired, `runMutationFenced` holds the
   * guard across the mutation and re-probes inside it; when absent, fenced
   * mutations degrade to probe+lock only (test doubles / unwired hosts).
   */
  resolveSessionFence?: (sessionFile: string) => ForeignLeaseCheckInput | undefined
}

/** Standard fence resolver: SDK-compatible transcript hash + the active agent dir. */
export function agentDirSessionFenceResolver(
  agentDir: () => string | undefined,
): (sessionFile: string) => ForeignLeaseCheckInput | undefined {
  return (sessionFile: string) => {
    const dir = agentDir()
    return dir ? { pathHash: canonicalTranscriptPathHashSync(sessionFile), agentDir: dir } : undefined
  }
}

export interface TrySendInput {
  sessionFile: string
  requestId: string
  mode: OwnerPromptMode
  text: string
  callerNamespace?: string
  /** Gateway: the client declared `clientCaps:["tuiInject"]`. Desktop IPC: always true (same process). */
  clientCap: boolean
  authorize?: (req: OwnerPromptRequest) => void | Promise<void>
  /** Project root for resolving explicit relative `@image` references (gateway passes its authorized projectId). */
  imageBaseDir?: string
}

export type TrySendResult =
  | { routed: false }
  | { routed: true; outcome: PromptOutcome; images: BridgeImageRef[] }

export interface TryAbortInput {
  sessionFile: string
  requestId?: string
  callerNamespace?: string
  clientCap: boolean
  authorize?: (req: OwnerAbortRequest) => void | Promise<void>
}

export type TryAbortResult = { routed: false } | { routed: true }

const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|bmp|avif|heic|heix|heif|tiff?)$/i
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  heic: 'image/heic',
  heix: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
}

export function guessImageMime(nameOrPath: string): string | undefined {
  const ext = nameOrPath.slice(nameOrPath.lastIndexOf('.') + 1).toLowerCase()
  return IMAGE_MIME_BY_EXT[ext]
}

function isImagePath(candidate: string): boolean {
  return IMAGE_EXTENSIONS.test(candidate)
}

/** Absolute host paths only — a bare relative filename in prose is not an attachment reference we may copy. */
function isAbsoluteHostPath(candidate: string): boolean {
  return (
    /^[a-zA-Z]:[\\/]/.test(candidate) ||
    candidate.startsWith('\\\\') ||
    candidate.startsWith('/') ||
    basename(candidate).startsWith('pi-clipboard-')
  )
}

function cleanCandidate(raw: string): string {
  let value = raw.trim()
  value = value.replace(/^[('"']+/, '')
  value = value.replace(/^@/, '')
  value = value.replace(/["']$/, '')
  // Line-ref suffixes (`@file.png:12-20`) belong to code references, not the file itself.
  value = value.replace(/:\d+(?:-\d+)?$/, (suffix) => (isImagePath(value.slice(0, -suffix.length)) ? '' : suffix))
  return value.replace(/[.,;:!?)\]}>]+$/, '')
}

export interface ImageReferences {
  /** Absolute host paths (quoted, bare clipboard temps — incl. spaced ones). */
  absolute: string[]
  /** Explicit `@relative.png` attachment references (never bare prose mentions). */
  explicitRelative: string[]
}

/**
 * Extract image file references from prompt text, in order, de-duplicated.
 * Recognizes the shapes the current clients actually emit: quoted
 * `@"C:/path with space.png"`, `@C:/path.png`, and bare clipboard temp paths
 * (`segmentsToPromptPayload` in the desktop composer emits those unquoted —
 * a spaced userData dir breaks naive whitespace tokenization, so spaced
 * `pi-clipboard-` paths get their own pass). Bare relative mentions
 * ("diagram.png") are prose and stay text; an explicit `@relative.png` is an
 * attachment reference the caller must resolve or definitively reject —
 * silently forwarding it text-only would lose the image without a trace.
 */
export function extractImageReferences(text: string): ImageReferences {
  const found: Array<{ candidate: string; index: number; explicit: boolean; spanEnd?: number }> = []
  for (const match of text.matchAll(/@"([^"]+)"/g)) {
    found.push({ candidate: match[1], index: match.index, explicit: true, spanEnd: match.index + match[0].length })
  }
  // Bare clipboard paths may contain spaces (userData under "John Smith"). Anchor on each
  // `pi-clipboard-….<ext>` occurrence in the quote-masked text, then extend left to the last
  // path-start marker (drive letter / UNC / leading slash right after whitespace or a quote)
  // at or before the anchor — so a preceding absolute path on the same line can never be
  // swallowed into the clipboard candidate.
  const masked = text.replace(/@"[^"]+"/g, (span) => span.replace(/[^\r\n]/g, ' '))
  const pathStarts: number[] = []
  for (const marker of masked.matchAll(/(?:[A-Za-z]:[\\/]|\\\\|\/|$)/g)) {
    const idx = marker.index
    if (idx === 0 || /[\s"'(@]/.test(masked[idx - 1])) pathStarts.push(idx)
  }
  for (const anchor of masked.matchAll(/pi-clipboard-[^\r\n]*?\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heix|heif|tiff?)(?![\w])/gi)) {
    const extEnd = anchor.index + anchor[0].length
    let start: number | undefined
    for (const candidate of pathStarts) {
      if (candidate <= anchor.index) start = candidate
      else break
    }
    if (start === undefined) continue
    const candidate = text.slice(start, extEnd)
    if (candidate.includes('"') || candidate.includes('\n')) continue
    found.push({ candidate, index: start, explicit: false, spanEnd: extEnd })
  }
  for (const match of text.matchAll(/\S+/g)) {
    const token = match[0]
    found.push({ candidate: token.startsWith('@') ? token.slice(1) : token, index: match.index, explicit: token.startsWith('@') })
  }
  found.sort((a, b) => a.index - b.index)
  const absolute: string[] = []
  const explicitRelative: string[] = []
  const seenAbsolute = new Set<string>()
  const seenRelative = new Set<string>()
  const acceptedSpans: Array<{ start: number; end: number; path: string }> = []
  for (const { candidate: raw, explicit, index, spanEnd } of found) {
    const candidate = cleanCandidate(raw)
    if (!candidate || !isImagePath(candidate)) continue
    // Suppress fragments inside an already-accepted quoted/spaced span — by position, not
    // substring, so a legitimately nested path elsewhere survives. Applies to BOTH branches:
    // a token inside @"/tmp/my @frag.png" must not become a spurious relative attachment.
    if (acceptedSpans.some((span) => index >= span.start && index < span.end && candidate !== span.path)) continue
    if (isAbsoluteHostPath(candidate)) {
      if (seenAbsolute.has(candidate)) {
        // Repeated span: still record it, or inner tokens of THIS occurrence leak as fragments.
        if (spanEnd !== undefined) acceptedSpans.push({ start: index, end: spanEnd, path: candidate })
        continue
      }
      seenAbsolute.add(candidate)
      absolute.push(candidate)
      if (spanEnd !== undefined) acceptedSpans.push({ start: index, end: spanEnd, path: candidate })
    } else if (explicit && !seenRelative.has(candidate)) {
      seenRelative.add(candidate)
      explicitRelative.push(candidate)
      if (spanEnd !== undefined) acceptedSpans.push({ start: index, end: spanEnd, path: candidate })
    } else if (explicit && spanEnd !== undefined) {
      // Repeated relative span: record it too, or its inner tokens leak as fragments.
      acceptedSpans.push({ start: index, end: spanEnd, path: candidate })
    }
  }
  return { absolute, explicitRelative }
}

export function extractImagePaths(text: string): string[] {
  return extractImageReferences(text).absolute
}

/** Magic-byte image sniff: the declared extension alone is not proof the bytes are an image. */
export function sniffImageMime(bytes: Uint8Array): string | undefined {
  const ascii = (from: number, to: number): string => Buffer.from(bytes.subarray(from, to)).toString('ascii')
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif'
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 4 && ascii(0, 2) === 'BM') return 'image/bmp'
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))) return 'image/tiff'
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
    // ISO-BMFF: major brand at 8..12, minor version at 12..16 (NOT a brand), compatible brands follow.
    const boxSize = bytes[0] * 2 ** 24 + bytes[1] * 2 ** 16 + bytes[2] * 2 ** 8 + bytes[3]
    const brands: string[] = []
    const limit = Math.min(bytes.length, boxSize > 0 ? boxSize : bytes.length)
    for (let off = 8; off + 4 <= limit; off += 4) {
      if (off === 12) continue
      brands.push(ascii(off, off + 4))
    }
    if (brands.some((b) => b === 'avif' || b === 'avis')) return 'image/avif'
    if (brands.some((b) => b === 'heic' || b === 'heix' || b === 'hevc' || b === 'heim' || b === 'heis' || b === 'hevm' || b === 'hevx' || b === 'hevs')) return 'image/heic'
    // mif1/mif2/msf1 are generic HEIF brands — they do not prove an HEVC codec.
    if (brands.some((b) => b === 'mif1' || b === 'mif2' || b === 'msf1')) return 'image/heif'
  }
  return undefined
}

function mutationRefused(probe: ProbeResult): BridgeClientError {
  return new BridgeClientError(
    'not_supported',
    `session is owned by the Li TUI${probe.sessionId ? ` (${probe.sessionId})` : ''}; mutation is not supported while TUI-owned`,
  )
}

/** Real path or null when it cannot be resolved (missing/permission). */
function canonicalPathOrNull(p: string): string | null {
  try {
    return realpathSync(resolve(p))
  } catch {
    return null
  }
}

/** Containment on canonical paths (symlinks/junctions already resolved). */
function isInsideCanonicalDir(fileCanon: string, dirCanon: string): boolean {
  const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)
  const root = norm(dirCanon.endsWith(sep) ? dirCanon : dirCanon + sep)
  return norm(fileCanon).startsWith(root)
}

type StoredVerify =
  | { status: 'ok'; sha256: string; size: number }
  | { status: 'mismatch' | 'escape' | 'missing' }

/**
 * Re-read a stored attachment's REAL bytes and classify it against the store:
 * `escape` = canonical path resolves outside the store (symlink/junction),
 * `missing` = gone/unreadable, `ok` = sha256/size recomputed from disk bytes.
 */
async function verifyStoredBytes(path: string, storeCanon: string | null): Promise<StoredVerify> {
  // No-follow on the ORIGINAL path first: a symlink destination is refused
  // even when its target sits inside the store (host contract; the SDK
  // receiver re-checks containment+sha before admission regardless).
  let lst
  try {
    lst = lstatSync(path)
  } catch {
    return { status: 'missing' }
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { status: 'escape' }
  const canon = canonicalPathOrNull(path)
  if (!canon) return { status: 'missing' }
  if (!storeCanon || !isInsideCanonicalDir(canon, storeCanon)) return { status: 'escape' }
  let bytes: Buffer
  let fd: number | undefined
  try {
    fd = openSync(canon, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    if (!fstatSync(fd).isFile()) return { status: 'escape' }
    bytes = readFileSync(fd)
  } catch {
    return { status: 'missing' }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return { status: 'ok', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
}

function isInsideDir(filePath: string, dir: string): boolean {
  const root = resolve(dir)
  const target = resolve(filePath)
  const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)
  const prefix = norm(root.endsWith(sep) ? root : root + sep)
  return norm(target).startsWith(prefix)
}

/** Default disk reader for image references outside the host attachment dir. */
export async function readImageFileBytes(path: string): Promise<ImageBytes | null> {
  try {
    const st = await stat(path)
    if (!st.isFile() || st.size > MAX_TURN_IMAGE_BYTES) return null
    const bytes = await readFile(path)
    return { bytes, name: basename(path), mime: guessImageMime(path) }
  } catch {
    return null
  }
}

/** Default store writer (gateway fallback when the host port has no store writer). */
export async function writeAttachmentFile(bytes: Uint8Array, name: string, dir: string): Promise<string> {
  const normalized = (name || 'image').normalize('NFC').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^\.+/, '') || 'image'
  const deterministic = normalized.startsWith('pi-clipboard-')
  // Cap at 80 chars preserving the deterministic prefix; short names pass through unchanged.
  const safe = deterministic
    ? (normalized.length <= 80 ? normalized : normalized.slice(0, 13) + normalized.slice(-67))
    : normalized.slice(-80)
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, deterministic ? safe : `pi-clipboard-${randomUUID().slice(0, 8)}-${safe}`)
  // Atomic publish (temp + rename): readers never observe a partially written file.
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tmpPath, bytes)
  await rename(tmpPath, filePath)
  return filePath
}

let sharedBridge: BridgeClient | undefined

/** The one process-wide bridge client: the TUI bridge is exclusive, so gateway + IPC must share it. */
export function getSharedBridgeClient(): BridgeClient {
  sharedBridge ??= new BridgeClient()
  return sharedBridge
}

export function resetSharedBridgeClientForTest(): void {
  sharedBridge?.close()
  sharedBridge = undefined
}

export class TurnRouter {
  private readonly deps: TurnRouterDeps
  /** source+sha → store-copy entry; in-flight promises are shared and never evicted (fingerprint stability). */
  private readonly imageDestCache = new Map<string, { promise: Promise<BridgeImageRef>; settled: boolean; ref?: BridgeImageRef }>()
  /** Per-session mutation serialization: guard checks for one session never interleave. */
  private readonly mutationLocks = new Map<string, Promise<void>>()

  constructor(deps: TurnRouterDeps) {
    this.deps = deps
  }

  enabled(): boolean {
    return this.deps.enabled ? this.deps.enabled() : isTuiPromptInjectEnabled()
  }

  private bridge(): BridgeClientLike {
    return this.deps.bridge ?? getSharedBridgeClient()
  }

  /** Mutation-grade ownership check (matrix guards, IPC dequeue/killWorker). */
  async isTuiOwned(sessionFile: string): Promise<boolean> {
    if (!this.enabled()) return false
    const probe = await this.bridge().probeForMutation(sessionFile)
    return probe.state === 'verified-owner'
  }

  /**
   * Run a session mutation (`turn.rewind`, `model.set`, …) only when the
   * session is NOT verified TUI-owned. Mutations for one session are
   * serialized through a per-session lock, and the operation is invoked
   * synchronously in the same continuation as the final probe check — no
   * await sits between check and dispatch.
   *
   * This guard is host-process-local: the port operation below is async, and
   * a TUI in another process claiming the lease after our probe is NOT
   * excluded by the lock alone. Cross-process fencing exists at the points
   * that write without a downstream SDK lease check — `capability.set`
   * (gateway RPC + host impl) and IPC dequeue go through
   * {@link runMutationFenced}, which holds the SDK identity guard across the
   * side effect and re-probes inside it; `renamePiSessionOnDisk` and the
   * Electron `fork` adapter re-check ownership at the point of mutation
   * (their SessionManager writes bypass the lease). Worker-bound operations
   * re-enter the SDK open-lease (`writer_conflict`) when the TUI owns the
   * session — that downstream fence is their cross-process guarantee.
   */
  async runMutation<T>(sessionFile: string, op: () => Promise<T>): Promise<T> {
    if (!this.enabled()) return op()
    return this.withMutationLock(sessionFile, async () => {
      const probe = await this.bridge().probeForMutation(sessionFile)
      if (probe.state === 'verified-owner') {
        throw new BridgeClientError(
          'not_supported',
          `session is owned by the Li TUI${probe.sessionId ? ` (${probe.sessionId})` : ''}; mutation is not supported while TUI-owned`,
        )
      }
      return op()
    })
  }

  /**
   * Like {@link runMutation}, plus a cross-process fence held ACROSS the whole
   * operation: probe → acquire the SDK identity guard (refuses when a foreign
   * live lease already owns the transcript) → re-probe inside the guard →
   * run `op` → release. The TUI's lease claim serializes on the same guard
   * in the SDK registry, so a claim landing after the first probe still
   * refuses the mutation instead of racing the side effect. Sites whose
   * writes bypass the SDK open-lease (capability config, IPC dequeue) must
   * use this; host-process serialization alone is not a fence.
   */
  async runMutationFenced<T>(sessionFile: string, op: () => Promise<T>): Promise<T> {
    if (!this.enabled()) return op()
    return this.withMutationLock(sessionFile, async () => {
      const probe = await this.bridge().probeForMutation(sessionFile)
      if (probe.state === 'verified-owner') throw mutationRefused(probe)
      const fence = this.deps.resolveSessionFence?.(sessionFile)
      if (!fence) {
        // Fail closed: without a cross-process fence the ownership probe
        // cannot be held across the mutation. Production wirings always
        // supply a resolver; never run the op unfenced.
        throw new BridgeClientError('not_supported', 'cross-process fence unavailable for mutation')
      }
      const guarded = await withForeignLeaseGuardAsync(fence, async () => {
        // Re-probe inside the fence: a claim that landed between the outer
        // probe and guard acquisition is caught here, before any side effect.
        const inner = await this.bridge().probeForMutation(sessionFile)
        if (inner.state === 'verified-owner') throw mutationRefused(inner)
        return op()
      })
      if (!guarded.ok) {
        throw new BridgeClientError('not_supported', `session is owned by another writer (cross-process fence): ${guarded.message}`)
      }
      return guarded.value
    })
  }

  private withMutationLock<T>(sessionFile: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.mutationLocks.get(sessionFile) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolveRelease) => { release = resolveRelease })
    const chained = previous.then(() => current)
    this.mutationLocks.set(sessionFile, chained)
    return previous.then(fn).finally(() => {
      release()
      if (this.mutationLocks.get(sessionFile) === chained) this.mutationLocks.delete(sessionFile)
    })
  }

  /** Copy every referenced image into the advertised store and build bridge refs. */
  async normalizeImages(text: string, attachmentStoreDir: string | undefined, imageBaseDir?: string): Promise<BridgeImageRef[]> {
    const refs = extractImageReferences(text)
    const paths: string[] = [...refs.absolute]
    if (refs.explicitRelative.length > 0) {
      if (!imageBaseDir) {
        throw new BridgeClientError(
          'invalid_request',
          `relative image attachment cannot be resolved on a TUI-owned session: ${refs.explicitRelative.join(', ')}`,
        )
      }
      for (const rel of refs.explicitRelative) paths.push(resolve(imageBaseDir, rel))
    }
    if (paths.length === 0) return []
    if (paths.length > MAX_TURN_IMAGES) {
      throw new BridgeClientError('invalid_request', `too many images in one turn (${paths.length} > ${MAX_TURN_IMAGES})`)
    }
    if (!attachmentStoreDir) {
      throw new BridgeClientError('invalid_request', 'owner bridge did not advertise an attachment store')
    }
    // Canonical store root for every containment/verification check below: the
    // bridge only reads refs inside its store, and lexical prefix checks do
    // not stop symlink/junction escapes out of it.
    await mkdir(attachmentStoreDir, { recursive: true }).catch(() => undefined)
    const storeCanon = canonicalPathOrNull(attachmentStoreDir)
    const out: BridgeImageRef[] = []
    for (const sourcePath of paths) {
      const got = await this.deps.readImageBytes(sourcePath)
      if (!got || got.bytes.length === 0) {
        throw new BridgeClientError('invalid_request', `image attachment is unavailable: ${sourcePath}`)
      }
      if (got.bytes.length > MAX_TURN_IMAGE_BYTES) {
        throw new BridgeClientError('invalid_request', `image attachment exceeds ${MAX_TURN_IMAGE_BYTES} bytes: ${sourcePath}`)
      }
      const declared = guessImageMime(got.name || sourcePath) ?? guessImageMime(sourcePath) ?? got.mime
      const sniffed = sniffImageMime(got.bytes)
      if (!sniffed || (declared && sniffed !== declared)) {
        throw new BridgeClientError('invalid_request', `attachment bytes are not a valid image (signature mismatch): ${sourcePath}`)
      }
      const sha256 = createHash('sha256').update(got.bytes).digest('hex')
      const cacheKey = `${attachmentStoreDir}|${resolve(sourcePath)}|${sha256}`
      let entry = this.imageDestCache.get(cacheKey)
      let wasSettledHit = false
      if (entry?.settled && entry.ref) {
        if (!existsSync(entry.ref.path)) {
          this.imageDestCache.delete(cacheKey)
          entry = undefined
        } else {
          wasSettledHit = true
        }
      }
      if (!entry) {
        const promise = (async (): Promise<BridgeImageRef> => {
          // Already in the store? Canonical containment only — a lexical path
          // inside the store whose symlink target escapes it is NOT in-store.
          const sourceCanon = canonicalPathOrNull(sourcePath)
          if (sourceCanon && storeCanon && isInsideCanonicalDir(sourceCanon, storeCanon)) {
            const v = await verifyStoredBytes(sourcePath, storeCanon)
            if (v.status !== 'ok' || v.sha256 !== sha256 || v.size !== got.bytes.length) {
              throw new BridgeClientError('invalid_request', `stored attachment failed verification: ${sourcePath}`)
            }
            return { path: resolve(sourcePath), sha256, mime: sniffed, size: got.bytes.length }
          }
          // Deterministic dest name from the content hash: even if the in-process cache entry
          // was evicted, a later copy lands on the same path (bridge fingerprint stability).
          // Total length stays ≤76 so writer-side 80-char sanitization never cuts the prefix.
          const safeBase = (got.name || basename(sourcePath)).normalize('NFC').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^\.+/, '').slice(-47) || 'image'
          const destName = `pi-clipboard-${sha256.slice(0, 16)}-${safeBase}`
          const destPath = join(attachmentStoreDir, destName)
          if (existsSync(destPath)) {
            // Never trust a pre-existing dest by name alone: recompute its real
            // bytes. Escape (symlink out of the store) is fail-closed; a byte
            // mismatch falls through to an atomic overwrite with the source bytes.
            const existing = await verifyStoredBytes(destPath, storeCanon)
            if (existing.status === 'escape') {
              throw new BridgeClientError('invalid_request', `attachment dest resolves outside the bridge store: ${destName}`)
            }
            if (existing.status === 'ok' && existing.sha256 === sha256 && existing.size === got.bytes.length) {
              return { path: destPath, sha256, mime: sniffed, size: got.bytes.length }
            }
          }
          const storedPath = await this.deps.writeAttachment(got.bytes, destName, attachmentStoreDir)
          // SHA/size forwarded to the bridge are recomputed from the bytes
          // actually published in the store — never from the pre-copy buffer.
          const v = await verifyStoredBytes(storedPath, storeCanon)
          if (v.status !== 'ok' || v.sha256 !== sha256 || v.size !== got.bytes.length) {
            throw new BridgeClientError('invalid_request', `stored attachment failed post-write verification: ${destName}`)
          }
          return { path: storedPath, sha256, mime: sniffed, size: got.bytes.length }
        })()
        entry = { promise, settled: false }
        this.imageDestCache.set(cacheKey, entry)
        promise.then(
          (ref) => { entry!.settled = true; entry!.ref = ref },
          () => { if (this.imageDestCache.get(cacheKey) === entry) this.imageDestCache.delete(cacheKey) },
        )
        if (this.imageDestCache.size > 64) {
          for (const oldestKey of this.imageDestCache.keys()) {
            if (oldestKey === cacheKey) continue
            const oldest = this.imageDestCache.get(oldestKey)
            if (oldest?.settled) { this.imageDestCache.delete(oldestKey); break }
          }
        }
      }
      const ref = await entry.promise
      if (wasSettledHit) {
        // Cache hit: the file may have been replaced/tampered since publish.
        // Re-read the real store bytes and refuse to forward a stale ref.
        const v = await verifyStoredBytes(ref.path, storeCanon)
        const bad =
          v.status === 'escape' ||
          v.status === 'missing' ||
          (v.status === 'ok' && (v.sha256 !== ref.sha256 || v.size !== ref.size))
        if (bad) {
          this.imageDestCache.delete(cacheKey)
          throw new BridgeClientError('invalid_request', `cached attachment failed verification (store contents changed): ${ref.path}`)
        }
      }
      out.push(ref)
    }
    return out
  }

  /**
   * Try to route one prompt/steer/followUp to the TUI owner. `{ routed: false }`
   * means "nothing was sent — run the legacy path". Definitive bridge outcomes
   * (admitted, busy, slash, unknown, …) throw or return routed; they never
   * silently degrade into a worker send.
   */
  async trySend(input: TrySendInput): Promise<TrySendResult> {
    if (!this.enabled() || !input.clientCap) return { routed: false }
    // Real authorization first — before probing, before any dedupe lookup.
    if (input.authorize) await input.authorize(preliminaryPromptReq(input))
    const namespace = input.callerNamespace ?? 'host'
    // A request id we already SENT must never fall back to the worker path, even if the
    // bridge has since vanished (probe would say absent): the TUI may have committed it.
    // In-flight duplicates settle-wait here too — falling through to the probe gate before
    // the first call settles could re-send the same turn into the worker.
    let prior = await this.bridge().peekPrompt?.(input.sessionFile, namespace, input.requestId).catch(() => undefined)
    if (prior?.state === 'in-flight') prior = await this.settlePeek(input.sessionFile, namespace, input.requestId)
    if (prior) {
      if (prior.state === 'unknown') {
        throw new BridgeClientError('unknown_state', 'request outcome is unknown (already sent once); not resending')
      }
      if (prior.state === 'in-flight') {
        // settlePeek only returns settled states (it throws past budget); defensive guard.
        throw new BridgeClientError('unknown_state', 'duplicate request still in flight; outcome not yet knowable, not resending')
      }
      // Replay only for the SAME payload: peek shortcuts must not bypass the fingerprint
      // check BridgeClient.prompt would do (spec B3). Mode/text/sha list must match.
      await this.assertPeekMatches(input, prior.snapshot)
      if (prior.state === 'admitted') return { routed: true, outcome: prior.outcome, images: [] }
      throw new BridgeClientError(prior.code, prior.message)
    }
    let probe = await this.bridge().probeForMutation(input.sessionFile)
    if (probe.state === 'unverified' && probe.reason?.includes('deadline')) {
      // Transient load can starve the first (cold-identity) probe past its
      // budget while the abandoned identity read still warms the cache;
      // one bounded retry turns that into a verified-owner instead of a
      // misleading legacy fallback (T10 UAT 2026-12-13).
      await new Promise((resolve) => setTimeout(resolve, 250))
      probe = await this.bridge().probeForMutation(input.sessionFile)
    }
    if (probe.state !== 'verified-owner') return { routed: false }
    const images = await this.normalizeImages(input.text, probe.attachmentStoreDir, input.imageBaseDir)
    const req: OwnerPromptRequest = {
      sessionFile: input.sessionFile,
      requestId: input.requestId,
      mode: input.mode,
      text: input.text,
      ...(input.callerNamespace ? { callerNamespace: input.callerNamespace } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(input.authorize ? { authorize: input.authorize } : {}),
    }
    try {
      const outcome = await this.bridge().prompt(req)
      return { routed: true, outcome, images }
    } catch (err) {
      // Never-sent (probe gate lost a race inside the client): legacy path is safe.
      if (err instanceof BridgeClientError && err.code === 'owner_unavailable' && err.probeState) {
        return { routed: false }
      }
      throw err
    }
  }

  /** Poll peek until an in-flight duplicate settles (bounded). Fail-closed: once in-flight was
   *  observed, an unreadable/vanished entry is unknown_state — never a legacy fallback. */
  private async settlePeek(sessionFile: string, namespace: string, requestId: string): Promise<PromptPeek | undefined> {
    const deadline = Date.now() + 20_000
    for (;;) {
      const current = await this.bridge().peekPrompt?.(sessionFile, namespace, requestId).catch(() => undefined)
      if (!current) {
        throw new BridgeClientError('unknown_state', 'in-flight request outcome became unreadable; not resending')
      }
      if (current.state !== 'in-flight') return current
      if (Date.now() >= deadline) {
        throw new BridgeClientError('unknown_state', 'duplicate request still in flight; outcome not yet knowable, not resending')
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  /** Verify a peeked prior entry describes THIS payload (mode + text + ordered image shas). */
  private async assertPeekMatches(input: TrySendInput, snapshot: PromptSnapshot): Promise<void> {
    const mismatch = (): BridgeClientError =>
      new BridgeClientError('invalid_request', 'requestId reused with a different payload fingerprint')
    if (input.mode !== snapshot.mode || input.text !== snapshot.text) throw mismatch()
    const newShas = await this.sourceImageShas(input)
    const oldShas = snapshot.images.map((img) => img.sha256)
    if (JSON.stringify(newShas) !== JSON.stringify(oldShas)) throw mismatch()
  }

  /** Ordered sha256 list of the images this text references (read-only; resolves relatives like normalizeImages). */
  private async sourceImageShas(input: TrySendInput): Promise<Array<string | null>> {
    const refs = extractImageReferences(input.text)
    const paths: string[] = [...refs.absolute]
    if (refs.explicitRelative.length > 0) {
      if (!input.imageBaseDir) return refs.explicitRelative.map(() => null)
      for (const rel of refs.explicitRelative) paths.push(resolve(input.imageBaseDir, rel))
    }
    const shas: Array<string | null> = []
    for (const path of paths) {
      const got = await this.deps.readImageBytes(path).catch(() => null)
      shas.push(got ? createHash('sha256').update(got.bytes).digest('hex') : null)
    }
    return shas
  }

  /** Try to route one abort signal to the TUI owner. Same never-sent fallback rule as trySend. */
  async tryAbort(input: TryAbortInput): Promise<TryAbortResult> {
    if (!this.enabled() || !input.clientCap) return { routed: false }
    if (input.authorize) await input.authorize(preliminaryAbortReq(input))
    let probe = await this.bridge().probeForMutation(input.sessionFile)
    if (probe.state === 'unverified' && probe.reason?.includes('deadline')) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      probe = await this.bridge().probeForMutation(input.sessionFile)
    }
    if (probe.state !== 'verified-owner') return { routed: false }
    const req: OwnerAbortRequest = {
      sessionFile: input.sessionFile,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.authorize ? { authorize: input.authorize } : {}),
    }
    try {
      await this.bridge().abort(req)
      return { routed: true }
    } catch (err) {
      if (err instanceof BridgeClientError && err.code === 'owner_unavailable' && err.probeState) {
        return { routed: false }
      }
      throw err
    }
  }
}

function preliminaryPromptReq(input: TrySendInput): OwnerPromptRequest {
  return {
    sessionFile: input.sessionFile,
    requestId: input.requestId,
    mode: input.mode,
    text: input.text,
    ...(input.callerNamespace ? { callerNamespace: input.callerNamespace } : {}),
  }
}

function preliminaryAbortReq(input: TryAbortInput): OwnerAbortRequest {
  return {
    sessionFile: input.sessionFile,
    ...(input.requestId ? { requestId: input.requestId } : {}),
  }
}

/**
 * Router wired to a gateway host port: uploads are read back through the port
 * (host attachment dir), arbitrary desktop file paths through disk, and the
 * store copy goes through the port's store writer when it has one (the
 * Electron adapter bridges to `writeRemoteAttachment`).
 */
export function createPortTurnRouter(
  port: Pick<RemoteHostPort, 'readAttachment' | 'writeAttachmentToDir'>,
  bridge?: BridgeClientLike,
  deps?: { resolveSessionFence?: TurnRouterDeps['resolveSessionFence'] },
): TurnRouter {
  return new TurnRouter({
    ...(bridge ? { bridge } : {}),
    ...(deps?.resolveSessionFence ? { resolveSessionFence: deps.resolveSessionFence } : {}),
    readImageBytes: async (path) => {
      const attached = await port.readAttachment(path).catch(() => null)
      if (attached) return { bytes: attached.bytes, name: basename(path), mime: attached.mime }
      return readImageFileBytes(path)
    },
    writeAttachment: (bytes, name, dir) =>
      port.writeAttachmentToDir ? port.writeAttachmentToDir(bytes, name, dir) : writeAttachmentFile(bytes, name, dir),
  })
}
