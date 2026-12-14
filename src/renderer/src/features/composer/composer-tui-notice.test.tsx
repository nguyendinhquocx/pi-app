import { act, fireEvent, render, screen } from '@testing-library/react'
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
import { bindOptimisticSendToTui, liveTuiOptimisticSendFor } from '@renderer/lib/tui-optimistic-send'
import { renderRichFromSegments, serializeRichInput } from './attachments'
import {
  clearTransientComposerDraft,
  composerDraftContextKey,
  readTransientComposerDraft,
  rememberTransientComposerDraft,
} from './composer-transient-draft'
import { ComposerTuiNotice, useHasLiveViewTracking } from './composer-tui-notice'

/**
 * Balanced honesty contract: the host ack proves admission only. A FIFO-attributed row
 * plus a completed assistant reply after it HEURISTICALLY retires the waiting notice —
 * quietly, no warning, no duplicate-resend guard, and never any delivered/confirmed
 * copy (a same-text foreign send could have produced that activity; honestly ambiguous
 * without a correlation id). Only missing related activity past the bounded window
 * (session idle; a live streaming turn defers unless stale) warns; dismissing that
 * warning acknowledges the unknown and arms the resend guard. Early admission dismiss
 * makes no claim. Stop reflects session activity, not tracking retention.
 */

const FILE = '/tmp/tui-notice.jsonl'
const WARN_TEXT = /No related reply seen/
const CLAIMY_TEXT = /delivered|confirmed|executed/i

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

const optUser = (id: string, text: string, timestamp: number): TimelineItem => ({
  id, type: 'user-message', text, timestamp,
})
const optAssistant = (id: string, timestamp: number): TimelineItem => ({
  id, type: 'assistant-message', text: '', thinkingText: '', timestamp,
})

describe('ComposerTuiNotice balanced notice lifecycle', () => {
  beforeEach(resetStores)
  afterEach(() => {
    vi.useRealTimers()
  })

  it('fast response: row + completion retire quietly — no warning, no guard, no proof copy', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-fast', kind: 'scheduled', sentAt: now - 5_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 4_000)],
    })
    const { container } = render(<ComposerTuiNotice />)
    // Row claimed but turn not complete yet: still tracked (Stop), admission copy only.
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-fast'])
    expect(trackingsFor(FILE)[0].warned).toBe(false)
    expect(screen.getByText(/admitted/)).toBeTruthy()
    expect(container.textContent).not.toMatch(CLAIMY_TEXT)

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
    // Retired on heuristic activity: no blanket warning at/after 60s, no guard armed,
    // row retained for timeline accounting, and nothing ever claimed delivery.
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
    expect(claimedPersistedUsersFor(FILE)).toContain('entry:e1')
    expect(screen.queryByText(WARN_TEXT)).toBeNull()
  })

  it('foreign identical row + reply: retires heuristically with no warning and no claim wording (ambiguous by design)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-local', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        // Identical text persisted AFTER our send — indistinguishable from ours; it may
        // be another client's row+reply. Without a correlation id the notice retires on
        // the activity heuristic, but must never claim THIS send was delivered/executed.
        userRow('u-foreign', 'e1', now - 60_000),
        assistantRow('a1', 'e2', now - 59_000, 'foreign/unrelated answer'),
      ],
      streamingAssistantId: null,
    })
    const { container } = render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
    expect(screen.queryByText(WARN_TEXT)).toBeNull()
    expect(container.textContent).not.toMatch(CLAIMY_TEXT)
  })

  it('missing response (row, no reply) after idle window warns honestly; dismissing it arms the guard', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-zombie', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({
      timelineItems: [prevAssistant, userRow('u1', 'e1', now - 60_000)],
      streamingAssistantId: null,
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(true)
    expect(screen.getByText(WARN_TEXT)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Dismiss notice/ }))

    expect(trackingsFor(FILE)).toEqual([])
    // Acknowledging the unknown (not delivered, not not-delivered): same-text resend is
    // behind the explicit duplicate-risk confirm; attributed row retained for rendering.
    expect(unknownResendFor(FILE)?.requestId).toBe('req-zombie')
    expect(claimedPersistedUsersFor(FILE)).toContain('entry:e1')
  })

  it('missing response (no row at all) after idle window warns', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-lost', kind: 'scheduled', sentAt: now - 61_000,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant], streamingAssistantId: null })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(true)
    expect(screen.getByText(WARN_TEXT)).toBeTruthy()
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

    // Streaming keeps progressing well past the warn window: still no warning.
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
    expect(screen.queryByText(WARN_TEXT)).toBeNull()

    act(() => {
      useUIStore.setState({ streamingAssistantId: null })
    })
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)).toBeNull()
    expect(screen.queryByText(WARN_TEXT)).toBeNull()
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
    expect(screen.getByText(WARN_TEXT)).toBeTruthy()
  })

  it('ack-warning dismiss removes the orphan optimistic turn and restores the draft without overwriting a newer draft (#1)', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-orphan', kind: 'scheduled', sentAt: now - 61_000,
    }))
    bindOptimisticSendToTui(FILE, 'req-orphan', 'opt-asst-1', {
      payloadText: 'ok', optUserId: 'opt-user-1', lastEntryIdAtSend: 'e0', userPayloadCountAtSend: 0,
    })
    useUIStore.setState({
      timelineItems: [prevAssistant, optUser('opt-user-1', 'ok', now - 60_000), optAssistant('opt-asst-1', now - 59_999)],
      streamingAssistantId: 'opt-asst-1',
      optimisticPendingUserText: 'ok',
      agentTurnBootstrapping: true,
      pendingTurnStage: 'sending',
      sessionRuntimeRunning: { [FILE]: true },
      runState: { status: 'running', toolCount: 0, errorCount: 0 },
    })
    const draftKey = composerDraftContextKey(useUIStore.getState())
    rememberTransientComposerDraft(draftKey, [{ type: 'text', text: 'new draft' }])
    const editor = document.createElement('div')
    renderRichFromSegments(editor, [{ type: 'text', text: 'new draft' }])
    const editorRef = { current: editor }
    render(<ComposerTuiNotice editorRef={editorRef} />)
    // The placeholder's own streaming status defers the warning until it goes stale.
    expect(trackingsFor(FILE)[0].warned).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000 + 5_000) })
    expect(trackingsFor(FILE)[0].warned).toBe(true)
    expect(screen.getByText(WARN_TEXT)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Dismiss notice/ }))

    // Orphan placeholder + markers + runtime flag are gone — reload is no longer suppressed.
    expect(useUIStore.getState().timelineItems.map((item) => item.id)).toEqual(['a0'])
    expect(useUIStore.getState().streamingAssistantId).toBeNull()
    expect(useUIStore.getState().optimisticPendingUserText).toBeNull()
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(false)
    expect(Object.values(useUIStore.getState().sessionRuntimeRunning).some(Boolean)).toBe(false)
    expect(liveTuiOptimisticSendFor(FILE, 'opt-asst-1', 'ok')).toBeNull()
    // Tracking settled, duplicate-risk guard armed (manual resend only — never auto-retry).
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)?.requestId).toBe('req-orphan')
    // Draft restored scoped to this session: snapshot first, newer typing preserved after it.
    expect(readTransientComposerDraft(draftKey)).toEqual([
      { type: 'text', text: 'ok' },
      { type: 'text', text: '\n' },
      { type: 'text', text: 'new draft' },
    ])
    expect(serializeRichInput(editor).displayText).toContain('ok')
    expect(serializeRichInput(editor).displayText).toContain('new draft')
  })

  it('ack-warning dismiss leaves a newer optimistic turn untouched (#1 protection)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-old', kind: 'scheduled', sentAt: now - 61_000, warned: true,
    }))
    bindOptimisticSendToTui(FILE, 'req-old', 'opt-asst-1', {
      payloadText: 'ok', optUserId: 'opt-user-1', lastEntryIdAtSend: 'e0', userPayloadCountAtSend: 0,
    })
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        optUser('opt-user-1', 'ok', now - 60_000), optAssistant('opt-asst-1', now - 59_999),
        optUser('opt-user-2', 'second', now - 30_000), optAssistant('opt-asst-2', now - 29_999),
      ],
      streamingAssistantId: 'opt-asst-2',
      optimisticPendingUserText: 'second',
      agentTurnBootstrapping: true,
      sessionRuntimeRunning: { [FILE]: true },
      runState: { status: 'running', toolCount: 0, errorCount: 0 },
    })
    render(<ComposerTuiNotice />)
    fireEvent.click(screen.getByRole('button', { name: /Dismiss notice/ }))

    const ids = useUIStore.getState().timelineItems.map((item) => item.id)
    expect(ids).not.toContain('opt-asst-1')
    expect(ids).not.toContain('opt-user-1')
    expect(ids).toContain('opt-asst-2')
    expect(ids).toContain('opt-user-2')
    expect(useUIStore.getState().streamingAssistantId).toBe('opt-asst-2')
    expect(useUIStore.getState().optimisticPendingUserText).toBe('second')
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(true)
    expect(Object.values(useUIStore.getState().sessionRuntimeRunning).some(Boolean)).toBe(true)
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)?.requestId).toBe('req-old')
  })

  it('ack-warning dismiss does not idle a session owned by a local worker turn (#1 worker protection)', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-worker-owned', kind: 'scheduled', sentAt: now - 61_000, warned: true,
    }))
    bindOptimisticSendToTui(FILE, 'req-worker-owned', 'opt-asst-1', {
      payloadText: 'ok', optUserId: 'opt-user-1', lastEntryIdAtSend: 'e0', userPayloadCountAtSend: 0,
    })
    useUIStore.setState({
      timelineItems: [
        prevAssistant,
        optUser('opt-user-1', 'ok', now - 60_000), optAssistant('opt-asst-1', now - 59_999),
        assistantRow('a-worker', 'e9', now - 5_000, 'worker answer streaming'),
      ],
      streamingAssistantId: 'a-worker',
      optimisticPendingUserText: 'ok',
      agentTurnBootstrapping: false,
      sessionRuntimeRunning: { [FILE]: true },
      runState: { status: 'running', toolCount: 0, errorCount: 0 },
      workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'running' },
    })
    render(<ComposerTuiNotice />)
    fireEvent.click(screen.getByRole('button', { name: /Dismiss notice/ }))

    const state = useUIStore.getState()
    expect(state.timelineItems.map((item) => item.id)).not.toContain('opt-asst-1')
    expect(state.timelineItems.map((item) => item.id)).not.toContain('opt-user-1')
    expect(state.streamingAssistantId).toBe('a-worker')
    expect(state.runState.status).toBe('running')
    expect(Object.values(state.sessionRuntimeRunning).some(Boolean)).toBe(true)
    expect(trackingsFor(FILE)).toEqual([])
    expect(unknownResendFor(FILE)?.requestId).toBe('req-worker-owned')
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
    // 18 min in with text still empty, but thinking never stopped progressing: no false stale.
    expect(trackingsFor(FILE)[0].warned).toBe(false)
    expect(screen.queryByText(WARN_TEXT)).toBeNull()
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
    expect(screen.queryByText(WARN_TEXT)).toBeNull()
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
    // Tool row still in flight and silent: absence of signature change is NOT proof it stopped.
    expect(trackingsFor(FILE)[0].warned).toBe(false)
    expect(screen.queryByText(WARN_TEXT)).toBeNull()

    // Tool finishes and the reply completes: retire quietly, no guard.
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

  it('early dismiss hides the admission notice with no claim and no guard; later activity still retires it', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-early', kind: 'scheduled', sentAt: now - 5_000,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant] })
    render(<ComposerTuiNotice />)
    fireEvent.click(screen.getByRole('button', { name: /Dismiss notice/ }))
    expect(screen.queryByText(/admitted/)).toBeNull()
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

  it('warning resurfaces a hidden notice at the bounded window instead of stranding it as a zombie', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-hidden', kind: 'scheduled', sentAt: now - 61_000, noticeVisible: false,
    }))
    useUIStore.setState({ timelineItems: [prevAssistant] })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(true)
    expect(screen.getByText(WARN_TEXT)).toBeTruthy()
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
    expect(screen.queryByText(WARN_TEXT)).toBeNull()
  })

  it('followUp: defers during current turn, may warn when idle unseen, still retires quietly when its row+reply land', () => {
    const now = Date.now()
    useTuiSendNoticeStore.getState().addTracking(FILE, tracking({
      requestId: 'req-follow', kind: 'followUp-queued', sentAt: now - 61_000,
    }))
    // Current turn still streaming: no warning yet.
    useUIStore.setState({
      timelineItems: [prevAssistant, assistantRow('a-run', 'e9', now - 59_000, 'running')],
      streamingAssistantId: 'a-run',
    })
    render(<ComposerTuiNotice />)
    expect(trackingsFor(FILE)[0].warned).toBe(false)

    // Current turn ends; followUp row still unseen and window elapsed: honest warning.
    act(() => {
      useUIStore.setState({
        timelineItems: [prevAssistant, assistantRow('a-run', 'e9', now - 59_000, 'running done')],
        streamingAssistantId: null,
      })
    })
    expect(trackingsFor(FILE)[0].warned).toBe(true)
    expect(screen.getByText(WARN_TEXT)).toBeTruthy()

    // Its row + completion finally appear: retire without arming the guard (dismissing
    // was never needed; activity supersedes the warning).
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
    expect(screen.queryByText(WARN_TEXT)).toBeNull()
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
    // A retires on its attributed row+reply; B (inside its window, no second row yet)
    // stays tracked and unwarned. A's row is retained so B cannot re-claim it.
    expect(trackingsFor(FILE).map((t) => t.requestId)).toEqual(['req-b'])
    expect(trackingsFor(FILE)[0].warned).toBe(false)
    expect(claimedPersistedUsersFor(FILE)).toContain('entry:e1')
    expect(unknownResendFor(FILE)).toBeNull()

    // B's own row persists and streams: still tracked, still unwarned.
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
    // No attributed row for either: both warn honestly (bare completion proves nothing).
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
    // FIFO attributes the delayed row to A, completion follows it: A retires quietly
    // (guard NOT armed despite the earlier warning); B stays warned/tracked.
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
    expect(screen.getByText(WARN_TEXT)).toBeTruthy()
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
