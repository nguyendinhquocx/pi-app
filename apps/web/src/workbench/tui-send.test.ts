import { describe, expect, it } from 'vitest'
import {
  dispositionOf,
  isNewDraftCommand,
  PreAdmissionSendError,
  sendErrorNotice,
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

  it('maps the already-owned worker-init refusal to a friendly definite (pre-admission) failure', () => {
    const owned = new RpcRejectedError(
      { code: 'internal', message: 'Session is already owned by another live process', retryable: false },
      'turn.send',
    )
    const notice = sendErrorNotice(owned)
    expect(notice.ambiguous).toBe(false)
    expect(notice.message).toContain('đường gửi vào TUI')
    expect(sendErrorNotice(new Error('Session is already owned by another live process'))).toMatchObject({ ambiguous: false })
  })

  it('treats turn.send timeouts as ambiguous', () => {
    expect(sendErrorNotice(new Error('turn.send timed out'))).toMatchObject({ ambiguous: true })
  })

  it('pre-admission failures are definite not-sent even when the cause is a timeout/disconnect', () => {
    // Failures BEFORE turn.send provably never admitted a turn, whatever their transport
    // shape — the draft must restore instead of taking the ambiguous no-restore path.
    const byPhase = sendErrorNotice(new PreAdmissionSendError('project.list', 'project.list timed out'))
    expect(byPhase.ambiguous).toBe(false)
    expect(byPhase.message).toContain('Chưa gửi được tới host')
    const createTimeout = sendErrorNotice(new PreAdmissionSendError('session.create', 'session.create timed out'))
    expect(createTimeout.ambiguous).toBe(false)
    const modelSet = sendErrorNotice(new PreAdmissionSendError('model.set', 'model.set timed out'))
    expect(modelSet.ambiguous).toBe(false)
    const refresh = sendErrorNotice(new PreAdmissionSendError('refreshSessions', 'connection stopped'))
    expect(refresh.ambiguous).toBe(false)
  })

  it('create-unknown locked draft gets its own notice and stays definite (draft restored, never adopted)', () => {
    const locked = sendErrorNotice(new PreAdmissionSendError('session.create', 'session.create timed out', true))
    expect(locked.ambiguous).toBe(false)
    expect(locked.message).toContain('có thể đã được tạo')
    expect(locked.message).toContain('kiểm tra hộp thư')
    expect(locked.message).toContain('đã khóa')
    expect(locked.message).toContain('bấm +')
    expect(locked.message).not.toContain('tin chưa được gửi')
  })
})

describe('isNewDraftCommand (UAT3: /new is a local draft request, never a turn)', () => {
  it('matches only the bare /new command', () => {
    expect(isNewDraftCommand('/new')).toBe(true)
    expect(isNewDraftCommand('  /new  ')).toBe(true)
    expect(isNewDraftCommand('/newfoo')).toBe(false)
    expect(isNewDraftCommand('/new session')).toBe(false)
    expect(isNewDraftCommand('please /new')).toBe(false)
    expect(isNewDraftCommand('')).toBe(false)
  })
})
