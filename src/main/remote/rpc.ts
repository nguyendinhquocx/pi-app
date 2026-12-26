import { ATTACHMENT_MAX_BYTES, ERROR_CODES, REMOTE_METHODS, encodeWebPairLink, isRemoteMethod, roleAllows, type ErrorCode, type MethodParams, type MethodResult, type RemoteMethod, type Role } from '@shared/remote'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import type { AssetInfo } from './assets'
import { RpcFail } from './errors'
import { perfDispatch } from '../perf-trace'
import type { RemoteHostPort } from './host-port'
import { WorkerOwnerConflictError } from '../worker-owner-conflict'
import type { HubClient, SessionHub } from './session-hub'
import { BridgeClientError } from './tui-bridge-client'
import { TUI_INJECT_FEATURE, type TurnRouter } from './turn-router'
import type { UiRouter } from './ui-router'
import type { ShareRecord, ShareSummary } from './share-store'

/** Folder listings beyond this are cut (the phone shows a search hint instead). */
const FILE_LIST_MAX = 1000

/** Per-connection identity established by the handshake. */
export type RpcCaller = HubClient & {
  deviceId: string
  role: () => Role
  /** Real gateway callers can be closed after repeated guest scope violations. */
  close?: (code?: number, reason?: string) => void
}

export type RpcContext = {
  port: RemoteHostPort
  hub: SessionHub
  ui: UiRouter
  hostId: () => string
  assets: () => AssetInfo[]
  features: string[] | (() => string[])
  endpoints?: () => string[]
  /** Owner protocol version the host SDK enforces (absent on pre-T1 builds). */
  ownerProtocol?: () => number | null
  /** Browser pair link (https://li.quoc.app/#pair=…) for the current pairing, if any. */
  webPairLink?: () => string | null
  /** TUI turn router (SPEC-2026-12-07 T4); absent = legacy-only host (tests/embedders). */
  turnRouter?: TurnRouter
  /** Optional guest-share checks; ordinary RemoteRpc embedders remain unchanged. */
  getShare?: (shareId: string) => Pick<ShareRecord, 'sessionKey' | 'mode' | 'exp' | 'revokedAt'> | undefined
  isShareActive?: (shareId: string) => boolean
  /** Optional clock seam for bounded per-connection violation windows. */
  now?: () => number
  /** Host operator share management; revoke must route through the gateway to kick live guests. */
  shares?: { list(): ShareSummary[]; revoke(shareId: string): boolean; create?(caller: RpcCaller, input: MethodParams<'share.create'>): Promise<MethodResult<'share.create'>> }
}

/** Per-connection remote terminals: only the opener drives them; closed on disconnect. */
export type RemoteTerminalEntry = { connId: string; close(): void }

type Handler<M extends RemoteMethod> = (caller: RpcCaller, params: MethodParams<M>) => Promise<MethodResult<M>>
type HandlerTable = { [M in RemoteMethod]: Handler<M> }

const SEND_DEDUPE_MAX = 500
const GUEST_SCOPE_VIOLATION_LIMIT = 3
const GUEST_SCOPE_VIOLATION_WINDOW_MS = 60_000
const GUEST_SHARED_METHODS = new Set<RemoteMethod>([
  'host.hello', 'session.open', 'session.close', 'session.writerOwners', 'session.stats',
  'session.branches', 'turn.page', 'turn.toolDetail', 'model.list', 'attachment.get',
])
const GUEST_EDIT_METHODS = new Set<RemoteMethod>([
  'turn.send', 'turn.abort', 'turn.rewind', 'turn.dequeue', 'session.switchBranch',
  'model.set', 'thinking.set', 'ui.respond', 'ui.cancel', 'ui.activity',
])

/** Map a bridge/router failure onto the wire error enum; unmapped codes stay visible in the message. */
function toRpcFail(err: unknown): RpcFail {
  if (err instanceof RpcFail) return err
  if (err instanceof BridgeClientError) {
    const code = (ERROR_CODES as readonly string[]).includes(err.code) ? (err.code as ErrorCode) : 'conflict'
    return new RpcFail(code, err.message)
  }
  return new RpcFail('internal', err instanceof Error ? err.message : String(err))
}

const ADMISSION_DISPOSITIONS = new Set(['scheduled', 'steered', 'followUp-queued', 'handled'])

function capDeclared(caps: readonly string[] | undefined): boolean {
  return !!caps?.includes(TUI_INJECT_FEATURE)
}

/**
 * Method dispatch: schema validation → role check → handler. Handlers only talk to the hub,
 * UI router and host port. `turn.send` is idempotent per clientMessageId for the process lifetime.
 */
export class RemoteRpc {
  private readonly sent = new Map<string, Promise<MethodResult<'turn.send'>>>()
  private readonly terminals = new Map<string, RemoteTerminalEntry>()
  private readonly guestScopeViolations = new Map<string, number[]>()
  private readonly handlers: HandlerTable

  constructor(private readonly ctx: RpcContext) {
    const { port, hub, ui } = ctx
    this.handlers = {
      'host.hello': async (caller, p) => {
        caller.uiKinds = [...p.caps.uiKinds]
        const base = {
          hostId: ctx.hostId(),
          hostName: port.hostName(),
          version: port.appVersion(),
          epoch: hub.epoch,
          deviceId: caller.deviceId,
          role: caller.role(),
          features: typeof ctx.features === 'function' ? ctx.features() : ctx.features,
        }
        // A share guest must not learn the live one-use pairing token, LAN endpoints, or
        // owner protocol. Keep required HelloResult fields, but never expose the host asset list.
        if (caller.shareId) return { ...base, assets: [] }
        return {
          ...base,
          assets: ctx.assets(),
          ...(ctx.endpoints ? { endpoints: ctx.endpoints() } : {}),
          ...(ctx.ownerProtocol?.() ? { ownerProtocol: ctx.ownerProtocol()! } : {}),
          ...(ctx.webPairLink?.() ? { webPairLink: ctx.webPairLink()! } : {}),
        }
      },
      'project.list': async () => ({
        projects: port
          .trustedProjects()
          .filter((p) => hub.isAllowedProject(p))
          .map((id) => {
            const info = port.projectInfo?.(id) ?? {}
            const folder = id.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || id
            return { id, name: info.label || folder, ...(info.temporary ? { temporary: true } : {}) }
          })
          // Temporary chats after real projects.
          .sort((a, b) => Number(!!a.temporary) - Number(!!b.temporary)),
      }),
      'session.watchList': async (caller, p) => ({ sessions: await hub.watchList(caller, p.projectId) }),
      'session.unwatchList': async (caller) => {
        hub.unwatchList(caller)
        return {}
      },
      'session.open': async (caller, p) => hub.open(caller, p.sessionKey, p.cursor),
      // Spec C/T5: passive writer-owner hint under the same project authorization as every
      // other session read (hub.authorize throws `forbidden` outside the allowlist). The
      // answer never carries token/fingerprint material (see session-hub resolveWriterOwner).
      'session.writerOwners': async (_c, p) => {
        const { entry } = await hub.authorize(p.sessionKey)
        return hub.writerOwnerFor(entry.sessionFile)
      },
      'session.close': async (caller, p) => {
        hub.close(caller, p.sessionKey)
        return {}
      },
      'turn.page': async (_c, p) => hub.page(p.sessionKey, p.before, p.limit),
      'turn.toolDetail': async (_c, p) => hub.toolDetail(p.sessionKey, p.toolCallId),
      'turn.send': async (caller, p) => {
        const router = ctx.turnRouter
        if (router?.enabled() && capDeclared(p.clientCaps)) {
          // TUI-inject path (spec B1/B3): authorize BEFORE any dedupe lookup, then let the
          // router probe/forward. The BridgeClient re-runs authorize before its own cache.
          const auth = await hub.authorize(p.sessionKey)
          this.assertGuestShareActive(caller)
          let routed: Awaited<ReturnType<TurnRouter['trySend']>>
          try {
            routed = await router.trySend({
              sessionFile: auth.entry.sessionFile,
              requestId: p.clientMessageId,
              mode: p.mode,
              text: p.text,
              callerNamespace: `gateway:${caller.deviceId}`,
              clientCap: true,
              imageBaseDir: auth.projectId,
              authorize: async () => {
                await hub.authorize(p.sessionKey)
                this.assertGuestShareActive(caller)
              },
            })
          } catch (err) {
            throw toRpcFail(err)
          }
          if (routed.routed) {
            const outcome = routed.outcome
            if (outcome.kind === 'pending') {
              // Duplicate still in flight at the bridge: nothing is proven about the commit
              // yet — same terminal unknown_state as an unverifiable admissionState (spec D:
              // keep the draft, never claim accepted-and-done). A later retry with the same
              // clientMessageId replays the admitted ack from dedupe after settle.
              throw new RpcFail('unknown_state', 'duplicate request still in flight at the TUI bridge; outcome not yet knowable, not resending')
            }
            if (outcome.kind === 'aborted-before-start') return { accepted: true as const, tuiOwned: true, disposition: 'aborted_before_start' as const, ...(outcome.duplicate ? { duplicate: true } : {}) }
            // A routed admission whose state is outside the spec enum proves nothing about
            // the commit (spec D): surface it as terminal unknown_state instead of silently
            // dropping the disposition into a bare accepted ack the client would trust.
            if (!ADMISSION_DISPOSITIONS.has(outcome.admissionState)) {
              throw new RpcFail('unknown_state', `unverifiable bridge disposition (admissionState=${String(outcome.admissionState)}); outcome unknown, not resending`)
            }
            return {
              accepted: true as const,
              tuiOwned: true,
              ...(outcome.duplicate ? { duplicate: true } : {}),
              disposition: outcome.admissionState as 'scheduled',
            }
          }
          // Never sent (probe lost the race): fall through to the legacy worker path below.
        }
        const prior = this.sent.get(p.clientMessageId)
        if (prior) return prior.then((r) => ({ ...r, duplicate: true }))
        const run = (async () => {
          const { entry, projectId } = await hub.authorize(p.sessionKey)
          this.assertGuestShareActive(caller)
          await port.send(entry.sessionFile, p.text, p.mode, port.sessionCapabilities(entry.sessionFile), projectId)
          return { accepted: true as const }
        })()
        this.sent.set(p.clientMessageId, run)
        if (this.sent.size > SEND_DEDUPE_MAX) this.sent.delete(this.sent.keys().next().value as string)
        // A failed send may be retried with the same id.
        run.catch(() => this.sent.delete(p.clientMessageId))
        return run
      },
      'turn.abort': async (caller, p) => {
        const router = ctx.turnRouter
        if (router?.enabled() && capDeclared(p.clientCaps)) {
          // Resolve the owner BEFORE clearQueue (spec B1): on a TUI-owned session the worker
          // queue must not be touched — the abort goes down the bridge control lane only.
          const auth = await hub.authorize(p.sessionKey)
          this.assertGuestShareActive(caller)
          let routed: Awaited<ReturnType<TurnRouter['tryAbort']>>
          try {
            routed = await router.tryAbort({
              sessionFile: auth.entry.sessionFile,
              callerNamespace: `gateway:${caller.deviceId}`,
              clientCap: true,
              authorize: async () => {
                await hub.authorize(p.sessionKey)
                this.assertGuestShareActive(caller)
              },
            })
          } catch (err) {
            throw toRpcFail(err)
          }
          if (routed.routed) {
            // Signal-accepted only: never claim the TUI run stopped, never fabricate wasRunning.
            return { aborted: false, restored: [] as string[], tuiAbortAccepted: true, tuiOwned: true }
          }
          // Never sent: fall through to the legacy clearQueue+abort path below.
        }
        const { entry } = await hub.authorize(p.sessionKey)
        // The worker's abort drops its queue: take the texts first so they are not lost.
        this.assertGuestShareActive(caller)
        const restored = await port.clearQueue(entry.sessionFile).catch(() => [])
        // Recheck after the await: a share revoked/expired while clearQueue was pending
        // must not reach the abort side effect (clearQueue itself already started legitimately).
        this.assertGuestShareActive(caller)
        const r = await port.abort(entry.sessionFile)
        // Truthful: `aborted` is only true when a run was running and actually stopped.
        const aborted = r.wasRunning && r.stopped
        return { aborted, wasRunning: r.wasRunning, stopped: r.stopped, restored }
      },
      'turn.rewind': async (caller, p) => this.mutation(p.sessionKey, () => hub.rewind(p.sessionKey, p.anchor, () => this.assertGuestShareActive(caller)), caller),
      'session.branches': async (_c, p) => hub.branches(p.sessionKey),
      'session.switchBranch': async (caller, p) => this.mutation(p.sessionKey, () => hub.switchBranch(p.sessionKey, p.leafId, () => this.assertGuestShareActive(caller)), caller),
      'session.fork': async (_c, p) => this.mutation(p.sessionKey, () => hub.fork(p.sessionKey, p.anchor)),
      'turn.dequeue': async (caller, p) => {
        const { entry } = await hub.authorize(p.sessionKey)
        // Q2 + matrix: a TUI-owned session's queue is never pulled back worker-side.
        return { restored: await this.mutation(p.sessionKey, () => port.clearQueue(entry.sessionFile), caller) }
      },
      'session.create': async (_c, p) => {
        if (!hub.isAllowedProject(p.projectId)) throw new RpcFail('forbidden', 'project is not allowed')
        const project = port.trustedProjects().find((t) => normalizeSessionFileKey(t) === normalizeSessionFileKey(p.projectId)) ?? p.projectId
        const sessionFile = await port.createSession(project)
        if (p.capabilities?.length) {
          const known = new Set(port.capabilityCatalog().map((c) => c.id as string))
          port.setSessionCapabilities(sessionFile, p.capabilities.filter((c) => known.has(c)))
        }
        hub.announceSession(sessionFile, project)
        return { sessionKey: normalizeSessionFileKey(sessionFile) }
      },
      'model.list': async (_c, p) => {
        const { entry } = await hub.authorize(p.sessionKey)
        return port.listModels(entry.sessionFile)
      },
      'model.set': async (caller, p) => {
        const { entry } = await hub.authorize(p.sessionKey)
        return { model: await this.mutation(p.sessionKey, () => port.setModel(entry.sessionFile, p.modelId), caller) }
      },
      'attachment.upload': async (_c, p) => {
        const bytes = Buffer.from(p.data, 'base64')
        if (!bytes.length) throw new RpcFail('bad_request', 'empty attachment')
        if (bytes.length > ATTACHMENT_MAX_BYTES) throw new RpcFail('bad_request', 'attachment too large')
        const path = await port.saveAttachment(bytes, p.name, p.mime)
        return { path, name: p.name, size: bytes.length }
      },
      'attachment.get': async (_c, p) => {
        const file = await port.readAttachment(p.path)
        if (!file) throw new RpcFail('not_found', 'attachment not found')
        if (file.bytes.length > ATTACHMENT_MAX_BYTES) throw new RpcFail('bad_request', 'attachment too large')
        return { mime: file.mime, data: Buffer.from(file.bytes).toString('base64') }
      },
      'thinking.set': async (caller, p) => {
        const { entry } = await hub.authorize(p.sessionKey)
        await this.mutation(p.sessionKey, () => port.setThinking(entry.sessionFile, p.level), caller)
        return { level: p.level }
      },
      'session.stats': async (_c, p) => {
        const { entry, projectId } = await hub.authorize(p.sessionKey)
        const [context, usage] = await Promise.all([port.contextStats(entry.sessionFile, projectId).catch(() => null), port.sessionUsage(entry.sessionFile).catch(() => null)])
        return { context, usage }
      },
      'command.list': async (_c, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        const commands = await port.listCommands(projectId)
        return { commands: commands.map((c) => ({ ...c, description: c.description?.slice(0, 400) })) }
      },
      'review.diff': async (_c, p) => hub.reviewDiff(p.sessionKey, p.scope, p.turnId, p.path),
      'file.list': async (_c, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        const r = await port.listDir(projectId, p.path || '.', p.dotfiles === true)
        if (!r) throw new RpcFail('not_found', 'folder not found in the project')
        return { entries: r.entries.slice(0, FILE_LIST_MAX), truncated: r.truncated || r.entries.length > FILE_LIST_MAX }
      },
      'file.search': async (_c, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        return { entries: (await port.searchFiles(projectId, p.query)).slice(0, 60) }
      },
      'capability.list': async (_c, p) => {
        const { entry } = await hub.authorize(p.sessionKey)
        const on = new Set(port.sessionCapabilities(entry.sessionFile))
        return {
          capabilities: port.capabilityCatalog().map((c) => ({
            id: c.id,
            available: c.available,
            ...(c.reason ? { reason: c.reason } : {}),
            promptTokens: c.promptTokens,
            tools: c.tools,
            enabled: on.has(c.id),
          })),
        }
      },
      'capability.set': async (_c, p) => {
        const { entry } = await hub.authorize(p.sessionKey)
        if (!port.capabilityCatalog().some((c) => c.id === p.id)) throw new RpcFail('bad_request', 'unknown capability')
        const current = port.sessionCapabilities(entry.sessionFile)
        const next = p.on ? [...new Set([...current, p.id])] : current.filter((c) => c !== p.id)
        const op = async () => {
          port.setSessionCapabilities(entry.sessionFile, next)
          port.notifySettingsChanged('capabilities', entry.sessionFile)
        }
        // Config writes bypass the SDK open-lease, so the host-process lock is NOT
        // enough: fence cross-process (identity guard held across the write +
        // re-probe inside) so a TUI claiming the lease after the first probe
        // still refuses with not_supported and no config change lands.
        const router = this.ctx.turnRouter
        try {
          if (router?.enabled()) await router.runMutationFenced(entry.sessionFile, op)
          else await op()
        } catch (err) {
          throw toRpcFail(err)
        }
        return { enabled: next }
      },
      'settings.cacheWarming.get': async () => ({ mode: await port.getCacheWarming() }),
      'settings.cacheWarming.set': async (_c, p) => {
        const mode = await port.setCacheWarming(p.mode)
        port.notifySettingsChanged('cacheWarming')
        return { mode }
      },
      'share.list': async () => {
        if (!ctx.shares) throw new RpcFail('not_supported', 'share management is unavailable')
        return { shares: ctx.shares.list() }
      },
      'share.create': async (caller, p) => {
        if (!ctx.shares?.create) throw new RpcFail('not_supported', 'share creation is unavailable')
        return ctx.shares.create(caller, p)
      },
      'share.revoke': async (_c, p) => {
        if (!ctx.shares) throw new RpcFail('not_supported', 'share management is unavailable')
        return { ok: ctx.shares.revoke(p.shareId) }
      },
      'session.rename': async (_c, p) => {
        const { entry, projectId } = await hub.authorize(p.sessionKey)
        const title = await this.mutation(p.sessionKey, () => port.renameSession(entry.sessionFile, p.title, projectId))
        port.notifySessionsChanged(projectId)
        return { title }
      },
      'session.delete': async (_c, p) => {
        const { entry, projectId } = await hub.authorize(p.sessionKey)
        await port.deleteSession(entry.sessionFile, projectId)
        port.notifySessionsChanged(projectId)
        return { deleted: true }
      },
      'session.clone': async (_c, p) => {
        const { entry, projectId } = await hub.authorize(p.sessionKey)
        if (entry.projector.sessionState.running) throw new RpcFail('busy', 'stop the run before cloning')
        const file = await port.cloneSession(entry.sessionFile, projectId)
        hub.announceSession(file, projectId)
        return { sessionKey: normalizeSessionFileKey(file) }
      },
      'file.read': async (_c, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        const r = await port.readFilePreview(projectId, p.path)
        if (!r) throw new RpcFail('not_found', 'file not found in the project')
        return r
      },
      'file.create': async (_c, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        const path = await port.createFile(projectId, p.path, p.dir === true)
        return { path }
      },
      'file.rename': async (_c, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        const path = await port.renameFile(projectId, p.path, p.newName)
        return { path }
      },
      'terminal.open': async (caller, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        const id = port.terminalOpen(projectId, { cols: p.cols ?? 120, rows: p.rows ?? 30 }, {
          data: (tid, data) => {
            const conn = this.connById(caller, tid)
            if (conn) conn.sendEvent('terminal.data', { terminalId: tid, data })
          },
          exit: (tid, code) => {
            this.terminals.get(tid)?.close()
            this.terminals.delete(tid)
            const conn = this.connById(caller, tid)
            if (conn) conn.sendEvent('terminal.exit', { terminalId: tid, code })
          },
        })
        this.terminals.set(id, {
          connId: caller.id,
          close: () => port.terminalClose(id),
        })
        return { terminalId: id }
      },
      'terminal.input': async (caller, p) => {
        this.assertTerminalOwner(caller, p.terminalId)
        port.terminalWrite(p.terminalId, p.data)
        return {}
      },
      'terminal.resize': async (caller, p) => {
        this.assertTerminalOwner(caller, p.terminalId)
        port.terminalResize(p.terminalId, p.cols, p.rows)
        return {}
      },
      'terminal.close': async (caller, p) => {
        this.assertTerminalOwner(caller, p.terminalId)
        const t = this.terminals.get(p.terminalId)
        t?.close()
        this.terminals.delete(p.terminalId)
        return {}
      },
      'host.status': async () => {
        const st = port.hostStatus()
        const serve = port.serveConfig?.()
        return {
          appVersion: st.appVersion,
          platform: st.platform,
          sdkVersion: st.sdkVersion,
          ...(st.sdkPath ? { sdkPath: st.sdkPath } : {}),
          ...(st.ownerProtocol ? { ownerProtocol: st.ownerProtocol } : {}),
          ...(serve ? { serve: { configured: true, hostname: serve } } : {}),
        }
      },
      'skills.list': async (_c, p) => {
        const { projectId } = await hub.authorize(p.sessionKey)
        return { skills: await port.listSkills(projectId) }
      },
      'skills.setEnabled': async (_c, p) => {
        const enabled = await port.setSkillEnabled(p.name, p.on)
        return { enabled }
      },
      'extensions.list': async () => ({ extensions: await port.listExtensions() }),
      'ui.respond': async (caller, p) => {
        const route = await this.authorizeUiRoute(caller, p.id, p.sessionKey)
        if (!route) return { accepted: false }
        this.assertGuestShareActive(caller)
        if (route.source === 'tui-owner' && (!p.sessionKey || !p.submissionId)) {
          throw new RpcFail('bad_request', 'TUI-owned UI responses require sessionKey and submissionId')
        }
        const ack = await ui.respondFromRemote({ ...p, ...(p.sessionKey ? { sessionKey: p.sessionKey } : {}) }, route.sessionKey, route.source, () => this.assertGuestShareActive(caller))
        return ack
      },
      'ui.cancel': async (caller, p) => {
        const route = await this.authorizeUiRoute(caller, p.id, p.sessionKey)
        if (!route) return { accepted: false }
        this.assertGuestShareActive(caller)
        if (route.source === 'tui-owner' && (!p.sessionKey || !p.submissionId)) {
          throw new RpcFail('bad_request', 'TUI-owned UI cancellation requires sessionKey and submissionId')
        }
        return ui.cancelFromRemote(p.id, route.sessionKey, p.submissionId, route.source, () => this.assertGuestShareActive(caller))
      },
      'ui.activity': async (caller, p) => {
        await hub.authorize(p.sessionKey)
        this.assertGuestShareActive(caller)
        return { accepted: await ui.activity(p.id, p.sessionKey, () => this.assertGuestShareActive(caller)) }
      },
    }
  }

  private requireGuestShare(caller: RpcCaller): Pick<ShareRecord, 'sessionKey' | 'mode' | 'exp' | 'revokedAt'> {
    const shareId = caller.shareId
    if (!shareId) throw new RpcFail('share_revoked', 'guest share is no longer active')
    const share = this.ctx.getShare?.(shareId)
    if (!share || !this.ctx.isShareActive?.(shareId)) {
      const code: ErrorCode = !share || share.revokedAt !== undefined ? 'share_revoked' : 'share_expired'
      throw new RpcFail(code, code === 'share_revoked' ? 'guest share was revoked' : 'guest share expired')
    }
    return share
  }

  private assertGuestShareActive(caller: RpcCaller): void {
    if (caller.shareId) this.requireGuestShare(caller)
  }

  private guestScopeViolation(caller: RpcCaller, message: string): never {
    const now = this.ctx.now?.() ?? Date.now()
    const recent = (this.guestScopeViolations.get(caller.id) ?? []).filter((at) => now - at < GUEST_SCOPE_VIOLATION_WINDOW_MS)
    const shouldDisconnect = recent.length === GUEST_SCOPE_VIOLATION_LIMIT - 1
    recent.push(now)
    this.guestScopeViolations.set(caller.id, recent)
    if (shouldDisconnect) caller.close?.(4008, 'guest scope violations')
    throw new RpcFail('forbidden', message)
  }

  private assertGuestUiRoute(caller: RpcCaller, route: { source: 'worker' | 'tui-owner'; sessionKey: string } | undefined): void {
    if (!caller.shareId || !route) return
    const share = this.ctx.getShare?.(caller.shareId)
    if (share && route.sessionKey !== share.sessionKey) {
      this.guestScopeViolation(caller, 'UI request belongs to another session')
    }
  }

  /**
   * Authorize a source-aware UI route before forwarding any response body. Legacy id-only worker
   * clients get a metadata-only route lookup, then session authorization/subscription, then a
   * second route lookup. A TUI-owned ID never falls through to the worker path.
   */
  private async authorizeUiRoute(caller: RpcCaller, id: string, sessionKey?: string): Promise<{ source: 'worker' | 'tui-owner'; sessionKey: string } | undefined> {
    if (sessionKey) {
      await this.ctx.hub.authorize(sessionKey)
      const route = this.ctx.ui.routeForId(id)
      this.assertGuestUiRoute(caller, route)
      if (!route || normalizeSessionFileKey(route.sessionKey) !== normalizeSessionFileKey(sessionKey)) return undefined
      const checked = this.ctx.ui.routeForId(id)
      this.assertGuestUiRoute(caller, checked)
      if (!checked || checked.source !== route.source || normalizeSessionFileKey(checked.sessionKey) !== normalizeSessionFileKey(sessionKey)) return undefined
      return route
    }
    const route = this.ctx.ui.routeForId(id)
    this.assertGuestUiRoute(caller, route)
    if (!route) return undefined
    if (route.source === 'tui-owner') throw new RpcFail('bad_request', 'TUI-owned UI methods require sessionKey')
    await this.ctx.hub.authorize(route.sessionKey)
    if (!this.ctx.hub.isSubscribed(caller, route.sessionKey)) throw new RpcFail('forbidden', 'client is not subscribed to this session')
    const checked = this.ctx.ui.routeForId(id)
    this.assertGuestUiRoute(caller, checked)
    if (!checked || checked.source !== 'worker' || normalizeSessionFileKey(checked.sessionKey) !== normalizeSessionFileKey(route.sessionKey)) return undefined
    return checked
  }

  /**
   * Server-side mutation matrix (spec F13): with the inject flag on, a verified
   * TUI-owned session refuses rewind/switchBranch/fork/dequeue/model/thinking/
   * capability/rename with `not_supported` — regardless of client caps, even for
   * direct RPC callers. Flag off (or no router) runs the operation untouched.
   */
  private async mutation<T>(sessionKey: string, op: () => Promise<T>, caller?: RpcCaller): Promise<T> {
    const guardedOp = async () => {
      if (caller) this.assertGuestShareActive(caller)
      return op()
    }
    const router = this.ctx.turnRouter
    if (!router?.enabled()) return guardedOp()
    const auth = await this.ctx.hub.authorize(sessionKey)
    try {
      return await router.runMutation(auth.entry.sessionFile, guardedOp)
    } catch (err) {
      throw toRpcFail(err)
    }
  }

  /** The connection that opened `terminalId` — events only ever go back to that connection. */
  private connById(caller: RpcCaller, terminalId: string): RpcCaller | null {
    const t = this.terminals.get(terminalId)
    if (!t || t.connId !== caller.id) return null
    return caller
  }

  /** Terminal control is owner-only: a viewer connection cannot drive another connection's PTY. */
  private assertTerminalOwner(caller: RpcCaller, terminalId: string): void {
    const t = this.terminals.get(terminalId)
    if (!t) throw new RpcFail('not_found', 'terminal not found')
    if (t.connId !== caller.id) throw new RpcFail('forbidden', 'terminal belongs to another connection')
  }

  /** Connection gone: kill its terminals so no host PTY outlives its client. */
  detachTerminals(connId: string): void {
    this.guestScopeViolations.delete(connId)
    for (const [id, t] of this.terminals) {
      if (t.connId === connId) {
        t.close()
        this.terminals.delete(id)
      }
    }
  }

  async dispatch(caller: RpcCaller, method: string, rawParams: unknown): Promise<unknown> {
    const guestShare = caller.shareId ? this.requireGuestShare(caller) : undefined
    if (!isRemoteMethod(method)) {
      if (guestShare) this.guestScopeViolation(caller, 'method is not available to guests')
      throw new RpcFail('not_supported', `unknown method ${method}`)
    }
    const def = REMOTE_METHODS[method]
    // Share management is never part of the guest surface, including operator-mode guests.
    if (guestShare && method.startsWith('share.')) this.guestScopeViolation(caller, 'share management is not available to guests')
    if (guestShare && !GUEST_SHARED_METHODS.has(method) && !(guestShare.mode === 'operator' && GUEST_EDIT_METHODS.has(method))) {
      this.guestScopeViolation(caller, 'method is not available to guests')
    }
    if (!roleAllows(caller.role(), def.role)) throw new RpcFail('forbidden', 'this device is read-only')
    const parsed = def.params.safeParse(rawParams ?? {})
    if (!parsed.success) throw new RpcFail('bad_request', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
    if (guestShare) {
      const requestedSession = (parsed.data as { sessionKey?: unknown }).sessionKey
      if (typeof requestedSession === 'string' && requestedSession !== guestShare.sessionKey) {
        this.guestScopeViolation(caller, 'session is outside the guest share')
      }
      if (method === 'attachment.get') {
        const path = (parsed.data as MethodParams<'attachment.get'>).path
        if (!await this.ctx.hub.isAttachmentReferenced(guestShare.sessionKey, path)) {
          this.guestScopeViolation(caller, 'attachment is not referenced by the shared session')
        }
      }
    }
    const handler = this.handlers[method] as Handler<typeof method>
    try {
      // Perf evidence (SPEC T1): landing methods + turn.send feed main.log timing lines.
      return await perfDispatch(method, parsed.data, () => handler(caller, parsed.data as never))
    } catch (error) {
      // Owner-protocol failures surface as typed codes, not generic internal errors.
      if (error instanceof WorkerOwnerConflictError) {
        throw new RpcFail(error.code, error.message, error.code === 'owner_unavailable')
      }
      throw error
    }
  }
}
