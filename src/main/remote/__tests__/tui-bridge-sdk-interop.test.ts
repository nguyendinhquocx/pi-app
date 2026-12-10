import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  BridgeClient,
  canonicalTranscriptPathHash,
  normalizeWindowsProcessStartUtc,
  type ProcessIdentityProvider,
} from '../tui-bridge-client'

/**
 * Interop against the REAL SDK owner bridge (linked dist via
 * scripts/link-local-sdk) running as a child process with a fake
 * OwnerBridgeSession — the same seam the SDK's own owner-bridge-v2 suite
 * uses. Vitest cannot import the dist file-URL in-process, hence the child.
 * This is the field-format proof for T4: advertisement shape, Windows
 * `pidStartIdentity`, `owner.prompt` binding/source/images, and
 * `owner.abort` source (the landed SDK requires `source:"remote-inject"`
 * there too — T3 originally omitted it and would have failed here).
 *
 * One child for the whole file: live CIM identity queries via PowerShell are
 * slow under suite load, so the identity provider caches per pid (the query
 * itself is the same CIM creation-time read both sides use).
 *
 * Skips cleanly when the linked SDK dist is absent (fresh checkout without a
 * prior SDK build); `pnpm sync:local-sdk` + SDK build restore it.
 */

const DIST_SERVER = join(
  process.cwd(),
  'node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/owner-bridge-server.js',
)
const DIST_LEASE = join(
  process.cwd(),
  'node_modules/@earendil-works/pi-coding-agent/dist/core/session-open-lease.js',
)
const hasRealSdk = existsSync(DIST_SERVER) && existsSync(DIST_LEASE)

const execFileAsync = promisify(execFile)
const identityCache = new Map<number, string | null>()

/** Live process-start identity via the same CIM query the SDK inventory and BridgeClient use; cached per pid. */
const cachingCimProvider: ProcessIdentityProvider = {
  async getStartIdentity(pid: number): Promise<string | null> {
    if (identityCache.has(pid)) return identityCache.get(pid) ?? null
    let result: string | null = null
    if (process.platform === 'win32') {
      const query =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; ` +
        `if ($null -eq $p) { '__PI_PROCESS_NOT_FOUND__' } else { $p.CreationDate.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'") }`
      try {
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60_000,
        })
        const line = String(stdout).split(/\r?\n/).find((c) => c.trim() !== '')?.trim()
        if (line && line !== '__PI_PROCESS_NOT_FOUND__') {
          const normalized = normalizeWindowsProcessStartUtc(line)
          result = normalized === 'UNKNOWN' ? null : normalized
        }
      } catch {
        result = null
      }
    } else if (process.platform === 'linux') {
      try {
        const statContent = await readFile(`/proc/${Number(pid)}/stat`, 'utf8')
        const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
        const close = statContent.lastIndexOf(')')
        const ticks = statContent.slice(close + 2).trim().split(/\s+/)[19]
        result = bootId && ticks ? `linux-v1:${bootId}:${ticks}` : null
      } catch {
        result = null
      }
    }
    identityCache.set(pid, result)
    return result
  },
}

let tmpDir: string
let agentDir: string
let storeDir: string
let sessionFile: string
let child: ChildProcess | undefined
let client: BridgeClient
let submitCalls: Array<Record<string, unknown>>
let abortSignals: number
let stdoutBuffer = ''
let stderrText = ''

function childScriptSource(): string {
  return `
import { OwnerBridgeServer } from ${JSON.stringify(pathToFileURL(DIST_SERVER).href)};
import { canonicalTranscriptIdentity } from ${JSON.stringify(pathToFileURL(DIST_LEASE).href)};
const [agentDir, storeDir, sessionFile] = process.argv.slice(2);
const { pathHash } = canonicalTranscriptIdentity(sessionFile);
const emit = (kind, data) => process.stdout.write(JSON.stringify({ kind, data }) + '\\n');
const session = {
  getSessionId: () => 'sess-interop-1',
  getSessionFile: () => sessionFile,
  isPersisted: () => true,
  getOwnerStatus: () => ({
    protocolVersion: 2, strict: true, ownerKind: 'tui', leaseId: 'lease-interop', ownerEpoch: 3,
    writerState: 'idle', pid: process.pid, sessionId: 'sess-interop-1', pathHash,
    isOwner: true, idleForHandoff: true, pendingWork: {}, uiPendingCount: 0,
  }),
  subscribe: () => () => {},
  beginSessionHandoff: () => ({ ok: false, code: 'writer_conflict', message: 'fake' }),
  cancelSessionHandoff: () => ({ ok: true }),
  confirmSessionHandoffClaim: async () => ({ ok: false, code: 'writer_conflict', message: 'fake' }),
  signalAbort: () => emit('abort', {}),
  waitForIdle: async () => {},
  submitUserTurn: async (input) => {
    emit('submit', { text: input.text, mode: input.mode, hasFence: typeof input.admissionFence === 'function', images: input.images ?? null });
    if (input.admissionFence && !input.admissionFence()) throw new Error('generation_stale');
    return { admissionState: 'scheduled', pendingWork: {} };
  },
};
const server = new OwnerBridgeServer(agentDir, { attachmentStoreDir: storeDir });
await server.start(session);
emit('ready', { pid: process.pid, pathHash });
const shutdown = async () => { await server.close().catch(() => {}); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
setInterval(() => {}, 1000);
`
}

async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 25))
  }
}

const describeSdk = hasRealSdk ? describe : describe.skip

describeSdk('SDK interop: BridgeClient vs real OwnerBridgeServer child (linked dist)', () => {
  // Generous hook budget: child startup + DACL publish (icacls) can exceed the 10s default under load.
  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'lix-sdk-interop-'))
    agentDir = join(tmpDir, 'agent')
    storeDir = join(tmpDir, 'attachment-store')
    await mkdir(storeDir, { recursive: true })
    sessionFile = join(tmpDir, 'session.jsonl')
    await writeFile(sessionFile, '{"type":"session"}\n', 'utf8')
    submitCalls = []
    abortSignals = 0
    stdoutBuffer = ''
    stderrText = ''
    const scriptPath = join(tmpDir, 'bridge-child.mjs')
    await writeFile(scriptPath, childScriptSource(), 'utf8')
    child = spawn(process.execPath, [scriptPath, agentDir, storeDir, sessionFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8')
      let newline = stdoutBuffer.indexOf('\n')
      while (newline !== -1) {
        const line = stdoutBuffer.slice(0, newline).trim()
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        if (line) {
          try {
            const parsed = JSON.parse(line) as { kind: string; data: Record<string, unknown> }
            if (parsed.kind === 'submit') submitCalls.push(parsed.data)
            if (parsed.kind === 'abort') abortSignals += 1
          } catch { /* ignore partial/non-JSON stdout */ }
        }
        newline = stdoutBuffer.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => { stderrText += chunk.toString('utf8') })
    // Wait for the published advertisement itself (dir creation precedes the slow DACL publish).
    await waitFor(() => {
      try {
        return readdirSync(join(agentDir, 'owner-bridge')).some((f) => f.endsWith('.json'))
      } catch {
        return false
      }
    }).catch(() => { throw new Error(`bridge child did not publish discovery; stderr: ${stderrText}`) })
    client = new BridgeClient({
      bridgeDir: join(agentDir, 'owner-bridge'),
      identityProvider: cachingCimProvider,
      probeDeadlineMs: 25_000,
      ackDeadlineMs: 10_000,
    })
  }, 120_000)

  beforeEach(() => {
    submitCalls.length = 0
    abortSignals = 0
  })

  afterAll(async () => {
    client?.close()
    if (child && !child.killed) {
      child.kill('SIGTERM')
      await Promise.race([
        new Promise((r) => child!.once('exit', r)),
        new Promise((r) => setTimeout(r, 3_000)).then(() => child!.kill('SIGKILL')),
      ])
    }
    child = undefined
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  }, 120_000)

  it('SDK pathHash agrees with the host canonical hash; advertisement carries v2 fields + provable pidStartIdentity', async () => {
    const pathHash = await canonicalTranscriptPathHash(sessionFile)
    // The published file name IS the SDK's pathHash — equality with the host hash is the A5 proof.
    const published = readdirSync(join(agentDir, 'owner-bridge')).find((f) => f.endsWith('.json'))
    expect(published).toBe(`${pathHash}.json`)
    const raw = JSON.parse(await readFile(join(agentDir, 'owner-bridge', `${pathHash}.json`), 'utf8')) as Record<string, unknown>
    expect(raw).toMatchObject({
      pid: child!.pid,
      protocolVersion: 2,
      sessionId: 'sess-interop-1',
      attachmentStoreDir: storeDir,
    })
    expect(typeof raw.port).toBe('number')
    expect(String(raw.tokenFingerprint)).toMatch(/^[a-f0-9]{32}$/)
    const identity = String(raw.pidStartIdentity ?? '')
    expect(identity === 'UNKNOWN' || normalizeWindowsProcessStartUtc(identity) === identity || identity.startsWith('linux-v1:'), `advertised pidStartIdentity=${JSON.stringify(identity)}`).toBe(true)
    // The discovery token file is a 64-hex token whose fingerprint matches the advertisement.
    const token = readFileSync(join(agentDir, 'owner-bridge', `${pathHash}.token`), 'utf8').trim()
    expect(token).toMatch(/^[a-f0-9]{64}$/)
    expect(createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 32)).toBe(raw.tokenFingerprint)
  })

  it('probe reaches verified-owner against the real bridge (live pid identity proven)', async () => {
    const probe = await client.probeForMutation(sessionFile)
    expect(probe.state, `probe reason: ${probe.reason ?? 'none'}`).toBe('verified-owner')
    expect(probe.binding).toMatchObject({ sessionId: 'sess-interop-1', leaseId: 'lease-interop', ownerEpoch: 3 })
    expect(probe.attachmentStoreDir).toBe(storeDir)
  })

  it('owner.prompt round-trips: real bridge admits; fake session sees text/mode/fence', async () => {
    const outcome = await client.prompt({ sessionFile, requestId: 'interop-1', mode: 'prompt', text: 'hello real bridge' })
    expect(outcome).toMatchObject({ kind: 'admitted', admissionState: 'scheduled' })
    await waitFor(() => submitCalls.length === 1)
    expect(submitCalls[0]).toMatchObject({ text: 'hello real bridge', mode: 'prompt', hasFence: true, images: null })
  })

  it('owner.prompt with store image refs: real bridge verifies sha/size and delivers ImageContent', async () => {
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('interop-png-bytes')])
    const imagePath = join(storeDir, 'shot.png')
    await writeFile(imagePath, bytes)
    const outcome = await client.prompt({
      sessionFile,
      requestId: 'interop-img',
      mode: 'prompt',
      text: 'see image',
      images: [{ path: imagePath, sha256: createHash('sha256').update(bytes).digest('hex'), mime: 'image/png', size: bytes.length }],
    })
    expect(outcome.kind).toBe('admitted')
    await waitFor(() => submitCalls.length === 1)
    expect(submitCalls[0].images).toEqual([{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' }])
  })

  it('owner.abort round-trips against the real bridge (source field required)', async () => {
    const outcome = await client.abort({ sessionFile, requestId: 'interop-abort' })
    expect(outcome).toEqual({ accepted: true })
    await waitFor(() => abortSignals === 1)
  })
})
