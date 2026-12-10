import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BridgeClient,
  BridgeClientError,
  canonicalTranscriptPathHash,
  type ProbeResult,
  type ProcessIdentityProvider,
} from '../tui-bridge-client'
import {
  extractImagePaths,
  readImageFileBytes,
  TurnRouter,
  writeAttachmentFile,
  type TrySendInput,
} from '../turn-router'
import { FakeBridge } from '../testing/fake-bridge'

/**
 * T4 router suite: real BridgeClient against a loopback fake v2 bridge (real
 * sockets + discovery files), router in front. Covers routing decisions,
 * authorize-before-dedupe end-to-end, unknown-is-terminal, image
 * normalization into the advertised store, and the mutation guard.
 */

let tmpDir: string
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
const pngBytes = (label: string): Buffer => Buffer.concat([PNG_SIG, Buffer.from(label)])
const jpegBytes = (label: string): Buffer => Buffer.concat([JPEG_SIG, Buffer.from(label)])
let bridgeDir: string
let storeDir: string
let sessionFile: string
let pathHash: string
let bridge: FakeBridge
let client: BridgeClient
let flagOn: boolean
const identities = new Map<number, string | null>()

const provider: ProcessIdentityProvider = {
  getStartIdentity: vi.fn(async (pid: number) => identities.get(pid) ?? null),
}

function makeRouter(overrides: Partial<ConstructorParameters<typeof TurnRouter>[0]> = {}): TurnRouter {
  return new TurnRouter({
    bridge: client,
    enabled: () => flagOn,
    readImageBytes: (path) => readImageFileBytes(path),
    writeAttachment: (bytes, name, dir) => writeAttachmentFile(bytes, name, dir),
    ...overrides,
  })
}

function sendInput(overrides: Partial<TrySendInput> = {}): TrySendInput {
  return {
    sessionFile,
    requestId: 'req-0001',
    mode: 'prompt',
    text: 'hello tui',
    clientCap: true,
    ...overrides,
  }
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'lix-turn-router-'))
  bridgeDir = join(tmpDir, 'owner-bridge')
  storeDir = join(tmpDir, 'attachment-store')
  await mkdir(bridgeDir, { recursive: true })
  await mkdir(storeDir, { recursive: true })
  sessionFile = join(tmpDir, 'session.jsonl')
  await writeFile(sessionFile, '{"type":"session"}\n', 'utf8')
  pathHash = await canonicalTranscriptPathHash(sessionFile)
  bridge = new FakeBridge()
  bridge.attachmentStoreDir = storeDir
  bridge.statusPathHash = pathHash
  await bridge.start()
  identities.clear()
  identities.set(bridge.pid, bridge.pidStartIdentity)
  flagOn = true
  client = new BridgeClient({ bridgeDir, identityProvider: provider, probeDeadlineMs: 600, ackDeadlineMs: 400 })
})

afterEach(async () => {
  client.close()
  await bridge.stop()
  await rm(tmpDir, { recursive: true, force: true })
})

describe('extractImagePaths', () => {
  it('finds @paths, quoted paths with spaces, and bare clipboard paths; ignores prose and non-images', () => {
    const text = [
      'look at this @C:/shots/a.png and @"D:/my pics/b.jpg" please',
      'bare temp: C:\\Users\\x\\clipboard-images\\pi-clipboard-ab12-shot.webp end',
      'relative mention diagram.png and code @src/main.ts:12-20 stay text',
      'a line-ref @C:/shots/c.png:3-9 is still the image file',
    ].join('\n')
    expect(extractImagePaths(text)).toEqual([
      'C:/shots/a.png',
      'D:/my pics/b.jpg',
      'C:\\Users\\x\\clipboard-images\\pi-clipboard-ab12-shot.webp',
      'C:/shots/c.png:3-9'.replace(/:\d+-\d+$/, ''),
    ])
  })

  it('recognizes parenthesized paths and @-prefixed spaced clipboard paths', () => {
    expect(extractImagePaths('see (/tmp/a.png) and @/John Smith/pi-clipboard-x.png here')).toEqual([
      '/tmp/a.png',
      '/John Smith/pi-clipboard-x.png',
    ])
  })

  it('quoted-span inner @tokens do not leak as relative attachments (incl. repeated spans)', async () => {
    const { extractImageReferences } = await import('../turn-router')
    expect(extractImageReferences('@"/tmp/my @frag.png"')).toEqual({ absolute: ['/tmp/my @frag.png'], explicitRelative: [] })
    expect(extractImageReferences('@"/tmp/my @frag.png" @"/tmp/my @frag.png"')).toEqual({
      absolute: ['/tmp/my @frag.png'],
      explicitRelative: [],
    })
  })

  it('repeated relative quoted spans do not leak inner tokens', async () => {
    const { extractImageReferences } = await import('../turn-router')
    expect(extractImageReferences('@"my @frag.png" @"my @frag.png"')).toEqual({
      absolute: [],
      explicitRelative: ['my @frag.png'],
    })
  })

  it('sniffImageMime rejects AVIF minor-version lookalikes and truncated signatures', async () => {
    const { sniffImageMime } = await import('../turn-router')
    const size = Buffer.alloc(4); size.writeUInt32BE(20, 0)
    // major brand isom, minor version bytes spell 'avif' — must NOT classify as AVIF.
    const fakeAvif = Buffer.concat([size, Buffer.from('ftyp'), Buffer.from('isom'), Buffer.from('avif'), Buffer.from('isom')])
    expect(sniffImageMime(fakeAvif)).toBeUndefined()
    expect(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]))).toBeUndefined()
    expect(sniffImageMime(pngBytes('ok'))).toBe('image/png')
  })

  it('nested substring paths are both kept (span-based fragment suppression)', () => {
    expect(extractImagePaths('/tmp/nested/tmp/a.png /tmp/a.png')).toEqual(['/tmp/nested/tmp/a.png', '/tmp/a.png'])
  })

  it('sniffImageMime maps generic HEIF brands to image/heif, not image/heic', async () => {
    const { sniffImageMime } = await import('../turn-router')
    const size = Buffer.alloc(4); size.writeUInt32BE(24, 0)
    const mif1 = Buffer.concat([size, Buffer.from('ftyp'), Buffer.from('mif1'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1'), Buffer.from('miaf')])
    expect(sniffImageMime(mif1)).toBe('image/heif')
  })

  it('de-duplicates repeated references keeping first order', () => {
    expect(extractImagePaths('@C:/a.png @C:/a.png @"C:/a.png"')).toEqual(['C:/a.png'])
  })
})

describe('routing decisions', () => {
  it('flag off → not routed, bridge never contacted', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    flagOn = false
    const router = makeRouter()
    expect(await router.trySend(sendInput())).toEqual({ routed: false })
    expect(await router.tryAbort({ sessionFile, clientCap: true })).toEqual({ routed: false })
    expect(bridge.prompts).toHaveLength(0)
    expect(bridge.connections).toBe(0)
  })

  it('no client cap → not routed even with flag on and a verified bridge', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    expect(await router.trySend(sendInput({ clientCap: false }))).toEqual({ routed: false })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('no discovery (absent) → not routed (legacy worker path owns the decision)', async () => {
    const router = makeRouter()
    expect(await router.trySend(sendInput())).toEqual({ routed: false })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('unsupported protocol → not routed, never treated as absent-but-forwardable', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash, { protocolVersion: 1 })
    const router = makeRouter()
    expect(await router.trySend(sendInput())).toEqual({ routed: false })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('verified + cap → forwarded with binding and source; outcome surfaces', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    const result = await router.trySend(sendInput({ callerNamespace: 'gateway:dev1' }))
    expect(result.routed).toBe(true)
    if (!result.routed) throw new Error('unreachable')
    expect(result.outcome).toMatchObject({ kind: 'admitted', admissionState: 'scheduled' })
    expect(bridge.prompts).toHaveLength(1)
    const frame = bridge.prompts[0]
    expect(frame).toMatchObject({
      type: 'owner.prompt',
      mode: 'prompt',
      text: 'hello tui',
      source: 'remote-inject',
      binding: { sessionId: 'sess-1', pathHash, leaseId: 'lease-1', ownerEpoch: 7, generation: 1 },
    })
    expect(String(frame.id)).toContain('req-0001')
  })

  it('definitive bridge refusal (busy) throws its code and never degrades to legacy', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    bridge.promptError = 'busy'
    const router = makeRouter()
    await expect(router.trySend(sendInput())).rejects.toMatchObject({ code: 'busy' })
    expect(bridge.prompts).toHaveLength(1)
  })

  it('sent-but-unacknowledged is terminal unknown_state (no retry, no fallback)', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    bridge.dropSocketOnPrompt = true
    const router = makeRouter()
    await expect(router.trySend(sendInput())).rejects.toMatchObject({ code: 'unknown_state' })
    await expect(router.trySend(sendInput())).rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
  })

  it('unknown retry after the bridge vanished still refuses legacy fallback (peek before probe)', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    bridge.dropSocketOnPrompt = true
    const router = makeRouter()
    await expect(router.trySend(sendInput())).rejects.toMatchObject({ code: 'unknown_state' })
    await bridge.removeDiscovery(bridgeDir, pathHash)
    // Probe would now say absent → routed:false → legacy. The peek must stop that: the
    // first attempt may already have committed in the TUI, so unknown stays terminal.
    await expect(router.trySend(sendInput())).rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.prompts).toHaveLength(1)
  })

  it('admitted replay after the bridge vanished returns the cached outcome without probing', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    const first = await router.trySend(sendInput())
    expect(first.routed).toBe(true)
    await bridge.removeDiscovery(bridgeDir, pathHash)
    const second = await router.trySend(sendInput())
    expect(second.routed).toBe(true)
    if (!second.routed) throw new Error('unreachable')
    expect(second.outcome).toMatchObject({ kind: 'admitted', admissionState: 'scheduled', duplicate: true })
    expect(bridge.prompts).toHaveLength(1)
  })

  it('concurrent duplicate waits for the first admission instead of reporting pending success', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    bridge.promptDelayMs = 250
    const router = makeRouter()
    const [a, b] = await Promise.all([router.trySend(sendInput()), router.trySend(sendInput())])
    expect(a.routed && b.routed).toBe(true)
    if (!a.routed || !b.routed) throw new Error('unreachable')
    expect([a.outcome, b.outcome].filter((o) => o.kind === 'admitted')).toHaveLength(2)
    expect([a.outcome, b.outcome].filter((o) => 'duplicate' in o && o.duplicate)).toHaveLength(1)
    expect(bridge.prompts).toHaveLength(1)
  })

  it('in-flight duplicate settle-waits via peek even after discovery vanishes (no legacy fallthrough)', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    bridge.promptDelayMs = 200
    const router = makeRouter()
    const first = router.trySend(sendInput())
    // Wait until the first prompt is actually on the wire, then yank discovery.
    const started = Date.now()
    while (bridge.prompts.length === 0 && Date.now() - started < 5_000) await new Promise((r) => setTimeout(r, 10))
    expect(bridge.prompts).toHaveLength(1)
    await bridge.removeDiscovery(bridgeDir, pathHash)
    const second = await router.trySend(sendInput())
    expect(second.routed).toBe(true)
    if (!second.routed) throw new Error('unreachable')
    expect(second.outcome).toMatchObject({ kind: 'admitted', duplicate: true })
    await first
    expect(bridge.prompts).toHaveLength(1)
  })

  it('peek replay with a different payload is invalid_request, not a cached success', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    await router.trySend(sendInput({ text: 'original text' }))
    await expect(router.trySend(sendInput({ text: 'tampered text' }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(1)
  })

  it('ownership vanishing mid-operation (between router probe and bridge send) → not routed, nothing sent', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const imgPath = join(tmpDir, 'shot.png')
    await writeFile(imgPath, pngBytes('png-bytes'))
    // Reading the image (after the router's probe, before bridge.prompt) drops the discovery:
    // the bridge then probes as absent inside prompt() — a never-sent outcome, safe to fall back.
    const router = makeRouter({
      readImageBytes: async (path) => {
        await bridge.removeDiscovery(bridgeDir, pathHash)
        return readImageFileBytes(path)
      },
    })
    const result = await router.trySend(sendInput({ text: `see @${imgPath}` }))
    expect(result).toEqual({ routed: false })
    expect(bridge.prompts).toHaveLength(0)
  })
})

describe('authorize-before-dedupe (end-to-end through BridgeClient)', () => {
  it('a denied second caller never sees the cached admission; bridge dedupe cache untouched', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    const first = await router.trySend(sendInput({ authorize: () => {} }))
    expect(first.routed).toBe(true)
    const denied = new BridgeClientError('forbidden', 'caller lost project access')
    await expect(router.trySend(sendInput({ authorize: () => { throw denied } }))).rejects.toMatchObject({ code: 'forbidden' })
    expect(bridge.prompts).toHaveLength(1)
    // Authorized again → cached admission replayed, still no second wire prompt.
    const third = await router.trySend(sendInput({ authorize: () => {} }))
    expect(third.routed).toBe(true)
    expect(bridge.prompts).toHaveLength(1)
  })

  it('authorize runs before the ownership probe side effects reach the bridge', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    await expect(router.trySend(sendInput({ authorize: () => { throw new BridgeClientError('forbidden', 'no') } }))).rejects.toMatchObject({ code: 'forbidden' })
    expect(bridge.connections).toBe(0)
  })
})

describe('abort routing', () => {
  it('verified + cap → owner.abort with source remote-inject (real wire requirement)', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    expect(await router.tryAbort({ sessionFile, clientCap: true, requestId: 'abort-1' })).toEqual({ routed: true })
    expect(bridge.aborts).toHaveLength(1)
    expect(bridge.aborts[0]).toMatchObject({ type: 'owner.abort', source: 'remote-inject', binding: { sessionId: 'sess-1' } })
  })

  it('abort unknown (socket dropped after send) throws unknown_state — caller must not fall back', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    bridge.dropSocketOnAbort = true
    const router = makeRouter()
    await expect(router.tryAbort({ sessionFile, clientCap: true })).rejects.toMatchObject({ code: 'unknown_state' })
    expect(bridge.aborts).toHaveLength(1)
  })

  it('abort without cap → legacy (routed:false)', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    expect(await router.tryAbort({ sessionFile, clientCap: false })).toEqual({ routed: false })
    expect(bridge.aborts).toHaveLength(0)
  })
})

describe('image normalization (rev6)', () => {
  it('copies referenced files into the advertised store and forwards sha/size/mime refs; text unchanged', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const desktopImg = join(tmpDir, 'desktop shot.png')
    const desktopBytes = pngBytes('desktop-png-bytes')
    await writeFile(desktopImg, desktopBytes)
    const uploadPath = join(tmpDir, 'clipboard-images', 'pi-clipboard-ab12-upload.jpg')
    const uploadBytes = jpegBytes('jpeg-bytes')
    await mkdir(join(tmpDir, 'clipboard-images'), { recursive: true })
    await writeFile(uploadPath, uploadBytes)
    const text = `compare @"${desktopImg}" with ${uploadPath} please`
    const router = makeRouter()
    const result = await router.trySend(sendInput({ text }))
    expect(result.routed).toBe(true)
    if (!result.routed) throw new Error('unreachable')
    expect(result.images).toHaveLength(2)
    const [a, b] = result.images
    expect(a).toMatchObject({
      sha256: createHash('sha256').update(desktopBytes).digest('hex'),
      mime: 'image/png',
      size: desktopBytes.length,
    })
    expect(b).toMatchObject({
      sha256: createHash('sha256').update(uploadBytes).digest('hex'),
      mime: 'image/jpeg',
      size: uploadBytes.length,
    })
    for (const ref of result.images) {
      expect(ref.path.startsWith(storeDir)).toBe(true)
      expect(existsSync(ref.path)).toBe(true)
    }
    expect((await readFile(result.images[0].path)).equals(desktopBytes)).toBe(true)
    // Wire: refs only (no raw bytes), text byte-identical to the caller's.
    const frame = bridge.prompts[0]
    expect(frame.text).toBe(text)
    expect(frame.images).toEqual(result.images)
    expect(JSON.stringify(frame).includes(desktopBytes.toString('base64'))).toBe(false)
  })

  it('text without image references forwards exactly as before (no images field)', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    const result = await router.trySend(sendInput({ text: 'plain text, no files @src/main.ts:10' }))
    expect(result.routed).toBe(true)
    expect(bridge.prompts[0].images).toBeUndefined()
  })

  it('unreadable image reference is a definitive invalid_request before anything is sent', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    await expect(router.trySend(sendInput({ text: `see @${join(tmpDir, 'missing.png')}` }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('bare clipboard path containing spaces is recognized and normalized', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const spacedDir = join(tmpDir, 'John Smith', 'clipboard-images')
    await mkdir(spacedDir, { recursive: true })
    const spacedPath = join(spacedDir, 'pi-clipboard-ab12-shot.png')
    await writeFile(spacedPath, pngBytes('spaced-png'))
    const text = `see ${spacedPath.split('/').join('\\')} please`
    const router = makeRouter()
    const result = await router.trySend(sendInput({ text }))
    expect(result.routed).toBe(true)
    if (!result.routed) throw new Error('unreachable')
    expect(result.images).toHaveLength(1)
    expect(result.images[0].path.startsWith(storeDir)).toBe(true)
  })

  it('explicit relative @image without a base dir is a definitive reject, never a blind send', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    await expect(router.trySend(sendInput({ text: 'look @images/photo.png' }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('explicit relative @image resolves against the provided base dir', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    await mkdir(join(tmpDir, 'images'), { recursive: true })
    await writeFile(join(tmpDir, 'images', 'photo.png'), pngBytes('rel-photo'))
    const router = makeRouter()
    const result = await router.trySend(sendInput({ text: 'look @images/photo.png', imageBaseDir: tmpDir }))
    expect(result.routed).toBe(true)
    if (!result.routed) throw new Error('unreachable')
    expect(result.images).toHaveLength(1)
    expect(result.images[0].mime).toBe('image/png')
  })

  it('non-image bytes behind an image extension are rejected by signature sniffing', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const fake = join(tmpDir, 'fake.png')
    await writeFile(fake, Buffer.from('this is definitely not a png'))
    const router = makeRouter()
    await expect(router.trySend(sendInput({ text: `see @${fake}` }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('non-clipboard absolute path before a spaced clipboard path does not merge candidates', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const plainPath = join(tmpDir, 'a.png')
    await writeFile(plainPath, pngBytes('plain-a'))
    const spacedDir = join(tmpDir, 'John Smith', 'clipboard-images')
    await mkdir(spacedDir, { recursive: true })
    const spacedPath = join(spacedDir, 'pi-clipboard-zz99-b.png')
    await writeFile(spacedPath, pngBytes('spaced-b'))
    const win = (p: string): string => p.split('/').join('\\')
    const router = makeRouter()
    const result = await router.trySend(sendInput({ text: `compare ${win(plainPath)} then ${win(spacedPath)}` }))
    expect(result.routed).toBe(true)
    if (!result.routed) throw new Error('unreachable')
    expect(result.images).toHaveLength(2)
  })

  it('explicit @heic with real ftyp brands normalizes as image/heic', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const heicPath = join(tmpDir, 'photo.heic')
    const size = Buffer.alloc(4); size.writeUInt32BE(24, 0)
    const heicBytes = Buffer.concat([size, Buffer.from('ftyp'), Buffer.from('heic'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1'), Buffer.from('heic')])
    await writeFile(heicPath, heicBytes)
    const router = makeRouter()
    const result = await router.trySend(sendInput({ text: `see @${heicPath}` }))
    expect(result.routed).toBe(true)
    if (!result.routed) throw new Error('unreachable')
    expect(result.images[0].mime).toBe('image/heic')
  })

  it('concurrent sends sharing one image reuse a single store destination', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const imgPath = join(tmpDir, 'shared.png')
    await writeFile(imgPath, pngBytes('shared'))
    const router = makeRouter()
    const [a, b] = await Promise.all([
      router.trySend(sendInput({ requestId: 'req-A', text: `see @${imgPath}` })),
      router.trySend(sendInput({ requestId: 'req-B', text: `see @${imgPath}` })),
    ])
    expect(a.routed && b.routed).toBe(true)
    if (!a.routed || !b.routed) throw new Error('unreachable')
    expect(a.images[0].path).toBe(b.images[0].path)
  })

  it('long-named image keeps one deterministic store path across sends', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const longName = `${'a'.repeat(70)}.png`
    const imgPath = join(tmpDir, longName)
    await writeFile(imgPath, pngBytes('long-name'))
    const router = makeRouter()
    const a = await router.trySend(sendInput({ requestId: 'req-long-a', text: `see @${imgPath}` }))
    const b = await router.trySend(sendInput({ requestId: 'req-long-b', text: `see @${imgPath}` }))
    expect(a.routed && b.routed).toBe(true)
    if (!a.routed || !b.routed) throw new Error('unreachable')
    expect(a.images[0].path).toBe(b.images[0].path)
    expect(a.images[0].path).toContain('pi-clipboard-')
  })

  it('pre-existing dest with wrong bytes is overwritten and verified before forwarding', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const imgPath = join(tmpDir, 'img.png')
    const bytes = pngBytes('real-bytes')
    await writeFile(imgPath, bytes)
    const sha = createHash('sha256').update(bytes).digest('hex')
    const destName = `pi-clipboard-${sha.slice(0, 16)}-img.png`
    await writeFile(join(storeDir, destName), pngBytes('WRONG'))
    const router = makeRouter()
    const r = await router.trySend(sendInput({ text: `@${imgPath}` }))
    expect(r.routed).toBe(true)
    if (!r.routed) throw new Error('unreachable')
    expect(r.images[0].path).toBe(join(storeDir, destName))
    expect(r.images[0].sha256).toBe(sha)
    expect(await readFile(join(storeDir, destName))).toEqual(bytes)
  })

  it('cached dest tampered after publish → next forward is refused (fail-closed), then republished', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const imgPath = join(tmpDir, 'img.png')
    const bytes = pngBytes('cache-me')
    await writeFile(imgPath, bytes)
    const router = makeRouter()
    const a = await router.trySend(sendInput({ requestId: 'req-cache-a', text: `@${imgPath}` }))
    if (!a.routed) throw new Error('unreachable')
    await writeFile(a.images[0].path, pngBytes('tampered'))
    await expect(router.trySend(sendInput({ requestId: 'req-cache-b', text: `@${imgPath}` }))).rejects.toMatchObject({ code: 'invalid_request' })
    const c = await router.trySend(sendInput({ requestId: 'req-cache-c', text: `@${imgPath}` }))
    expect(c.routed).toBe(true)
    if (!c.routed) throw new Error('unreachable')
    expect(await readFile(c.images[0].path)).toEqual(bytes)
  })

  it('dest symlink escaping the store is refused at the host even with correct bytes', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const imgPath = join(tmpDir, 'img.png')
    const bytes = pngBytes('escape-target')
    await writeFile(imgPath, bytes)
    const sha = createHash('sha256').update(bytes).digest('hex')
    const destName = `pi-clipboard-${sha.slice(0, 16)}-img.png`
    const outside = join(tmpDir, 'outside.png')
    await writeFile(outside, bytes)
    symlinkSync(outside, join(storeDir, destName))
    const router = makeRouter()
    await expect(router.trySend(sendInput({ text: `@${imgPath}` }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('dest symlink to a target INSIDE the store is still refused (host no-follow)', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const imgPath = join(tmpDir, 'img.png')
    const bytes = pngBytes('inside-target')
    await writeFile(imgPath, bytes)
    const sha = createHash('sha256').update(bytes).digest('hex')
    const destName = `pi-clipboard-${sha.slice(0, 16)}-img.png`
    const insideTarget = join(storeDir, 'real-inside.png')
    await writeFile(insideTarget, bytes)
    symlinkSync(insideTarget, join(storeDir, destName))
    const router = makeRouter()
    await expect(router.trySend(sendInput({ text: `@${imgPath}` }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(0)
  })

  it('source inside the store only lexically (symlink out) is copied, not forwarded directly', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const outside = join(tmpDir, 'outside-real.png')
    const bytes = pngBytes('real-outside')
    await writeFile(outside, bytes)
    const linkPath = join(storeDir, 'link.png')
    symlinkSync(outside, linkPath)
    const router = makeRouter()
    const r = await router.trySend(sendInput({ text: `@${linkPath}` }))
    expect(r.routed).toBe(true)
    if (!r.routed) throw new Error('unreachable')
    expect(r.images[0].path).not.toBe(linkPath)
    expect(r.images[0].path.startsWith(storeDir)).toBe(true)
    expect(await readFile(r.images[0].path)).toEqual(bytes)
  })

  it('more than 4 images is rejected before sending', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const paths: string[] = []
    for (let i = 0; i < 5; i += 1) {
      const p = join(tmpDir, `img-${i}.png`)
      await writeFile(p, pngBytes(`b${i}`))
      paths.push(p)
    }
    const router = makeRouter()
    await expect(router.trySend(sendInput({ text: paths.map((p) => `@${p}`).join(' ') }))).rejects.toMatchObject({ code: 'invalid_request' })
    expect(bridge.prompts).toHaveLength(0)
  })
})

describe('mutation guard', () => {
  it('verified TUI-owned → op refused with not_supported, op never invoked', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    const router = makeRouter()
    const op = vi.fn(async () => 'done')
    await expect(router.runMutation(sessionFile, op)).rejects.toMatchObject({ code: 'not_supported' })
    expect(op).not.toHaveBeenCalled()
  })

  it('absent bridge → op runs', async () => {
    const router = makeRouter()
    const op = vi.fn(async () => 'done')
    await expect(router.runMutation(sessionFile, op)).resolves.toBe('done')
    expect(op).toHaveBeenCalledOnce()
  })

  it('flag off → op runs without probing the bridge at all', async () => {
    await bridge.writeDiscovery(bridgeDir, pathHash)
    flagOn = false
    const router = makeRouter()
    await expect(router.runMutation(sessionFile, async () => 'done')).resolves.toBe('done')
    expect(bridge.connections).toBe(0)
  })

  it('ownership appearing during the probe is caught by the final check (op not invoked)', async () => {
    // Probe starts absent; discovery appears mid-probe; the mutation-grade probe
    // result used for the decision must be the verified one.
    const router = makeRouter({
      bridge: {
        probeForMutation: async (file) => {
          await bridge.writeDiscovery(bridgeDir, pathHash)
          return client.probeForMutation(file)
        },
        prompt: (req) => client.prompt(req),
        abort: (req) => client.abort(req),
      },
    })
    const op = vi.fn(async () => 'done')
    await expect(router.runMutation(sessionFile, op)).rejects.toMatchObject({ code: 'not_supported' })
    expect(op).not.toHaveBeenCalled()
  })

  it('fenced: ownership claimed after the first probe is caught by the in-fence re-probe', async () => {
    const fenceAgentDir = join(tmpDir, 'agent-fence')
    let calls = 0
    const router = makeRouter({
      bridge: {
        probeForMutation: async (file): Promise<ProbeResult> => {
          calls += 1
          return calls === 1
            ? { state: 'absent', sessionFile: file, pathHash }
            : { state: 'verified-owner', sessionFile: file, pathHash, sessionId: 'tui-late' }
        },
        prompt: () => { throw new Error('unused') },
        abort: () => { throw new Error('unused') },
      },
      resolveSessionFence: () => ({ pathHash, agentDir: fenceAgentDir }),
    })
    const op = vi.fn(async () => 'done')
    await expect(router.runMutationFenced(sessionFile, op)).rejects.toMatchObject({ code: 'not_supported' })
    expect(op).not.toHaveBeenCalled()
    expect(calls).toBe(2)
  })

  it('fenced: foreign lease claimed after the probe refuses the mutation (no side effect)', async () => {
    const fenceAgentDir = join(tmpDir, 'agent-fence2')
    const HASH = 'b'.repeat(64)
    const router = makeRouter({
      bridge: {
        probeForMutation: async (file): Promise<ProbeResult> => {
          // TUI claims the lease AFTER our probe but BEFORE the side effect.
          const leasesDir = join(fenceAgentDir, 'session-open-leases', 'leases')
          mkdirSync(leasesDir, { recursive: true })
          writeFileSync(join(leasesDir, 'tui.json'), JSON.stringify({
            lease_id: 'l1', session_id: 's1', path_hash: HASH, pid: 999_999,
            process_start_utc: 'UNKNOWN', runtime: 'tui', build_hash: '2',
            opened_at: '2026-12-10T00:00:00.000Z', lease_state: 'open',
          }), 'utf8')
          return { state: 'absent', sessionFile: file, pathHash: HASH }
        },
        prompt: () => { throw new Error('unused') },
        abort: () => { throw new Error('unused') },
      },
      resolveSessionFence: () => ({ pathHash: HASH, agentDir: fenceAgentDir }),
    })
    const op = vi.fn(async () => 'done')
    await expect(router.runMutationFenced(sessionFile, op)).rejects.toMatchObject({ code: 'not_supported' })
    expect(op).not.toHaveBeenCalled()
  })

  it('fenced: missing fence resolver fails closed (op never runs unfenced)', async () => {
    const router = makeRouter({
      bridge: {
        probeForMutation: async (file): Promise<ProbeResult> => ({ state: 'absent', sessionFile: file, pathHash }),
        prompt: () => { throw new Error('unused') },
        abort: () => { throw new Error('unused') },
      },
    })
    const op = vi.fn(async () => 'done')
    await expect(router.runMutationFenced(sessionFile, op)).rejects.toMatchObject({ code: 'not_supported' })
    expect(op).not.toHaveBeenCalled()
  })

  it('fenced: no foreign lease → op runs inside the fence; flag off → no probe at all', async () => {
    const fenceAgentDir = join(tmpDir, 'agent-fence3')
    let probes = 0
    const router = makeRouter({
      bridge: {
        probeForMutation: async (file): Promise<ProbeResult> => {
          probes += 1
          return { state: 'absent', sessionFile: file, pathHash }
        },
        prompt: () => { throw new Error('unused') },
        abort: () => { throw new Error('unused') },
      },
      resolveSessionFence: () => ({ pathHash, agentDir: fenceAgentDir }),
    })
    const op = vi.fn(async () => 'done')
    await expect(router.runMutationFenced(sessionFile, op)).resolves.toBe('done')
    expect(op).toHaveBeenCalledOnce()
    flagOn = false
    probes = 0
    await expect(router.runMutationFenced(sessionFile, op)).resolves.toBe('done')
    expect(probes).toBe(0)
  })
})
