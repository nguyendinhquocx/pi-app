import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useUIStore } from '@renderer/stores/ui-store'
import {
  claimedPersistedUsersFor,
  trackingsFor,
  unknownResendFor,
  useTuiSendNoticeStore,
  type TuiSendTracking,
} from '@renderer/stores/tui-send-notice-store'
import type { TimelineItem } from '@renderer/stores/ui-store-types'
import {
  clearTransientComposerDraft,
  composerDraftContextKey,
} from './composer-transient-draft'
import { ComposerTuiNotice, useHasLiveViewTracking } from './composer-tui-notice'

/**
 * Headless lifecycle contract (owner UAT 2026-12-14): the ComposerTuiNotice banner UI
 * (scheduled + warning states) was removed as unwanted chrome — the component renders
 * NOTHING. Only internal bookkeeping remains: FIFO attribution + completion retires a
 * live tracking quietly (row key retained, no resend guard), missing activity past the
 * bounded window marks the tracking warned internally (dropping tracking-driven Stop),
 * and late activity can still retire a warned tracking. There is no dismiss path
 * anymore, so nothing here arms the unknown-resend guard (that guard is now armed
 * only by the `unknown_state` exception path in the send lane).
 */

const FILE = '/tmp/tui-notice.jsonl'

const prevAssistant: TimelineItem = {
  id: 'a0',
  type: 'assistant-message',
  text: 'previous answer',
  sessionEntryId: 'e0',
  timestamp: 1_000,
}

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

const userRow = (id: string, entry: string, timestamp: number): TimelineItem => ({
  id,
  type: 'user-message',
  text: 'ok',
  sessionEntryId: entry,
  timestamp,
})
const assistantRow = (id: string, entry: string, timestamp: number, text = 'answer'): TimelineItem => ({
  id,
  type: 'assistant-message',
  text,
  sessionEntryId: entry,
  timestamp,
})

function resetStores() {
  useTuiSendNoticeStore.setState({ trackings: {}, unknownResends: {}, claimedPersistedUsers: {} })
  useUIStore.setState({
    historySessionFile: FILE,
    currentSessionId: 's1',
    currentWorkspace: 'D:/workspace',
    timelineItems: [],
    streamingAssistantId: null,
    optimisticPendingUserText: null,
    agentTurnBootstrapping: false,
    pendingTurnStage: null,
    sessionRuntimeRunning: {},
    runState: { status: 'idle', toolCount: 0, errorCount: 0 },
    workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'idle' },
  })
  clearTransientComposerDraft(composerDraftContextKey(useUIStore.getState()))
}

describe('ComposerTuiNotice headless lifecycle (banner removed)', () => {
  beforeEach(resetStores)
  afterEach(() => {
    vi.useRealTimers()
  })

  it('renders nothing for a live scheduled tracking or a warned tracking (owner: banner is rác)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-render', kind: 'scheduled', sentAt: now - 5_000,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant] })
    const { container, rerender } = render(<ComposerTuiNotice />)
    expect(container.textContent).toBe('')
    expect(container.querySelector('[data-composer-tui-notice]')).toBeNull()

    // Warned state is internal only — still nothing on screen.
    useTuiSendNoticeStore.setState((s) => ({
      trackings: {
        ...s.trackings,
        [Object.keys(s.trackings)[0]]: s.trackings[Object.keys(s.trackings)[0]].map((t) => ({ ...t, warned: true })),
      },
    }))
    rerender(<ComposerTuiNotice />)
    expect(container.textContent).toBe('')
    expect(container.querySelector('[data-composer-tui-notice]')).toBeNull()
  })

  it('fast response: row + completion retire quietly — no warning, no guard, row retained', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-fast', kind: 'scheduled', sentAt: now - 5_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 4_000)],
    })
    const { container } = render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-fast'])
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    act(() => {
      useUIStore.setState({
        timelineItems: [
          prevAssistant,
          userRow('u1', 'e1', now - 4_000),
          assistantRow('a1', 'e2', now - 1_000, 'done'),
        ],
        streamingAssistantId: null,
      })
    })
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
    expect(claimedPersistedUsersFor(FILE)).toContain('entry:e1')
    expect(container.textContent).toBe('')
  })

  it('foreign identical row + reply: retires heuristically with no guard (ambiguous by design)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-local', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        userRow('u-foreign', 'e1', now - 60_000),
        assistantRow('a1', 'e2', now - 59_000, 'foreign/unrelated answer'),
      ],
      streamingAssistantId: null,
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('missing response (row, no reply) after idle window marks warned internally; tracking retained, no guard', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-zombie', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 60_000)],
      streamingAssistantId: null,
    })
    const { container } = render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(true)
    // Headless: warned does not settle the tracking and does not arm the resend
    // guard (the old banner-dismiss acknowledgement path is gone); a late
    // claim+completion can still retire it (see followUp test below).
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-zombie'])
    expect(unknownResendFor(FILE)).toBeNull()
    expect(container.textContent).toBe('')
  })

  it('missing response (no row at all) after idle window marks warned', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-lost', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant], streamingAssistantId: null })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(true)
  })

  it('long streaming turn defers the warning; completion then retires without warning', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-long', kind: 'scheduled', sentAt: now - 180_000,
    }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        userRow('u1', 'e1', now - 170_000),
        assistantRow('a-stream', 'e2', now - 169_000, 'partial'),
      ],
      streamingAssistantId: 'a-stream',
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    act(() => {
      useUIStore.setState({
        timelineItems: [
          prevAssistant,
          userRow('u1', 'e1', now - 170_000),
          assistantRow('a-stream', 'e2', now - 169_000, 'partial answer grows'),
        ],
        streamingAssistantId: 'a-stream',
      })
    })
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    act(() => {
      useUIStore.setState({ streamingAssistantId: null })
    })
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('stale streaming (no timeline progress) stops deferring: warning fires at the stale bound', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-stale', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        userRow('u1', 'e1', now - 60_000),
        assistantRow('a-stream', 'e2', now - 59_000, 'partial'),
      ],
      streamingAssistantId: 'a-stream',
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 5_000)
    })
    expect(trackingsFor(FILE)[0].warned).toBe(true)
  })

  it('thinking-only progress keeps deferring past the stale bound (#2)', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-thinking', kind: 'scheduled', sentAt: now - 61_000,
    }))
    const thinkingRow = (thinkingText: string): TimelineItem => ({
      id: 'a-stream', type: 'assistant-message', text: '', thinkingText, sessionEntryId: 'e2', timestamp: now - 59_000,
    })
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 60_000), thinkingRow('pondering')],
      streamingAssistantId: 'a-stream',
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60_000) })
    act(() => {
      useUIStore.setState({
        timelineItems: [prevAssistant, userRow('u1', 'e1', now - 60_000), thinkingRow('pondering deeply over the problem')],
        streamingAssistantId: 'a-stream',
      })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60_000) })
    expect(trackingsFor(FILE)[0].warned).toBe(false)
  })

  it('in-place tool progress keeps deferring past the stale bound (#2)', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-tool-progress', kind: 'scheduled', sentAt: now - 61_000,
    }))
    const toolRow = (toolStatusLine: string, toolPhase: string): TimelineItem => ({
      id: 't1', type: 'tool-call', toolCallId: 'tc1', toolName: 'bash', toolStatusLine, toolPhase,
      sessionEntryId: 'e3', timestamp: now - 58_000,
    })
    const baseItems = [
      prevAssistant,
      userRow('u1', 'e1', now - 60_000),
      assistantRow('a-stream', 'e2', now - 59_000, 'working'),
    ]
    useUIStore.setState({ timelineItems: [...baseItems, toolRow('bash', 'start')], streamingAssistantId: 'a-stream' })
    render(<ComposerTuiNotice />)
    await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60_000) })
    act(() => {
      useUIStore.setState({ timelineItems: [...baseItems, toolRow('bash — step 2 still running', 'update')], streamingAssistantId: 'a-stream' })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60_000) })
    expect(trackingsFor(FILE)[0].warned).toBe(false)
  })

  it('a genuinely silent long tool is not declared stale: no progress is not evidence of stopped (#2)', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-silent-tool', kind: 'scheduled', sentAt: now - 61_000,
    }))
    const toolRow = (toolPhase: string): TimelineItem => ({
      id: 't1', type: 'tool-call', toolCallId: 'tc1', toolName: 'bash', toolStatusLine: 'bash', toolPhase,
      sessionEntryId: 'e3', timestamp: now - 58_000,
    })
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        userRow('u1', 'e1', now - 60_000),
        assistantRow('a-stream', 'e2', now - 59_000, 'calling the tool'),
        toolRow('start'),
      ],
      streamingAssistantId: 'a-stream',
    })
    render(<ComposerTuiNotice />)
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000) })
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    act(() => {
      useUIStore.setState({
        timelineItems: [
          prevAssistant,
          userRow('u1', 'e1', now - 60_000),
          assistantRow('a-stream', 'e2', now - 59_000, 'tool result used'),
          toolRow('end'),
        ],
        streamingAssistantId: null,
      })
    })
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('warning defers while the streaming turn has not scrolled into the loaded items yet', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-ghost-stream', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 60_000)],
      streamingAssistantId: 'a-not-loaded-yet',
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(false)
  })

  it('noticeVisible=false tracking still retires on later activity (headless: visibility is inert)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-early', kind: 'scheduled', sentAt: now - 5_000, noticeVisible: false,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant] })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)).toHaveLength(1)
    expect(trackingsFor(FILE)[0].live).toBe(true)
    expect(unknownResendFor(FILE)).toBeNull()

    act(() => {
      useUIStore.setState({
        timelineItems: [
          prevAssistant,
          userRow('u1', 'e1', now - 4_000),
          assistantRow('a1', 'e2', now - 1_000, 'done'),
        ],
        streamingAssistantId: null,
      })
    })
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('warning marks internally regardless of noticeVisible (no hidden zombie state)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-hidden', kind: 'scheduled', sentAt: now - 61_000, noticeVisible: false,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant] })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(true)
  })

  it('steered send retires on row+completion of the running turn', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-steer', kind: 'steered', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        userRow('u-steer', 'e1', now - 59_000),
        assistantRow('a1', 'e2', now - 58_000, 'answer with steer'),
      ],
      streamingAssistantId: null,
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('followUp: defers during current turn, may warn when idle unseen, still retires quietly when its row+reply land', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-follow', kind: 'followUp-queued', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, assistantRow('a-run', 'e9', now - 59_000, 'running')],
      streamingAssistantId: 'a-run',
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    act(() => {
      useUIStore.setState({
        timelineItems: [prevAssistant, assistantRow('a-run', 'e9', now - 59_000, 'running done')],
        streamingAssistantId: null,
      })
    })
    expect(trackingsFor(FILE)[0].warned).toBe(true)

    // Its row + completion finally appear: retire without arming the guard
    // (activity supersedes the internal warning; late rows still settle it).
    act(() => {
      useUIStore.setState({
        timelineItems: [
          prevAssistant,
          assistantRow('a-run', 'e9', now - 59_000, 'running done'),
          userRow('u-fu', 'e10', now - 5_000),
          assistantRow('a-fu', 'e11', now - 4_000, 'followup answer'),
        ],
        streamingAssistantId: null,
      })
    })
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('two concurrent identical payloads: first row+reply retires only the first; second keeps its own lifecycle', () => {
    const now = Date.now()
    const aSentAt = now - 90_000
    const bSentAt = now - 50_000
    const store = useTuiSendNoticeStore.getState()
    store.addTracking(FILE, tracking({ requestId: 'req-a', kind: 'scheduled', sentAt: aSentAt }))
    store.addTracking(FILE, tracking({ requestId: 'req-b', kind: 'followUp-queued', sentAt: bSentAt }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        userRow('u-a', 'e1', bSentAt + 5_000),
        assistantRow('a1', 'e2', now - 40_000, 'answer to A'),
      ],
      streamingAssistantId: null,
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-b'])
    expect(trackingsFor(FILE)[0].warned).toBe(false)
    expect(claimedPersistedUsersFor(FILE)).toContain('entry:e1')
    expect(unknownResendFor(FILE)).toBeNull()

    act(() => {
      useUIStore.setState({
        timelineItems: [
          prevAssistant,
          userRow('u-a', 'e1', bSentAt + 5_000),
          assistantRow('a1', 'e2', now - 40_000, 'answer to A'),
          userRow('u-b', 'e3', now - 10_000),
          assistantRow('a2', 'e4', now - 9_000, ''),
        ],
        streamingAssistantId: 'a2',
      })
    })
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-b'])
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    act(() => {
      useUIStore.setState({ streamingAssistantId: null })
    })
    expect(trackingsFor(FILE)).toEqual([])
    expect(claimedPersistedUsersFor(FILE)).toContain('entry:e3')
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('delayed A row: bare completion settles neither send; delayed row+completion retires only A', () => {
    const now = Date.now()
    const store = useTuiSendNoticeStore.getState()
    store.addTracking(FILE, tracking({ requestId: 'req-a', kind: 'scheduled', sentAt: now - 90_000 }))
    store.addTracking(FILE, tracking({ requestId: 'req-b', kind: 'followUp-queued', sentAt: now - 61_000 }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        assistantRow('a1', 'e2', now - 50_000, 'answer to A'),
      ],
      streamingAssistantId: null,
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-a', 'req-b'])
    expect(trackingsFor(FILE).every((t) => t.warned)).toBe(true)

    act(() => {
      useUIStore.setState({
        timelineItems: [
          prevAssistant,
          userRow('u-a', 'e1', now - 80_000),
          assistantRow('a1', 'e2', now - 50_000, 'answer to A'),
        ],
        streamingAssistantId: null,
      })
    })
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-b'])
    expect(trackingsFor(FILE)[0].warned).toBe(true)
    expect(unknownResendFor(FILE)).toBeNull()
  })

  it('foreign identical row with pre-send timestamp never attributes: claimless scheduled warns', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-local', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        userRow('u-foreign', 'e1', now - 70_000),
        assistantRow('a1', 'e2', now - 65_000, 'foreign answer'),
      ],
      streamingAssistantId: null,
    })
    render(<ComposerTuiNotice />)
    const after = trackingsFor(FILE)
    expect(after.map((t) => t.requestId)).toEqual(['req-local'])
    expect(after[0].warned).toBe(true)
  })
})

describe('useHasLiveViewTracking (Stop reflects session activity)', () => {
  beforeEach(resetStores)

  function StopProbe() {
    const v = useHasLiveViewTracking()
    return <span>{v ? 'stop' : 'nostop'}</span>
  }

  it('fresh live tracking shows Stop (abort reachable during admission/preflight)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-fresh', kind: 'scheduled', sentAt: now - 5_000,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant] })
    render(<StopProbe />)
    expect(screen.getByText('stop')).toBeTruthy()
  })

  it('warned tracking shows no Stop even though retained', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-warned', kind: 'scheduled', sentAt: now - 61_000, warned: true,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant] })
    render(<StopProbe />)
    expect(screen.getByText('nostop')).toBeTruthy()
  })

  it('old live tracking with idle session and no activity shows no Stop', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-old', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant], streamingAssistantId: null })
    render(<StopProbe />)
    expect(screen.getByText('nostop')).toBeTruthy()
  })

  it('old live tracking with streaming session activity shows Stop', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-streaming', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 60_000), assistantRow('a1', 'e2', now - 59_000, 'partial')],
      streamingAssistantId: 'a1',
    })
    render(<StopProbe />)
    expect(screen.getByText('stop')).toBeTruthy()
  })

  it('a fresh tracking keeps Stop visible even when an older idle tracking exists (#5)', () => {
    const now = Date.now()
    const store = useTuiSendNoticeStore.getState()
    store.addTracking(FILE, tracking({ requestId: 'req-old-idle', kind: 'scheduled', sentAt: now - 61_000 }))
    store.addTracking(FILE, tracking({ requestId: 'req-fresh', kind: 'scheduled', sentAt: now - 5_000 }))
    useUIStore.setState({ timelineItems: [prevAssistant], streamingAssistantId: null })
    render(<StopProbe />)
    expect(screen.getByText('stop')).toBeTruthy()
  })

  it('old live tracking with a partial reply after its row (streaming id already cleared) shows Stop', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-partial', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 60_000), assistantRow('a1', 'e2', now - 59_000, 'partial')],
      streamingAssistantId: null,
    })
    render(<StopProbe />)
    expect(screen.getByText('stop')).toBeTruthy()
  })
})
