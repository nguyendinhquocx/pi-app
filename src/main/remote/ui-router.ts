import { createHash } from 'node:crypto'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import { canonicalUiResultJson, UiRequestSchema, type UiRequest, type UiResponse } from '@shared/remote'
import type { RemoteHostPort } from './host-port'
import type { OwnerUiBinding, OwnerUiReceipt } from './tui-bridge-client'
import type { BridgeClient } from './tui-bridge-client'

export type UiSource = 'worker' | 'tui-owner'
export type UiClientState = 'OPEN' | 'SUBMITTING' | 'UNKNOWN' | 'RESOLVED'
export type UiRouteStatus = 'accepted' | 'already_answered' | 'expired' | 'generation_stale' | 'not_owner' | 'invalid_result' | 'submission_conflict' | 'rate_limited' | 'unauthorized' | 'unsupported' | 'unknown_state'
export type UiRouteAck = { accepted: boolean; status?: UiRouteStatus; retryAfterMs?: number }

type Submission = { id: string; fingerprint: string; result: unknown; connectionId?: string; retryMode: 'same-only' | 'editable' }
type PendingUiRecord = {
  request: UiRequest
  source: UiSource
  sessionFile?: string
  binding?: OwnerUiBinding
  connectionId?: string
  state: UiClientState
  submission?: Submission
  inFlight?: Promise<UiRouteAck>
  lastActivityAt?: number
}

const UI_KIND_V1 = 'ask_user_question.v1'
const DEFINITIVE_OPEN_STATUSES = new Set(['invalid_result', 'rate_limited'])
const TERMINAL_STATUSES = new Set(['accepted', 'already_answered', 'expired', 'generation_stale', 'not_owner'])
const MAX_TUI_TOMBSTONES = 32768

type TuiTombstone = { sessionKey: string; outcome: string }

export const canonicalUiJson = canonicalUiResultJson

export function uiSubmissionFingerprint(result: unknown): string {
  return createHash('sha256').update(canonicalUiResultJson(result), 'utf8').digest('hex')
}

function routeKey(source: UiSource, sessionKey: string, id: string): string {
  return `${source}\0${normalizeSessionFileKey(sessionKey)}\0${id}`
}

/**
 * Pending extension UI dialogs. Worker-owned and TUI-owner requests share the public request/event
 * model but never the response path: only worker requests reach RemoteHostPort.respondUi().
 */
export class UiRouter {
  private readonly pending = new Map<string, PendingUiRecord>()
  private readonly tuiTombstones = new Map<string, TuiTombstone>()

  constructor(
    private readonly port: RemoteHostPort,
    private readonly broadcast: (event: 'ui.request' | 'ui.dismiss', payload: unknown, sessionKey: string) => void,
    private readonly ownerBridge?: Pick<BridgeClient, 'respondUi' | 'activityUi' | 'retireConnection'>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Raw desktop worker request (`ExtensionUIRequest` + `sessionFile`). */
  onDesktopRequest(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const { sessionFile, ...rawRequest } = raw as Record<string, unknown> & { sessionFile?: string }
    if (!sessionFile) return
    const rest = { ...rawRequest }
    delete rest.source
    delete rest.schemaVersion
    const parsed = UiRequestSchema.safeParse({ ...rest, sessionKey: normalizeSessionFileKey(sessionFile) })
    if (!parsed.success) return
    const request = parsed.data
    if (request.method !== 'notify') {
      const key = routeKey('worker', request.sessionKey, request.id)
      const existing = this.pending.get(key)
      if (!existing && (this.find(request.id) || this.getTuiTombstone(request.id))) return // ambiguous ids fail closed; never route a TUI id to worker
      if (!existing) this.pending.set(key, {
        request,
        source: 'worker',
        sessionFile,
        state: 'OPEN',
      })
    }
    this.broadcast('ui.request', request, request.sessionKey)
  }

  /** A validated owner-bridge request; the nested binding must match this live connection. */
  onTuiRequest(sessionFile: string, binding: OwnerUiBinding, raw: Record<string, unknown>, connectionId?: string): boolean {
    const requestId = typeof raw.requestId === 'string' ? raw.requestId : ''
    const payload = isRecord(raw.payload) ? raw.payload : undefined
    const embeddedBinding = ownerUiBindingFromRecord(raw.binding)
    if (!requestId || raw.kind !== 'ask_user_question' || raw.schemaVersion !== 1 || !payload ||
      !embeddedBinding || !sameBinding(embeddedBinding, binding)) return false
    const request = UiRequestSchema.safeParse({
      id: requestId,
      sessionKey: normalizeSessionFileKey(sessionFile),
      method: 'custom',
      kind: 'ask_user_question',
      schemaVersion: 1,
      source: 'tui-owner',
      questions: payload.questions,
      ...(typeof payload.toolCallId === 'string' ? { toolCallId: payload.toolCallId } : {}),
    })
    if (!request.success || request.data.method !== 'custom' || request.data.kind !== 'ask_user_question') return false
    if (this.tuiTombstones.has(requestId)) return false
    const tuiRequest = request.data
    if (tuiRequest.questions.length > 10 || tuiRequest.questions.some((question) => question.options.length > 10 ||
      question.options.some((option) => option.hasPreview !== undefined || option.preview !== undefined))) return false
    if (new Set(tuiRequest.questions.map((question) => question.question)).size !== tuiRequest.questions.length) return false
    if (tuiRequest.questions.some((question) => [question.question, question.header ?? '', ...question.options.flatMap((option) => [option.label, option.description ?? ''])]
      .some((text) => Buffer.byteLength(text, 'utf8') > 64 * 1024))) return false
    if (!jsonFits(tuiRequest, 384 * 1024)) return false
    const key = routeKey('tui-owner', tuiRequest.sessionKey, requestId)
    const existing = this.pending.get(key)
    if (existing) {
      // Duplicate live event after a snapshot is an idempotent refresh, not a second form.
      existing.binding = { ...binding }
      existing.connectionId = connectionId
      return true
    }
    const activeTuiRoutes = [...this.pending.values()].filter((record) => record.source === 'tui-owner').length
    if (this.tuiTombstones.size + activeTuiRoutes >= MAX_TUI_TOMBSTONES || this.find(requestId)) return false
    const record: PendingUiRecord = {
      request: tuiRequest,
      source: 'tui-owner',
      sessionFile,
      binding: { ...binding },
      ...(connectionId ? { connectionId } : {}),
      state: 'OPEN',
    }
    this.pending.set(key, record)
    this.port.showTuiUiRequest?.(tuiRequest)
    this.broadcast('ui.request', tuiRequest, tuiRequest.sessionKey)
    return true
  }

  /** Apply a complete post-reconnect snapshot only after the caller has paged every receipt. */
  onTuiSnapshot(
    sessionFile: string,
    binding: OwnerUiBinding,
    pendingRequest: Record<string, unknown> | undefined,
    receipts: OwnerUiReceipt[],
    connectionId?: string,
  ): void {
    const sessionKey = normalizeSessionFileKey(sessionFile)
    const pendingCandidateId = typeof pendingRequest?.requestId === 'string' ? pendingRequest.requestId : undefined
    const pendingId = pendingRequest && pendingCandidateId && this.onTuiRequest(sessionFile, binding, pendingRequest, connectionId)
      ? pendingCandidateId : undefined
    const forOwner = [...this.pending.entries()].filter(([, record]) =>
      record.source === 'tui-owner' && record.binding?.pathHash === binding.pathHash,
    )

    for (const [key, record] of forOwner) {
      const terminal = receipts.find((receipt) => isMatchingTerminalReceipt(receipt, record.request.id, binding))
      if (terminal) {
        const ownWinningReceipt = !!record.submission &&
          terminal.winningSubmissionId === record.submission.id && terminal.fingerprint === record.submission.fingerprint
        const terminalOutcome = normalizeTuiOutcome(terminal.outcome)
        const visibleOutcome = !ownWinningReceipt && (terminalOutcome === 'accepted' || terminalOutcome === 'cancelled')
          ? 'answered_elsewhere' : terminalOutcome
        this.finishTui(key, record, ownWinningReceipt ? 'remote' : 'system', visibleOutcome, terminal)
        continue
      }
      const submission = record.submission
      const matchingSubmission = receipts.find((receipt) => receipt.type === 'submission' && receipt.requestId === record.request.id &&
        sameBinding(receipt.binding, binding) && submission?.id === receipt.submissionId && submission?.fingerprint === receipt.fingerprint)
      if (matchingSubmission && (matchingSubmission.outcome === 'invalid_result' || matchingSubmission.outcome === 'rate_limited')) {
        if (record.submission) record.submission.retryMode = 'editable'
        record.state = 'OPEN'
      }
      if (record.request.sessionKey !== sessionKey || record.request.id !== pendingId) {
        this.finishTui(key, record, 'system', 'owner_closed')
        continue
      }
      // A new snapshot only establishes candidate identity; UNKNOWN stays locked until the
      // manager has processed buffered events and confirms the socket-retirement barrier.
      record.binding = { ...binding }
      record.connectionId = connectionId
    }

  }

  /** Complete a snapshot/receipt barrier after buffered events have been applied. */
  completeTuiSnapshotBarrier(pathHash: string, connectionId?: string): boolean {
    let retireConnection = false
    for (const record of this.pending.values()) {
      if (record.source !== 'tui-owner' || record.binding?.pathHash !== pathHash || record.state !== 'UNKNOWN') continue
      if (!record.submission) {
        if (!connectionId) retireConnection = true
        else {
          record.connectionId = connectionId
          record.state = 'OPEN'
        }
        continue
      }
      const previousConnectionId = record.submission.connectionId
      if (!connectionId || !previousConnectionId || previousConnectionId === connectionId) {
        retireConnection = true
        continue
      }
      // Old socket was retired; snapshot confirms the request remains pending with no terminal receipt.
      // The exact old submission may retry, but a new ID requires a definitive validation/rate reject.
      record.connectionId = connectionId
      record.state = 'OPEN'
    }
    return retireConnection
  }

  onTuiDismiss(
    binding: OwnerUiBinding,
    requestId: string,
    outcome: string,
    receipt?: OwnerUiReceipt,
  ): void {
    const found = this.find(requestId, undefined, 'tui-owner')
    if (!found || found.record.binding?.pathHash !== binding.pathHash) return
    const { key, record } = found
    const ownWin = !!record.submission && !!receipt && isMatchingTerminalReceipt(receipt, requestId, binding, outcome) &&
      receipt.winningSubmissionId === record.submission.id && receipt.fingerprint === record.submission.fingerprint
    const normalizedOutcome = normalizeTuiOutcome(outcome)
    const visibleOutcome = !ownWin && (normalizedOutcome === 'accepted' || normalizedOutcome === 'cancelled') ? 'answered_elsewhere' : normalizedOutcome
    this.finishTui(key, record, ownWin ? 'remote' : 'system', visibleOutcome, receipt)
  }

  /** Owner ad vanished: retire its requests and close the now-unanswerable cards. */
  onOwnerRetired(pathHash: string): void {
    for (const [key, record] of [...this.pending]) {
      if (record.source === 'tui-owner' && record.binding?.pathHash === pathHash) this.finishTui(key, record, 'system', 'owner_closed')
    }
  }

  /** Socket loss alone does not prove a request terminal; preserve UNKNOWN and its exact payload. */
  onOwnerConnectionLost(pathHash: string): void {
    for (const record of this.pending.values()) {
      if (record.source === 'tui-owner' && record.binding?.pathHash === pathHash && record.state !== 'RESOLVED') {
        record.state = 'UNKNOWN'
        record.connectionId = undefined
      }
    }
  }

  /** Someone other than a remote client resolved a worker-owned request. */
  onResolved(id: string, by: 'desktop' | 'remote' | 'system'): void {
    const found = this.find(id, undefined, 'worker')
    if (!found) return
    this.pending.delete(found.key)
    this.broadcast('ui.dismiss', { id, sessionKey: found.record.request.sessionKey, by, source: 'worker' }, found.record.request.sessionKey)
  }

  /** Compatibility entrypoint for the legacy worker-owned RPC path. */
  respond(response: UiResponse): boolean {
    const found = this.find(response.id, response.sessionKey, 'worker')
    if (!found) return false
    this.pending.delete(found.key)
    const { sessionKey } = found.record.request
    this.port.respondUi(response)
    this.port.dismissDesktopUi(response.id)
    this.broadcast('ui.dismiss', { id: response.id, sessionKey, by: 'remote', source: 'worker' }, sessionKey)
    return true
  }

  cancel(id: string, sessionKey?: string): boolean {
    const found = this.find(id, sessionKey, 'worker')
    if (!found) return false
    this.pending.delete(found.key)
    const canonicalSessionKey = found.record.request.sessionKey
    this.port.cancelUi(id, 'remote-cancel')
    this.port.dismissDesktopUi(id)
    this.broadcast('ui.dismiss', { id, sessionKey: canonicalSessionKey, by: 'remote', source: 'worker' }, canonicalSessionKey)
    return true
  }

  /** Read-only route index for legacy worker RPC: returns no payload and grants no authority. */
  routeForId(id: string): { source: UiSource; sessionKey: string } | undefined {
    const found = this.find(id)
    if (found) return { source: found.record.source, sessionKey: found.record.request.sessionKey }
    const tombstone = this.tuiTombstones.get(id)
    return tombstone ? { source: 'tui-owner', sessionKey: tombstone.sessionKey } : undefined
  }

  routeStillMatches(id: string, sessionKey: string, source: UiSource): boolean {
    return !!this.find(id, sessionKey, source)
  }

  /** Authenticated remote response. `authorizedSessionKey` is checked again against the route. */
  async respondFromRemote(response: UiResponse, authorizedSessionKey?: string, source?: UiSource, guard?: () => void | Promise<void>): Promise<UiRouteAck> {
    const found = this.find(response.id, authorizedSessionKey ?? response.sessionKey, source ?? (authorizedSessionKey ? undefined : 'worker'))
    if (!found) return this.tuiTombstoneAck(response.id, authorizedSessionKey ?? response.sessionKey)
    if (authorizedSessionKey && normalizeSessionFileKey(authorizedSessionKey) !== found.record.request.sessionKey) return { accepted: false, status: 'unauthorized' }
    if (found.record.source === 'worker') return { accepted: this.respond(response) }
    return this.submitTui(found.key, found.record, response, guard)
  }

  async cancelFromRemote(id: string, sessionKey?: string, submissionId?: string, source?: UiSource, guard?: () => void | Promise<void>): Promise<UiRouteAck> {
    const found = this.find(id, sessionKey, source ?? (sessionKey ? undefined : 'worker'))
    if (!found) return this.tuiTombstoneAck(id, sessionKey)
    if (found.record.source === 'worker') return { accepted: this.cancel(id, sessionKey) }
    if (!sessionKey || !submissionId || normalizeSessionFileKey(sessionKey) !== found.record.request.sessionKey) return { accepted: false, status: 'unauthorized' }
    return this.submitTui(found.key, found.record, { id, sessionKey, submissionId, cancelled: true }, guard)
  }

  /** Desktop IPC is an internal route: source lookup happens in main, never in renderer. */
  async respondFromDesktop(response: UiResponse): Promise<UiRouteAck & { handled: boolean }> {
    const found = this.find(response.id)
    if (!found) {
      const tombstone = this.getTuiTombstone(response.id)
      return tombstone ? { handled: true, accepted: false, status: terminalAckStatus(tombstone.outcome) } : { handled: false, accepted: false }
    }
    if (found.record.source === 'worker') {
      this.port.respondUi(response)
      this.onResolved(response.id, 'desktop')
      return { handled: true, accepted: true }
    }
    return {
      handled: true,
      ...(await this.submitTui(found.key, found.record, { ...response, sessionKey: found.record.request.sessionKey })),
    }
  }

  async cancelFromDesktop(id: string, submissionId?: string, reason = 'renderer-cancel'): Promise<UiRouteAck & { handled: boolean }> {
    const found = this.find(id)
    if (!found) {
      const tombstone = this.getTuiTombstone(id)
      return tombstone ? { handled: true, accepted: false, status: terminalAckStatus(tombstone.outcome) } : { handled: false, accepted: false }
    }
    if (found.record.source === 'worker') {
      this.port.cancelUi(id, reason)
      this.onResolved(id, 'desktop')
      return { handled: true, accepted: true }
    }
    if (!submissionId) return { handled: true, accepted: false, status: 'invalid_result' }
    return {
      handled: true,
      ...(await this.submitTui(found.key, found.record, { id, sessionKey: found.record.request.sessionKey, submissionId, cancelled: true })),
    }
  }

  async activity(id: string, sessionKey: string, guard?: () => void | Promise<void>): Promise<boolean> {
    const found = this.find(id, sessionKey, 'tui-owner')
    if (!found || !found.record.binding || !found.record.sessionFile || !this.ownerBridge) return false
    const record = found.record
    const binding = record.binding
    const sessionFile = record.sessionFile
    if (record.state !== 'OPEN' || !binding || !sessionFile) return false
    const now = this.now()
    if (record.lastActivityAt !== undefined && now - record.lastActivityAt < 5000) return false
    record.lastActivityAt = now
    try {
      return await this.ownerBridge.activityUi(sessionFile, id, binding, guard)
    } catch {
      return false
    }
  }

  sourceFor(request: UiRequest): UiSource {
    const found = this.find(request.id, request.sessionKey)
    return found?.record.source ?? ('source' in request && request.source === 'tui-owner' ? 'tui-owner' : 'worker')
  }

  pendingFor(sessionKey: string, uiKinds: readonly string[] = []): UiRequest[] {
    const key = normalizeSessionFileKey(sessionKey)
    return [...this.pending.values()]
      .filter((record) => record.request.sessionKey === key && (record.source !== 'tui-owner' || uiKinds.includes(UI_KIND_V1)))
      .map((record) => record.request)
  }

  /** Sessions with at least one unanswered dialog → first request, filtered per client's UI capabilities. */
  pendingBySession(uiKinds: readonly string[] = []): Map<string, UiRequest> {
    const out = new Map<string, UiRequest>()
    for (const record of this.pending.values()) {
      if (record.source === 'tui-owner' && !uiKinds.includes(UI_KIND_V1)) continue
      if (!out.has(record.request.sessionKey)) out.set(record.request.sessionKey, record.request)
    }
    return out
  }

  stateFor(id: string, sessionKey?: string): UiClientState | undefined {
    return this.find(id, sessionKey)?.record.state
  }

  private async submitTui(key: string, record: PendingUiRecord, response: UiResponse, guard?: () => void | Promise<void>): Promise<UiRouteAck> {
    const sessionKey = record.request.sessionKey
    if (record.state === 'RESOLVED') return { accepted: false, status: 'already_answered' }
    const responseSessionKey = response.sessionKey
    if (!responseSessionKey && !response.cancelled) return { accepted: false, status: 'unauthorized' }
    if (responseSessionKey && normalizeSessionFileKey(responseSessionKey) !== sessionKey) return { accepted: false, status: 'unauthorized' }
    if (!response.submissionId || !record.binding || !record.sessionFile) return { accepted: false, status: 'invalid_result' }
    const binding = record.binding
    const sessionFile = record.sessionFile
    const result = normalizeQuestionnaireResult(record.request, response.cancelled === true ? { cancelled: true, answers: [] } : response.result)
    if (!result || !allStringsFit(result, 64 * 1024) || !jsonFits(result, 384 * 1024)) return { accepted: false, status: 'invalid_result' }
    let fingerprint: string
    try {
      fingerprint = uiSubmissionFingerprint(result)
    } catch {
      return { accepted: false, status: 'invalid_result' }
    }
    const prior = record.submission
    if (prior && prior.id === response.submissionId && prior.fingerprint !== fingerprint) {
      record.state = 'UNKNOWN'
      this.ownerBridge?.retireConnection?.(binding.pathHash)
      return { accepted: false, status: 'submission_conflict' }
    }
    if (record.state === 'UNKNOWN') return { accepted: false, status: 'unknown_state' }
    if (record.state === 'SUBMITTING') {
      if (prior?.id === response.submissionId && prior.fingerprint === fingerprint && record.inFlight) return record.inFlight
      return { accepted: false, status: 'unknown_state' }
    }
    if (prior && prior.id !== response.submissionId && record.state !== 'OPEN') return { accepted: false, status: 'unknown_state' }
    const submissionConnectionId = record.connectionId
    if (prior && prior.id !== response.submissionId && prior.retryMode !== 'editable') return { accepted: false, status: 'unknown_state' }
    if (!this.ownerBridge) return { accepted: false, status: 'unsupported' }
    const submittedRecord: Submission = {
      id: response.submissionId,
      fingerprint,
      result,
      retryMode: 'same-only',
      ...(submissionConnectionId ? { connectionId: submissionConnectionId } : {}),
    }
    record.submission = submittedRecord
    record.state = 'SUBMITTING'
    const submit = this.ownerBridge.respondUi({
      sessionFile,
      requestId: record.request.id,
      submissionId: response.submissionId,
      binding,
      ...(submissionConnectionId ? { connectionId: submissionConnectionId } : {}),
      ...(guard ? { authorize: guard } : {}),
      result,
    }).then((ack): UiRouteAck => {
      if (record.submission !== submittedRecord || record.inFlight !== submit) return { accepted: false, status: 'unknown_state' }
      if (ack.accepted) {
        if (ack.submissionId !== response.submissionId || ack.fingerprint !== fingerprint || !ack.binding || !sameBinding(ack.binding, binding) || (submissionConnectionId !== undefined && ack.connectionId !== submissionConnectionId)) {
          record.state = 'UNKNOWN'
          this.ownerBridge?.retireConnection?.(binding.pathHash)
          return { accepted: false, status: 'unknown_state' }
        }
        this.finishTui(key, record, 'remote', response.cancelled === true ? 'cancelled' : 'accepted', {
          requestId: record.request.id,
          winningSubmissionId: response.submissionId,
          fingerprint,
        })
        return { accepted: true, status: 'accepted' }
      }
      const status = isUiRouteStatus(ack.status) ? ack.status : 'unknown_state'
      if (record.state === 'RESOLVED') return { accepted: false, status: 'already_answered' }
      if (DEFINITIVE_OPEN_STATUSES.has(status)) {
        if (record.state === 'UNKNOWN' || record.connectionId !== submissionConnectionId) {
          record.state = 'UNKNOWN'
          this.ownerBridge?.retireConnection?.(binding.pathHash)
          return { accepted: false, status: 'unknown_state' }
        }
        record.state = 'OPEN'
        if (record.submission) record.submission.retryMode = 'editable'
      } else if (TERMINAL_STATUSES.has(status)) {
        this.finishTui(key, record, 'system', status === 'already_answered' ? 'answered_elsewhere' : status)
      } else if (status === 'submission_conflict') {
        record.state = 'UNKNOWN'
        this.ownerBridge?.retireConnection?.(binding.pathHash)
      } else if (status === 'unauthorized' || status === 'unsupported') {
        if (record.state === 'UNKNOWN' || record.connectionId !== submissionConnectionId) {
          record.state = 'UNKNOWN'
          this.ownerBridge?.retireConnection?.(binding.pathHash)
          return { accepted: false, status: 'unknown_state' }
        }
        record.state = 'OPEN'
      } else {
        record.state = 'UNKNOWN'
        this.ownerBridge?.retireConnection?.(binding.pathHash)
      }
      return { accepted: false, status, ...(ack.retryAfterMs !== undefined ? { retryAfterMs: ack.retryAfterMs } : {}) }
    }).catch((error: unknown): UiRouteAck => {
      if (record.submission !== submittedRecord || record.inFlight !== submit) return { accepted: false, status: 'unknown_state' }
      if (record.state === 'RESOLVED') return { accepted: false, status: 'already_answered' }
      const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code : 'unknown_state'
      if (code === 'generation_stale' || code === 'not_owner' || code === 'expired' || code === 'already_answered') {
        this.finishTui(key, record, 'system', code === 'already_answered' ? 'answered_elsewhere' : code)
      } else if (code === 'invalid_result' || code === 'rate_limited') {
        if (record.state === 'UNKNOWN' || record.connectionId !== submissionConnectionId) {
          record.state = 'UNKNOWN'
          this.ownerBridge?.retireConnection?.(binding.pathHash)
          return { accepted: false, status: 'unknown_state' }
        }
        record.state = 'OPEN'
        if (record.submission) record.submission.retryMode = 'editable'
      } else {
        record.state = 'UNKNOWN'
        this.ownerBridge?.retireConnection?.(binding.pathHash)
      }
      return { accepted: false, status: isUiRouteStatus(code) ? code : 'unknown_state' }
    }).finally(() => {
      if (record.inFlight === submit) record.inFlight = undefined
    })
    record.inFlight = submit
    return submit
  }

  private finishTui(
    key: string,
    record: PendingUiRecord,
    by: 'desktop' | 'remote' | 'system',
    outcome: string,
    receipt?: Pick<OwnerUiReceipt, 'requestId' | 'winningSubmissionId' | 'fingerprint'>,
  ): void {
    if (record.state === 'RESOLVED') return
    record.state = 'RESOLVED'
    this.pending.delete(key)
    if (this.tuiTombstones.size < MAX_TUI_TOMBSTONES) {
      this.tuiTombstones.set(record.request.id, {
        sessionKey: record.request.sessionKey,
        outcome,
      })
    }
    const payload = {
      id: record.request.id,
      sessionKey: record.request.sessionKey,
      by,
      source: 'tui-owner' as const,
      ...(isTuiOutcome(outcome) ? { outcome } : {}),
      ...(receipt?.winningSubmissionId ? { submissionId: receipt.winningSubmissionId } : {}),
      ...(receipt?.fingerprint ? { fingerprint: receipt.fingerprint } : {}),
    }
    this.port.dismissDesktopUi(record.request.id, {
      source: 'tui-owner',
      ...(isTuiOutcome(outcome) ? { outcome } : {}),
      sessionKey: record.request.sessionKey,
    })
    this.broadcast('ui.dismiss', payload, record.request.sessionKey)
  }

  private getTuiTombstone(id: string): TuiTombstone | undefined {
    return this.tuiTombstones.get(id)
  }

  private tuiTombstoneAck(id: string, sessionKey?: string): UiRouteAck {
    const tombstone = this.getTuiTombstone(id)
    if (!tombstone || (sessionKey && normalizeSessionFileKey(sessionKey) !== tombstone.sessionKey)) return { accepted: false }
    return { accepted: false, status: terminalAckStatus(tombstone.outcome) }
  }


  private find(id: string, sessionKey?: string, source?: UiSource): { key: string; record: PendingUiRecord } | undefined {
    const normalized = sessionKey ? normalizeSessionFileKey(sessionKey) : undefined
    const matches = [...this.pending.entries()].filter(([, record]) =>
      record.request.id === id && (!normalized || record.request.sessionKey === normalized) && (!source || record.source === source),
    )
    return matches.length === 1 ? { key: matches[0]![0], record: matches[0]![1] } : undefined
  }
}

function jsonFits(value: unknown, maxBytes: number): boolean {
  try {
    const encoded = JSON.stringify(value)
    return typeof encoded === 'string' && Buffer.byteLength(encoded, 'utf8') <= maxBytes
  } catch {
    return false
  }
}

function allStringsFit(value: unknown, maxBytes: number): boolean {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') <= maxBytes
  if (Array.isArray(value)) return value.every((item) => allStringsFit(item, maxBytes))
  if (isRecord(value)) return Object.entries(value).every(([key, item]) => Buffer.byteLength(key, 'utf8') <= maxBytes && allStringsFit(item, maxBytes))
  return true
}

function normalizeQuestionnaireResult(request: UiRequest, raw: unknown): Record<string, unknown> | undefined {
  if (request.method !== 'custom' || request.kind !== 'ask_user_question' || !isRecord(raw)) return undefined
  const cancelled = raw.cancelled
  const answers = raw.answers
  if (cancelled !== true && cancelled !== false) return undefined
  if (!Array.isArray(answers)) return undefined
  if (cancelled) return answers.length === 0 && Object.keys(raw).every((key) => key === 'cancelled' || key === 'answers')
    ? { cancelled: true, answers: [] }
    : undefined
  if (answers.length !== request.questions.length) return undefined

  const normalizedAnswers: Record<string, unknown>[] = []
  for (const [questionIndex, question] of request.questions.entries()) {
    const matches = answers.filter((item) => isRecord(item) && item.questionIndex === questionIndex)
    const row = matches[0]
    if (!isRecord(row) || matches.length !== 1) return undefined
    if (question.multiSelect === true) {
      if (row.kind !== 'multi' || !Object.keys(row).every((key) => ['questionIndex', 'kind', 'selectedLabels', 'customText'].includes(key))) return undefined
      if (!Array.isArray(row.selectedLabels) || row.selectedLabels.some((label) => typeof label !== 'string')) return undefined
      const selected = new Set(row.selectedLabels as string[])
      if (selected.size !== row.selectedLabels.length || [...selected].some((label) => !question.options.some((option) => option.label === label))) return undefined
      const selectedLabels = question.options.map((option) => option.label).filter((label) => selected.has(label))
      if (row.customText !== undefined && typeof row.customText !== 'string') return undefined
      const customText = typeof row.customText === 'string' && row.customText.trim() ? row.customText : undefined
      if (!selectedLabels.length && !customText) return undefined
      normalizedAnswers.push({ questionIndex, kind: 'multi', selectedLabels, ...(customText ? { customText } : {}) })
      continue
    }
    if (row.kind === 'option') {
      if (!Object.keys(row).every((key) => ['questionIndex', 'kind', 'value'].includes(key))) return undefined
      if (typeof row.value !== 'string' || !question.options.some((option) => option.label === row.value)) return undefined
      normalizedAnswers.push({ questionIndex, kind: 'option', value: row.value })
      continue
    }
    if (row.kind === 'custom') {
      if (!Object.keys(row).every((key) => ['questionIndex', 'kind', 'text'].includes(key))) return undefined
      if (typeof row.text !== 'string' || !row.text.trim()) return undefined
      normalizedAnswers.push({ questionIndex, kind: 'custom', text: row.text })
      continue
    }
    return undefined
  }

  const questionTexts = new Set(request.questions.map((question) => question.question))
  const notes = Object.create(null) as Record<string, string>
  if (raw.notes !== undefined) {
    if (!isRecord(raw.notes)) return undefined
    for (const [question, note] of Object.entries(raw.notes)) {
      if (!questionTexts.has(question) || typeof note !== 'string') return undefined
      if (note.trim()) notes[question] = note
    }
  }
  if (raw.overallNote !== undefined && typeof raw.overallNote !== 'string') return undefined
  const overallNote = typeof raw.overallNote === 'string' && raw.overallNote.trim() ? raw.overallNote : undefined
  const allowedFields = new Set(['cancelled', 'answers', 'notes', 'overallNote'])
  if (Object.keys(raw).some((key) => !allowedFields.has(key))) return undefined
  // Owner-bridge normal-result allowlist is exactly {answers, notes, overallNote}:
  // never forward `cancelled: false` (Li core validator rejects it as an unknown field).
  return {
    answers: normalizedAnswers,
    ...(Object.keys(notes).length ? { notes } : {}),
    ...(overallNote ? { overallNote } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ownerUiBindingFromRecord(value: unknown): OwnerUiBinding | undefined {
  if (!isRecord(value) || typeof value.ownerEpoch !== 'number' || !Number.isInteger(value.ownerEpoch) ||
    typeof value.pathHash !== 'string' || typeof value.sessionId !== 'string' || typeof value.leaseId !== 'string' ||
    typeof value.generation !== 'number' || !Number.isInteger(value.generation)) return undefined
  return {
    ownerEpoch: value.ownerEpoch,
    pathHash: value.pathHash,
    sessionId: value.sessionId,
    leaseId: value.leaseId,
    generation: value.generation,
  }
}

function terminalAckStatus(outcome: string): UiRouteStatus {
  if (outcome === 'expired' || outcome === 'generation_stale' || outcome === 'not_owner') return outcome
  return 'already_answered'
}

function isUiRouteStatus(value: string): value is UiRouteStatus {
  return ['accepted', 'already_answered', 'expired', 'generation_stale', 'not_owner', 'invalid_result', 'submission_conflict', 'rate_limited', 'unauthorized', 'unsupported', 'unknown_state'].includes(value)
}

function sameBinding(a: OwnerUiBinding, b: OwnerUiBinding): boolean {
  return a.ownerEpoch === b.ownerEpoch && a.pathHash === b.pathHash && a.sessionId === b.sessionId && a.leaseId === b.leaseId && a.generation === b.generation
}

function isMatchingTerminalReceipt(
  receipt: OwnerUiReceipt | undefined,
  requestId: string,
  binding: OwnerUiBinding,
  expectedOutcome?: string,
): boolean {
  if (!receipt || receipt.type !== 'terminal' || receipt.requestId !== requestId || !sameBinding(receipt.binding, binding) ||
    !isOwnerReceiptOutcome(receipt.outcome) || (expectedOutcome !== undefined && receipt.outcome !== expectedOutcome)) return false
  if ((receipt.outcome === 'accepted' || receipt.outcome === 'cancelled') &&
    (typeof receipt.winningSubmissionId !== 'string' || typeof receipt.fingerprint !== 'string')) return false
  return (receipt.winningSubmissionId === undefined) === (receipt.fingerprint === undefined)
}

function isOwnerReceiptOutcome(outcome: string): boolean {
  return ['accepted', 'cancelled', 'answered_elsewhere', 'expired', 'generation_stale', 'session_invalidated', 'owner_closed'].includes(outcome)
}

function normalizeTuiOutcome(outcome: string): 'accepted' | 'cancelled' | 'answered_elsewhere' | 'expired' | 'generation_stale' | 'not_owner' | 'owner_closed' {
  if (outcome === 'session_invalidated') return 'owner_closed'
  return isTuiOutcome(outcome) ? outcome : 'owner_closed'
}

function isTuiOutcome(outcome: string): outcome is 'accepted' | 'cancelled' | 'answered_elsewhere' | 'expired' | 'generation_stale' | 'not_owner' | 'owner_closed' {
  return ['accepted', 'cancelled', 'answered_elsewhere', 'expired', 'generation_stale', 'not_owner', 'owner_closed'].includes(outcome)
}
