import { dirname } from 'path'
import { app } from 'electron'
import { getActiveSdkModule } from './ipc/sdk-session'
import { workerManager } from './worker-manager'
import { getDesktopTurnRouter } from './remote/desktop-turn-router'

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
    // Worker 可能未就绪或路径不匹配，回退主进程直接写 JSONL
  }

  try {
    const { SessionManager } = await getActiveSdkModule(app.getPath('userData'))
    const sm = SessionManager.open(sessionFile, undefined, cwd)
    if (tuiRouter.enabled() && (await tuiRouter.isTuiOwned(sessionFile))) {
      return { ok: false, error: 'not_supported: session is owned by the Li TUI' }
    }
    sm.appendSessionInfo(name)
    return { ok: true }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: msg }
  }
}