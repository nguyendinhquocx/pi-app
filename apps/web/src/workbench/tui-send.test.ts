import { describe, expect, it } from 'vitest'
import {
  dispositionOf,
  scheduledReplyArrived,
  sendErrorNotice,
  shouldWarnFollowUpUnverified,
  FOLLOWUP_WARN_MS,
} from './tui-send'
import { DisconnectedError, RpcRejectedError } from '../transport/host-connection'

describe('dispositionOf', () => {
  it('trusts only tuiOwned binds with a known disposition', () => {
    expect(dispositionOf({ accepted: true, tuiOwned: true, disposition: 'steered' })).toBe('steered')
    expect(dispositionOf({ accepted: true, tuiOwned: true, disposition: 'aborted_before_start' })).toBe('aborted_before_start')
    expect(dispositionOf({ accepted: true })).toBeNull()
    expect(dispositionOf({ accepted: true, disposition: 'scheduled' })).toBeNull()
    expect(dispositionOf({ accepted: true, tuiOwned: true, disposition: 'pending' })).toBeNull()
    expect(dispositionOf(undefined)).toBeNull()
    expect(dispositionOf(null)).toBeNull()
  })
})

describe('sendErrorNotice (spec §D error rows)', () => {
  const rpcErr = (code: string) =>
    new RpcRejectedError({ code: code as never, message: 'host says no', retryable: false }, 'turn.send')

  it('maps coded bridge errors and keeps unknown_state ambiguous', () => {
    expect(sendErrorNotice(rpcErr('busy'))).toMatchObject({ ambiguous: false })
    expect(sendErrorNotice(rpcErr('busy')).message).toContain('TUI đang bận')
    expect(sendErrorNotice(rpcErr('unknown_state'))).toMatchObject({ ambiguous: true })
    expect(sendErrorNotice(rpcErr('unknown_state')).message).toContain('Không xác minh được')
    expect(sendErrorNotice(rpcErr('slash_not_supported')).message).toContain('Lệnh /')
    expect(sendErrorNotice(rpcErr('generation_stale')).message).toContain('vừa thay đổi')
    expect(sendErrorNotice(rpcErr('not_owner')).message).toContain('vừa thay đổi')
    expect(sendErrorNotice(rpcErr('not_supported')).message).toContain('không được hỗ trợ')
  })

  it('passes unmapped rpc errors through as definitive', () => {
    const n = sendErrorNotice(rpcErr('forbidden'))
    expect(n.ambiguous).toBe(false)
    expect(n.message).toContain('forbidden')
  })

  it('distinguishes never-left-host disconnects from ambiguous in-flight drops', () => {
    expect(sendErrorNotice(new DisconnectedError(undefined, true))).toMatchObject({ ambiguous: false })
    expect(sendErrorNotice(new DisconnectedError('connection stopped'))).toMatchObject({ ambiguous: true })
    expect(sendErrorNotice(new Error('connection stopped'))).toMatchObject({ ambiguous: false })
  })

  it('treats turn.send timeouts as ambiguous', () => {
    expect(sendErrorNotice(new Error('turn.send timed out'))).toMatchObject({ ambiguous: true })
  })
})

describe('notice timers', () => {
  it('followUp warns only after 60s with no new reply', () => {
    const base = { kind: 'followUp-queued', sentAt: 1000, warned: false, replyRevAtSend: 3 }
    expect(shouldWarnFollowUpUnverified({ ...base, replyRev: 3, now: 1000 + FOLLOWUP_WARN_MS - 1 })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, replyRev: 3, now: 1000 + FOLLOWUP_WARN_MS })).toBe(true)
    expect(shouldWarnFollowUpUnverified({ ...base, replyRev: 4, now: 1000 + FOLLOWUP_WARN_MS })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, warned: true, replyRev: 3, now: 1000 + FOLLOWUP_WARN_MS })).toBe(false)
  })

  it('scheduled clears only when a reply arrives', () => {
    expect(scheduledReplyArrived({ kind: 'scheduled', replyRev: 3, replyRevAtSend: 3 })).toBe(false)
    expect(scheduledReplyArrived({ kind: 'scheduled', replyRev: 4, replyRevAtSend: 3 })).toBe(true)
    expect(scheduledReplyArrived({ kind: 'steered', replyRev: 4, replyRevAtSend: 3 })).toBe(false)
  })
})
