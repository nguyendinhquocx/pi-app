/**
 * listCommands result cache (SPEC-2026-12-06-li-worker-turn-start-perf T5).
 *
 * The host rebuilds the static slash catalog on every landing `command.list` — an
 * on-thread fs walk the web client waits for before its first turn. This cache holds the
 * last computed list for TTL 30s keyed by a source stamp (dir mtimes + overrides JSON).
 * External file edits stay stale up to 30s by design (no recursive watcher in scope).
 * `listSkills` and the desktop `ipc:commands.list` deliberately do NOT use this cache.
 */
import { statSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type CommandRow = { name: string; description?: string; category: 'prompt' | 'skill' | 'extension' }

const TTL_MS = 30_000

type CacheEntry = { projectId: string; stamp: string; value: CommandRow[]; expiresAt: number }

let entry: CacheEntry | null = null
let inflight: { projectId: string; promise: Promise<CommandRow[]> } | null = null

/** mtime stamp of one source path ('absent' when it does not exist). */
function mtimePart(path: string): string {
  try {
    return `${path}:${statSync(path).mtimeMs}`
  } catch {
    return `${path}:absent`
  }
}

/**
 * Stamp = project + global source dirs/files + the current skill-overrides JSON (their
 * cheapest revision). Covers: prompts dirs, skills dirs, extensions dirs, project
 * `.pi/settings.json` and the agent settings file.
 */
export function buildCommandsStamp(
  projectId: string,
  agentDir: string,
  agentSettingsFile: string | null,
  overridesJson: string,
): string {
  const parts = [
    mtimePart(join(projectId, '.pi', 'prompts')),
    mtimePart(join(projectId, '.pi', 'skills')),
    mtimePart(join(projectId, '.agents', 'skills')),
    mtimePart(join(projectId, '.pi', 'extensions')),
    mtimePart(join(projectId, '.pi', 'settings.json')),
    mtimePart(join(agentDir, 'prompts')),
    mtimePart(join(agentDir, 'skills')),
    mtimePart(join(agentDir, 'extensions')),
    agentSettingsFile && existsSync(agentSettingsFile) ? mtimePart(agentSettingsFile) : `${agentSettingsFile}:absent`,
    overridesJson,
  ]
  return parts.join('|')
}

export function getCachedCommands(projectId: string, stamp: string, nowMs = Date.now()): CommandRow[] | null {
  if (!entry) return null
  if (entry.projectId !== projectId || entry.stamp !== stamp) return null
  if (nowMs >= entry.expiresAt) return null
  return entry.value
}

export function putCachedCommands(projectId: string, stamp: string, value: CommandRow[], nowMs = Date.now()): void {
  entry = { projectId, stamp, value, expiresAt: nowMs + TTL_MS }
}

/** Called by the mutation hooks — setSkillEnabled / transfer / description-write / SDK switch. */
export function invalidateCommandsCache(): void {
  entry = null
}

export function getInflightCommands(projectId: string): Promise<CommandRow[]> | null {
  return inflight && inflight.projectId === projectId ? inflight.promise : null
}

export function setInflightCommands(projectId: string, promise: Promise<CommandRow[]>): void {
  inflight = { projectId, promise }
  void promise.finally(() => {
    if (inflight?.promise === promise) inflight = null
  })
}

export function resetCommandsCacheForTest(): void {
  entry = null
  inflight = null
}

export function commandsCacheTtlMs(): number {
  return TTL_MS
}
