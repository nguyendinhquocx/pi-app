import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import {
  canonicalTranscriptPathHashSync,
  type BridgeClient,
  type OwnerUiBinding,
  type OwnerUiEvent,
  type OwnerUiReceipt,
} from './tui-bridge-client'
import type { UiRouter } from './ui-router'

const RETRY_DELAYS_MS = [3000, 6000, 12000, 30000, 60000]
const MAX_LIVE_OWNERS = 64
const MAX_CONCURRENT_PROBES = 4
const RECEIPTS_PER_PAGE = 32
const MAX_RECEIPT_PAGES = 16

type OwnerState = {
  pathHash: string
  sessionFile: string
  inFlight: boolean
  retryAt: number
  failures: number
  unsupported: boolean
  subscribed: boolean
  retired: boolean
  attemptId: number
  binding?: OwnerUiBinding
  connectionId?: string
  eventSeq?: number
  unsubscribeEvents?: () => void
  unsubscribeConnection?: () => void
}

type SubscriptionDeps = {
  bridge: BridgeClient
  ui: UiRouter
  agentDir: () => string
  sessionFiles: () => Promise<string[]>
  now?: () => number
}

/**
 * Reconciles allowlisted session rows with owner-bridge advertisements. It deliberately has no
 * timer: the existing SessionFileWatcher 3s discovery sweep is the retry clock, and it shares the
 * process-wide BridgeClient so each TUI owner still has exactly one authenticated socket.
 */
export class TuiOwnerSubscriptionManager {
  private readonly owners = new Map<string, OwnerState>()
  private readonly knownSessionFiles = new Map<string, string>()
  private livePathHashes = new Set<string>()
  private readonly now: () => number
  private running = false
  private activeProbes = 0
  private lifecycleRevision = 0
  private sessionRowsRevision = 0
  private liveDiscoveryRevision = 0

  constructor(private readonly deps: SubscriptionDeps) {
    this.now = deps.now ?? Date.now
  }

  async start(): Promise<void> {
    this.running = true
    this.lifecycleRevision++
    await this.reconcile()
  }

  /** Gateway disable/port-change suspend: keep TUI requests alive for the next host start. */
  stop(): void {
    this.running = false
    this.lifecycleRevision++
    this.sessionRowsRevision++
    this.liveDiscoveryRevision++
    for (const state of this.owners.values()) this.suspendState(state)
    this.owners.clear()
    this.livePathHashes.clear()
  }

  /** Initial gateway/watch-list reconciliation against the live discovery directory. */
  async reconcile(): Promise<void> {
    if (!this.running) return
    const lifecycle = this.lifecycleRevision
    const rowsRevision = ++this.sessionRowsRevision
    const liveRevision = this.liveDiscoveryRevision
    await Promise.all([this.readLivePathHashes(), this.deps.sessionFiles()])
      .then(([live, files]) => {
        if (!this.running || lifecycle !== this.lifecycleRevision) return
        if (rowsRevision === this.sessionRowsRevision) {
          this.knownSessionFiles.clear()
          for (const file of files) this.knownSessionFiles.set(normalizeSessionFileKey(file), file)
        }
        if (liveRevision === this.liveDiscoveryRevision) this.livePathHashes = live
        this.reconcileWithLive(this.livePathHashes)
      })
      .catch(() => {})
  }

  /** Full 3-second watcher sweep; this is also the backoff/retry pump. */
  onBridgeDiscoverySweep(livePathHashes: string[]): void {
    if (!this.running) return
    this.liveDiscoveryRevision++
    this.reconcileWithLive(new Set(livePathHashes))
  }

  onBridgeDiscoveryChange(appeared: string[], vanished: string[]): void {
    if (!this.running) return
    this.liveDiscoveryRevision++
    for (const pathHash of appeared) {
      this.livePathHashes.add(pathHash)
      const state = this.owners.get(pathHash)
      if (state) {
        state.unsupported = false
        state.retryAt = 0
      }
    }
    for (const pathHash of vanished) {
      this.livePathHashes.delete(pathHash)
      const state = this.owners.get(pathHash)
      if (state) {
        this.retire(state)
        this.owners.delete(pathHash)
      }
    }
    if (appeared.length) void this.reconcile()
    else this.reconcileWithLive(this.livePathHashes)
  }

  /** session.open fallback: the caller has already passed SessionHub authorization. */
  async ensureSubscribed(sessionFile: string): Promise<void> {
    if (!this.running) return
    this.sessionRowsRevision++
    const pathHash = canonicalTranscriptPathHashSync(sessionFile)
    this.knownSessionFiles.set(normalizeSessionFileKey(sessionFile), sessionFile)
    this.livePathHashes.add(pathHash)
    let state = this.owners.get(pathHash)
    if (!state) {
      if (this.owners.size >= MAX_LIVE_OWNERS) return
      state = this.makeState(pathHash, sessionFile)
      this.owners.set(pathHash, state)
    } else {
      state.sessionFile = sessionFile
    }
    this.pump()
  }

  private makeState(pathHash: string, sessionFile: string): OwnerState {
    const state: OwnerState = {
      pathHash,
      sessionFile,
      inFlight: false,
      retryAt: 0,
      failures: 0,
      unsupported: false,
      subscribed: false,
      retired: false,
      attemptId: 0,
    }
    state.unsubscribeConnection = this.deps.bridge.onConnectionState(pathHash, (connected) => {
      if (connected) return
      if (state.unsupported && !state.inFlight) {
        state.unsupported = false
        state.retryAt = 0
        this.pump()
        return
      }
      if (!state.subscribed && !state.inFlight) return
      state.attemptId++
      state.subscribed = false
      state.unsubscribeEvents?.()
      state.unsubscribeEvents = undefined
      state.binding = undefined
      state.connectionId = undefined
      state.eventSeq = undefined
      this.deps.ui.onOwnerConnectionLost(pathHash)
      this.scheduleRetry(state)
    })
    return state
  }

  private reconcileWithLive(live: Set<string>): void {
    if (!this.running) return
    this.livePathHashes = live
    const allowedByHash = new Map<string, string>()
    for (const file of this.knownSessionFiles.values()) {
      try {
        allowedByHash.set(canonicalTranscriptPathHashSync(file), file)
      } catch {
        // An unreadable/non-canonical path cannot authorize an owner advertisement.
      }
    }

    // Retire ads that vanished or are no longer in the allowlisted row set.
    for (const [pathHash, state] of this.owners) {
      const allowedFile = allowedByHash.get(pathHash)
      if (!live.has(pathHash) || !allowedFile) {
        this.retire(state)
        this.owners.delete(pathHash)
      } else state.sessionFile = allowedFile
    }

    const candidates = [...live].filter((pathHash) => allowedByHash.has(pathHash)).sort()
    for (const pathHash of candidates) {
      if (this.owners.has(pathHash)) continue
      if (this.owners.size >= MAX_LIVE_OWNERS) break
      this.owners.set(pathHash, this.makeState(pathHash, allowedByHash.get(pathHash)!))
    }
    this.pump()
  }

  private pump(): void {
    if (!this.running) return
    for (const state of this.owners.values()) {
      if (this.activeProbes >= MAX_CONCURRENT_PROBES) break
      if (state.inFlight || state.subscribed || state.unsupported || state.retryAt > this.now() || !this.livePathHashes.has(state.pathHash)) continue
      state.inFlight = true
      this.activeProbes++
      void this.subscribeOwner(state).finally(() => {
        state.inFlight = false
        this.activeProbes--
        this.pump()
      })
    }
  }

  private async subscribeOwner(state: OwnerState): Promise<void> {
    const attemptId = ++state.attemptId
    const isCurrent = () => this.running && !state.retired && this.owners.get(state.pathHash) === state &&
      state.attemptId === attemptId && this.livePathHashes.has(state.pathHash)
    const buffered: OwnerUiEvent[] = []
    let snapshotReady = false
    let subscription: Awaited<ReturnType<BridgeClient['subscribeUi']>> | undefined
    try {
      subscription = await this.deps.bridge.subscribeUi(state.sessionFile, (event) => {
        if (!isCurrent()) return
        if (!snapshotReady) buffered.push(event)
        else this.handleEvent(state, event)
      })
      if (!isCurrent()) {
        if (subscription.supported) subscription.unsubscribe()
        return
      }
      if (!subscription.supported) {
        state.unsupported = true
        return
      }
      const snapshot = subscription.snapshot
      const receipts = await this.readAllReceipts(state.sessionFile, snapshot.snapshotId, snapshot.eventSeq, snapshot.ownerEpoch, snapshot.receiptCount)
      if (!isCurrent()) {
        subscription.unsubscribe()
        return
      }
      state.unsubscribeEvents = subscription.unsubscribe
      state.binding = subscription.binding
      state.connectionId = subscription.connectionId
      state.eventSeq = snapshot.eventSeq
      state.subscribed = true
      state.failures = 0
      state.retryAt = 0
      this.deps.ui.onTuiSnapshot(state.sessionFile, subscription.binding, snapshot.pendingRequest, receipts, subscription.connectionId)
      snapshotReady = true
      buffered.sort((a, b) => a.seq - b.seq)
      let streamGap = false
      for (const event of buffered) {
        if (event.seq <= snapshot.eventSeq) continue
        if (event.ownerEpoch !== snapshot.ownerEpoch) {
          this.handleEvent(state, event)
          streamGap = true
          break
        }
        if (state.eventSeq !== undefined && event.seq !== state.eventSeq + 1) {
          // A stream gap invalidates the cursor. Reconcile again on the next normal watcher tick.
          state.subscribed = false
          state.unsubscribeEvents?.()
          state.unsubscribeEvents = undefined
          state.binding = undefined
          state.connectionId = undefined
          state.eventSeq = undefined
          this.deps.ui.onOwnerConnectionLost(state.pathHash)
          this.scheduleRetry(state)
          this.deps.bridge.retireConnection(state.pathHash)
          streamGap = true
          break
        }
        this.handleEvent(state, event)
      }
      if (!streamGap && state.subscribed && this.deps.ui.completeTuiSnapshotBarrier(state.pathHash, subscription.connectionId)) {
        this.deps.bridge.retireConnection(state.pathHash)
      }
    } catch (error) {
      subscription?.supported && subscription.unsubscribe()
      if (!isCurrent()) return
      if (subscription?.supported) this.deps.bridge.retireConnection(state.pathHash)
      const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
      if (code === 'not_supported' || code === 'unsupported') state.unsupported = true
      else this.scheduleRetry(state)
    }
  }

  private async readAllReceipts(sessionFile: string, snapshotId: string, eventSeq: number, ownerEpoch: number, receiptCount: number): Promise<OwnerUiReceipt[]> {
    const receipts: OwnerUiReceipt[] = []
    let cursor: string | undefined
    for (let pageIndex = 0; pageIndex < MAX_RECEIPT_PAGES; pageIndex++) {
      const page = await this.deps.bridge.uiReceipts(sessionFile, snapshotId, cursor, { ownerEpoch, eventSeq, receiptCount })
      receipts.push(...page.receipts)
      if (!page.nextCursor) {
        if (receipts.length !== receiptCount) throw new Error('incomplete_ui_receipt_snapshot')
        return receipts
      }
      cursor = page.nextCursor
    }
    throw new Error('ui_receipt_page_limit_exceeded')
  }

  private handleEvent(state: OwnerState, event: OwnerUiEvent): void {
    if (!state.binding || event.ownerEpoch !== state.binding.ownerEpoch) {
      state.subscribed = false
      state.unsubscribeEvents?.()
      state.unsubscribeEvents = undefined
      state.binding = undefined
      state.connectionId = undefined
      state.eventSeq = undefined
      this.deps.ui.onOwnerConnectionLost(state.pathHash)
      this.scheduleRetry(state)
      this.deps.bridge.retireConnection(state.pathHash)
      return
    }
    if (state.eventSeq !== undefined && event.seq <= state.eventSeq) return
    if (state.eventSeq !== undefined && event.seq !== state.eventSeq + 1) {
      state.subscribed = false
      state.unsubscribeEvents?.()
      state.unsubscribeEvents = undefined
      state.binding = undefined
      state.connectionId = undefined
      state.eventSeq = undefined
      this.deps.ui.onOwnerConnectionLost(state.pathHash)
      this.scheduleRetry(state)
      this.deps.bridge.retireConnection(state.pathHash)
      return
    }
    state.eventSeq = event.seq
    const payload = event.event
    const type = payload.type
    const binding = this.readBinding(payload, event.ownerEpoch)
    if (!binding || binding.pathHash !== state.pathHash || !sameBinding(binding, state.binding)) return
    if (type === 'extension_ui_request') {
      this.deps.ui.onTuiRequest(state.sessionFile, binding, payload, state.connectionId)
    } else if (type === 'extension_ui_dismiss') {
      const requestId = typeof payload.requestId === 'string' ? payload.requestId : ''
      const outcome = typeof payload.outcome === 'string' && OWNER_UI_TERMINAL_OUTCOMES.has(payload.outcome)
        ? payload.outcome : 'owner_closed'
      const receipt = terminalReceiptFromEvent(payload.receipt, binding, requestId, outcome)
      if (requestId) this.deps.ui.onTuiDismiss(binding, requestId, outcome, receipt)
    } else if (type === 'owner_epoch_changed') {
      state.subscribed = false
      state.unsubscribeEvents?.()
      state.unsubscribeEvents = undefined
      state.binding = undefined
      state.connectionId = undefined
      state.eventSeq = undefined
      this.deps.ui.onOwnerConnectionLost(state.pathHash)
      this.scheduleRetry(state)
      this.deps.bridge.retireConnection(state.pathHash)
    }
  }

  private readBinding(payload: Record<string, unknown>, ownerEpoch: number): OwnerUiBinding | undefined {
    const source = isRecord(payload.binding) ? payload.binding : payload
    const binding = {
      ownerEpoch: typeof source.ownerEpoch === 'number' ? source.ownerEpoch : ownerEpoch,
      pathHash: source.pathHash,
      sessionId: source.sessionId,
      leaseId: source.leaseId,
      generation: source.generation,
    }
    if (typeof binding.pathHash !== 'string' || typeof binding.sessionId !== 'string' || typeof binding.leaseId !== 'string' ||
      typeof binding.ownerEpoch !== 'number' || !Number.isInteger(binding.ownerEpoch) || typeof binding.generation !== 'number' || !Number.isInteger(binding.generation)) return undefined
    return binding as OwnerUiBinding
  }

  private scheduleRetry(state: OwnerState): void {
    if (state.retryAt > this.now()) return
    state.failures++
    const delay = RETRY_DELAYS_MS[Math.min(state.failures - 1, RETRY_DELAYS_MS.length - 1)]!
    state.retryAt = this.now() + delay
  }

  private suspendState(state: OwnerState): void {
    state.retired = true
    state.attemptId++
    this.deps.bridge.retireConnection(state.pathHash)
    state.unsubscribeEvents?.()
    state.unsubscribeEvents = undefined
    state.unsubscribeConnection?.()
    state.unsubscribeConnection = undefined
    state.subscribed = false
    state.binding = undefined
    state.connectionId = undefined
    state.eventSeq = undefined
    this.deps.ui.onOwnerConnectionLost(state.pathHash)
  }

  private retire(state: OwnerState): void {
    state.retired = true
    state.attemptId++
    // Retire the socket first: a submitted frame on this owner must fail its commit fence
    // before the card is terminalized as owner-closed.
    this.deps.bridge.retireConnection(state.pathHash)
    state.unsubscribeEvents?.()
    state.unsubscribeEvents = undefined
    state.unsubscribeConnection?.()
    state.unsubscribeConnection = undefined
    state.subscribed = false
    state.binding = undefined
    state.connectionId = undefined
    state.eventSeq = undefined
    this.deps.ui.onOwnerRetired(state.pathHash)
  }

  private async readLivePathHashes(): Promise<Set<string>> {
    try {
      const names = await readdir(join(this.deps.agentDir(), 'owner-bridge'))
      return new Set(names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)))
    } catch {
      return new Set()
    }
  }
}

function sameBinding(a: OwnerUiBinding, b: OwnerUiBinding): boolean {
  return a.ownerEpoch === b.ownerEpoch && a.pathHash === b.pathHash && a.sessionId === b.sessionId && a.leaseId === b.leaseId && a.generation === b.generation
}

const OWNER_UI_TERMINAL_OUTCOMES = new Set(['accepted', 'cancelled', 'answered_elsewhere', 'expired', 'generation_stale', 'session_invalidated', 'owner_closed'])

function terminalReceiptFromEvent(
  value: unknown,
  eventBinding: OwnerUiBinding,
  requestId: string,
  eventOutcome: string,
): OwnerUiReceipt | undefined {
  if (!isRecord(value) || value.type !== 'terminal' || value.requestId !== requestId ||
    typeof value.outcome !== 'string' || !OWNER_UI_TERMINAL_OUTCOMES.has(value.outcome) || value.outcome !== eventOutcome ||
    typeof value.expiresAt !== 'number' || !Number.isInteger(value.expiresAt) || value.expiresAt < 0 || !isRecord(value.binding)) return undefined
  const binding = value.binding
  if (typeof binding.ownerEpoch !== 'number' || !Number.isInteger(binding.ownerEpoch) ||
    typeof binding.pathHash !== 'string' || typeof binding.sessionId !== 'string' || typeof binding.leaseId !== 'string' ||
    typeof binding.generation !== 'number' || !Number.isInteger(binding.generation)) return undefined
  const receiptBinding: OwnerUiBinding = {
    ownerEpoch: binding.ownerEpoch,
    pathHash: binding.pathHash,
    sessionId: binding.sessionId,
    leaseId: binding.leaseId,
    generation: binding.generation,
  }
  if (!sameBinding(receiptBinding, eventBinding)) return undefined
  if (value.winningSubmissionId !== undefined && typeof value.winningSubmissionId !== 'string') return undefined
  if (value.fingerprint !== undefined && typeof value.fingerprint !== 'string') return undefined
  if ((value.winningSubmissionId === undefined) !== (value.fingerprint === undefined)) return undefined
  if ((value.outcome === 'accepted' || value.outcome === 'cancelled') && value.winningSubmissionId === undefined) return undefined
  return { ...value, binding: receiptBinding } as OwnerUiReceipt
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
