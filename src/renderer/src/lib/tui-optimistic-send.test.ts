import { beforeEach, describe, expect, it } from 'vitest'
import { findTuiPersistedPrompt, type TuiOptimisticSendBinding } from './tui-optimistic-send'
import { trackingSettled } from './tui-send-notice'
import { useTuiSendNoticeStore, type TuiSendTracking } from '@renderer/stores/tui-send-notice-store'
import type { TimelineItem } from '@renderer/stores/ui-store-types'

/**
 * Follow-up #3: `findTuiPersistedPrompt` must return only the row FIFO-attributed to
 * THIS request. An identical row belonging to an earlier send (or retained by a settled
 * send) must leave the later placeholder honestly pending instead of being replaced by
 * someone else's row and presented as delivered.
 */

const FILE = '/tmp/tui-optimistic.jsonl'

function tracking(partial: Partial<TuiSendTracking> & Pick<TuiSendTracking, 'requestId' | 'kind' | 'sentAt'>): TuiSendTracking {
  return {
    snapshot: { text: 'ok', payloadText: 'ok', segments: [{ type: 'text', text: 'ok' }], stagedImages: [] },
    lastAssistantIdAtSend: 'a0',
    lastEntryIdAtSend: 'e0',
    userTextCountAtSend: 0,
    warned: false,
    noticeVisible: true,
    live: true,
    ...partial,
  }
}

function bindingFor(tr: TuiSendTracking): TuiOptimisticSendBinding {
  return {
    requestId: tr.requestId,
    sessionFile: FILE,
    assistantId: 'opt-asst-x',
    payloadText: 'ok',
    lastAssistantEntryIdAtSend: null,
    lastEntryIdAtSend: 'e0',
    userPayloadCountAtSend: 0,
    optUserId: 'opt-user-x',
    tracking: tr,
  }
}

const anchor: TimelineItem = {
  id: 'a0',
  type: 'assistant-message',
  text: 'prev',
  sessionEntryId: 'e0',
  timestamp: 10,
}
const okRow = (entry: string, timestamp: number): TimelineItem => ({
  id: `u-${entry}`,
  type: 'user-message',
  text: 'ok',
  sessionEntryId: entry,
  timestamp,
})

describe('findTuiPersistedPrompt attribution (follow-up #3)', () => {
  beforeEach(() => {
    useTuiSendNoticeStore.setState({ trackings: {}, unknownResends: {}, claimedPersistedUsers: {} })
  })

  it('returns the row attributed to the earliest identical send and null for the later one', () => {
    const store = useTuiSendNoticeStore.getState()
    const a = tracking({ requestId: 'req-a', kind: 'scheduled', sentAt: 1_000 })
    const b = tracking({ requestId: 'req-b', kind: 'scheduled', sentAt: 2_000 })
    store.addTracking(FILE, a)
    store.addTracking(FILE, b)
    const items = [anchor, okRow('e1', 3_000)]

    expect(findTuiPersistedPrompt(items, bindingFor(a))?.item.sessionEntryId).toBe('e1')
    // B's placeholder must NOT be replaced by A's row.
    expect(findTuiPersistedPrompt(items, bindingFor(b))).toBeNull()

    // B's own second row: attributed to B.
    expect(findTuiPersistedPrompt([anchor, okRow('e1', 3_000), okRow('e2', 4_000)], bindingFor(b))?.index).toBe(2)
  })

  it('returns null when the only identical row is retained by an already-settled send', () => {
    const store = useTuiSendNoticeStore.getState()
    const b = tracking({ requestId: 'req-b', kind: 'scheduled', sentAt: 2_000 })
    store.addTracking(FILE, b)
    store.claimPersistedUser(FILE, 'entry:e1')
    expect(findTuiPersistedPrompt([anchor, okRow('e1', 3_000)], bindingFor(b))).toBeNull()
  })

  it('normal reply: the persisted row matches for RENDERING (reply appears once); delivery stays unproven', () => {
    const store = useTuiSendNoticeStore.getState()
    const a = tracking({ requestId: 'req-a', kind: 'scheduled', sentAt: 1_000 })
    store.addTracking(FILE, a)
    const items = [anchor, okRow('e1', 3_000), { ...anchor, id: 'a1', sessionEntryId: 'e2', timestamp: 4_000 }]
    // Rendering: caller replaces the optimistic echo with this single persisted row,
    // so the prompt and its reply each appear exactly once in the timeline.
    const match = findTuiPersistedPrompt(items, bindingFor(a))
    expect(match?.item.sessionEntryId).toBe('e1')
    expect(items.filter((i) => i.type === 'user-message' && i.text === 'ok')).toHaveLength(1)
    expect(items.filter((i) => i.type === 'assistant-message' && i.id === 'a1')).toHaveLength(1)
    // Notice lifecycle: match + completion after it heuristically RETIRES the waiting
    // notice (no blanket warning) — but proves nothing about THIS client (the row could
    // be a foreign identical send) and must never be worded as delivery proof.
    expect(
      trackingSettled({
        kind: 'scheduled',
        lastAssistantIdAtSend: 'a0',
        lastAssistantIdNow: 'a1',
        streaming: false,
        consumed: match != null,
        completionAfterClaim: true,
      }),
    ).toBe(true)
  })

  it('returns null for a foreign identical row persisted before this send', () => {
    const store = useTuiSendNoticeStore.getState()
    const b = tracking({ requestId: 'req-b', kind: 'scheduled', sentAt: 5_000 })
    store.addTracking(FILE, b)
    expect(findTuiPersistedPrompt([anchor, okRow('e1', 3_000)], bindingFor(b))).toBeNull()
    expect(findTuiPersistedPrompt([anchor, okRow('e1', 6_000)], bindingFor(b))?.item.sessionEntryId).toBe('e1')
  })
})
