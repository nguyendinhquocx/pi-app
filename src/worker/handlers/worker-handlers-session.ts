import { refreshAgentContext } from '../session-context-refresh.js'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sessionTreePreview, type PiSessionMessage } from '@shared/worker-message'
import { buildTimelinePageFromSessionFile, sessionTimelineError } from '@shared/session-jsonl-timeline'
import { projectTimelineItems } from '@shared/timeline-projection'
import { toolCallDetailFromPi } from '@shared/tool-call-detail'
import { errorMessage } from '@shared/error-message'
import type { SettingsManager } from '@earendil-works/pi-coding-agent'
import { sessionFilePathsEqual } from '@shared/session-file-path'
import { classifyOwnerError } from '../worker-owner-protocol.js'
import { timelineItemsFromBranchPath } from '../worker-timeline.js'
import { boundThinkingLevel } from '../worker-model-thinking.js'
import type { WorkerIncomingMessage } from '../worker-port-types.js'
import type { WorkerReply } from '../worker-handler-types.js'
import {
  st,
  disposeRuntimeOrSession,
  initSession,
  switchOrLoadSession,
  reloadSessionFromDisk,
  runtimeNewSession,
  runtimeFork,
  isSessionBusy,
  baseEvent,
  emit,
  currentSessionModelKey,
  listSessions,
  availableThinkingLevels,
} from '../worker-runtime.js'



function currentModelFallbackMessage(): string | undefined {
  const message = String(st.runtime?.modelFallbackMessage || '').trim()
  return message || undefined
}

export async function handleSetmodel(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
  const provider = String(msg.provider ?? '')
  const modelId = String(msg.modelId ?? '')
  if (!st.session) {
    reply({ type: 'error', error: 'Worker session not started' })
    return
  }
  // 会话内切模型只影响当前会话：SDK 的 session.setModel 会同时改写全局默认模型
  // （settingsManager.setDefaultModelAndProvider），会话 JSONL 已按会话持久化模型，
  // 全局默认应只由设置页修改——切完立刻还原。
  const settingsManager: SettingsManager | null = st.session.settingsManager ?? null
  const prevDefault =
    settingsManager && typeof settingsManager.getDefaultProvider === 'function'
      ? { provider: settingsManager.getDefaultProvider(), model: settingsManager.getDefaultModel() }
      : null
  const restoreGlobalDefault = () => {
    if (!settingsManager || !prevDefault?.model) return
    const current = { provider: settingsManager.getDefaultProvider(), model: settingsManager.getDefaultModel() }
    if (current.model !== prevDefault.model || current.provider !== prevDefault.provider) {
      settingsManager.setDefaultModelAndProvider(prevDefault.provider ?? '', prevDefault.model)
    }
  }
  try {
    const model = st.modelRuntime?.getModel(provider, modelId)
    if (!model) {
      reply({ type: 'error', error: `MODEL_NOT_FOUND: ${provider}/${modelId}` })
      return
    }
    await st.session.setModel(model as Parameters<typeof st.session.setModel>[0])
    restoreGlobalDefault()
    const actualModel = currentSessionModelKey()
    if (actualModel !== `${provider}/${modelId}`) {
      reply({ type: 'error', error: `MODEL_NOT_CONFIRMED: ${actualModel || 'unknown'}` })
      return
    }
    // Model bound to a thinking level (Settings → Models / picker "remember for this model").
    const bound = boundThinkingLevel(provider, modelId)
    if (bound && bound !== st.session.thinkingLevel) setSessionThinkingPreservingDefault(bound)
    emit({ ...baseEvent(), type: 'run', phase: 'state', model: actualModel, thinkingLevel: st.session.thinkingLevel, availableThinkingLevels: availableThinkingLevels() })
    reply({ type: 'setModel-done', modelId: actualModel })
  } catch (e: unknown) {
    // setModel 在写默认之后才可能抛错（如 setThinkingLevel 重钳制）：同样还原默认。
    restoreGlobalDefault()
    const message = errorMessage(e)
    console.error('[Worker] setModel failed:', e)
    reply({ type: 'error', error: message })
  }
}


/**
 * 与 handleSetmodel 同理：SDK 的 setThinkingLevel 会同时改写全局默认思考级别
 * （setDefaultThinkingLevel），会话 JSONL 已按会话持久化——只还原全局默认。
 */
function setSessionThinkingPreservingDefault(level: string): void {
  const settingsManager: SettingsManager | null = st.session?.settingsManager ?? null
  const prevLevel =
    settingsManager && typeof settingsManager.getDefaultThinkingLevel === 'function'
      ? settingsManager.getDefaultThinkingLevel()
      : undefined
  st.session?.setThinkingLevel(level as Parameters<NonNullable<typeof st.session>['setThinkingLevel']>[0])
  if (
    settingsManager &&
    prevLevel !== undefined &&
    settingsManager.getDefaultThinkingLevel() !== prevLevel
  ) {
    settingsManager.setDefaultThinkingLevel(prevLevel)
  }
}

export async function handleSetthinkinglevel(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        setSessionThinkingPreservingDefault(String(msg.level ?? ''))
        if (st.session) {
          const modelStr = currentSessionModelKey()
          emit({ ...baseEvent(), type: 'run', phase: 'state', model: modelStr, thinkingLevel: st.session.thinkingLevel, availableThinkingLevels: availableThinkingLevels() })
        }
        reply({ type: 'setThinkingLevel-done' })
        return
}


export async function handleNewsession(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        try {
          if (isSessionBusy()) {
            reply({ type: 'error', error: 'SESSION_BUSY' })
            return
          }
          // initSession already created a blank session; replacing it would trigger switch guards.
          if (st.promptSent) {
            const result = await runtimeNewSession()
            if (result.cancelled) {
              reply({ type: 'error', error: 'SESSION_NEW_CANCELLED' })
              return
            }
          } else if (!st.session) {
            await initSession(st.currentCwd || process.cwd())
          }
          st.promptSent = false
          reply({
            type: 'newSession-done',
            sessionId: st.currentSessionId,
            sessionFile: st.session?.sessionFile,
          })
        } catch (e: unknown) {
          reply({ type: 'error', error: `newSession failed: ${errorMessage(e)}` })
        }
        return
}


export async function handleListsessions(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        const sessions = await listSessions(msg.cwd || st.currentCwd)
        reply({ type: 'listSessions-done', sessions })
        return
}


function applyLeafOverrideToLiveSession(leafId: string | null | undefined): void {
  // Rebinding a running session must not discard its newly appended prompt or tool results.
  if (leafId === undefined || !st.session || isSessionBusy()) return
  try {
    const sm = st.session.sessionManager
    if (leafId === null) {
      sm.resetLeaf?.()
    } else if (typeof leafId === 'string' && leafId.length > 0) {
      // branch() only moves the in-memory tip; agent messages must follow.
      sm.branch(leafId)
    }
    const ctx = sm.buildSessionContext?.()
    if (ctx?.messages) refreshAgentContext(st.session as never, ctx.messages)
  } catch (e) {
    console.error('[Worker] applyLeafOverride failed:', e)
  }
}

export async function handleLoadsession(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        try {
          const targetFile = msg.sessionFile as string
          const force = msg.force === true
          const forceReload = msg.forceReload === true
          const leafOverride =
            typeof msg.leafId === 'string'
              ? msg.leafId
              : msg.leafId === null
                ? null
                : undefined
          // Path-normalize: UI / pool keys often differ by slash or drive case from pi's sessionFile.
          // Strict === caused dispose+reopen thrash and worker-exit during rewind.
          if (st.session && sessionFilePathsEqual(st.session.sessionFile, targetFile)) {
            // forceReload (SPEC T3): skip the same-file fast-path and re-read the canonical file
            // from disk — used after an owner-epoch change, never with a leaf override. A busy
            // turn is never interrupted; the next idle send heals via the fresh-check.
            if (forceReload && !isSessionBusy()) {
              await reloadSessionFromDisk(targetFile)
              // An explicit caller leaf (host force path) still applies on top of the canonical
              // reload; the epoch-changed host path never sends one, so cached stale tips cannot
              // leak here. applyLeafOverrideToLiveSession keeps its own busy guard.
              if (leafOverride !== undefined) applyLeafOverrideToLiveSession(leafOverride)
            } else {
              applyLeafOverrideToLiveSession(leafOverride)
            }
            const modelStr = currentSessionModelKey()
            reply({
              type: 'loadSession-done',
              sessionId: st.currentSessionId,
              model: modelStr,
              thinkingLevel: st.session.thinkingLevel,
              leafId: st.session.sessionManager.getLeafId?.() ?? null,
              modelFallbackMessage: currentModelFallbackMessage(),
            })
            return
          }
          const busy =
            !force &&
            st.session &&
            isSessionBusy() &&
            st.session.sessionFile &&
            !sessionFilePathsEqual(st.session.sessionFile, targetFile)
          if (busy) {
            reply({
              type: 'error',
              error: 'WORKER_AGENT_BUSY',
              busySessionFile: st.session!.sessionFile,
            })
            return
          }
          st.agentTurnActive = false
          await switchOrLoadSession(String(msg.sessionFile ?? ''), leafOverride)
          st.promptSent = true
          const modelStr = currentSessionModelKey()
          const ownerEpoch = typeof st.session?.getOwnerStatus === 'function' ? (st.session.getOwnerStatus() as { ownerEpoch?: number }).ownerEpoch : undefined
          reply({
            type: 'loadSession-done',
            sessionId: st.currentSessionId,
            model: modelStr,
            thinkingLevel: st.session?.thinkingLevel,
            leafId: st.session?.sessionManager.getLeafId?.() ?? null,
            modelFallbackMessage: currentModelFallbackMessage(),
            ownerEpoch,
          })
        } catch (e: unknown) {
          const classified = classifyOwnerError(e)
          if (classified.code) {
            reply({
              type: 'error',
              error: `loadSession failed: ${classified.message}`,
              code: classified.code,
              ...(classified.ownerPid !== undefined ? { ownerPid: classified.ownerPid } : {}),
            })
            return
          }
          reply({ type: 'error', error: `loadSession failed: ${errorMessage(e)}` })
        }
        return
}


/**
 * Liveness of a lease holder with SDK death-proof semantics: only a proven-dead
 * process (not found, or start identity mismatch/reboot) counts as dead;
 * anything unprovable counts as alive (fail closed).
 */
function leaseHolderAlive(pid: number, startUtc: string): boolean {
  if (startUtc === 'UNKNOWN') return true
  if (process.platform === 'win32') {
    try {
      const query =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
        `if ($null -eq $p) { '__PI_PROCESS_NOT_FOUND__' } else { $p.CreationDate.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'") }`
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      })
      if (run.status !== 0 || run.error) return true
      const line = String(run.stdout).split(/\r?\n/).find((c) => c.trim() !== '')?.trim()
      if (!line || line === '__PI_PROCESS_NOT_FOUND__') return false
      return line === startUtc
    } catch {
      return true
    }
  }
  if (process.platform === 'linux') {
    const match = startUtc.match(/^linux-v1:([^:]+):(\d+)$/)
    if (!match) return true
    try {
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      if (bootId !== match[1]) return false
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]
      return ticks === match[2]
    } catch (e) {
      return (e as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT'
    }
  }
  return true
}

/**
 * True when another live process holds an open lease for this transcript.
 * Synchronous on purpose: the caller runs it in the same JS turn as the
 * append it fences (SessionManager writes bypass the open-lease). Unprovable
 * ownership (missing SDK helpers, unreadable records) fails closed.
 */
function foreignLiveLeaseExists(file: string): boolean {
  try {
    const sdkAny = st.sdk as unknown as Record<string, unknown> | undefined
    const canonical = sdkAny?.canonicalTranscriptIdentity as ((p: string) => { pathHash: string }) | undefined
    const getAgentDir = sdkAny?.getAgentDir as (() => string) | undefined
    if (!canonical || !getAgentDir) return true
    const { pathHash } = canonical(file)
    const leasesDir = join(getAgentDir(), 'session-open-leases', 'leases')
    if (!existsSync(leasesDir)) return false
    for (const name of readdirSync(leasesDir)) {
      if (!name.endsWith('.json')) continue
      let record: { path_hash?: unknown; lease_state?: unknown; pid?: unknown; process_start_utc?: unknown }
      try {
        record = JSON.parse(readFileSync(join(leasesDir, name), 'utf8')) as typeof record
      } catch {
        return true
      }
      if (record?.path_hash !== pathHash || record?.lease_state !== 'open') continue
      const pid = Number(record.pid)
      if (!Number.isInteger(pid) || pid === process.pid) continue
      if (leaseHolderAlive(pid, String(record.process_start_utc ?? 'UNKNOWN'))) return true
    }
    return false
  } catch {
    return true
  }
}

export async function handleSessionrenamefile(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        try {
          const file = msg.sessionFile as string
          const title = String(msg.title || '').trim()
          if (!file || !title) {
            reply({ type: 'sessionRenameFile-done', ok: false, error: 'missing file or title' })
            return
          }
          if (st.session && sessionFilePathsEqual(st.session.sessionFile, file)) {
            st.session.setSessionName(title)
          } else {
            const sm = st.sdk!.SessionManager.open(file, undefined, st.currentCwd)
            // Point-of-mutation fence (T4): refuse while a foreign live lease owns this
            // transcript — checked synchronously in the same turn as the append below.
            if (foreignLiveLeaseExists(file)) {
              reply({ type: 'sessionRenameFile-done', ok: false, error: 'not_supported: session is owned by another live writer' })
              return
            }
            sm.appendSessionInfo(title)
          }
          reply({ type: 'sessionRenameFile-done', ok: true, title })
        } catch (e: unknown) {
          reply({ type: 'sessionRenameFile-done', ok: false, error: errorMessage(e) })
        }
        return
}


export async function handleSessiondeletefile(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
  const file = msg.sessionFile as string
  if (!file) {
    reply({ type: 'sessionDeleteFile-done', ok: false, error: 'missing file' })
    return
  }
  if (st.sessionDeleteInProgress) {
    reply({ type: 'sessionDeleteFile-done', ok: false, error: 'SESSION_DELETE_IN_PROGRESS' })
    return
  }

  const deletedLive = !!st.session && sessionFilePathsEqual(st.session.sessionFile, file)
  if (deletedLive && isSessionBusy()) {
    reply({ type: 'sessionDeleteFile-done', ok: false, error: 'SESSION_BUSY' })
    return
  }

  const currentCwd = st.currentCwd
  st.sessionDeleteInProgress = true
  try {
    const fs = await import('node:fs')
    // On Windows, the live runtime can still own the JSONL file. Dispose it before unlinking
    // so the host releases its own handle; active turns were refused above rather than killed.
    if (deletedLive) await disposeRuntimeOrSession()
    if (fs.existsSync(file)) await fs.promises.unlink(file)

    // Deletion is committed once unlink succeeds. Rebuild a blank worker session afterward;
    // rebuild failure must not claim that the file deletion failed.
    if (deletedLive) {
      try {
        await initSession(currentCwd)
      } catch (rebuildError: unknown) {
        console.warn('[Worker] sessionDeleteFile: rebuild after delete failed', errorMessage(rebuildError))
      }
    }

    // Main re-keys its pool slot from the session this worker actually holds now.
    const liveFile = st.session?.sessionFile
    const replacement = deletedLive && liveFile && !sessionFilePathsEqual(liveFile, file) ? liveFile : null
    reply({
      type: 'sessionDeleteFile-done',
      ok: true,
      sessionFile: replacement,
      sessionId: replacement ? st.currentSessionId : undefined,
    })
  } catch (e: unknown) {
    // If unlink failed after we released the live runtime, restore the original session when
    // possible. If it is still externally locked, leave a fresh unbound worker rather than a
    // slot whose runtime was disposed; main will re-key it from the replacement path.
    if (deletedLive && !st.session) {
      try {
        await switchOrLoadSession(file)
      } catch (restoreError: unknown) {
        console.warn('[Worker] sessionDeleteFile: restore after unlink failure failed', errorMessage(restoreError))
        try {
          await initSession(currentCwd)
        } catch (rebuildError: unknown) {
          console.warn('[Worker] sessionDeleteFile: fallback runtime rebuild failed', errorMessage(rebuildError))
        }
      }
    }
    const liveFile = st.session?.sessionFile ?? null
    reply({
      type: 'sessionDeleteFile-done',
      ok: false,
      error: errorMessage(e),
      ...(deletedLive ? { sessionFile: liveFile, sessionId: liveFile ? st.currentSessionId : undefined } : {}),
    })
  } finally {
    st.sessionDeleteInProgress = false
  }
}


export async function handleGetsessiontree(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        if (!st.session) {
          reply({ type: 'getSessionTree-done', nodes: [], leafId: null })
          return
        }
        try {
          const sm = st.session.sessionManager
          const leafId = sm.getLeafId?.() ?? null
          type FlatNode = {
            id: string
            parentId: string | null
            depth: number
            label?: string
            entryType: string
            timestamp?: string
            isLeaf: boolean
            role?: string
            preview?: string
          }
          const previewFromMsg = (m: PiSessionMessage): string => sessionTreePreview(m, 120)
          const flat: FlatNode[] = []
          const walk = (nodes: unknown[], depth: number, parentId: string | null) => {
            for (const n of nodes) {
              const node = n as { entry?: { id?: string; type?: string; timestamp?: string; message?: PiSessionMessage }; label?: string; children?: unknown[] }
              const e = node.entry
              const id = e?.id as string
              if (!id) continue
              const row: FlatNode = {
                id,
                parentId,
                depth,
                label: node.label || undefined,
                entryType: e?.type || 'unknown',
                timestamp: e?.timestamp,
                isLeaf: id === leafId,
              }
              if (e?.type === 'message' && e.message) {
                row.role = e.message.role
                row.preview = previewFromMsg(e.message)
              }
              flat.push(row)
              if (node.children?.length) walk(node.children, depth + 1, id)
            }
          }
          walk(sm.getTree(), 0, null)
          reply({ type: 'getSessionTree-done', nodes: flat, leafId })
        } catch (e: unknown) {
          reply({ type: 'error', error: `getSessionTree failed: ${errorMessage(e)}` })
        }
        return
}


export async function handleNavigatetree(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        const navSession = st.session
        if (!navSession) { reply({ type: 'error', error: 'No session' }); return }
        if (isSessionBusy()) {
          reply({ type: 'error', error: 'SESSION_BUSY' })
          return
        }
        try {
          const navOpts = {
            summarize: msg.summarize === true,
            customInstructions: typeof msg.customInstructions === 'string' ? msg.customInstructions : undefined,
            replaceInstructions: typeof msg.replaceInstructions === 'string' ? msg.replaceInstructions : undefined,
            label: typeof msg.label === 'string' ? msg.label : undefined,
          } as Parameters<typeof navSession.navigateTree>[1]
          const result = await navSession.navigateTree(String(msg.targetId ?? ''), navOpts)
          const leafId = navSession.sessionManager.getLeafId?.() ?? null
          reply({
            type: 'navigateTree-done',
            cancelled: result.cancelled,
            editorText: result.editorText,
            leafId,
            sessionMeta: navSession.model
              ? {
                  model: currentSessionModelKey(),
                  thinkingLevel: navSession.thinkingLevel,
                }
              : { thinkingLevel: navSession.thinkingLevel },
          })
        } catch (e: unknown) {
          reply({ type: 'error', error: `navigateTree failed: ${errorMessage(e)}` })
        }
        return
}



/** TUI /fork — new session file from user entry (position: before). */
export async function handleFork(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
  try {
    if (!st.session || !st.runtime) {
      reply({ type: 'error', error: 'No session' })
      return
    }
    if (isSessionBusy()) {
      reply({ type: 'error', error: 'SESSION_BUSY' })
      return
    }
    const entryId = String(msg.entryId || msg.fromMessageId || '').trim()
    if (!entryId) {
      reply({ type: 'error', error: 'missing entryId' })
      return
    }
    const position =
      msg.position === 'at' || msg.position === 'before' ? (msg.position as 'at' | 'before') : 'before'
    const result = await runtimeFork(entryId, { position })
    if (result.cancelled) {
      reply({
        type: 'fork-done',
        cancelled: true,
        sessionId: st.currentSessionId,
        sessionFile: st.session?.sessionFile,
      })
      return
    }
    st.promptSent = true
    reply({
      type: 'fork-done',
      cancelled: false,
      sessionId: st.currentSessionId,
      sessionFile: st.session?.sessionFile,
      editorText: result.selectedText,
      model: currentSessionModelKey(),
      thinkingLevel: st.session?.thinkingLevel,
    })
  } catch (e: unknown) {
    reply({ type: 'error', error: `fork failed: ${errorMessage(e)}` })
  }
}

/** TUI /clone — fork(leafId, { position: 'at' }). */
export async function handleClone(_msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
  try {
    if (!st.session || !st.runtime) {
      reply({ type: 'error', error: 'No session' })
      return
    }
    if (isSessionBusy()) {
      reply({ type: 'error', error: 'SESSION_BUSY' })
      return
    }
    const leafId = st.session.sessionManager.getLeafId?.()
    if (!leafId) {
      reply({ type: 'error', error: 'nothing_to_clone' })
      return
    }
    const result = await runtimeFork(leafId, { position: 'at' })
    if (result.cancelled) {
      reply({
        type: 'clone-done',
        cancelled: true,
        sessionId: st.currentSessionId,
        sessionFile: st.session?.sessionFile,
      })
      return
    }
    st.promptSent = true
    reply({
      type: 'clone-done',
      cancelled: false,
      sessionId: st.currentSessionId,
      sessionFile: st.session?.sessionFile,
      model: currentSessionModelKey(),
      thinkingLevel: st.session?.thinkingLevel,
    })
  } catch (e: unknown) {
    reply({ type: 'error', error: `clone failed: ${errorMessage(e)}` })
  }
}

export async function handleGetforkmessages(_msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
  try {
    if (!st.session) {
      reply({ type: 'getForkMessages-done', messages: [] })
      return
    }
    const messages = st.session.getUserMessagesForForking?.() ?? []
    reply({ type: 'getForkMessages-done', messages })
  } catch (e: unknown) {
    reply({ type: 'error', error: `getForkMessages failed: ${errorMessage(e)}` })
  }
}


let manualCompactionInFlight = false

export async function handleCompact(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
  const session = st.session
  if (!session) {
    reply({ type: 'error', error: 'No session' })
    return
  }
  if (manualCompactionInFlight || session.isCompacting) {
    reply({ type: 'error', error: 'COMPACTION_BUSY' })
    return
  }
  manualCompactionInFlight = true
  try {
    const result = await session.compact(msg.customInstructions)
    reply({
      type: 'compact-done',
      sessionId: session.sessionId,
      tokensSaved: Math.max(0, result.tokensBefore - (result.estimatedTokensAfter ?? result.tokensBefore)),
    })
  } catch (e: unknown) {
    reply({ type: 'error', error: errorMessage(e) })
  } finally {
    manualCompactionInFlight = false
  }
}

export async function handleRunextensioncommand(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        if (!st.session) { reply({ type: 'error', error: 'No st.session' }); return }
        const text = String(msg.text || '').trim()
        if (!text.startsWith('/')) {
          reply({ type: 'error', error: 'Expected slash command' })
          return
        }
        reply({ type: 'runExtensionCommand-done' })
        void (async () => {
          try {
            const sess = st.session!
            const streaming = sess.isStreaming || st.agentTurnActive
            await sess.prompt(
              text,
              streaming ? { streamingBehavior: 'followUp' } : undefined,
            )
          } catch (e: unknown) {
            console.error('[Worker] runExtensionCommand failed:', e)
          }
        })()
        return
}


export async function handleGetmessages(msg: WorkerIncomingMessage, reply: WorkerReply): Promise<void> {
        try {
          const sessionFile = String(msg.sessionFile ?? '')
          // Prefer explicit leaf after navigateTree; else live session leaf when same file.
          let leafId: string | null | undefined =
            typeof msg.leafId === 'string'
              ? msg.leafId
              : msg.leafId === null
                ? null
                : undefined
          if (
            leafId === undefined &&
            st.session &&
            sessionFilePathsEqual(st.session.sessionFile, sessionFile)
          ) {
            leafId = st.session.sessionManager.getLeafId?.() ?? null
          }
          const page = await buildTimelinePageFromSessionFile(
            sessionFile,
            {
              offset: msg.offset,
              limit: msg.limit,
              leafId,
              activeSdkPath: st.activeSdkPath,
            },
            timelineItemsFromBranchPath,
          )
          const projected = projectTimelineItems(page.items as Parameters<typeof projectTimelineItems>[0])
          const items = projected.map((row) => {
            if (row.type !== 'tool-call') return row
            const detail = toolCallDetailFromPi(
              String(row.toolName ?? ''),
              row.toolArgs,
              row.toolOutput,
            )
            return { ...row, toolDetail: detail }
          })
          reply({
            type: 'getMessages-done',
            ...page,
            sourceCount: page.items.length,
            items,
          })
        } catch (e: unknown) {
          reply({ type: 'error', error: sessionTimelineError(e) })
        }
        return
}
