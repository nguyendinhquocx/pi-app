import { registerHandler } from '../registry'
import { workerManager } from '../../worker-manager'
import { configStore } from '../../config-store'
import { routeDesktopUiActivity, routeDesktopUiCancel, routeDesktopUiResponse } from '../../remote-gateway-service'

export function registerExtensionUiHandlers(): void {
  registerHandler('ipc:extension.respondUI', async (req) => {
    const routed = await routeDesktopUiResponse(req)
    if (routed.handled) {
      return {
        ok: true,
        accepted: routed.accepted,
        ...(routed.status ? { status: routed.status } : {}),
        ...(routed.retryAfterMs !== undefined ? { retryAfterMs: routed.retryAfterMs } : {}),
      }
    }
    if (req.source === 'tui-owner' || typeof req.sessionKey === 'string' || typeof req.submissionId === 'string') {
      return { ok: true, accepted: false, status: 'already_answered' }
    }
    workerManager.respondExtensionUI(req)
    return { ok: true, accepted: true }
  })

  registerHandler('ipc:extension.cancelUI', async (req) => {
    const routed = await routeDesktopUiCancel(req.id, req.submissionId, req.reason)
    if (routed.handled) {
      return {
        ok: true,
        accepted: routed.accepted,
        ...(routed.status ? { status: routed.status } : {}),
        ...(routed.retryAfterMs !== undefined ? { retryAfterMs: routed.retryAfterMs } : {}),
      }
    }
    if (req.source === 'tui-owner' || typeof req.sessionKey === 'string' || typeof req.submissionId === 'string') {
      return { ok: true, accepted: false, status: 'already_answered' }
    }
    workerManager.cancelExtensionUI(req.id, req.reason ?? 'renderer-cancel')
    return { ok: true, accepted: true }
  })

  registerHandler('ipc:extension.activityUI', async (req) => {
    if (typeof req.id !== 'string' || typeof req.sessionKey !== 'string') return { ok: true, accepted: false }
    return { ok: true, accepted: await routeDesktopUiActivity(req.id, req.sessionKey) }
  })

  registerHandler('ipc:extension.config.get', async (req) => {
    const workspaceId = req.workspaceId || workerManager.cwd || configStore.get('currentProject') || ''
    return { config: configStore.getExtensionConfig(workspaceId, req.extensionId) || {} }
  })

  registerHandler('ipc:extension.config.set', async (req) => {
    const workspaceId = req.workspaceId || workerManager.cwd || configStore.get('currentProject') || ''
    configStore.setExtensionConfig(workspaceId, req.extensionId, req.config || {})
    return { ok: true }
  })
}