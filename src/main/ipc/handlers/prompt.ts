import { workerManager } from '../../worker-manager'
import { ensureWorkerSessionBound } from '../../session-bind-state'
import { normalizeSessionKey } from '../../worker-session-key'
import { registerHandler, registerHandlerWithSchema } from '../registry'
import { readRemoteAttachment, writeClipboardTempImage } from '../../clipboard-temp-images'
import { getDesktopTurnRouter } from '../../remote/desktop-turn-router'
import { BridgeClientError } from '../../remote/tui-bridge-client'
import { randomUUID } from 'node:crypto'
import { capabilityCatalog, capabilitySectionMap, capabilityToolFamilies } from '../../capabilities/catalog'
import { clipboardReadTempImageSchema, clipboardWriteTempImageSchema, promptTextSchema } from '../schemas'
import { peekBrowserHost } from '../../browser/browser-host'
import { noteBrowserTarget } from '../../browser/targets'
import { configStore } from '../../config-store'

/** Matches the composer's paste limit, so a re-read can never return more than was written. */
const CLIPBOARD_READ_IMAGE_MAX_BYTES = 8 * 1024 * 1024

export function registerPromptHandlers(): void {
  const bindBeforePrompt = async (sessionFile?: string) => {
    return ensureWorkerSessionBound(
      (f, o) =>
        workerManager.loadSession(f, {
          force: o?.force,
        }),
      { sessionFile },
    )
  }

  /** Path-normalize before compare — UI keys and worker state often differ by slash/case. */
  const workerMatchesSession = async (sessionFile?: string) => {
    if (!sessionFile) return true
    const want = normalizeSessionKey(sessionFile)
    if (!want) return true
    const st = await workerManager.getState(sessionFile).catch(() => null)
    const got = normalizeSessionKey(String((st as { sessionFile?: string } | null)?.sessionFile || ''))
    // getState(sessionFile) returns the requested key with isStreaming:false when no slot —
    // treat "same key, idle" as match so abort still runs (no-op on empty pool).
    if (got && got === want) return true
    // No sessionFile in state but slot exists under want (partial state)
    if (!got) return true
    return got === want
  }

  // Enabled capabilities travel with each message so drafts and restarted workers stay in sync.
  // If this session already owns browser tabs (or pinned tabs exist), auto-mount built-in browser tools.
  const applyCapabilities = async (req: { capabilities?: string[]; sessionFile?: string }) => {
    if (req.capabilities === undefined) return
    let caps = req.capabilities
    if (
      !caps.includes('browser') &&
      !caps.includes('chrome') &&
      configStore.get('rightPanelPrefs')?.browser &&
      peekBrowserHost()?.hasSessionTabs(req.sessionFile)
    ) {
      caps = [...caps, 'browser']
    }
    noteBrowserTarget(req.sessionFile, caps)
    await workerManager.setCapabilities(capabilitySectionMap(caps), capabilityToolFamilies(caps), req.sessionFile)
  }

  registerHandler('ipc:capabilities.catalog', async () => ({ capabilities: capabilityCatalog() }))

  /**
   * TUI-inject routing (SPEC-2026-12-07 T4): when the flag is on and the session is verified
   * TUI-owned, forward via the owner bridge BEFORE any worker bind/capability apply.
   * Returns the routed outcome, or null for "run the legacy worker path". Definitive bridge
   * failures (busy/slash/unknown_state/…) throw with their code — never a silent fallback.
   */
  const tryRouteToTui = async (req: { text: string; sessionFile?: string; requestId?: string }, mode: 'prompt' | 'steer' | 'followUp') => {
    if (!req.sessionFile) return null
    const router = getDesktopTurnRouter()
    if (!router.enabled()) return null
    const sessionFile = req.sessionFile
    const routed = await router.trySend({
      sessionFile,
      // The renderer does not send a stable id yet (T7); mint one per call so the bridge dedupe
      // window still protects this single attempt. Callers that do send requestId get full dedupe.
      requestId: req.requestId ?? `ipc-${randomUUID()}`,
      mode,
      text: req.text,
      callerNamespace: 'desktop',
      clientCap: true,
      // Same-process trusted renderer: IPC policy is an explicit session target (never foreground-implicit).
      authorize: () => { if (!sessionFile) throw new Error('sessionFile is required for TUI routing') },
    })
    return routed.routed ? routed.outcome : null
  }

  const IPC_DISPOSITIONS = new Set(['scheduled', 'steered', 'followUp-queued', 'handled'])
  // Electron's ipcMain.handle drops custom Error properties (code) across the boundary, and the
  // desktop renderer treats a resolved invoke as "sent" — so routed errors travel as a structured
  // { ok:false, code } RESULT envelope; the renderer re-throws locally (throwIfIpcError) keeping
  // the code. Without this, unknown_state would arrive as an indistinguishable generic failure.
  type RoutedReply =
    | { tuiOwned: true; disposition: string }
    | { tuiOwned: true; ok: false; code: string; error: string }
  const unknownReply = (error: string): RoutedReply => ({ tuiOwned: true, ok: false, code: 'unknown_state', error })
  const routedReply = (outcome: NonNullable<Awaited<ReturnType<typeof tryRouteToTui>>>): RoutedReply => {
    if (outcome.kind === 'aborted-before-start') return { tuiOwned: true, disposition: 'aborted_before_start' }
    if (outcome.kind === 'admitted') {
      // Same rule as the gateway (spec D): an admission state outside the spec enum proves
      // nothing about the commit — surface terminal unknown_state, never a bare routed ack.
      if (!IPC_DISPOSITIONS.has(outcome.admissionState)) {
        return unknownReply(`unverifiable bridge disposition (admissionState=${String(outcome.admissionState)}); outcome unknown, not resending`)
      }
      return { tuiOwned: true, disposition: outcome.admissionState }
    }
    // pending: duplicate still in flight — commit unproven, so no routed reply at all
    // (the steer/followUp wrappers must not claim steered/queued from it).
    return unknownReply('duplicate request still in flight at the TUI bridge; outcome not yet knowable, not resending')
  }
  /** Bridge errors thrown by the router get the same structured envelope as routedReply errors.
   *  Duck-typed fallback (known bridge codes only) covers error doubles that are not instances. */
  const BRIDGE_ERROR_CODES = new Set(['invalid_request', 'owner_unavailable', 'rate_limited', 'unknown_state', 'not_supported', 'busy', 'generation_stale', 'not_owner', 'protocol_mismatch', 'aborted_before_start'])
  const ipcErrorReply = (e: unknown): RoutedReply | null => {
    if (e instanceof BridgeClientError) return { tuiOwned: true, ok: false, code: e.code, error: e.message }
    if (e instanceof Error) {
      const code = (e as { code?: unknown }).code
      if (typeof code === 'string' && BRIDGE_ERROR_CODES.has(code)) return { tuiOwned: true, ok: false, code, error: e.message }
    }
    return null
  }
  const routeReply = async (
    req: Parameters<typeof tryRouteToTui>[0],
    mode: Parameters<typeof tryRouteToTui>[1],
  ): Promise<RoutedReply | null> => {
    let routed: Awaited<ReturnType<typeof tryRouteToTui>>
    try {
      routed = await tryRouteToTui(req, mode)
    } catch (e) {
      const reply = ipcErrorReply(e)
      if (reply) return reply
      throw e
    }
    return routed ? routedReply(routed) : null
  }

  registerHandlerWithSchema('ipc:prompt.send', promptTextSchema, async (req) => {
    const reply = await routeReply(req, 'prompt')
    if (reply) return { messageId: `msg-${Date.now()}`, ...reply }
    const bind = await bindBeforePrompt(req.sessionFile)
    await applyCapabilities(req)
    await workerManager.sendPrompt(req.text, req.sessionFile)
    // Keep clipboard images on disk for the agent turn (tools like `read` use the path).
    // Cleanup is TTL/startup prune + optional quit, not immediate delete-on-send.
    return {
      messageId: `msg-${Date.now()}`,
      model: bind?.model,
      thinkingLevel: bind?.thinkingLevel,
      modelFallbackMessage: bind?.modelFallbackMessage,
    }
  })

  registerHandlerWithSchema('ipc:clipboard.writeTempImage', clipboardWriteTempImageSchema, async (req) => {
    const ext =
      req.mimeType === 'image/jpeg'
        ? 'jpg'
        : req.mimeType === 'image/webp'
          ? 'webp'
          : req.mimeType === 'image/gif'
            ? 'gif'
            : req.mimeType === 'image/bmp'
              ? 'bmp'
              : 'png'
    const filePath = writeClipboardTempImage(Buffer.from(req.data, 'base64'), ext)
    return { path: filePath }
  })

  /** Thumbnail for images already sent, so the timeline can show the picture instead of its file name. */
  registerHandlerWithSchema('ipc:clipboard.readTempImage', clipboardReadTempImageSchema, async (req) => {
    const file = readRemoteAttachment(req.path)
    if (!file) return { ok: false as const, error: 'not_found' }
    if (!file.mime.startsWith('image/')) return { ok: false as const, error: 'not_image' }
    if (file.bytes.length > CLIPBOARD_READ_IMAGE_MAX_BYTES) return { ok: false as const, error: 'too_large' }
    return { ok: true as const, dataUrl: `data:${file.mime};base64,${file.bytes.toString('base64')}` }
  })

  registerHandlerWithSchema('ipc:prompt.steer', promptTextSchema, async (req) => {
    const reply = await routeReply(req, 'steer')
    // steered:true only when the bridge disposition really is a steer — scheduled/handled/
    // aborted_before_start replies must not claim one (legacy flag kept for shape compat).
    if (reply) return 'ok' in reply ? reply : { steered: reply.disposition === 'steered', ...reply }
    const bind = await bindBeforePrompt(req.sessionFile)
    await applyCapabilities(req)
    await workerManager.steer(req.text, req.sessionFile)
    return {
      steered: true,
      model: bind?.model,
      thinkingLevel: bind?.thinkingLevel,
      modelFallbackMessage: bind?.modelFallbackMessage,
    }
  })

  registerHandlerWithSchema('ipc:prompt.followUp', promptTextSchema, async (req) => {
    const reply = await routeReply(req, 'followUp')
    if (reply) return { messageId: `msg-${Date.now()}`, ...reply }
    const bind = await bindBeforePrompt(req.sessionFile)
    await applyCapabilities(req)
    await workerManager.followUp(req.text, req.sessionFile)
    return {
      messageId: `msg-${Date.now()}`,
      model: bind?.model,
      thinkingLevel: bind?.thinkingLevel,
      modelFallbackMessage: bind?.modelFallbackMessage,
    }
  })

  registerHandler('ipc:prompt.abort', async (req) => {
    const sessionFile = req?.sessionFile as string | undefined
    if (!sessionFile) {
      return { aborted: false, ignored: true, reason: 'session_required' }
    }
    // TUI-owned: signal the owner through the bridge control lane — never the worker abort
    // (which would report a fake `aborted:true` for a session this host does not run).
    const router = getDesktopTurnRouter()
    if (router.enabled()) {
      const routed = await router.tryAbort({
        sessionFile,
        requestId: typeof req?.requestId === 'string' ? req.requestId : undefined,
        callerNamespace: 'desktop',
        clientCap: true,
        authorize: () => { if (!sessionFile) throw new Error('sessionFile is required for TUI routing') },
      })
      if (routed.routed) return { aborted: false, tuiAbortAccepted: true, tuiOwned: true }
    }
    // Always attempt abort for the requested session. Path-normalize match only
    // blocks when getState clearly points at a *different* live session.
    const want = normalizeSessionKey(sessionFile)
    const st = await workerManager.getState(sessionFile).catch(() => null)
    const got = normalizeSessionKey(String((st as { sessionFile?: string } | null)?.sessionFile || ''))
    const streaming = !!(st as { isStreaming?: boolean } | null)?.isStreaming
    // Foreign running session — refuse (safety). Idle/missing slot — still abort by key.
    if (got && want && got !== want && streaming) {
      return { aborted: false, ignored: true, reason: 'session_mismatch' }
    }
    try {
      const r = await workerManager.abort(sessionFile)
      // Truthful classification (worker result semantics: wasRunning = a turn was active,
      // NOT worker-exists; stopped:false = a stop is registered/pending or failed):
      // - running and stopped → aborted:true (legacy shape)
      // - stop registered but not yet stopped → not_stopped
      // - nothing was running (idle worker or no slot) → not_running
      if (r?.wasRunning && r.stopped === true) return { aborted: true }
      if (r?.stopped === false) return { aborted: false, ignored: true, reason: 'not_stopped' }
      return { aborted: false, reason: 'not_running' }
    } catch (e) {
      // Genuine worker failure (missing slot resolves wasRunning:false above, never throws):
      // report the failure honestly instead of mislabeling every error as "no worker".
      console.warn('[IPC] prompt.abort:', e)
      return { aborted: false, ignored: true, reason: 'abort_failed', error: e instanceof Error ? e.message : String(e) }
    }
    // Do not delete clipboard images on abort either — user may re-send the same chip.
    return { aborted: true }
  })

  registerHandler('ipc:prompt.dequeueClearQueue', async (req) => {
    const abort = !!req?.abort
    const currentText = typeof req?.currentText === 'string' ? req.currentText : ''
    const sessionFile = req?.sessionFile as string | undefined
    const legacy = async () => {
      if (!(await workerMatchesSession(sessionFile))) {
        return { restoredCount: 0, combinedText: currentText, ignored: true }
      }
      const cleared = await workerManager.clearPromptQueue(sessionFile)
      const all = [...(cleared.steering || []), ...(cleared.followUp || [])]
      const queuedText = all.join('\n')
      const combined = [queuedText, currentText.trim()].filter(Boolean).join('\n')
      if (abort && sessionFile) await workerManager.abort(sessionFile)
      return { restoredCount: all.length, combinedText: combined }
    }
    // Q2: a TUI-owned session's queue belongs to the TUI — refuse instead of clearing a worker queue.
    // The fence is held across the clear/abort itself (identity guard + re-probe
    // inside): a TUI claiming the lease after an outer probe must still refuse,
    // with the queue untouched.
    if (sessionFile) {
      const router = getDesktopTurnRouter()
      if (router.enabled()) {
        if (typeof router.runMutationFenced === 'function') {
          try {
            return await router.runMutationFenced(sessionFile, legacy)
          } catch (e) {
            if ((e as { code?: unknown })?.code === 'not_supported') {
              // Electron drops custom Error.code across IPC, so the renderer keys on the
              // message prefix — the forwarded bridge message alone carries no code.
              const detail = e instanceof Error ? e.message : 'session is owned by the Li TUI; dequeue is not supported'
              throw Object.assign(new Error(`not_supported: ${detail}`), { code: 'not_supported' })
            }
            throw e
          }
        }
        if (await router.isTuiOwned(sessionFile)) {
          throw Object.assign(new Error('not_supported: session is owned by the Li TUI; dequeue is not supported'), { code: 'not_supported' })
        }
      }
    }
    return legacy()
  })
}
