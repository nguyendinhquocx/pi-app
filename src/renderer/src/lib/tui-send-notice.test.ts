import { beforeEach, describe, expect, it } from 'vitest'
import {
  assistantCompletionAfterIndex,
  attributeTuiConsumptions,
  countUserTextOccurrences,
  hasUnfinishedToolCall,
  timelineProgressSignature,
  lastAssistantId,
  scheduledTurnSettled,
  shouldWarnFollowUpUnverified,
  shouldWarnUnverified,
  trackingSettled,
  tuiDispositionOf,
  tuiErrorToastKey,
  TUI_FOLLOWUP_WARN_MS,
  TUI_UNVERIFIED_WARN_MS,
  type TuiConsumptionItemLike,
  type TuiConsumptionTrackingLike,
} from './tui-send-notice'
import {
  claimedPersistedUsersFor,
  hasLiveTracking,
  trackingsFor,
  unknownResendFor,
  useTuiSendNoticeStore,
  type TuiSendTracking,
} from '@renderer/stores/tui-send-notice-store'

describe('tuiDispositionOf', () => {
  it('trusts only tuiOwned binds with a known disposition', () => {
    expect(tuiDispositionOf({ tuiOwned: true, disposition: 'scheduled' })).toBe('scheduled')
    expect(tuiDispositionOf({ tuiOwned: true, disposition: 'followUp-queued' })).toBe('followUp-queued')
    expect(tuiDispositionOf({ tuiOwned: true, disposition: 'aborted_before_start' })).toBe('aborted_before_start')
    expect(tuiDispositionOf({ accepted: true })).toBeNull()
    expect(tuiDispositionOf({ disposition: 'scheduled' })).toBeNull()
    expect(tuiDispositionOf({ tuiOwned: true, disposition: 'pending' })).toBeNull()
    expect(tuiDispositionOf(null)).toBeNull()
    expect(tuiDispositionOf(undefined)).toBeNull()
    expect(tuiDispositionOf('scheduled')).toBeNull()
  })
})

describe('lastAssistantId', () => {
  it('returns the most recent assistant item id or null', () => {
    expect(lastAssistantId([])).toBeNull()
    expect(
      lastAssistantId([
        { type: 'user-message', id: 'u1' },
        { type: 'assistant-message', id: 'a1' },
        { type: 'assistant-message', id: 'a2' },
        { type: 'tool-call', id: 't1' },
      ]),
    ).toBe('a2')
  })
})

describe('countUserTextOccurrences', () => {
  it('counts exact trimmed user-text matches only', () => {
    const items = [
      { type: 'user-message', text: 'later please' },
      { type: 'user-message', text: ' later please ' },
      { type: 'user-message', text: 'later please!' },
      { type: 'assistant-message', text: 'later please' },
    ]
    expect(countUserTextOccurrences(items, 'later please')).toBe(2)
    expect(countUserTextOccurrences(items, '  ')).toBe(0)
  })
})

describe('trackingSettled (spec §D lifecycle, balanced honesty)', () => {
  const base = { lastAssistantIdAtSend: 'a1', lastAssistantIdNow: 'a1', streaming: false, consumed: false }

  it('attributed row + completion after it retires ANY live kind (heuristic activity, never proof wording)', () => {
    for (const kind of ['scheduled', 'steered', 'followUp-queued'] as const) {
      expect(trackingSettled({ ...base, kind, consumed: true, completionAfterClaim: true })).toBe(true)
    }
    expect(scheduledTurnSettled({ ...base, kind: 'scheduled', consumed: true, completionAfterClaim: true })).toBe(true)
    expect(scheduledTurnSettled({ ...base, kind: 'steered', consumed: true, completionAfterClaim: true })).toBe(false)
  })

  it('row alone, bare completion, or completion without the row never retire', () => {
    expect(trackingSettled({ ...base, kind: 'scheduled', consumed: true })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'scheduled', consumed: true, completionAfterClaim: false })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'scheduled', completionAfterClaim: true })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'scheduled', lastAssistantIdNow: 'a2' })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'steered', consumed: true })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'followUp-queued', consumed: true })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'followUp-queued', lastAssistantIdNow: 'a2' })).toBe(false)
  })

  it('a finished reply after the row retires even while a LATER turn streams (positional, not streaming-flag)', () => {
    expect(
      trackingSettled({ ...base, kind: 'scheduled', consumed: true, completionAfterClaim: true, streaming: true }),
    ).toBe(true)
  })

  it('terminal kinds never auto-retire', () => {
    expect(trackingSettled({ ...base, kind: 'handled', consumed: true, completionAfterClaim: true })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'aborted_before_start', consumed: true, completionAfterClaim: true })).toBe(false)
  })
})

describe('followUp unverified warning', () => {
  const base = { kind: 'followUp-queued' as const, sentAt: 1_000_000, warned: false, consumed: false }

  it('warns after 60s with no following completion; claim+completion never warns (it retires)', () => {
    expect(shouldWarnFollowUpUnverified({ ...base, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS - 1 })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(true)
    // Bare row (zombie prompt, no reply) still warns.
    expect(shouldWarnFollowUpUnverified({ ...base, consumed: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(true)
    // Row + completion: heuristic activity — retires instead of warning.
    expect(shouldWarnFollowUpUnverified({ ...base, consumed: true, completionAfterClaim: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, warned: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(false)
    // An actively streaming turn defers the warning until it ends — unless stale.
    expect(shouldWarnFollowUpUnverified({ ...base, consumed: true, turnInProgressAfterClaim: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, consumed: true, turnInProgressAfterClaim: true, streamingStale: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(true)
  })

  it('generalizes to scheduled/steered claimless sends (honest unverified, never silent)', () => {
    for (const kind of ['scheduled', 'steered'] as const) {
      expect(shouldWarnUnverified({ ...base, kind, now: 1_000_000 + TUI_UNVERIFIED_WARN_MS - 1 })).toBe(false)
      expect(shouldWarnUnverified({ ...base, kind, now: 1_000_000 + TUI_UNVERIFIED_WARN_MS })).toBe(true)
      // Zombie case: row matched (consumed) but no assistant ever arrives — must still warn.
      expect(shouldWarnUnverified({ ...base, kind, consumed: true, now: 1_000_000 + TUI_UNVERIFIED_WARN_MS })).toBe(true)
      // Row + completion retires heuristically — never a blanket warning.
      expect(shouldWarnUnverified({ ...base, kind, consumed: true, completionAfterClaim: true, now: 1_000_000 + TUI_UNVERIFIED_WARN_MS })).toBe(false)
      expect(shouldWarnUnverified({ ...base, kind, consumed: true, turnInProgressAfterClaim: true, now: 1_000_000 + TUI_UNVERIFIED_WARN_MS })).toBe(false)
      // Stale streaming evidence (no progress) stops deferring forever.
      expect(shouldWarnUnverified({ ...base, kind, consumed: true, turnInProgressAfterClaim: true, streamingStale: true, now: 1_000_000 + TUI_UNVERIFIED_WARN_MS })).toBe(true)
    }
    expect(shouldWarnUnverified({ ...base, kind: 'handled', now: 1_000_000 + TUI_UNVERIFIED_WARN_MS })).toBe(false)
  })
})

describe('assistantCompletionAfterIndex', () => {
  const items = [
    { type: 'assistant-message', id: 'a0' },
    { type: 'user-message', id: 'u1' },
    { type: 'assistant-message', id: 'a1' },
    { type: 'user-message', id: 'u2' },
    { type: 'assistant-message', id: 'a2' },
  ]

  it('returns the first completed assistant after the claim, null while it streams', () => {
    expect(assistantCompletionAfterIndex(items, 1, null)).toBe('a1')
    expect(assistantCompletionAfterIndex(items, 1, 'a1')).toBeNull()
    // a1 precedes u2, so it can never complete the send whose row is u2.
    expect(assistantCompletionAfterIndex(items, 3, null)).toBe('a2')
    expect(assistantCompletionAfterIndex(items, 4, null)).toBeNull()
  })
})

describe('attributeTuiConsumptions (F3 FIFO attribution)', () => {
  const anchorItem: TuiConsumptionItemLike = { id: 'a0', type: 'assistant-message', text: 'prev', sessionEntryId: 'e0', timestamp: 10 }
  const okRow = (entry: string, timestamp?: number): TuiConsumptionItemLike => ({
    id: `u-${entry}`,
    type: 'user-message',
    text: 'ok',
    sessionEntryId: entry,
    ...(timestamp != null ? { timestamp } : {}),
  })
  const attrTracking = (partial: Partial<TuiConsumptionTrackingLike> & Pick<TuiConsumptionTrackingLike, 'requestId'>): TuiConsumptionTrackingLike => ({
    kind: 'followUp-queued',
    snapshot: { text: 'ok', payloadText: 'ok' },
    sentAt: 1_000,
    userTextCountAtSend: 0,
    lastEntryIdAtSend: 'e0',
    live: true,
    ...partial,
  })

  it('attributes the only persisted row to the earlier send, even when its ack landed later (array order B,A)', () => {
    const claims = attributeTuiConsumptions(
      [
        attrTracking({ requestId: 'req-b', sentAt: 2_000 }),
        attrTracking({ requestId: 'req-a', kind: 'scheduled', sentAt: 1_000 }),
      ],
      [anchorItem, okRow('e1', 3_000)],
    )
    expect(claims.get('req-a')).toEqual({ itemKey: 'entry:e1', index: 1 })
    expect(claims.has('req-b')).toBe(false)
  })

  it('attributes the second identical row to the queued later send', () => {
    const claims = attributeTuiConsumptions(
      [
        attrTracking({ requestId: 'req-a', kind: 'scheduled', sentAt: 1_000 }),
        attrTracking({ requestId: 'req-b', sentAt: 2_000 }),
      ],
      [anchorItem, okRow('e1', 3_000), okRow('e2', 4_000)],
    )
    expect(claims.get('req-a')?.itemKey).toBe('entry:e1')
    expect(claims.get('req-b')).toEqual({ itemKey: 'entry:e2', index: 2 })
  })

  it('never re-claims a row retained by an already-settled send', () => {
    const b = attrTracking({ requestId: 'req-b', sentAt: 2_000 })
    expect(attributeTuiConsumptions([b], [anchorItem, okRow('e1', 3_000)], ['entry:e1']).has('req-b')).toBe(false)
    expect(
      attributeTuiConsumptions([b], [anchorItem, okRow('e1', 3_000), okRow('e2', 4_000)], ['entry:e1']).get('req-b')?.itemKey,
    ).toBe('entry:e2')
  })

  it('vetoes a row with a finite pre-send timestamp (honest unknown, e.g. another client sent it first)', () => {
    const b = attrTracking({ requestId: 'req-b', sentAt: 5_000 })
    expect(attributeTuiConsumptions([b], [anchorItem, okRow('e1', 3_000)]).has('req-b')).toBe(false)
    expect(attributeTuiConsumptions([b], [anchorItem, okRow('e1', 6_000)]).get('req-b')?.itemKey).toBe('entry:e1')
  })

  it('skips rows at/before the baseline ordinal and claims only post-anchor growth', () => {
    const b = attrTracking({ requestId: 'req-b', sentAt: 1_000, userTextCountAtSend: 1, lastEntryIdAtSend: 'e5' })
    const items: TuiConsumptionItemLike[] = [
      okRow('e1', 100),
      { id: 'a5', type: 'assistant-message', text: 'prev', sessionEntryId: 'e5', timestamp: 200 },
      okRow('e6', 3_000),
    ]
    expect(attributeTuiConsumptions([b], items).get('req-b')).toEqual({ itemKey: 'entry:e6', index: 2 })
  })

  it('falls back to ordinal evidence when the anchor scrolled out or timestamps are missing', () => {
    const noAnchor = attrTracking({ requestId: 'req-b', sentAt: 1_000, userTextCountAtSend: 1, lastEntryIdAtSend: 'gone' })
    expect(
      attributeTuiConsumptions([noAnchor], [okRow('e1', 100), okRow('e2', 3_000)]).get('req-b')?.itemKey,
    ).toBe('entry:e2')
    const noTimestamp = attrTracking({ requestId: 'req-b', sentAt: 1_000, lastEntryIdAtSend: null })
    expect(attributeTuiConsumptions([noTimestamp], [okRow('e1')]).get('req-b')?.itemKey).toBe('entry:e1')
  })

  it('claims a post-anchor row even when the loaded window shrank below the send-time baseline (#4)', () => {
    // At send time the FULL timeline already held 5 identical rows (baseline=5). The loaded
    // window later shrinks to the tail (anchor + new row + reply): the new row's ordinal in
    // THIS window is 0, but the anchor still in the list is the primary branch evidence.
    const b = attrTracking({ requestId: 'req-b', sentAt: 5_000, userTextCountAtSend: 5, lastEntryIdAtSend: 'e-anchor' })
    const items: TuiConsumptionItemLike[] = [
      { id: 'a-anchor', type: 'assistant-message', text: 'prev', sessionEntryId: 'e-anchor', timestamp: 4_000 },
      okRow('e-new', 6_000),
    ]
    expect(attributeTuiConsumptions([b], items).get('req-b')).toEqual({ itemKey: 'entry:e-new', index: 1 })
  })

  it('never attributes one keyless row to two trackings in the same pass', () => {
    const keyless: TuiConsumptionItemLike = { type: 'user-message', text: 'ok', timestamp: 3_000 }
    const claims = attributeTuiConsumptions(
      [
        attrTracking({ requestId: 'req-a', kind: 'scheduled', sentAt: 1_000 }),
        attrTracking({ requestId: 'req-b', sentAt: 2_000 }),
      ],
      [anchorItem, keyless],
    )
    expect(claims.get('req-a')?.itemKey).toBe('index:1')
    expect(claims.has('req-b')).toBe(false)
  })

  it('does not let non-live terminal trackings reserve a row', () => {
    const claims = attributeTuiConsumptions(
      [
        attrTracking({ requestId: 'req-h', kind: 'handled', sentAt: 500, live: false }),
        attrTracking({ requestId: 'req-b', sentAt: 1_000 }),
      ],
      [anchorItem, okRow('e1', 3_000)],
    )
    expect(claims.has('req-h')).toBe(false)
    expect(claims.get('req-b')?.itemKey).toBe('entry:e1')
  })
})

describe('timelineProgressSignature / hasUnfinishedToolCall (#2)', () => {
    const streamItem = (text: string, thinkingText: string) => ({
      id: 'a1', type: 'assistant-message', text, thinkingText, timestamp: 10,
    })
    const toolItem = (extra: Record<string, unknown>) => ({
      id: 't1', type: 'tool-call', toolCallId: 'tc1', toolName: 'bash', timestamp: 20, ...extra,
    })

    it('changes when only thinkingText grows while text stays empty', () => {
      const a = [streamItem('', 'pondering')]
      const b = [streamItem('', 'pondering deeply over the problem')]
      expect(timelineProgressSignature(b, 'a1')).not.toBe(timelineProgressSignature(a, 'a1'))
      expect(timelineProgressSignature(a, 'a1')).toBe(timelineProgressSignature([streamItem('', 'pondering')], 'a1'))
    })

    it('changes when a trailing tool-call progresses in place (status/output/phase)', () => {
      const base = [streamItem('working', '')]
      const started = [...base, toolItem({ toolPhase: 'start', toolStatusLine: 'bash' })]
      const progressed = [...base, toolItem({ toolPhase: 'update', toolStatusLine: 'bash — step 2 still running', toolOutput: 'partial output' })]
      expect(timelineProgressSignature(started, 'a1')).not.toBe(timelineProgressSignature(base, 'a1'))
      expect(timelineProgressSignature(progressed, 'a1')).not.toBe(timelineProgressSignature(started, 'a1'))
    })

    it('hasUnfinishedToolCall: start/update tool rows are in flight; end/none are not', () => {
      expect(hasUnfinishedToolCall([toolItem({ toolPhase: 'start' })])).toBe(true)
      expect(hasUnfinishedToolCall([toolItem({ toolPhase: 'update' })])).toBe(true)
      expect(hasUnfinishedToolCall([streamItem('x', ''), toolItem({ toolPhase: 'end' })])).toBe(false)
      expect(hasUnfinishedToolCall([streamItem('x', '')])).toBe(false)
      expect(hasUnfinishedToolCall([])).toBe(false)
    })
  })

describe('tuiErrorToastKey', () => {
  it('maps routed codes to spec §D copy and leaves the rest generic', () => {
    expect(tuiErrorToastKey('busy')).toBe('composer:toast.tuiBusy')
    expect(tuiErrorToastKey('unknown_state')).toBe('composer:toast.tuiUnknownState')
    expect(tuiErrorToastKey('slash_not_supported')).toBe('composer:toast.tuiSlashNotSupported')
    expect(tuiErrorToastKey('generation_stale')).toBe('composer:toast.tuiStaleOwner')
    expect(tuiErrorToastKey('not_owner')).toBe('composer:toast.tuiStaleOwner')
    expect(tuiErrorToastKey('not_supported')).toBe('composer:toast.tuiNotSupported')
    expect(tuiErrorToastKey('aborted_before_start')).toBe('composer:toast.tuiAbortedBeforeStart')
    expect(tuiErrorToastKey('conflict')).toBeNull()
    expect(tuiErrorToastKey(undefined)).toBeNull()
  })
})

function tracking(partial: Partial<TuiSendTracking>): TuiSendTracking {
  return {
    requestId: 'r1',
    kind: 'scheduled',
    snapshot: { text: 'later please', segments: [{ type: 'text', text: 'later please' }], stagedImages: [] },
    sentAt: 42,
    lastAssistantIdAtSend: 'a1',
    userTextCountAtSend: 0,
    warned: false,
    noticeVisible: true,
    live: true,
    ...partial,
  }
}

describe('tui send tracking store', () => {
  beforeEach(() => {
    useTuiSendNoticeStore.setState({ trackings: {}, unknownResends: {} })
  })

  it('keeps multiple sends per session without overwriting snapshots', () => {
    const store = useTuiSendNoticeStore.getState()
    store.addTracking('/tmp/A.jsonl', tracking({ requestId: 'r1' }))
    store.addTracking('/tmp/A.jsonl', tracking({ requestId: 'r2', snapshot: { text: 'second', segments: [], stagedImages: [] } }))
    const list = trackingsFor('/tmp/A.jsonl')
    expect(list.map((t) => t.requestId)).toEqual(['r1', 'r2'])
    expect(list[0].snapshot.text).toBe('later please')
    expect(hasLiveTracking('/tmp/A.jsonl')).toBe(true)
  })

  it('dismiss hides the notice but keeps live tracking (Stop) until settle', () => {
    const store = useTuiSendNoticeStore.getState()
    store.addTracking('/tmp/A.jsonl', tracking({ requestId: 'r1' }))
    store.dismissNotice('/tmp/A.jsonl', 'r1')
    expect(trackingsFor('/tmp/A.jsonl')).toHaveLength(1)
    expect(trackingsFor('/tmp/A.jsonl')[0].noticeVisible).toBe(false)
    expect(hasLiveTracking('/tmp/A.jsonl')).toBe(true)
    store.settleTracking('/tmp/A.jsonl', 'r1')
    expect(trackingsFor('/tmp/A.jsonl')).toEqual([])
    expect(hasLiveTracking('/tmp/A.jsonl')).toBe(false)
  })

  it('retains claimed persisted-user keys per session without duplicates (F3)', () => {
    useTuiSendNoticeStore.setState({ claimedPersistedUsers: {} })
    const store = useTuiSendNoticeStore.getState()
    store.claimPersistedUser('/tmp/A.jsonl', 'entry:e1')
    store.claimPersistedUser('/tmp/A.jsonl', 'entry:e1')
    store.claimPersistedUser('/tmp/A.jsonl', 'index:3')
    store.claimPersistedUser('/tmp/B.jsonl', 'entry:e2')
    expect(claimedPersistedUsersFor('/tmp/A.jsonl')).toEqual(['entry:e1'])
    expect(claimedPersistedUsersFor('/tmp/B.jsonl')).toEqual(['entry:e2'])
    expect(claimedPersistedUsersFor('/tmp/C.jsonl')).toEqual([])
  })

  it('markWarned resurfaces an early-dismissed notice so the cannot-verify warning is never a silent zombie', () => {
    const store = useTuiSendNoticeStore.getState()
    store.addTracking('/tmp/A.jsonl', tracking({ requestId: 'r1' }))
    store.dismissNotice('/tmp/A.jsonl', 'r1')
    expect(trackingsFor('/tmp/A.jsonl')[0].noticeVisible).toBe(false)
    store.markWarned('/tmp/A.jsonl', 'r1')
    expect(trackingsFor('/tmp/A.jsonl')[0].warned).toBe(true)
    expect(trackingsFor('/tmp/A.jsonl')[0].noticeVisible).toBe(true)
    expect(hasLiveTracking('/tmp/A.jsonl')).toBe(true)
  })

  it('warns and guards unknown resends per session', () => {
    const store = useTuiSendNoticeStore.getState()
    store.addTracking('/tmp/A.jsonl', tracking({ requestId: 'r1' }))
    store.markWarned('/tmp/A.jsonl', 'r1')
    expect(trackingsFor('/tmp/A.jsonl')[0].warned).toBe(true)
    store.setUnknownResend('/tmp/A.jsonl', { requestId: 'r1', snapshot: tracking({}).snapshot, at: 7 })
    expect(unknownResendFor('/tmp/A.jsonl')?.requestId).toBe('r1')
    expect(unknownResendFor('/tmp/B.jsonl')).toBeNull()
    store.clearUnknownResend('/tmp/A.jsonl')
    expect(unknownResendFor('/tmp/A.jsonl')).toBeNull()
  })
})
