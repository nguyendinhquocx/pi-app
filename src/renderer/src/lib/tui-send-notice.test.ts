import { beforeEach, describe, expect, it } from 'vitest'
import {
  countAssistantReplies,
  countUserTextOccurrences,
  isTuiInFlightKind,
  scheduledReplyArrived,
  shouldWarnFollowUpUnverified,
  tuiDispositionOf,
  tuiErrorToastKey,
  TUI_FOLLOWUP_WARN_MS,
} from './tui-send-notice'
import { tuiNoticeFor, useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'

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

describe('countAssistantReplies', () => {
  it('counts assistant items with text only', () => {
    expect(
      countAssistantReplies([
        { type: 'user-message', text: 'hi' },
        { type: 'assistant-message', text: 'answer' },
        { type: 'assistant-message', text: '  ' },
        { type: 'assistant-message' },
        { type: 'tool-call', text: 'x' },
      ]),
    ).toBe(1)
  })
})

describe('followUp 60s unverified warning (spec §D)', () => {
  const base = {
    kind: 'followUp-queued' as const,
    sentAt: 1_000_000,
    warned: false,
    assistantCountAtSend: 2,
    assistantCount: 2,
    consumed: false,
  }

  it('warns only after 60s while unconsumed', () => {
    expect(shouldWarnFollowUpUnverified({ ...base, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS - 1 })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(true)
    // The running turn finishing (assistantCount growth) must not mask an unconsumed followUp.
    expect(shouldWarnFollowUpUnverified({ ...base, assistantCount: 3, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(true)
    expect(shouldWarnFollowUpUnverified({ ...base, consumed: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(false)
    expect(shouldWarnFollowUpUnverified({ ...base, warned: true, now: 1_000_000 + TUI_FOLLOWUP_WARN_MS })).toBe(false)
  })

  it('never warns for other dispositions', () => {
    expect(
      shouldWarnFollowUpUnverified({ ...base, kind: 'steered', now: 1_000_000 + TUI_FOLLOWUP_WARN_MS }),
    ).toBe(false)
  })

  it('scheduled clears only on a new reply', () => {
    const at = { ...base, kind: 'scheduled' as const, sentAt: 0, now: 0 }
    expect(scheduledReplyArrived({ ...at, assistantCount: 2 })).toBe(false)
    expect(scheduledReplyArrived({ ...at, assistantCount: 3 })).toBe(true)
    expect(scheduledReplyArrived({ ...base, assistantCount: 3, now: 0 })).toBe(false)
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

  it('marks in-flight kinds for Stop reachability', () => {
    expect(isTuiInFlightKind('scheduled')).toBe(true)
    expect(isTuiInFlightKind('steered')).toBe(true)
    expect(isTuiInFlightKind('followUp-queued')).toBe(true)
    expect(isTuiInFlightKind('handled')).toBe(false)
    expect(isTuiInFlightKind(undefined)).toBe(false)
  })
})

describe('tui send notice store', () => {
  beforeEach(() => {
    useTuiSendNoticeStore.setState({ notices: {} })
  })

  it('keys notices per session and supports warn/clear transitions', () => {
    const store = useTuiSendNoticeStore.getState()
    store.setNotice('/tmp/A.jsonl', {
      kind: 'followUp-queued',
      text: 'later please',
      sentAt: 42,
      assistantCountAtSend: 1,
      userTextCountAtSend: 0,
      warned: false,
    })
    expect(tuiNoticeFor('/tmp/A.jsonl')?.text).toBe('later please')
    expect(tuiNoticeFor('/tmp/other.jsonl')).toBeNull()
    store.markWarned('/tmp/A.jsonl')
    expect(tuiNoticeFor('/tmp/A.jsonl')?.warned).toBe(true)
    store.clearNotice('/tmp/A.jsonl')
    expect(tuiNoticeFor('/tmp/A.jsonl')).toBeNull()
  })
})
