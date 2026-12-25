import { z } from 'zod'
import { registerHandler, registerHandlerWithSchema } from '../registry'
import {
  regenerateRemotePairing,
  remoteStatus,
  removeRemoteDevice,
  revokeRemoteDevice,
  setRemoteDeviceRole,
  setRemoteEnabled,
  setRemotePort,
  setRemoteProjects,
  createRemoteShare,
  listRemoteShares,
  revokeRemoteShare,
} from '../../remote-gateway-service'

/** Settings → 手机连接. */
export function registerRemoteHandlers(): void {
  registerHandler('ipc:remote.status', async () => remoteStatus())
  registerHandlerWithSchema('ipc:remote.setEnabled', z.object({ enabled: z.boolean() }), async (req) => setRemoteEnabled(req.enabled))
  registerHandlerWithSchema('ipc:remote.setPort', z.object({ port: z.number().int().min(1024).max(65535) }), async (req) => setRemotePort(req.port))
  registerHandler('ipc:remote.regeneratePairing', async () => regenerateRemotePairing())
  registerHandlerWithSchema('ipc:remote.setProjects', z.object({ projects: z.array(z.string()).max(200) }), async (req) => setRemoteProjects(req.projects))
  registerHandlerWithSchema('ipc:remote.revokeDevice', z.object({ id: z.string() }), async (req) => revokeRemoteDevice(req.id))
  registerHandlerWithSchema('ipc:remote.removeDevice', z.object({ id: z.string() }), async (req) => removeRemoteDevice(req.id))
  registerHandlerWithSchema(
    'ipc:remote.setDeviceRole',
    z.object({ id: z.string(), role: z.enum(['viewer', 'operator']) }),
    async (req) => setRemoteDeviceRole(req.id, req.role),
  )
  registerHandler('ipc:remote.shares.list', async () => listRemoteShares())
  registerHandlerWithSchema(
    'ipc:remote.shares.create',
    z.object({
      sessionKey: z.string().min(1).max(4096),
      mode: z.enum(['viewer', 'operator']),
      pass: z.string().min(1).max(1024).optional(),
      expMinutes: z.number().int().min(5).max(7 * 24 * 60),
    }).strict().superRefine((req, ctx) => {
      if (req.mode === 'operator' && !req.pass) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['pass'], message: 'pass_required' })
      }
      if (req.mode === 'viewer' && req.pass !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['pass'], message: 'pass_not_allowed_for_viewer' })
      }
    }),
    async (req) => createRemoteShare(req),
  )
  registerHandlerWithSchema('ipc:remote.shares.revoke', z.object({ id: z.string().min(1).max(64) }).strict(), async (req) => revokeRemoteShare(req.id))
}
