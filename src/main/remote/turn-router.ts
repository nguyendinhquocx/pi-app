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
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import type { RemoteHostPort } from './host-port'
import {
  BridgeClient,
  BridgeClientError,
  type BridgeImageRef,
  type OwnerAbortRequest,
  type OwnerPromptMode,
  type OwnerPromptRequest,
  type ProbeResult,
  type PromptOutcome,
  type PromptPeek,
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

const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|bmp|avif)$/i
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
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
  value = value.replace(/^["']|["']$/g, '')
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
  const found: Array<{ candidate: string; index: number; explicit: boolean }> = []
  for (const match of text.matchAll(/@"([^"]+)"/g)) {
    found.push({ candidate: match[1], index: match.index, explicit: true })
  }
  // Bare clipboard paths may contain spaces (userData under "John Smith"); match minimal-to-extension.
  // Quoted spans are masked out first so a spaced quoted path plus a later clipboard path on the
  // same line can never merge into one bogus candidate.
  const masked = text.replace(/@"[^"]+"/g, (span) => span.replace(/[^\r\n]/g, ' '))
  for (const match of masked.matchAll(/(?<=[\s"'(]|^)(?:[A-Za-z]:[\\/]|\\\\|\/)\S*[^\r\n]*?pi-clipboard-[^\r\n]*?\.(?:png|jpe?g|webp|gif|bmp|avif)(?![\w])/gi)) {
    found.push({ candidate: match[0], index: match.index, explicit: false })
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
  for (const { candidate: raw, explicit } of found) {
    const candidate = cleanCandidate(raw)
    if (!candidate || !isImagePath(candidate)) continue
    if (isAbsoluteHostPath(candidate)) {
      // Suppress fragments of an already-collected spaced path ("Smith\\pi-clipboard-x.png").
      if (seenAbsolute.has(candidate) || absolute.some((existing) => existing.includes(candidate))) continue
      seenAbsolute.add(candidate)
      absolute.push(candidate)
    } else if (explicit && !seenRelative.has(candidate)) {
      seenRelative.add(candidate)
      explicitRelative.push(candidate)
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
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && (ascii(0, 4) === 'GIF8')) return 'image/gif'
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 2 && ascii(0, 2) === 'BM') return 'image/bmp'
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) return 'image/avif'
  return undefined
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
  const safe = (name || 'image').normalize('NFC').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^\.+/, '').slice(-80) || 'image'
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, `pi-clipboard-${randomUUID().slice(0, 8)}-${safe}`)
  await writeFile(filePath, bytes)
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
  /** source+sha → stored ref, so a duplicate request reuses the same store path (bridge fingerprint stability). */
  private readonly imageDestCache = new Map<string, BridgeImageRef>()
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
   * Residual (stated plainly): the port operation itself is async, so a TUI
   * taking ownership *during* the operation cannot be fenced by this guard
   * alone. The second fence is downstream: worker-bound operations re-enter
   * the SDK open-lease (`writer_conflict`) when the TUI owns the session,
   * and `session.rename` surfaces the same typed conflict. The file-level
   * `fork` read is the known theoretical residue (snapshot read while the
   * TUI appends); it never writes the owned transcript.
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
      const cached = this.imageDestCache.get(cacheKey)
      if (cached && existsSync(cached.path)) {
        out.push(cached)
        continue
      }
      const storedPath = isInsideDir(sourcePath, attachmentStoreDir)
        ? resolve(sourcePath)
        : await this.deps.writeAttachment(got.bytes, got.name || basename(sourcePath), attachmentStoreDir)
      const ref: BridgeImageRef = { path: storedPath, sha256, mime: sniffed, size: got.bytes.length }
      this.imageDestCache.set(cacheKey, ref)
      if (this.imageDestCache.size > 64) {
        const oldest = this.imageDestCache.keys().next().value as string
        this.imageDestCache.delete(oldest)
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
    const prior = await this.bridge().peekPrompt?.(input.sessionFile, namespace, input.requestId).catch(() => undefined)
    if (prior) {
      if (prior.state === 'unknown') {
        throw new BridgeClientError('unknown_state', 'request outcome is unknown (already sent once); not resending')
      }
      if (prior.state === 'admitted') return { routed: true, outcome: prior.outcome, images: [] }
      if (prior.state === 'failed') throw new BridgeClientError(prior.code, prior.message)
      // in-flight: fall through — bridge.prompt settle-waits on the first call's outcome.
    }
    const probe = await this.bridge().probeForMutation(input.sessionFile)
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

  /** Try to route one abort signal to the TUI owner. Same never-sent fallback rule as trySend. */
  async tryAbort(input: TryAbortInput): Promise<TryAbortResult> {
    if (!this.enabled() || !input.clientCap) return { routed: false }
    if (input.authorize) await input.authorize(preliminaryAbortReq(input))
    const probe = await this.bridge().probeForMutation(input.sessionFile)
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
): TurnRouter {
  return new TurnRouter({
    ...(bridge ? { bridge } : {}),
    readImageBytes: async (path) => {
      const attached = await port.readAttachment(path).catch(() => null)
      if (attached) return { bytes: attached.bytes, name: basename(path), mime: attached.mime }
      return readImageFileBytes(path)
    },
    writeAttachment: (bytes, name, dir) =>
      port.writeAttachmentToDir ? port.writeAttachmentToDir(bytes, name, dir) : writeAttachmentFile(bytes, name, dir),
  })
}
