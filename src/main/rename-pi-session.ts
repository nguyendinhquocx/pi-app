import { dirname } from 'path'
import { app } from 'electron'
import { getActiveSdkModule } from './ipc/sdk-session'
import { workerManager } from './worker-manager'
import { getDesktopTurnRouter } from './remote/desktop-turn-router'
import { resolveActiveAgentDir } from './agent-dir'
import { withForeignLeaseGuard } from '@shared/foreign-lease'

/** 与 pi TUI `/name`、session selector rename 一致：追加 JSONL `session_info`。 */
export async function renamePiSessionOnDisk(
  sessionFile: string,
  title: string,
  workspaceCwd?: string,
): Promise<{ ok: boolean; error?: string }> {
  const name = title.trim()
  if (!name) return { ok: false, error: 'empty title' }
  // Point-of-mutation fence (SPEC-2026-12-07 T4): the direct SessionManager append below is
  // gated only in-process by the SDK — it does NOT acquire the open-lease, so a TUI-owned
  // transcript must be refused here, as late as possible before the sync append.
  const tuiRouter = getDesktopTurnRouter()
  if (tuiRouter.enabled() && (await tuiRouter.isTuiOwned(sessionFile))) {
    return { ok: false, error: 'not_supported: session is owned by the Li TUI' }
  }
  const cwd = workspaceCwd || workerManager.cwd || dirname(sessionFile)

  if (workerManager.isRunning && workerManager.cwd) {
    // Immediate recheck right before the worker RPC (the worker handler re-fences sync at its
    // own point of append — see worker-handlers-session.ts handleSessionrenamefile).
    if (tuiRouter.enabled() && (await tuiRouter.isTuiOwned(sessionFile))) {
      return { ok: false, error: 'not_supported: session is owned by the Li TUI' }
    }
    const r = await workerManager.renameSessionFile(sessionFile, name)
    if (r.ok) return { ok: true }
    // A worker-side ownership refusal is terminal: never fall through to the direct append,
    // which would bypass the very fence the worker just enforced.
    if (r.error?.includes('not_supported')) return { ok: false, error: r.error }
    // Worker 可能未就绪或路径不匹配，回退主进程直接写 JSONL
  }

  try {
    const sdkModule = await getActiveSdkModule(app.getPath('userData'))
    const sm = sdkModule.SessionManager.open(sessionFile, undefined, cwd)
    if (tuiRouter.enabled() && (await tuiRouter.isTuiOwned(sessionFile))) {
      return { ok: false, error: 'not_supported: session is owned by the Li TUI' }
    }
    // Identity-guard fence in the same sync turn as the append (covers bridge-unverifiable
    // cases where a live lease exists but the probe cannot prove it, and serializes against
    // a concurrent TUI lease acquisition on the SDK side).
    const pathHash = sdkModule.canonicalTranscriptIdentity(sessionFile).pathHash
    const guarded = withForeignLeaseGuard({ pathHash, agentDir: resolveActiveAgentDir() }, () => sm.appendSessionInfo(name))
    if (!guarded.ok) {
      return { ok: false, error: `not_supported: ${guarded.message}` }
    }
    return { ok: true }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: msg }
  }
}