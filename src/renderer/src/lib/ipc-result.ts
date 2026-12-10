/**
 * Structured IPC error envelope guard (prompt handlers).
 *
 * Electron's ipcMain.handle drops custom Error properties (e.g. BridgeClientError.code)
 * across the boundary, so routed errors (unknown_state, busy, ...) travel back as a
 * resolved `{ ok: false, code, error }` result instead of a rejection. The renderer
 * treats a resolved invoke as "sent", so callers must re-throw locally via this guard
 * to keep both the failure semantics and the machine-readable code (T7 surfaces it).
 */
export function throwIfIpcError<T>(bind: T): T {
  const b = bind as { ok?: unknown; code?: unknown; error?: unknown } | null
  if (b && b.ok === false) {
    const code = typeof b.code === 'string' && b.code ? b.code : 'unknown_state'
    const err = new Error(typeof b.error === 'string' && b.error ? b.error : code) as Error & { code?: string }
    err.code = code
    throw err
  }
  return bind
}
