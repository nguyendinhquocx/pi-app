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

/** followUp-queued escalates to the unverified warning after 60s without a new reply. */
export function shouldWarnFollowUpUnverified(input: {
  kind: string
  sentAt: number
  warned: boolean
  replyRev: number
  replyRevAtSend: number
  now: number
}): boolean {
  return (
    input.kind === 'followUp-queued' &&
    !input.warned &&
    input.now - input.sentAt >= FOLLOWUP_WARN_MS &&
    input.replyRev === input.replyRevAtSend
  )
}

/** `scheduled` clears once an assistant reply lands in the timeline (spec §D). */
export function scheduledReplyArrived(input: { kind: string; replyRev: number; replyRevAtSend: number }): boolean {
  return input.kind === 'scheduled' && input.replyRev > input.replyRevAtSend
}

export interface SendErrorNotice {
  message: string
  /** Outcome unknowable — manual resend must reuse the same clientMessageId (dedupe). */
  ambiguous: boolean
}

const CODED_MESSAGES: Record<string, string> = {
  busy: 'TUI đang bận — hãy dùng Steer hoặc Follow-up thay vì gửi thường.',
  unknown_state: 'Không xác minh được tin đã tới TUI hay chưa — kiểm tra timeline trước khi gửi lại để tránh trùng lặp.',
  slash_not_supported: 'Lệnh / không chạy qua phiên do TUI sở hữu.',
  generation_stale: 'Trạng thái sở hữu của TUI vừa thay đổi — thử lại.',
  not_owner: 'Trạng thái sở hữu của TUI vừa thay đổi — thử lại.',
  not_supported: 'Thao tác không được hỗ trợ khi TUI đang sở hữu phiên này.',
  aborted_before_start: 'Đã dừng trước khi bắt đầu — tin chưa được gửi, nội dung vẫn ở ô soạn thảo.',
}

export function sendErrorNotice(e: unknown): SendErrorNotice {
  if (e instanceof RpcRejectedError) {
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

export const TUI_STOP_SENT_NOTICE =
  'Đã gửi yêu cầu dừng tới TUI — lượt có thể vẫn đang chạy cho tới khi TUI dừng.'
