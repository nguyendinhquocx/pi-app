/**
 * Desktop-IPC Turn Router instance (SPEC-2026-12-07 T4, entry points in
 * `src/main/ipc/handlers/prompt.ts`).
 *
 * Shares the process-wide BridgeClient with the gateway router (the bridge is
 * exclusive — two clients would fight over the single slot with
 * `client_limit`). Image reads prefer the host clipboard-attachment dir
 * (`readRemoteAttachment`, the same guard `attachment.get` uses) and fall back
 * to plain disk paths; store copies go through `writeRemoteAttachment` into
 * the bridge-advertised store dir.
 */

import { basename } from 'node:path'
import { resolveActiveAgentDir } from '../agent-dir'
import { readRemoteAttachment, writeRemoteAttachment } from '../clipboard-temp-images'
import { agentDirSessionFenceResolver, getSharedBridgeClient, readImageFileBytes, TurnRouter } from './turn-router'

let cached: TurnRouter | undefined
let testOverride: TurnRouter | undefined

export function getDesktopTurnRouter(): TurnRouter {
  if (testOverride) return testOverride
  cached ??= new TurnRouter({
    bridge: getSharedBridgeClient(),
    readImageBytes: async (path) => {
      const attached = readRemoteAttachment(path)
      if (attached) return { bytes: attached.bytes, name: basename(path), mime: attached.mime }
      return readImageFileBytes(path)
    },
    writeAttachment: async (bytes, name, dir) => writeRemoteAttachment(bytes, name, dir),
    // Cross-process mutation fence for capability.set / IPC dequeue (SDK guard).
    resolveSessionFence: agentDirSessionFenceResolver(() => resolveActiveAgentDir()),
  })
  return cached
}

/** Test seam: replace the desktop router (or clear with `undefined`) for handler-level tests. */
export function setDesktopTurnRouterForTest(router: TurnRouter | undefined): void {
  testOverride = router
}
