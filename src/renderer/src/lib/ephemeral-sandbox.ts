import { ipcClient } from '@renderer/lib/ipc-client'
import { useUIStore } from '@renderer/stores/ui-store'
import { selectViewSession, viewSessionKeyOf } from '@renderer/stores/session-state'
import {
  DraftCreateUnknownError,
  isDefinitePreCreateRejection,
  materializePendingNewSession,
} from '@renderer/lib/new-session'
import { beginSessionNavigation, getSessionNavigationToken, isSessionNavigationCurrent } from '@renderer/lib/session-navigation'
import { sessionPreviewText } from '@shared/session-preview-text'

export function titleFromFirstMessage(text: string, maxLen = 48): string {
  const one = sessionPreviewText(text).trim()
  if (!one) return 'New chat'
  return one.length > maxLen ? `${one.slice(0, maxLen)}…` : one
}

type SandboxBox = { path: string; label: string }
type SandboxCreateRecord = {
  state: 'pending' | 'resolved' | 'unknown'
  promise: Promise<SandboxBox> | null
  box: SandboxBox | null
}

// Same draft-generation lock as session creation: concurrent first sends share
// one sandbox.create, and an ambiguous outcome locks the draft instead of
// minting a second sandbox on retry.
const sandboxCreateRecords = new Map<string, SandboxCreateRecord>()

// Bound resolved records the same way as draft session creates: prune on new
// record creation, never evict pending/unknown (they still guard a create).
const MAX_RESOLVED_SANDBOX_CREATE_RECORDS = 32

function pruneResolvedSandboxCreateRecords(): void {
  let resolvedCount = 0
  for (const record of sandboxCreateRecords.values()) {
    if (record.state === 'resolved') resolvedCount += 1
  }
  let excess = resolvedCount - MAX_RESOLVED_SANDBOX_CREATE_RECORDS
  if (excess <= 0) return
  for (const [key, record] of sandboxCreateRecords) {
    if (excess <= 0) break
    if (record.state !== 'resolved') continue
    sandboxCreateRecords.delete(key)
    excess -= 1
  }
}

function touchSandboxCreateRecord(key: string, record: SandboxCreateRecord): void {
  if (sandboxCreateRecords.get(key) !== record) return
  sandboxCreateRecords.delete(key)
  sandboxCreateRecords.set(key, record)
}

async function createSandboxOnce(key: string, label: string): Promise<SandboxBox> {
  let record = sandboxCreateRecords.get(key)
  if (record?.state === 'resolved') {
    touchSandboxCreateRecord(key, record)
    return record.box!
  }
  if (record?.state === 'unknown') throw new DraftCreateUnknownError()
  if (!record) {
    const prefix = key.slice(0, key.lastIndexOf('#') + 1)
    for (const stale of sandboxCreateRecords.keys()) {
      if (stale.startsWith(prefix) && stale !== key) sandboxCreateRecords.delete(stale)
    }
    pruneResolvedSandboxCreateRecords()
    record = {
      state: 'pending',
      box: null,
      promise: (async () => {
        const res = await ipcClient.invoke('workspace.sandbox.create', { label })
        const box = res?.sandbox as SandboxBox | undefined
        if (!box?.path) throw new Error('sandbox.create failed')
        return box
      })(),
    }
    sandboxCreateRecords.set(key, record)
  }
  try {
    const box = await record.promise!
    record.state = 'resolved'
    record.box = box
    record.promise = null
    touchSandboxCreateRecord(key, record)
    pruneResolvedSandboxCreateRecords()
    return box
  } catch (e) {
    record.promise = null
    if (isDefinitePreCreateRejection(e)) {
      if (sandboxCreateRecords.get(key) === record) sandboxCreateRecords.delete(key)
      throw e
    }
    record.state = 'unknown'
    throw new DraftCreateUnknownError(e)
  }
}

type EphemeralFinalizeOrigin = {
  state: ReturnType<typeof useUIStore.getState>
  navigationToken: number
}

// One in-flight whole chain (sandbox.create -> workspace transition ->
// materialize/session.new) per draft generation. Concurrent ephemeral sends
// must share the whole chain, not just the sandbox record: the caller that
// wins the view transition bumps the navigation token and changes the view
// key, so a second caller resuming afterwards would derive a different
// draft-create key and mint a second session. Sharing the chain makes every
// concurrent caller settle on the same single session.
const ephemeralFinalizeChains = new Map<string, Promise<string>>()

/** 临时对话首条消息：建 sandbox → 打开工作区 → 返回新 sessionFile（标题=首条消息） */
export async function finalizeEphemeralSandboxOnFirstSend(
  firstMessage: string,
  origin: EphemeralFinalizeOrigin = { state: useUIStore.getState(), navigationToken: getSessionNavigationToken() },
): Promise<string> {
  const store = origin.state
  if (!store.ephemeralSandboxDraft) {
    throw new Error('Not in ephemeral sandbox draft')
  }
  // Chain identity: captured before the transition this chain itself
  // performs (which bumps the token / changes the view key), so concurrent
  // callers find the same in-flight chain. NOT used as the draft-create key
  // after a transition (see runFinalize... below).
  const stableOriginKey = `${viewSessionKeyOf(store)}#${origin.navigationToken}`
  const inFlight = ephemeralFinalizeChains.get(stableOriginKey)
  if (inFlight) return inFlight
  const chain = runFinalizeEphemeralSandboxOnFirstSend(firstMessage, origin, stableOriginKey)
  ephemeralFinalizeChains.set(stableOriginKey, chain)
  try {
    return await chain
  } finally {
    if (ephemeralFinalizeChains.get(stableOriginKey) === chain) {
      ephemeralFinalizeChains.delete(stableOriginKey)
    }
  }
}

async function runFinalizeEphemeralSandboxOnFirstSend(
  firstMessage: string,
  origin: EphemeralFinalizeOrigin,
  stableOriginKey: string,
): Promise<string> {
  const store = origin.state
  const label = titleFromFirstMessage(firstMessage)
  const box = await createSandboxOnce(stableOriginKey, label)

  let transitioned = false
  const current = useUIStore.getState()
  if (isSessionNavigationCurrent(origin.navigationToken) &&
      current.currentWorkspace === store.currentWorkspace &&
      current.currentSessionId === store.currentSessionId &&
      current.historySessionFile === store.historySessionFile) {
    // The sandbox draft (with its optimistic first turn) follows the view into the new workspace.
    const draftState = selectViewSession(useUIStore.getState())
    store.clearEphemeralSandboxDraft()
    const navigationToken = beginSessionNavigation()
    // 不阻塞等 Worker init；乐观 UI 已展示，prompt.send 前 materialize 会 session.new
    if (current.currentWorkspace !== box.path) {
      void ipcClient.invoke('workspace.open', { path: box.path }).catch((e) => console.error(e))
    }
    store.setWorkspace(box.path)
    store.adoptViewSessionState(draftState)
    origin = { state: useUIStore.getState(), navigationToken }
    transitioned = true
  }

  // Draft-create key: after this chain's own transition the ephemeral flag is
  // cleared and can never be set again, so a sequential retry goes through
  // the homeMode lane and derives `draft:workspace:<box>#<token>` from the
  // POST-transition origin. Record the outcome under that derived key (pass
  // no explicit key) or the unknown-outcome lock is missed and the retry
  // mints a second session. Without a transition the origin is unchanged and
  // the stable key equals the derived key, so it is kept for the
  // concurrent-first-send sharing it was introduced for.
  const sessionFile = await materializePendingNewSession(box.path, firstMessage, undefined, {
    ...origin,
    ...(transitioned ? {} : { draftCreateKey: stableOriginKey }),
  })

  window.dispatchEvent(new Event('pi-desktop:sandboxes-changed'))
  return sessionFile
}
