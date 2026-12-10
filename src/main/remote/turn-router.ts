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

/**
 * Extract image file references from prompt text, in order, de-duplicated.
 * Recognizes the shapes the current clients actually emit: quoted
 * `@"C:/path with space.png"`, `@C:/path.png`, and bare clipboard temp paths
 * (`segmentsToPromptPayload` in the desktop composer). Relative prose mentions
 * (e.g. "diagram.png") are deliberately not treated as attachments.
 */
export function extractImagePaths(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string): void => {
    const candidate = cleanCandidate(raw)
    if (!candidate || !isAbsoluteHostPath(candidate) || !isImagePath(candidate) || seen.has(candidate)) return
    seen.add(candidate)
    out.push(candidate)
  }
  for (const match of text.matchAll(/@"([^"]+)"/g)) push(match[1])
  for (const token of text.split(/\s+/)) {
    if (token.startsWith('@')) push(token.slice(1))
    else push(token)
  }
  return out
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
   * session is NOT verified TUI-owned. The probe is mutation-grade and the
   * operation is invoked synchronously in the same continuation as the final
   * check — there is no await between check and dispatch. (An ownership flip
   * landing after dispatch but before the port's own side effect is the
   * documented residual: only the bridge-side fence can close it, and the
   * port operations here are worker/file writes the lease guard re-checks.)
   */
  async runMutation<T>(sessionFile: string, op: () => Promise<T>): Promise<T> {
    if (!this.enabled()) return op()
    const probe = await this.bridge().probeForMutation(sessionFile)
    if (probe.state === 'verified-owner') {
      throw new BridgeClientError(
        'not_supported',
        `session is owned by the Li TUI${probe.sessionId ? ` (${probe.sessionId})` : ''}; mutation is not supported while TUI-owned`,
      )
    }
    return op()
  }

  /** Copy every referenced image into the advertised store and build bridge refs. */
  async normalizeImages(text: string, attachmentStoreDir: string | undefined): Promise<BridgeImageRef[]> {
    const paths = extractImagePaths(text)
    if (paths.length === 0) return []
    if (paths.length > MAX_TURN_IMAGES) {
      throw new BridgeClientError('invalid_request', `too many images in one turn (${paths.length} > ${MAX_TURN_IMAGES})`)
    }
    if (!attachmentStoreDir) {
      throw new BridgeClientError('invalid_request', 'owner bridge did not advertise an attachment store')
    }
    const refs: BridgeImageRef[] = []
    for (const sourcePath of paths) {
      const got = await this.deps.readImageBytes(sourcePath)
      if (!got || got.bytes.length === 0) {
        throw new BridgeClientError('invalid_request', `image attachment is unavailable: ${sourcePath}`)
      }
      if (got.bytes.length > MAX_TURN_IMAGE_BYTES) {
        throw new BridgeClientError('invalid_request', `image attachment exceeds ${MAX_TURN_IMAGE_BYTES} bytes: ${sourcePath}`)
      }
      const mime = guessImageMime(got.name || sourcePath) ?? guessImageMime(sourcePath) ?? got.mime
      if (!mime || !mime.startsWith('image/')) {
        throw new BridgeClientError('invalid_request', `attachment is not an image: ${sourcePath}`)
      }
      const sha256 = createHash('sha256').update(got.bytes).digest('hex')
      const storedPath = isInsideDir(sourcePath, attachmentStoreDir)
        ? resolve(sourcePath)
        : await this.deps.writeAttachment(got.bytes, got.name || basename(sourcePath), attachmentStoreDir)
      refs.push({ path: storedPath, sha256, mime, size: got.bytes.length })
    }
    return refs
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
    const probe = await this.bridge().probeForMutation(input.sessionFile)
    if (probe.state !== 'verified-owner') return { routed: false }
    const images = await this.normalizeImages(input.text, probe.attachmentStoreDir)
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
