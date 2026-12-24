import QRCode from 'qrcode'
import type { Role, UiResponse } from '@shared/remote'
import { resolveActiveAgentDir } from './agent-dir'
import { RemoteGateway, type GatewayStatus } from './remote/gateway'
import { createElectronRemoteHost } from './remote-host-electron'
import { createServeRouteRefresher } from './remote/serve-route-refresher'
import { agentDirSessionFenceResolver } from './remote/turn-router'
import { detectTailnetName, detectTailnetServeHostname } from './remote/tailnet'

/**
 * Owns the single RemoteGateway: created lazily, started when the user enables it (or at boot
 * if it was left on), stopped on disable / quit. While off nothing listens and every tap is a no-op.
 */

let gateway: RemoteGateway | null = null
let serveHostname: string | null = null

function instance(): RemoteGateway {
  if (!gateway) {
    gateway = new RemoteGateway(createElectronRemoteHost(() => serveHostname, async () => { await refreshTailnet() }), Date.now, {
      // Cross-process mutation fence for capability.set (SDK identity guard).
      resolveSessionFence: agentDirSessionFenceResolver(() => resolveActiveAgentDir()),
    })
  }
  return gateway
}

/**
 * Serve-route probe policy (SPEC-2026-12-01): null → re-probe after 5s (the route may have just
 * been enabled), non-null → TTL 60s, detector errors keep the last known value. The refresher
 * writes both `gw.tailnetName` and the module `serveHostname` the adapter closure reads.
 */
const serveRouteRefresher = createServeRouteRefresher({
  detect: async () => {
    const gw = instance()
    const tailnetName = await detectTailnetName().catch(() => null)
    gw.tailnetName = tailnetName
    serveHostname = await detectTailnetServeHostname(tailnetName, gw.boundPort).catch(() => null)
    return serveHostname
  },
})

/** Refresh MagicDNS + the exact active Serve route per the refresher policy; overlapping callers share the same probe. */
function refreshTailnet(): Promise<string | null> {
  return serveRouteRefresher.refresh()
}

export type RemoteStatus = GatewayStatus & { qrSvg?: string }

async function withQr(status: GatewayStatus): Promise<RemoteStatus> {
  if (!status.pairing) return status
  const qrSvg = await QRCode.toString(status.pairing.link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
  return { ...status, qrSvg }
}

export async function startRemoteGatewayIfEnabled(): Promise<void> {
  const gw = instance()
  if (!gw.auth.config.enabled) return
  try {
    await gw.start()
    void refreshTailnet()
  } catch (error) {
    console.warn('[remote] gateway failed to start:', error)
  }
}

export async function stopRemoteGateway(): Promise<void> {
  await gateway?.stop()
}

/** Source-aware Desktop IPC route; null means the gateway has no matching pending request. */
export async function routeDesktopUiResponse(response: UiResponse): Promise<{ handled: boolean; accepted: boolean; status?: string; retryAfterMs?: number }> {
  if (!gateway) return { handled: false, accepted: false }
  return gateway.ui.respondFromDesktop(response)
}

export async function routeDesktopUiCancel(id: string, submissionId?: string, reason?: string): Promise<{ handled: boolean; accepted: boolean; status?: string; retryAfterMs?: number }> {
  if (!gateway) return { handled: false, accepted: false }
  return gateway.ui.cancelFromDesktop(id, submissionId, reason)
}

export async function routeDesktopUiActivity(id: string, sessionKey: string): Promise<boolean> {
  if (!gateway) return false
  return gateway.ui.activity(id, sessionKey)
}

export async function remoteStatus(): Promise<RemoteStatus> {
  const gw = instance()
  if (gw.listening) await refreshTailnet()
  return withQr(gw.status(gw.auth.config.enabled))
}

export async function setRemoteEnabled(enabled: boolean): Promise<RemoteStatus> {
  const gw = instance()
  gw.auth.setEnabled(enabled)
  if (enabled) {
    try {
      await gw.start()
      if (!gw.auth.currentPairing) gw.regeneratePairing()
    } catch {
      /* status carries the error */
    }
  } else await gw.stop()
  return remoteStatus()
}

export async function setRemotePort(port: number): Promise<RemoteStatus> {
  const gw = instance()
  gw.auth.setPort(port)
  if (gw.listening) {
    await gw.stop()
    try {
      await gw.start()
      gw.regeneratePairing()
    } catch {
      /* status carries the error */
    }
  }
  return remoteStatus()
}

export async function regenerateRemotePairing(): Promise<RemoteStatus> {
  const gw = instance()
  if (gw.listening) gw.regeneratePairing()
  return remoteStatus()
}

export async function setRemoteProjects(projects: string[]): Promise<RemoteStatus> {
  instance().auth.setProjects(projects)
  return remoteStatus()
}

export async function revokeRemoteDevice(id: string): Promise<RemoteStatus> {
  instance().revokeDevice(id)
  return remoteStatus()
}

export async function removeRemoteDevice(id: string): Promise<RemoteStatus> {
  instance().removeDevice(id)
  return remoteStatus()
}

export async function setRemoteDeviceRole(id: string, role: Role): Promise<RemoteStatus> {
  instance().setDeviceRole(id, role)
  return remoteStatus()
}
