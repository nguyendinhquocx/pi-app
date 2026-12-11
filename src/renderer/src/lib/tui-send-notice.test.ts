import { beforeEach, describe, expect, it } from 'vitest'
import {
  countUserTextOccurrences,
  lastAssistantId,
  shouldWarnFollowUpUnverified,
  trackingSettled,
  tuiDispositionOf,
  tuiErrorToastKey,
  TUI_FOLLOWUP_WARN_MS,
} from './tui-send-notice'
import {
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

describe('trackingSettled (spec §D lifecycle)', () => {
  const base = { lastAssistantIdAtSend: 'a1', lastAssistantIdNow: 'a1', streaming: false, consumed: false }

  it('scheduled settles only on turn completion, not first streamed text', () => {
    expect(trackingSettled({ ...base, kind: 'scheduled' })).toBe(false)
    // First text streamed (new item, still streaming) → not settled: Stop must stay.
    expect(trackingSettled({ ...base, kind: 'scheduled', lastAssistantIdNow: 'a2', streaming: true })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'scheduled', lastAssistantIdNow: 'a2', streaming: false })).toBe(true)
    expect(trackingSettled({ ...base, kind: 'scheduled', lastAssistantIdNow: null, streaming: false })).toBe(false)
  })

  it('steered settles on consumption or turn completion', () => {
    expect(trackingSettled({ ...base, kind: 'steered', consumed: true })).toBe(true)
    expect(trackingSettled({ ...base, kind: 'steered', lastAssistantIdNow: 'a2' })).toBe(true)
    expect(trackingSettled({ ...base, kind: 'steered' })).toBe(false)
  })

  it('followUp settles only on consumption', () => {
    expect(trackingSettled({ ...base, kind: 'followUp-queued', lastAssistantIdNow: 'a2' })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'followUp-queued', consumed: true })).toBe(true)
  })

  it('terminal kinds never auto-settle', () => {
    expect(trackingSettled({ ...base, kind: 'handled', consumed: true, lastAssistantIdNow: 'a2' })).toBe(false)
    expect(trackingSettled({ ...base, kind: 'aborted_before_start', consumed: true })).toBe(false)
  })
})

describe('followUp unverified warning', () => {
  const base = { kind: 'followUp-queued' as const, sentAt: 1_000_000, warned: false, consumed: false }

  it('warns only after 60s while unconsumed', () => {
    expect(shouldWarnFollowUpUnverified({ ...base, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS - 1 })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(true)
    expect(shouldWarnFollowUpUnverified({ ...base, consumed: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, warned: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(false)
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
