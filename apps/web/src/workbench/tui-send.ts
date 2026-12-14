import { DisconnectedError, RpcRejectedError } from '../transport/host-connection'

/**
 * Pure disposition/error mapping for TUI-inject sends (SPEC-2026-12-07 §D, T8).
 *
 * The gateway answers a capped `turn.send` with `{accepted, tuiOwned?, disposition?}` or a
 * coded RpcError. `unknown_state` and transport ambiguity are terminal for the attempt:
 * the draft stays, nothing auto-retries, and a manual resend must reuse the same
 * clientMessageId so host dedupe can replay the original ack instead of double-sending.
 *
 * Draft/notice state is client-memory only — restarting the tab loses it while the turn
 * may already be running in the TUI. Documented Phase-1 limitation (spec §D).
 */

export type TuiDisposition = 'scheduled' | 'steered' | 'followUp-queued' | 'handled' | 'aborted_before_start'

export interface TuiSendOutcome {
  accepted: boolean
  duplicate?: boolean
  tuiOwned?: boolean
  disposition?: string
}

const DISPOSITIONS = new Set<string>(['scheduled', 'steered', 'followUp-queued', 'handled', 'aborted_before_start'])

/** A routed disposition is only trusted when the host marks the session TUI-owned. */
export function dispositionOf(result: unknown): TuiDisposition | null {
  if (!result || typeof result !== 'object') return null
  const r = result as TuiSendOutcome
  if (r.tuiOwned !== true || typeof r.disposition !== 'string') return null
  return DISPOSITIONS.has(r.disposition) ? (r.disposition as TuiDisposition) : null
}

export const FOLLOWUP_WARN_MS = 60_000

/**
 * followUp-queued escalates to the unverified warning after 60s without consumption.
 * Delivery proof is the queued text appearing as a NEW user turn (consumed), not merely
 * "some reply happened" — the running turn finishing must not mask a lost followUp.
 */
export function shouldWarnFollowUpUnverified(input: {
  kind: string
  sentAt: number
  warned: boolean
  consumed: boolean
  now: number
}): boolean {
  return input.kind === 'followUp-queued' && !input.warned && !input.consumed && input.now - input.sentAt >= FOLLOWUP_WARN_MS
}

/** Exact-text occurrences in a user-text list (trimmed compare, consumption proof). */
export function countTextOccurrences(texts: readonly string[], text: string): number {
  const wanted = text.trim()
  if (!wanted) return 0
  let n = 0
  for (const t of texts) if (t.trim() === wanted) n += 1
  return n
}

/**
 * `scheduled` settles when a NEW answered-turn identity appears after send time.
 * Identity (not an answer count) is immune to older-page prepends and resync snapshots
 * inflating the count without any new reply (spec §D clear condition).
 */
export function scheduledReplyArrived(input: {
  kind: string
  lastAnsweredNow: string | null
  lastAnsweredAtSend: string | null
}): boolean {
  return input.kind === 'scheduled' && input.lastAnsweredNow != null && input.lastAnsweredNow !== input.lastAnsweredAtSend
}

export interface SendErrorNotice {
  message: string
  /** Outcome unknowable — manual resend must reuse the same clientMessageId (dedupe). */
  ambiguous: boolean
}

/**
 * Failure BEFORE `turn.send` was attempted (project.list / session.create / model.set /
 * thinking.set / refreshSessions in the draft-send pipeline): the turn provably never
 * reached admission, whatever the transport shape of the underlying failure — even a
 * timeout or disconnect here cannot have delivered the text. Always definite-not-sent:
 * the Composer restores the draft. `turn.send`-phase ambiguity rules are unchanged.
 */
export class PreAdmissionSendError extends Error {
  constructor(
    readonly phase: string,
    causeMessage?: string,
    /**
     * session.create outcome is unknown (timeout/disconnect): the host may have
     * created a session we cannot correlate to this draft. The draft is LOCKED —
     * retries in the same draft must never adopt a watchList candidate or send.
     */
    readonly lockedDraft = false,
  ) {
    super(causeMessage ? `${phase}: ${causeMessage}` : phase)
    this.name = 'PreAdmissionSendError'
  }
}

/** Locked-draft copy for a session.create whose outcome could not be verified. */
export const CREATE_UNKNOWN_LOCKED_NOTICE =
  'Không xác minh được việc tạo phiên trên host — phiên có thể đã được tạo rồi, hãy kiểm tra hộp thư phiên trên host. Bản nháp này đã khóa để tránh gửi nhầm vào phiên chưa xác minh: hãy mở phiên khác hoặc bấm + để tạo bản nháp mới.'

const CODED_MESSAGES: Record<string, string> = {
  busy: 'TUI đang bận — hãy dùng Steer hoặc Follow-up thay vì gửi thường.',
  unknown_state: 'Không xác minh được tin đã tới TUI hay chưa — kiểm tra timeline trước khi gửi lại để tránh trùng lặp.',
  slash_not_supported: 'Lệnh / không chạy qua phiên do TUI sở hữu.',
  generation_stale: 'Trạng thái sở hữu của TUI vừa thay đổi — thử lại.',
  not_owner: 'Trạng thái sở hữu của TUI vừa thay đổi — thử lại.',
  not_supported: 'Thao tác không được hỗ trợ khi TUI đang sở hữu phiên này.',
  aborted_before_start: 'Đã dừng trước khi bắt đầu — tin chưa được gửi, nội dung vẫn ở ô soạn thảo.',
}

/** The gateway fell through to worker init for a session a live TUI owns: the turn was
 * never admitted, so this is a definite pre-admission failure (draft restores, no retry). */
const ALREADY_OWNED_MESSAGE =
  'Phiên đang do TUI sở hữu nhưng đường gửi vào TUI chưa sẵn sàng — nội dung đã giữ lại trong ô soạn thảo để gửi lại.'

function isAlreadyOwned(message: string): boolean {
  return /already owned/i.test(message)
}

export function sendErrorNotice(e: unknown): SendErrorNotice {
  if (e instanceof PreAdmissionSendError) {
    if (e.lockedDraft) return { message: CREATE_UNKNOWN_LOCKED_NOTICE, ambiguous: false }
    return {
      message: `Chưa gửi được tới host (${e.phase}) — tin chưa được gửi, nội dung đã giữ lại trong ô soạn thảo để gửi lại.`,
      ambiguous: false,
    }
  }
  if (e instanceof RpcRejectedError) {
    if (isAlreadyOwned(e.message)) return { message: ALREADY_OWNED_MESSAGE, ambiguous: false }
    const code = e.rpcError.code
    if (code === 'unknown_state') return { message: CODED_MESSAGES.unknown_state, ambiguous: true }
    const mapped = CODED_MESSAGES[code]
    if (mapped) return { message: mapped, ambiguous: false }
    return { message: e.message, ambiguous: false }
  }
  if (e instanceof DisconnectedError) {
    return e.beforeSend
      ? { message: 'Chưa gửi được tới host (chưa có kết nối) — thử lại khi đã kết nối.', ambiguous: false }
      : { message: 'Chờ host/TUI xác nhận… chưa xác minh được tin đã tới hay chưa — kiểm tra timeline trước khi gửi lại.', ambiguous: true }
  }
  const message = e instanceof Error ? e.message : String(e)
  if (isAlreadyOwned(message)) return { message: ALREADY_OWNED_MESSAGE, ambiguous: false }
  if (/timed out/i.test(message)) {
    return { message: 'Chờ host/TUI xác nhận… chưa xác minh được tin đã tới hay chưa — kiểm tra timeline trước khi gửi lại.', ambiguous: true }
  }
  return { message, ambiguous: false }
}

/** Notice copy per disposition (draft/timer column decisions live in the Composer). */
export const DISPOSITION_NOTICE: Record<TuiDisposition, string> = {
  scheduled: 'Đã gửi vào TUI, đang xử lý.',
  steered: 'Đã chen vào lượt đang chạy trong TUI.',
  'followUp-queued': 'Đã xếp hàng sau lượt hiện tại trong TUI.',
  handled: 'Extension đã xử lý tin nhắn (không vào hội thoại).',
  aborted_before_start: 'Đã dừng trước khi bắt đầu — tin chưa được gửi, nội dung vẫn ở ô soạn thảo.',
}

export const FOLLOWUP_UNVERIFIED_NOTICE =
  'Chưa xác minh được — tin xếp hàng có thể chưa chạy, kiểm tra timeline trước khi gửi lại.'

/** Transport still waiting for the ack (spec §D last row): 5s → waiting, 60s → unverified. */
export const AWAITING_AFTER_MS = 5_000

export const AWAITING_NOTICE = 'Chờ host/TUI xác nhận…'

export const AWAITING_UNVERIFIED_NOTICE =
  'Chưa xác minh được — tin có thể đã tới TUI, kiểm tra timeline trước khi gửi lại để tránh trùng lặp.'

/** 60s without ack while a send is still in flight escalates the waiting notice (spec §D). */
export function shouldWarnAwaitingUnverified(input: {
  kind: string
  sentAt: number
  warned: boolean
  now: number
}): boolean {
  return input.kind === 'awaiting' && !input.warned && input.now - input.sentAt >= FOLLOWUP_WARN_MS
}

export const TUI_STOP_SENT_NOTICE =
  'Đã gửi yêu cầu dừng tới TUI — lượt có thể vẫn đang chạy cho tới khi TUI dừng.'
