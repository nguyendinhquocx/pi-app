import { describe, expect, it, vi } from 'vitest'
import type { OwnerUiBinding, OwnerUiReceipt } from '../tui-bridge-client'
import { canonicalUiJson, uiSubmissionFingerprint, UiRouter } from '../ui-router'
import { FakeHost } from '../testing/fake-host'

const binding: OwnerUiBinding = {
  ownerEpoch: 7,
  pathHash: 'path-hash-1',
  sessionId: 'session-1',
  leaseId: 'lease-1',
  generation: 3,
}

function makeUi(overrides: { respondUi?: (input: { requestId: string; submissionId: string; binding: OwnerUiBinding; result: unknown }) => Promise<unknown>; activityUi?: () => Promise<boolean>; now?: () => number } = {}) {
  const host = new FakeHost()
  const sessionFile = host.addSession('/work/pi-app', 'tui-question')
  const events: Array<{ event: string; payload: unknown; sessionKey: string }> = []
  const respondUi = vi.fn(async (input: { requestId: string; submissionId: string; binding: OwnerUiBinding; connectionId?: string; result: unknown }) => ({
    accepted: true,
    status: 'accepted',
    submissionId: input.submissionId,
    fingerprint: uiSubmissionFingerprint(input.result),
    binding: input.binding,
    connectionId: input.connectionId,
  }))
  const activityUi = vi.fn(async () => true)
  const retireConnection = vi.fn()
  const ui = new UiRouter(
    host,
    (event, payload, sessionKey) => events.push({ event, payload, sessionKey }),
    { respondUi: overrides.respondUi ?? respondUi, activityUi: overrides.activityUi ?? activityUi, retireConnection } as never,
    overrides.now,
  )
  const request = (id = 'tui-ask-1') => ui.onTuiRequest(sessionFile, binding, {
    requestId: id,
    binding,
    kind: 'ask_user_question',
    schemaVersion: 1,
    payload: { questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
  }, 'conn-test')
  return { host, sessionFile, events, ui, request, respondUi, activityUi, retireConnection }
}

const validResult = { cancelled: false, answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] }

describe('UiRouter source-aware TUI owner route', () => {
  it('normalizes multi-select option order and preserves question/global notes before fingerprinting', async () => {
    const respondUi = vi.fn(async (input: { submissionId: string; binding: OwnerUiBinding; result: unknown }) => ({
      accepted: true,
      status: 'accepted',
      submissionId: input.submissionId,
      fingerprint: uiSubmissionFingerprint(input.result),
      binding: input.binding,
    }))
    const host = new FakeHost()
    const sessionFile = host.addSession('/work/pi-app', 'notes')
    const ui = new UiRouter(host, () => {}, { respondUi, activityUi: async () => true } as never)
    ui.onTuiRequest(sessionFile, binding, {
      requestId: 'tui-multi', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Features?', multiSelect: true, options: [{ label: 'Auth' }, { label: 'Search' }] }] },
    })
    const result = await ui.respondFromRemote({
      id: 'tui-multi', sessionKey: sessionFile, submissionId: 'submit-multi',
      result: {
        cancelled: false,
        answers: [{ questionIndex: 0, kind: 'multi', selectedLabels: ['Search', 'Auth'], customText: 'Billing' }],
        notes: { 'Features?': 'Keep small' },
        overallNote: 'Ship later',
      },
    }, sessionFile, 'tui-owner')
    expect(result).toMatchObject({ accepted: true })
    // Regression: forwarded owner-bridge payload must NOT carry `cancelled: false`
    // (Li core normal-result allowlist is {answers, notes, overallNote} only).
    expect(respondUi).toHaveBeenCalledWith(expect.objectContaining({ result: {
      answers: [{ questionIndex: 0, kind: 'multi', selectedLabels: ['Auth', 'Search'], customText: 'Billing' }],
      notes: { 'Features?': 'Keep small' },
      overallNote: 'Ship later',
    } }))
  })

  it('retains TUI source tombstones past a client retry window so Desktop cannot fall through to worker', async () => {
    let now = 0
    const { host, sessionFile, ui, request } = makeUi({ now: () => now })
    request()
    await ui.respondFromRemote({ id: 'tui-ask-1', sessionKey: sessionFile, submissionId: 'tombstone-submit', result: validResult }, sessionFile, 'tui-owner')
    now = 60 * 60_000
    expect(await ui.respondFromDesktop({ id: 'tui-ask-1', result: validResult })).toMatchObject({
      handled: true, accepted: false, status: 'already_answered',
    })
    expect(host.calls.responded).toEqual([])
  })

  it('routes TUI response through the owner bridge only and resolves on matching ack', async () => {
    const { host, sessionFile, events, ui, request, respondUi, retireConnection } = makeUi()
    request()
    const ack = await ui.respondFromRemote({ id: 'tui-ask-1', sessionKey: sessionFile, submissionId: 'submit-1', result: validResult }, sessionFile, 'tui-owner')

    expect(ack).toEqual({ accepted: true, status: 'accepted' })
    expect(respondUi).toHaveBeenCalledOnce()
    expect(retireConnection).not.toHaveBeenCalled()
    expect(respondUi).toHaveBeenCalledWith(expect.objectContaining({
      sessionFile,
      requestId: 'tui-ask-1',
      submissionId: 'submit-1',
      binding,
      // Client envelope may carry cancelled:false; forwarded payload must not.
      result: { answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] },
    }))
    expect(host.calls.responded).toEqual([])
    expect(host.calls.cancelled).toEqual([])
    expect(ui.pendingFor(sessionFile, ['ask_user_question.v1'])).toEqual([])
    expect(await ui.respondFromDesktop({ id: 'tui-ask-1', result: validResult })).toMatchObject({ handled: true, accepted: false, status: 'already_answered' })
    expect(events.at(-1)).toMatchObject({ event: 'ui.dismiss', payload: { id: 'tui-ask-1', by: 'remote', source: 'tui-owner', outcome: 'accepted' } })
  })

  it('forwards explicit TUI cancellation as a typed owner response without touching worker cancellation', async () => {
    const { host, sessionFile, events, ui, request, respondUi } = makeUi()
    request()
    const ack = await ui.cancelFromRemote('tui-ask-1', sessionFile, 'cancel-submit-1', 'tui-owner')
    expect(ack).toMatchObject({ accepted: true, status: 'accepted' })
    expect(respondUi).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'tui-ask-1',
      submissionId: 'cancel-submit-1',
      result: { cancelled: true, answers: [] },
    }))
    expect(host.calls.cancelled).toEqual([])
    expect(events.at(-1)).toMatchObject({ payload: { source: 'tui-owner', outcome: 'cancelled' } })
  })

  it('routes Desktop IPC responses for TUI requests to the owner bridge, not the worker manager', async () => {
    const { host, sessionFile, ui, request, respondUi } = makeUi()
    request()
    const result = await ui.respondFromDesktop({
      id: 'tui-ask-1',
      submissionId: 'desktop-submit-1',
      result: validResult,
    })
    expect(result).toMatchObject({ handled: true, accepted: true, status: 'accepted' })
    expect(respondUi).toHaveBeenCalledOnce()
    expect(host.calls.responded).toEqual([])
    expect(host.calls.cancelled).toEqual([])
    expect(ui.pendingFor(sessionFile, ['ask_user_question.v1'])).toEqual([])
  })

  it('keeps UNKNOWN when the ack cannot prove the exact submission, then reconciles by receipt', async () => {
    const wrongAck = vi.fn(async (input: { submissionId: string; binding: OwnerUiBinding }) => ({
      accepted: true,
      status: 'accepted',
      submissionId: input.submissionId,
      fingerprint: 'f'.repeat(64),
      binding: input.binding,
    }))
    const { sessionFile, ui, request, events, retireConnection } = makeUi({ respondUi: wrongAck })
    request()
    const ack = await ui.respondFromRemote({ id: 'tui-ask-1', sessionKey: sessionFile, submissionId: 'submit-2', result: validResult }, sessionFile, 'tui-owner')
    expect(ack).toEqual({ accepted: false, status: 'unknown_state' })
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('UNKNOWN')
    expect(retireConnection).toHaveBeenCalledOnce()
    expect(retireConnection).toHaveBeenCalledWith(binding.pathHash)
    expect(ui.pendingFor(sessionFile, ['ask_user_question.v1'])).toHaveLength(1)

    const receipt: OwnerUiReceipt = {
      type: 'terminal',
      requestId: 'tui-ask-1',
      winningSubmissionId: 'submit-2',
      // Receipt fingerprint is over the forwarded (cancelled-stripped) payload.
      fingerprint: uiSubmissionFingerprint({ answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] }),
      outcome: 'accepted',
      binding,
      expiresAt: Date.now() + 1000,
    }
    ui.onTuiSnapshot(sessionFile, binding, undefined, [receipt])
    expect(ui.pendingFor(sessionFile, ['ask_user_question.v1'])).toEqual([])
    expect(events.at(-1)).toMatchObject({ payload: { id: 'tui-ask-1', outcome: 'accepted' } })
  })

  it('does not reopen UNKNOWN when a definitive reject continuation arrives after socket loss', async () => {
    let resolveAck: ((value: unknown) => void) | undefined
    const respondUi = vi.fn(() => new Promise<unknown>((resolve) => { resolveAck = resolve }))
    const { sessionFile, ui, request, retireConnection } = makeUi({ respondUi })
    request()
    const submission = ui.respondFromRemote({
      id: 'tui-ask-1', sessionKey: sessionFile, submissionId: 'late-reject', result: validResult,
    }, sessionFile, 'tui-owner')
    ui.onOwnerConnectionLost(binding.pathHash)
    resolveAck?.({ accepted: false, status: 'rate_limited' })
    await expect(submission).resolves.toMatchObject({ accepted: false, status: 'unknown_state' })
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('UNKNOWN')
    expect(retireConnection).toHaveBeenCalledWith(binding.pathHash)
  })

  it('blocks an open request after socket loss until a fresh owner snapshot crosses the barrier', () => {
    const { sessionFile, ui, request } = makeUi()
    request()
    ui.onOwnerConnectionLost(binding.pathHash)
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('UNKNOWN')
    const pending = {
      requestId: 'tui-ask-1', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    }
    ui.onTuiSnapshot(sessionFile, binding, pending, [], 'conn-fresh')
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('UNKNOWN')
    expect(ui.completeTuiSnapshotBarrier(binding.pathHash, 'conn-fresh')).toBe(false)
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('OPEN')
  })

  it('blocks a new submission in UNKNOWN until a new snapshot and receipt pages cross the reconnect barrier', async () => {
    const respondUi = vi.fn()
      .mockResolvedValueOnce({ accepted: false, status: 'unknown_state' })
      .mockImplementationOnce(async (input: { submissionId: string; binding: OwnerUiBinding; connectionId?: string; result: unknown }) => ({
        accepted: true,
        status: 'accepted',
        submissionId: input.submissionId,
        fingerprint: uiSubmissionFingerprint(input.result),
        binding: input.binding,
        connectionId: input.connectionId,
      }))
    const { sessionFile, ui } = makeUi({ respondUi })
    ui.onTuiRequest(sessionFile, binding, {
      requestId: 'tui-ask-1', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    }, 'conn-old')
    const response = { id: 'tui-ask-1', sessionKey: sessionFile, submissionId: 'submit-barrier', result: validResult }
    expect(await ui.respondFromRemote(response, sessionFile, 'tui-owner')).toMatchObject({ accepted: false, status: 'unknown_state' })
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('UNKNOWN')
    expect(await ui.respondFromRemote({ ...response, submissionId: 'submit-new' }, sessionFile, 'tui-owner')).toMatchObject({ accepted: false, status: 'unknown_state' })
    expect(respondUi).toHaveBeenCalledOnce()

    // A same-connection snapshot cannot retire an operation that may still be in-flight.
    const pending = {
      requestId: 'tui-ask-1', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    }
    ui.onTuiSnapshot(sessionFile, binding, pending, [], 'conn-old')
    expect(ui.completeTuiSnapshotBarrier(binding.pathHash, 'conn-old')).toBe(true)
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('UNKNOWN')
    expect(await ui.respondFromRemote({ ...response, submissionId: 'submit-new' }, sessionFile, 'tui-owner')).toMatchObject({ accepted: false, status: 'unknown_state' })

    // The manager calls this only after the retired socket, fresh snapshot, and every receipt page.
    ui.onTuiSnapshot(sessionFile, binding, pending, [], 'conn-new')
    expect(ui.completeTuiSnapshotBarrier(binding.pathHash, 'conn-new')).toBe(false)
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('OPEN')
    expect(await ui.respondFromRemote({ ...response, submissionId: 'submit-new' }, sessionFile, 'tui-owner')).toMatchObject({ accepted: false, status: 'unknown_state' })
    expect(respondUi).toHaveBeenCalledOnce()
    expect(await ui.respondFromRemote(response, sessionFile, 'tui-owner')).toMatchObject({ accepted: true, status: 'accepted' })
    expect(respondUi).toHaveBeenCalledTimes(2)
  })

  it('distinguishes submission receipts from terminal receipts and preserves a rejected pending request', async () => {
    const respondUi = vi.fn()
      .mockResolvedValueOnce({ accepted: false, status: 'unknown_state' })
      .mockImplementationOnce(async (input: { submissionId: string; binding: OwnerUiBinding; connectionId?: string; result: unknown }) => ({
        accepted: true,
        status: 'accepted',
        submissionId: input.submissionId,
        fingerprint: uiSubmissionFingerprint(input.result),
        binding: input.binding,
        connectionId: input.connectionId,
      }))
    const { sessionFile, ui, request } = makeUi({ respondUi })
    request()
    const first = { id: 'tui-ask-1', sessionKey: sessionFile, submissionId: 'submit-rate', result: validResult }
    await ui.respondFromRemote(first, sessionFile, 'tui-owner')
    const fingerprint = uiSubmissionFingerprint({ answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] })
    const pending = {
      requestId: 'tui-ask-1', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    }
    ui.onTuiSnapshot(sessionFile, binding, pending, [{
      type: 'submission', requestId: 'tui-ask-1', submissionId: 'submit-rate', fingerprint,
      outcome: 'rate_limited', binding, expiresAt: Date.now() + 1000,
    }], 'conn-test')
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('OPEN')
    expect(await ui.respondFromRemote({ ...first, submissionId: 'submit-after-rate' }, sessionFile, 'tui-owner')).toMatchObject({ accepted: true })

    const acceptedUi = makeUi({ respondUi: async () => ({ accepted: false, status: 'unknown_state' }) })
    acceptedUi.request()
    const acceptedResult = await acceptedUi.ui.respondFromRemote({
      id: 'tui-ask-1', sessionKey: acceptedUi.sessionFile, submissionId: 'submit-terminal', result: validResult,
    }, acceptedUi.sessionFile, 'tui-owner')
    expect(acceptedResult.status).toBe('unknown_state')
    const terminalFingerprint = uiSubmissionFingerprint({ answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }] })
    acceptedUi.ui.onTuiSnapshot(acceptedUi.sessionFile, binding, {
      requestId: 'tui-ask-1', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    }, [
      { type: 'submission', requestId: 'tui-ask-1', submissionId: 'submit-terminal', fingerprint: terminalFingerprint, outcome: 'accepted', binding, expiresAt: Date.now() + 1000 },
      { type: 'terminal', requestId: 'tui-ask-1', winningSubmissionId: 'submit-terminal', fingerprint: terminalFingerprint, outcome: 'accepted', binding, expiresAt: Date.now() + 1000 },
    ], 'conn-test')
    expect(acceptedUi.ui.pendingFor(acceptedUi.sessionFile, ['ask_user_question.v1'])).toEqual([])
  })

  it('does not declare the submission successful for a mismatched receipt', async () => {
    const { sessionFile, ui, request, events } = makeUi({
      respondUi: async () => ({ accepted: false, status: 'unknown_state' }),
    })
    request()
    await ui.respondFromRemote({ id: 'tui-ask-1', sessionKey: sessionFile, submissionId: 'submit-3', result: validResult }, sessionFile, 'tui-owner')
    expect(ui.stateFor('tui-ask-1', sessionFile)).toBe('UNKNOWN')
    ui.onTuiSnapshot(sessionFile, binding, undefined, [{
      type: 'terminal', requestId: 'tui-ask-1', winningSubmissionId: 'other-submit',
      fingerprint: uiSubmissionFingerprint(validResult), outcome: 'accepted', binding, expiresAt: Date.now() + 1000,
    }])
    expect(events.at(-1)).toMatchObject({ payload: { by: 'system', outcome: 'answered_elsewhere' } })
    expect(ui.pendingFor(sessionFile, ['ask_user_question.v1'])).toEqual([])
  })

  it('rejects a snapshot/event request whose embedded owner binding differs from the live connection', () => {
    const { sessionFile, ui, events } = makeUi()
    const accepted = ui.onTuiRequest(sessionFile, binding, {
      requestId: 'stale-binding',
      binding: { ...binding, leaseId: 'old-lease' },
      kind: 'ask_user_question',
      schemaVersion: 1,
      payload: { questions: [{ question: 'Stale?', options: [{ label: 'Yes' }] }] },
    }, 'conn-current')
    expect(accepted).toBe(false)
    expect(ui.pendingFor(sessionFile, ['ask_user_question.v1'])).toEqual([])
    expect(events).toEqual([])
  })

  it('keeps Desktop worker response/cancel semantics separate from remote UI routing', async () => {
    const { host, sessionFile, events, ui } = makeUi()
    ui.onDesktopRequest({ id: 'worker-desktop-response', method: 'confirm', title: 'Worker?', message: 'Continue?', sessionFile })
    const responded = await ui.respondFromDesktop({ id: 'worker-desktop-response', confirmed: true })
    expect(responded).toMatchObject({ handled: true, accepted: true })
    expect(host.calls.responded).toMatchObject([{ id: 'worker-desktop-response', confirmed: true }])
    expect(host.calls.dismissedDesktop).toEqual([])
    expect(events.at(-1)).toMatchObject({ payload: { id: 'worker-desktop-response', by: 'desktop', source: 'worker' } })

    const cancelSpy = vi.spyOn(host, 'cancelUi')
    ui.onDesktopRequest({ id: 'worker-desktop-cancel', method: 'confirm', title: 'Worker?', message: 'Continue?', sessionFile })
    const cancelled = await ui.cancelFromDesktop('worker-desktop-cancel', undefined, 'user-abort')
    expect(cancelled).toMatchObject({ handled: true, accepted: true })
    expect(cancelSpy).toHaveBeenCalledWith('worker-desktop-cancel', 'user-abort')
    expect(events.at(-1)).toMatchObject({ payload: { id: 'worker-desktop-cancel', by: 'desktop', source: 'worker' } })

    ui.onDesktopRequest({ id: 'worker-desktop-cancel-default', method: 'confirm', title: 'Worker?', message: 'Continue?', sessionFile })
    await ui.cancelFromDesktop('worker-desktop-cancel-default')
    expect(cancelSpy).toHaveBeenCalledWith('worker-desktop-cancel-default', 'renderer-cancel')
  })

  it('does not trust a worker request to self-identify as TUI-owner', () => {
    const { sessionFile, ui } = makeUi()
    ui.onDesktopRequest({
      id: 'worker-forged-source',
      method: 'custom',
      kind: 'ask_user_question',
      source: 'tui-owner',
      schemaVersion: 1,
      questions: [{ question: 'Worker question?', options: [{ label: 'Yes' }] }],
      sessionFile,
    })
    const request = ui.pendingFor(sessionFile)[0]
    expect(request).toMatchObject({ id: 'worker-forged-source', method: 'custom', kind: 'ask_user_question' })
    expect(ui.sourceFor(request!)).toBe('worker')
  })

  it('requires the v1 capability for pending TUI UI, but leaves worker requests visible', () => {
    const { sessionFile, ui, request } = makeUi()
    request()
    ui.onDesktopRequest({ id: 'worker-ask', method: 'confirm', title: 'Worker?', message: 'Continue?', sessionFile })
    expect(ui.pendingFor(sessionFile)).toMatchObject([{ id: 'worker-ask' }])
    expect(ui.pendingFor(sessionFile, ['ask_user_question.v1']).map((item) => item.id)).toEqual(['tui-ask-1', 'worker-ask'])
    expect(ui.sourceFor(ui.pendingFor(sessionFile, ['ask_user_question.v1'])[0]!)).toBe('tui-owner')
  })

  it('coalesces activity without forwarding text and never forwards worker activity', async () => {
    const { sessionFile, ui, request, activityUi } = makeUi()
    request()
    expect(await ui.activity('tui-ask-1', sessionFile)).toBe(true)
    expect(await ui.activity('tui-ask-1', sessionFile)).toBe(false)
    expect(activityUi).toHaveBeenCalledOnce()

    ui.onDesktopRequest({ id: 'worker-activity', method: 'confirm', title: 'Worker?', message: '?', sessionFile })
    expect(await ui.activity('worker-activity', sessionFile)).toBe(false)
    expect(activityUi).toHaveBeenCalledOnce()
  })

  it('does not treat an unknown or mismatched terminal receipt outcome as proof that the submission won', async () => {
    const { sessionFile, ui, request, events } = makeUi({
      respondUi: async () => ({ accepted: false, status: 'unknown_state' }),
    })
    const fingerprint = uiSubmissionFingerprint({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }],
    })
    for (const [id, receiptOutcome] of [['bad-receipt-outcome', 'garbage'], ['mismatched-receipt-outcome', 'expired']]) {
      request(id)
      await ui.respondFromRemote({
        id,
        sessionKey: sessionFile,
        submissionId: `submission-${id}`,
        result: validResult,
      }, sessionFile, 'tui-owner')
      ui.onTuiDismiss(binding, id, 'accepted', {
        type: 'terminal',
        requestId: id,
        submissionId: `submission-${id}`,
        winningSubmissionId: `submission-${id}`,
        fingerprint,
        outcome: receiptOutcome,
        binding,
        expiresAt: Date.now() + 1000,
      })
      expect(events.at(-1)).toMatchObject({ payload: { id, by: 'system', outcome: 'answered_elsewhere' } })
    }
  })

  it('preserves notes whose question text is a JavaScript prototype key', async () => {
    const host = new FakeHost()
    const sessionFile = host.addSession('/work/pi-app', '__proto__')
    const respondUi = vi.fn(async (input: { submissionId: string; binding: OwnerUiBinding; connectionId?: string; result: unknown }) => ({
      accepted: true,
      status: 'accepted',
      submissionId: input.submissionId,
      fingerprint: uiSubmissionFingerprint(input.result),
      binding: input.binding,
      connectionId: input.connectionId,
    }))
    const ui = new UiRouter(host, () => {}, { respondUi, activityUi: async () => true } as never)
    ui.onTuiRequest(sessionFile, binding, {
      requestId: 'proto-note', binding, kind: 'ask_user_question', schemaVersion: 1,
      payload: { questions: [{ question: '__proto__', options: [{ label: 'Yes' }] }] },
    })
    const notes = Object.fromEntries([['__proto__', 'important note']])
    await ui.respondFromRemote({
      id: 'proto-note', sessionKey: sessionFile, submissionId: 'proto-note-submit',
      result: { cancelled: false, answers: [{ questionIndex: 0, kind: 'option', value: 'Yes' }], notes },
    }, sessionFile, 'tui-owner')
    expect(respondUi).toHaveBeenCalledWith(expect.objectContaining({ result: expect.objectContaining({ notes }) }))
  })

  it('canonical fingerprint sorts object keys and uses deterministic Unicode/control escaping', () => {
    expect(canonicalUiJson({ '😀': 'a\n', a: 1 })).toBe('{"a":1,"😀":"a\\u000a"}')
    expect(uiSubmissionFingerprint({ '😀': 'a\n', a: 1 })).toBe(uiSubmissionFingerprint({ a: 1, '😀': 'a\n' }))
    expect(uiSubmissionFingerprint({ a: 'x\u0001' })).toMatch(/^[a-f0-9]{64}$/)
    expect(() => uiSubmissionFingerprint({ a: null })).toThrow()
    expect(() => canonicalUiJson({ a: '\ud800' })).toThrow()
  })
})
