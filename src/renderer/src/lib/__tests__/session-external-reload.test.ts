import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerTimelineScrollEl } from '@renderer/features/timeline/timeline-scroll-bridge'
import { TIMELINE_NEAR_BOTTOM_PX } from '@renderer/features/timeline/timeline-follow-scroll'
import { beginSessionNavigation } from '@renderer/lib/session-navigation'
import { useUIStore } from '@renderer/stores/ui-store'
import { useTuiSendNoticeStore } from '@renderer/stores/tui-send-notice-store'
import type { TimelineItem } from '@renderer/stores/ui-store-types'
import { bindOptimisticSendToTui, clearOptimisticTuiSend } from '../tui-optimistic-send'
import { lastAssistantId, type TuiDisposition } from '../tui-send-notice'
import { scheduleExternalSlimReload, slimReloadExternalUpdate } from '../session-timeline-sync'
import { focusSessionSync } from '../session-shell'
import { applyLiveSnapshotToView, applyWorkerPollIfCurrent, type WorkerLiveSnapshot } from '../session-worker-sync'

/**
 * Slim reload of an externally updated session: merge by entry anchor, keep loaded pages,
 * keep the scroll anchor (real scroll-bridge element), never reload during a slot stream.
 */

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock('@renderer/lib/ipc-client', () => ({
  ipcClient: { invoke: invokeMock },
}))

function row(id: string, type: TimelineItem['type'], entry?: string, text = id): TimelineItem {
  return { id, type, text, timestamp: 0, ...(entry ? { sessionEntryId: entry } : {}) }
}

const FILE = 'C:/work/proj/.pi/sessions/ext.jsonl'

/** Loaded pages: e1..e40 (two pages of 20). */
const loadedPages = (): TimelineItem[] => Array.from({ length: 40 }, (_, i) => row(`l${i + 1}`, i % 2 === 0 ? 'user-message' : 'assistant-message', `e${i + 1}`))

/** Disk tail: last 20 rows, 5 newer entries appended (e41..e45). */
const diskTail = (): TimelineItem[] => [
  ...Array.from({ length: 15 }, (_, i) => row(`d${i + 26}`, i % 2 === 0 ? 'user-message' : 'assistant-message', `e${i + 26}`)),
  ...Array.from({ length: 5 }, (_, i) => row(`d${i + 41}`, i % 2 === 0 ? 'user-message' : 'assistant-message', `e${i + 41}`)),
]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function scrollEl(distanceFromBottom: number): HTMLDivElement {
  const el = document.createElement('div')
  Object.defineProperty(el, 'scrollHeight', { value: 2000, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: 400, configurable: true })
  Object.defineProperty(el, 'scrollTop', { value: 2000 - 400 - distanceFromBottom, configurable: true, writable: true })
  return el
}

type BindLiveOpts = {
  kind?: TuiDisposition
  payloadText?: string
  sentAt?: number
  userTextCountAtSend?: number
}

function bindLiveTuiOptimisticSend(text = 'prompt sent to TUI', opts: BindLiveOpts = {}): void {
  const itemsAtSend = useUIStore.getState().timelineItems
  const lastAssistantIdAtSend = lastAssistantId(itemsAtSend)
  const lastAssistantEntryIdAtSend =
    [...itemsAtSend].reverse().find((item) => item.type === 'assistant-message')?.sessionEntryId ?? null
  const lastEntryIdAtSend = [...itemsAtSend].reverse().find((item) => item.sessionEntryId)?.sessionEntryId ?? null
  const payloadText = opts.payloadText ?? text
  const userPayloadCountAtSend =
    opts.userTextCountAtSend ??
    itemsAtSend.filter(
      (item) =>
        item.type === 'user-message' && !item.id.startsWith('opt-user-') && item.text?.trim() === payloadText.trim(),
    ).length
  const kind = opts.kind ?? 'scheduled'
  useTuiSendNoticeStore.getState().addTracking(FILE, {
    requestId: 'tui-request-1',
    kind,
    snapshot: { text, payloadText, segments: [], stagedImages: [] },
    sentAt: opts.sentAt ?? 1,
    lastAssistantIdAtSend,
    userTextCountAtSend: userPayloadCountAtSend,
    warned: false,
    noticeVisible: true,
    live: kind === 'scheduled' || kind === 'steered' || kind === 'followUp-queued',
  })
  bindOptimisticSendToTui(FILE, 'tui-request-1', 'opt-asst-tui', {
    payloadText,
    lastAssistantEntryIdAtSend,
    lastEntryIdAtSend,
    userPayloadCountAtSend,
    optUserId: 'opt-user-tui',
  })
  useUIStore.setState({
    timelineItems: [
      ...useUIStore.getState().timelineItems,
      { id: 'opt-user-tui', type: 'user-message', text, timestamp: 100 },
      { id: 'opt-asst-tui', type: 'assistant-message', text: '', thinkingText: '', timestamp: 101 },
    ],
    streamingAssistantId: 'opt-asst-tui',
    optimisticPendingUserText: text,
    agentTurnBootstrapping: true,
  })
}

/** Old live TUI tracking with NO optimistic binding (the breaker scenario). */
function addOldLiveTuiTracking(prompt: string): void {
  useTuiSendNoticeStore.getState().addTracking(FILE, {
    requestId: 'tui-request-1',
    kind: 'scheduled',
    snapshot: { text: prompt, payloadText: prompt, segments: [], stagedImages: [] },
    sentAt: 1,
    lastAssistantIdAtSend: 'l40',
    lastEntryIdAtSend: 'e40',
    userTextCountAtSend: 0,
    warned: false,
    noticeVisible: true,
    live: true,
  })
}

/** New LOCAL optimistic turn (desktop send, no TUI binding) appended after the old tracking. */
function addLocalOptimisticTurn(text: string): void {
  useUIStore.setState({
    timelineItems: [
      ...useUIStore.getState().timelineItems,
      { id: 'opt-user-local', type: 'user-message', text, timestamp: 100 },
      { id: 'opt-asst-local', type: 'assistant-message', text: '', thinkingText: '', timestamp: 101 },
    ],
    streamingAssistantId: 'opt-asst-local',
    optimisticPendingUserText: text,
    agentTurnBootstrapping: true,
  })
}

function visibleSession(): void {
  useUIStore.setState({
    historySessionFile: FILE,
    currentSessionId: 's1',
    timelineItems: loadedPages(),
    historyTotalCount: 40,
    historyLoadedCount: 40,
    historyLoading: false,
    streamingAssistantId: null,
    optimisticPendingUserText: null,
    agentTurnBootstrapping: false,
    sessionRuntimeRunning: {},
    workerLiveSnapshot: { sessionId: null, sessionFile: null, status: 'idle' },
  })
}

let anchorEvents: Array<{ reason: string } | undefined> = []
const onAnchor = (e: Event): void => {
  anchorEvents.push((e as CustomEvent<{ reason: string }>).detail)
}

beforeEach(() => {
  invokeMock.mockReset().mockImplementation(async (_method: string) => ({
    items: diskTail(),
    sourceCount: 20,
    totalCount: 45,
  }))
  anchorEvents = []
  window.addEventListener('pi-desktop:timeline-anchor', onAnchor)
  useTuiSendNoticeStore.setState({ trackings: {}, unknownResends: {} })
  visibleSession()
})

afterEach(() => {
  window.removeEventListener('pi-desktop:timeline-anchor', onAnchor)
  registerTimelineScrollEl(null)
  clearOptimisticTuiSend({ requestId: 'tui-request-1', assistantId: 'opt-asst-tui' }, FILE)
  useTuiSendNoticeStore.setState({ trackings: {}, unknownResends: {} })
  useUIStore.setState({
    historySessionFile: null,
    timelineItems: [],
    sessionRuntimeRunning: {},
    sessionAttention: {},
    workerLiveSnapshot: { sessionId: null, sessionFile: null, status: 'idle' },
  })
})

describe('slimReloadExternalUpdate', () => {
  it('ignores a session that is not visible', async () => {
    const res = await slimReloadExternalUpdate('C:/work/other/.pi/sessions/x.jsonl')
    expect(res).toEqual({ applied: false, followed: false, reason: 'not-visible' })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('fetches for observation but does not apply while the slot worker snapshot says this session is streaming', async () => {
    // UAT2 contract: suppression gates APPLY, not the fetch — the disk read is
    // observation only and must never be deadlocked; local-worker precedence
    // means the fetched snapshot is discarded, timeline untouched.
    const before = useUIStore.getState().timelineItems
    useUIStore.setState({ workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'running' } })
    const res = await slimReloadExternalUpdate(FILE)
    expect(res).toEqual({ applied: false, followed: false, reason: 'local-turn-active' })
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().timelineItems).toBe(before)
  })

  it('does reload while the external-running label is set (do not suppress the watcher that set it)', async () => {
    useUIStore.getState().setSessionRuntimeRunning(FILE, true)
    const res = await slimReloadExternalUpdate(FILE)
    expect(res.applied).toBe(true)
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it('does not treat an explicitly unbound running snapshot as a local worker', async () => {
    useUIStore.setState({ workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'running', bound: false } })
    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
  })

  it('keeps following disk updates after focusing an externally running TUI without a desktop worker', async () => {
    useUIStore.setState({ workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'idle', bound: false } })
    useUIStore.getState().setSessionRuntimeRunning(FILE, true)
    focusSessionSync('s1', FILE)
    const result = await slimReloadExternalUpdate(FILE)
    expect(result).toEqual({ applied: true, followed: true })
    expect(useUIStore.getState().timelineItems.some((item) => item.sessionEntryId === 'e45')).toBe(true)
  })

  it('clears a stale local-worker guard when an authoritative unbound poll precedes focus', async () => {
    useUIStore.setState({ workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'running' } })
    useUIStore.getState().setSessionRuntimeRunning(FILE, true)
    applyLiveSnapshotToView(FILE, { sessionId: null, sessionFile: FILE, status: 'idle', bound: false }, useUIStore.getState())
    expect(useUIStore.getState().workerLiveSnapshot.bound).toBe(false)
    expect(useUIStore.getState().sessionRuntimeRunning[FILE]).toBe(true)
    focusSessionSync('s1', FILE)
    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    expect(useUIStore.getState().timelineItems.some((item) => item.sessionEntryId === 'e45')).toBe(true)
  })

  it('discards an old unbound poll that resolves after a local worker starts', async () => {
    const poll = deferred<WorkerLiveSnapshot>()
    const baseline = useUIStore.getState().workerLiveSnapshot
    const pending = applyWorkerPollIfCurrent(FILE, baseline, poll.promise, useUIStore.getState)
    useUIStore.getState().setWorkerLiveSnapshot({ sessionId: 's1', sessionFile: FILE, status: 'running', bound: true })
    poll.resolve({ sessionId: null, sessionFile: FILE, status: 'idle', bound: false })
    expect(await pending).toBe(false)
    expect(useUIStore.getState().workerLiveSnapshot).toMatchObject({ status: 'running', bound: true })
    expect(await slimReloadExternalUpdate(FILE)).toMatchObject({ applied: false, reason: 'local-turn-active' })
  })

  it('discards a startup poll when focus changes to a different running session', async () => {
    const poll = deferred<WorkerLiveSnapshot>()
    const baseline = useUIStore.getState().workerLiveSnapshot
    const pending = applyWorkerPollIfCurrent(FILE, baseline, poll.promise, useUIStore.getState)
    const other = 'C:/work/proj/.pi/sessions/other.jsonl'
    focusSessionSync('s2', other)
    useUIStore.getState().setWorkerLiveSnapshot({ sessionId: 's2', sessionFile: other, status: 'running', bound: true })
    poll.resolve({ sessionId: 's1', sessionFile: FILE, status: 'idle', bound: false })
    expect(await pending).toBe(false)
    expect(useUIStore.getState().workerLiveSnapshot).toMatchObject({ sessionFile: other, status: 'running', bound: true })
  })

  it('discards a poll if watcher runtime changes before it resolves', async () => {
    const poll = deferred<WorkerLiveSnapshot>()
    const baseline = useUIStore.getState().workerLiveSnapshot
    const pending = applyWorkerPollIfCurrent(FILE, baseline, poll.promise, useUIStore.getState)
    useUIStore.getState().setSessionRuntimeRunning(FILE, true)
    poll.resolve({ sessionId: 's1', sessionFile: FILE, status: 'idle', bound: true })
    expect(await pending).toBe(false)
    expect(useUIStore.getState().sessionRuntimeRunning[FILE]).toBe(true)
  })

  it('discards a cancelled poll and permits retry after a rejected poll', async () => {
    const baseline = useUIStore.getState().workerLiveSnapshot
    const idle: WorkerLiveSnapshot = { sessionId: null, sessionFile: FILE, status: 'idle', bound: false }
    expect(await applyWorkerPollIfCurrent(FILE, baseline, Promise.resolve(idle), useUIStore.getState, () => true)).toBe(false)
    await expect(applyWorkerPollIfCurrent(FILE, baseline, Promise.reject(new Error('offline')), useUIStore.getState)).rejects.toThrow('offline')
    expect(await applyWorkerPollIfCurrent(FILE, baseline, Promise.resolve(idle), useUIStore.getState)).toBe(true)
  })

  it('discards an unbound poll started before local bootstrap', async () => {
    const poll = deferred<WorkerLiveSnapshot>()
    const baseline = useUIStore.getState().workerLiveSnapshot
    const pending = applyWorkerPollIfCurrent(FILE, baseline, poll.promise, useUIStore.getState)
    useUIStore.setState({ agentTurnBootstrapping: true, optimisticPendingUserText: 'new local send' })
    poll.resolve({ sessionId: null, sessionFile: FILE, status: 'idle', bound: false })
    expect(await pending).toBe(false)
    expect(useUIStore.getState().workerLiveSnapshot).toBe(baseline)
  })

  it.each(['old-first', 'new-first'])('applies only the newest overlapping poll (%s)', async (order) => {
    const oldPoll = deferred<WorkerLiveSnapshot>()
    const newPoll = deferred<WorkerLiveSnapshot>()
    const baseline = useUIStore.getState().workerLiveSnapshot
    const oldResult = applyWorkerPollIfCurrent(FILE, baseline, oldPoll.promise, useUIStore.getState)
    const newResult = applyWorkerPollIfCurrent(FILE, baseline, newPoll.promise, useUIStore.getState)
    const idle: WorkerLiveSnapshot = { sessionId: null, sessionFile: FILE, status: 'idle', bound: false }
    const running: WorkerLiveSnapshot = { sessionId: 's1', sessionFile: FILE, status: 'running', bound: true }
    if (order === 'old-first') {
      oldPoll.resolve(idle)
      expect(await oldResult).toBe(false)
      newPoll.resolve(running)
      expect(await newResult).toBe(true)
    } else {
      newPoll.resolve(running)
      expect(await newResult).toBe(true)
      oldPoll.resolve(idle)
      expect(await oldResult).toBe(false)
    }
    expect(useUIStore.getState().workerLiveSnapshot).toMatchObject({ status: 'running', bound: true })
  })

  it('preserves local worker evidence after switching A → B → A', async () => {
    focusSessionSync('s1', FILE)
    useUIStore.getState().setWorkerLiveSnapshot({ sessionId: 's1', sessionFile: FILE, status: 'running', bound: true })
    focusSessionSync('s2', 'C:/work/proj/.pi/sessions/other.jsonl')
    focusSessionSync('s1', FILE)
    expect(useUIStore.getState().workerLiveSnapshot).toMatchObject({ sessionFile: FILE, status: 'running', bound: true })
    expect(await slimReloadExternalUpdate(FILE)).toMatchObject({ applied: false, reason: 'local-turn-active' })
  })

  it('does not apply during a genuine local turn (optimistic send with no live TUI tracking)', async () => {
    const before = useUIStore.getState().timelineItems
    useUIStore.setState({ optimisticPendingUserText: 'typing…' })
    const res = await slimReloadExternalUpdate(FILE)
    expect(res).toEqual({ applied: false, followed: false, reason: 'local-turn-active' })
    // Observation fetch still ran (UAT2); apply stayed gated for the local turn.
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().timelineItems).toBe(before)
  })

  it('preserves the optimistic TUI turn while disk is stale, then replaces it once persisted', async () => {
    const prompt = 'prompt sent to TUI'
    bindLiveTuiOptimisticSend(prompt)
    const stale = await slimReloadExternalUpdate(FILE)
    expect(stale.applied).toBe(true)
    expect(useUIStore.getState().timelineItems.slice(-2).map((item) => item.id)).toEqual([
      'opt-user-tui',
      'opt-asst-tui',
    ])
    expect(useUIStore.getState().optimisticPendingUserText).toBe(prompt)

    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', prompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer from TUI'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })
    const persisted = await slimReloadExternalUpdate(FILE)
    expect(persisted.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.filter((item) => item.type === 'user-message' && item.text === prompt)).toHaveLength(1)
    expect(items.some((item) => item.text === 'answer from TUI')).toBe(true)
    expect(items.some((item) => item.id === 'opt-user-tui' || item.id === 'opt-asst-tui')).toBe(false)
    expect(useUIStore.getState().optimisticPendingUserText).toBeNull()
    expect(useUIStore.getState().streamingAssistantId).toBeNull()
  })

  it('UAT2 deadlock: live tracking without a resolvable binding still fetches and merges persisted rows; unproven echo preserved', async () => {
    // Owner UAT (2026-12-14): desktop sent to a TUI-owned session, the TUI persisted
    // user+assistant rows, but the desktop timeline never showed either and the
    // tracking escalated to the unverified warning. Real sequence: send acked
    // `scheduled` (live tracking + optimistic echo), disk appends user+assistant,
    // watcher slim-reload tick must fetch (observation not deadlocked by the
    // optimistic markers), merge the persisted rows, drop the optimistic echo
    // and clear its markers. This variant has NO optimistic binding for the
    // tracking (e.g. steer-branch sends append no optimistic token, and any
    // binding id/text lookup can miss after remaps), so the pre-fix
    // suppression gate returned local-turn-active BEFORE fetching and the
    // rows could never be observed.
    // Contract update (HIGH fix): this echo carries NO binding identity, so it
    // cannot be proven to belong to the tracking — the breaker merges the disk
    // rows (the deadlock fix) but preserves the unproven echo and its markers
    // instead of deleting by text/prefix. Echo removal requires an exact
    // binding id match (see the proven-id test below / binding-present tests).
    const prompt = 'ổn'
    useTuiSendNoticeStore.getState().addTracking(FILE, {
      requestId: 'tui-request-1',
      kind: 'scheduled',
      snapshot: { text: prompt, payloadText: prompt, segments: [], stagedImages: [] },
      sentAt: 1,
      lastAssistantIdAtSend: 'l40',
      lastEntryIdAtSend: 'e40',
      userTextCountAtSend: 0,
      warned: false,
      noticeVisible: true,
      live: true,
    })
    useUIStore.setState({
      timelineItems: [
        ...useUIStore.getState().timelineItems,
        { id: 'opt-user-tui', type: 'user-message', text: prompt, timestamp: 100 },
        { id: 'opt-asst-tui', type: 'assistant-message', text: '', thinkingText: '', timestamp: 101 },
      ],
      streamingAssistantId: 'opt-asst-tui',
      optimisticPendingUserText: prompt,
      agentTurnBootstrapping: true,
    })
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', prompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer from TUI'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    // Disk rows merged exactly once (deadlock fixed: rows are visible again).
    expect(items.filter((item) => item.id === 'disk-user')).toHaveLength(1)
    expect(items.filter((item) => item.text === 'answer from TUI')).toHaveLength(1)
    // No binding identity for the echo: preserved at the tail with its markers,
    // never deleted by text/prefix matching or splice.
    expect(items.slice(-2).map((item) => item.id)).toEqual(['opt-user-tui', 'opt-asst-tui'])
    expect(items.filter((item) => item.type === 'user-message' && item.text === prompt)).toHaveLength(2)
    expect(useUIStore.getState().optimisticPendingUserText).toBe(prompt)
    expect(useUIStore.getState().streamingAssistantId).toBe('opt-asst-tui')
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(true)
  })

  it('UAT2 HIGH: proven attributed echo rows (exact binding ids) removed while foreign local turn preserved', async () => {
    // Both turns coexist: the old TUI echo pair (with an exact binding) and a
    // newer local pair owning the streaming/pending markers. The breaker may
    // remove ONLY the proven exact-id TUI rows; the local pair and markers
    // survive, and the persisted TUI rows merge exactly once.
    const tuiPrompt = 'prompt sent from TUI'
    const localPrompt = 'local prompt typed in desktop'
    addOldLiveTuiTracking(tuiPrompt)
    bindOptimisticSendToTui(FILE, 'tui-request-1', 'opt-asst-tui', {
      payloadText: tuiPrompt,
      lastAssistantEntryIdAtSend: null,
      lastEntryIdAtSend: 'e40',
      userPayloadCountAtSend: 0,
      optUserId: 'opt-user-tui',
    })
    useUIStore.setState({
      timelineItems: [
        ...useUIStore.getState().timelineItems,
        { id: 'opt-user-tui', type: 'user-message', text: tuiPrompt, timestamp: 90 },
        { id: 'opt-asst-tui', type: 'assistant-message', text: '', thinkingText: '', timestamp: 91 },
      ],
    })
    addLocalOptimisticTurn(localPrompt)
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', tuiPrompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer from TUI'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.some((item) => item.id === 'opt-user-tui' || item.id === 'opt-asst-tui')).toBe(false)
    expect(items.slice(-2).map((item) => item.id)).toEqual(['opt-user-local', 'opt-asst-local'])
    expect(items.filter((item) => item.id === 'disk-user')).toHaveLength(1)
    expect(items.filter((item) => item.type === 'user-message' && item.text === tuiPrompt)).toHaveLength(1)
    expect(items.filter((item) => item.text === 'answer from TUI')).toHaveLength(1)
    expect(useUIStore.getState().streamingAssistantId).toBe('opt-asst-local')
    expect(useUIStore.getState().optimisticPendingUserText).toBe(localPrompt)
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(true)
  })

  it('UAT2 HIGH: old live TUI tracking + new local turn (different text) — local echo survives, TUI rows merge once', async () => {
    // Race window: the desktop worker snapshot is still idle (has not flipped to
    // `running` yet), so local-worker precedence cannot protect the local turn.
    // The old TUI tracking attributes its persisted prompt in the fetched tail,
    // but the CURRENT optimistic echo is a different (local) turn: the breaker
    // must not splice it away, delete it, or clear its markers, while still
    // merging the TUI persisted rows exactly once.
    const tuiPrompt = 'prompt sent from TUI'
    const localPrompt = 'local prompt typed in desktop'
    addOldLiveTuiTracking(tuiPrompt)
    addLocalOptimisticTurn(localPrompt)
    expect(useUIStore.getState().workerLiveSnapshot.status).toBe('idle')
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', tuiPrompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer from TUI'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    // Local optimistic tail survives intact at the end.
    expect(items.slice(-2).map((item) => item.id)).toEqual(['opt-user-local', 'opt-asst-local'])
    expect(items.filter((item) => item.type === 'user-message' && item.text === localPrompt)).toHaveLength(1)
    // TUI persisted rows merged exactly once.
    expect(items.filter((item) => item.id === 'disk-user')).toHaveLength(1)
    expect(items.filter((item) => item.type === 'user-message' && item.text === tuiPrompt)).toHaveLength(1)
    expect(items.filter((item) => item.text === 'answer from TUI')).toHaveLength(1)
    // Local markers untouched.
    expect(useUIStore.getState().streamingAssistantId).toBe('opt-asst-local')
    expect(useUIStore.getState().optimisticPendingUserText).toBe(localPrompt)
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(true)
  })

  it('UAT2 HIGH: old live TUI tracking + new local turn (identical text) — local echo survives, TUI rows merge once', async () => {
    // Same race, but the local prompt text is IDENTICAL to the TUI prompt. Text
    // equality alone must never identify (or delete) the local opt-user: only an
    // exact binding id match to the attributed request proves ownership, and a
    // local turn has no such binding.
    const prompt = 'same text both sides'
    addOldLiveTuiTracking(prompt)
    addLocalOptimisticTurn(prompt)
    expect(useUIStore.getState().workerLiveSnapshot.status).toBe('idle')
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', prompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer from TUI'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.slice(-2).map((item) => item.id)).toEqual(['opt-user-local', 'opt-asst-local'])
    // Persisted TUI row exactly once, local echo still present (same text).
    expect(items.filter((item) => item.id === 'disk-user')).toHaveLength(1)
    expect(items.filter((item) => item.type === 'user-message' && item.text === prompt)).toHaveLength(2)
    expect(items.filter((item) => item.text === 'answer from TUI')).toHaveLength(1)
    expect(useUIStore.getState().streamingAssistantId).toBe('opt-asst-local')
    expect(useUIStore.getState().optimisticPendingUserText).toBe(prompt)
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(true)
  })

  it('UAT2 MEDIUM: agentTurnBootstrapping-only marker clears on attributed merge so later reloads are not re-blocked', async () => {
    // Bootstrapping is the ONLY optimistic marker (no opt rows, no streaming id,
    // no pending text). The attributed merge applies and the tracking then
    // retires (ComposerTuiNotice settles it once the completion is visible);
    // if bootstrapping stays true, the NEXT reload sees optimistic activity
    // with no attributable tracking and is suppressed forever.
    const prompt = 'prompt sent from TUI'
    addOldLiveTuiTracking(prompt)
    useUIStore.setState({ agentTurnBootstrapping: true })
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', prompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer from TUI'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const first = await slimReloadExternalUpdate(FILE)
    expect(first.applied).toBe(true)
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(false)
    expect(useUIStore.getState().timelineItems.filter((item) => item.id === 'disk-user')).toHaveLength(1)

    // Tracking retires on the now-visible completion (notice-effect settle).
    useTuiSendNoticeStore.getState().settleTracking(FILE, 'tui-request-1')
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', prompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer from TUI'), timestamp: 6 },
        { ...row('disk-next-user', 'user-message', 'e48', 'next prompt'), timestamp: 7 },
        { ...row('disk-next-answer', 'assistant-message', 'e49', 'next answer'), timestamp: 8 },
      ],
      sourceCount: 24,
      totalCount: 49,
    })

    const second = await slimReloadExternalUpdate(FILE)
    expect(second.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.some((item) => item.id === 'disk-next-user')).toBe(true)
    expect(items.filter((item) => item.text === 'next answer')).toHaveLength(1)
    expect(useUIStore.getState().agentTurnBootstrapping).toBe(false)
  })

  it('does not attribute a reply to this request when its prompt row is not in the disk tail', async () => {
    const prompt = 'prompt sent to TUI'
    bindLiveTuiOptimisticSend(prompt, { sentAt: 200 })
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-answer', 'assistant-message', 'e46', 'answer after many tools'), timestamp: 300 },
      ],
      sourceCount: 21,
      totalCount: 46,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    // The reply belongs to the transcript, but without the matched prompt row it must not
    // clear this request's placeholder or be reordered behind our optimistic prompt.
    expect(items.some((item) => item.text === 'answer after many tools')).toBe(true)
    expect(items.some((item) => item.id === 'opt-asst-tui')).toBe(true)
    expect(useUIStore.getState().optimisticPendingUserText).toBe(prompt)
    expect(useUIStore.getState().streamingAssistantId).toBe('opt-asst-tui')
  })

  it('matches the persisted attachment payload instead of the display text (F1)', async () => {
    const display = 'look'
    const payload = 'look @C:/tmp/shot.png'
    bindLiveTuiOptimisticSend(display, { payloadText: payload, sentAt: 1 })
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', payload), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'TUI answer'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.filter((item) => item.type === 'user-message' && item.text === payload)).toHaveLength(1)
    expect(items.some((item) => item.id === 'opt-user-tui' || item.id === 'opt-asst-tui')).toBe(false)
    expect(items.some((item) => item.text === 'TUI answer')).toBe(true)
    expect(useUIStore.getState().optimisticPendingUserText).toBeNull()
  })

  it('still recognizes a repeated prompt when only some matching rows carry timestamps (F3)', async () => {
    useUIStore.setState({
      timelineItems: [
        { ...row('old-user', 'user-message', 'e-old', 'ok'), timestamp: 100 },
        { ...row('old-asst', 'assistant-message', 'e-old-asst', 'prev'), timestamp: 101 },
      ],
      historyTotalCount: 2,
      historyLoadedCount: 2,
    })
    bindLiveTuiOptimisticSend('ok', { sentAt: 200, userTextCountAtSend: 1 })
    invokeMock.mockResolvedValueOnce({
      items: [
        { ...row('old-user', 'user-message', 'e-old', 'ok'), timestamp: 100 },
        { ...row('old-asst', 'assistant-message', 'e-old-asst', 'prev'), timestamp: 101 },
        { ...row('new-user', 'user-message', 'e-new', 'ok'), timestamp: undefined as unknown as number },
        { ...row('new-asst', 'assistant-message', 'e-new-asst', 'answer'), timestamp: 300 },
      ],
      sourceCount: 4,
      totalCount: 4,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.filter((item) => item.type === 'user-message' && item.text === 'ok')).toHaveLength(2)
    expect(items.some((item) => item.id === 'opt-user-tui' || item.id === 'opt-asst-tui')).toBe(false)
    expect(useUIStore.getState().optimisticPendingUserText).toBeNull()
  })

  it('does not clear this placeholder for an unrelated assistant reply before its prompt persists (F4)', async () => {
    const prompt = 'our prompt'
    bindLiveTuiOptimisticSend(prompt, { sentAt: 200 })
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('unrelated', 'assistant-message', 'e46', 'unrelated answer'), timestamp: 300 },
      ],
      sourceCount: 21,
      totalCount: 46,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    const promptIndex = items.findIndex((item) => item.id === 'opt-user-tui')
    const answerIndex = items.findIndex((item) => item.text === 'unrelated answer')
    expect(answerIndex).toBeGreaterThanOrEqual(0)
    expect(promptIndex).toBeGreaterThan(answerIndex)
    expect(useUIStore.getState().optimisticPendingUserText).toBe(prompt)
  })

  it('reconciles the same TUI request after switching away and back to its session', async () => {
    const prompt = 'prompt sent to TUI'
    bindLiveTuiOptimisticSend(prompt)
    const sessionRows = useUIStore.getState().timelineItems
    beginSessionNavigation()
    useUIStore.setState({
      historySessionFile: 'C:/work/proj/.pi/sessions/other.jsonl',
      currentSessionId: 's2',
      timelineItems: [row('other-user', 'user-message')],
      streamingAssistantId: null,
      optimisticPendingUserText: null,
      agentTurnBootstrapping: false,
    })

    const whileAway = await slimReloadExternalUpdate(FILE)
    expect(whileAway.reason).toBe('not-visible')
    expect(invokeMock).not.toHaveBeenCalled()

    beginSessionNavigation()
    useUIStore.setState({
      historySessionFile: FILE,
      currentSessionId: 's1',
      timelineItems: sessionRows,
      historyTotalCount: 40,
      historyLoadedCount: 40,
      streamingAssistantId: null,
      optimisticPendingUserText: prompt,
      agentTurnBootstrapping: true,
    })
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', prompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer after returning'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const afterReturn = await slimReloadExternalUpdate(FILE)
    expect(afterReturn.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.filter((item) => item.type === 'user-message' && item.text === prompt)).toHaveLength(1)
    expect(items.some((item) => item.text === 'answer after returning')).toBe(true)
    expect(useUIStore.getState().optimisticPendingUserText).toBeNull()
  })

  it('reconciles after switch-back even when hydrate remapped the streaming assistant id (F5)', async () => {
    const prompt = 'prompt sent to TUI'
    bindLiveTuiOptimisticSend(prompt)
    const sessionRows = useUIStore.getState().timelineItems
    beginSessionNavigation()
    useUIStore.setState({
      historySessionFile: 'C:/work/proj/.pi/sessions/other.jsonl',
      currentSessionId: 's2',
      timelineItems: [row('other-user', 'user-message')],
      streamingAssistantId: null,
      optimisticPendingUserText: null,
      agentTurnBootstrapping: false,
    })
    expect((await slimReloadExternalUpdate(FILE)).reason).toBe('not-visible')
    expect(invokeMock).not.toHaveBeenCalled()

    beginSessionNavigation()
    useUIStore.setState({
      historySessionFile: FILE,
      currentSessionId: 's1',
      timelineItems: sessionRows,
      historyTotalCount: 40,
      historyLoadedCount: 40,
      streamingAssistantId: 'remapped-asst',
      optimisticPendingUserText: prompt,
      agentTurnBootstrapping: true,
    })
    invokeMock.mockResolvedValueOnce({
      items: [
        ...diskTail(),
        { ...row('disk-user', 'user-message', 'e46', prompt), timestamp: 5 },
        { ...row('disk-answer', 'assistant-message', 'e47', 'answer after returning'), timestamp: 6 },
      ],
      sourceCount: 22,
      totalCount: 47,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    expect(items.filter((item) => item.type === 'user-message' && item.text === prompt)).toHaveLength(1)
    expect(useUIStore.getState().optimisticPendingUserText).toBeNull()
    expect(useUIStore.getState().streamingAssistantId).toBeNull()
  })

  it('removes the exact orphan opt-user when the assistant row was remapped (F5)', async () => {
    const prompt = 'prompt sent to TUI'
    bindLiveTuiOptimisticSend(prompt, { sentAt: 200 })
    // Hydrate remapped the optimistic assistant to its persisted row but kept the
    // optimistic user echo: no row carries the binding's opt-asst id anymore, so
    // adjacency to that id cannot find the orphan. The tail window starts at the
    // remapped entry (e46), making the orphan part of the splice prefix.
    beginSessionNavigation()
    useUIStore.setState({
      timelineItems: [
        ...loadedPages(),
        { id: 'opt-user-tui', type: 'user-message', text: prompt, timestamp: 201 },
        { ...row('remapped-asst', 'assistant-message', 'e46', 'answer after returning'), timestamp: 300 },
      ],
      historyTotalCount: 40,
      historyLoadedCount: 40,
      streamingAssistantId: 'remapped-asst',
      optimisticPendingUserText: prompt,
      agentTurnBootstrapping: true,
    })
    invokeMock.mockResolvedValueOnce({
      items: [
        { ...row('disk-answer', 'assistant-message', 'e46', 'answer after returning'), timestamp: 300 },
        { ...row('disk-user', 'user-message', 'e47', prompt), timestamp: 400 },
        { ...row('disk-next', 'assistant-message', 'e48', 'next answer'), timestamp: 500 },
      ],
      sourceCount: 3,
      totalCount: 43,
    })

    const result = await slimReloadExternalUpdate(FILE)
    expect(result.applied).toBe(true)
    const items = useUIStore.getState().timelineItems
    // No exact duplicate: the persisted prompt row replaces the orphan opt-user echo.
    expect(items.filter((item) => item.type === 'user-message' && item.text === prompt)).toHaveLength(1)
    expect(items.some((item) => item.id === 'opt-user-tui')).toBe(false)
    expect(useUIStore.getState().optimisticPendingUserText).toBeNull()
    expect(useUIStore.getState().streamingAssistantId).toBeNull()
  })

  it('keeps the orphan opt-user and local placeholder when a local worker is running (F5 guard)', async () => {
    const prompt = 'prompt sent to TUI'
    bindLiveTuiOptimisticSend(prompt, { sentAt: 200 })
    useUIStore.setState({
      timelineItems: [
        ...loadedPages(),
        { id: 'opt-user-tui', type: 'user-message', text: prompt, timestamp: 201 },
        { ...row('remapped-asst', 'assistant-message', 'e46', 'answer after returning'), timestamp: 300 },
      ],
      streamingAssistantId: 'remapped-asst',
      optimisticPendingUserText: prompt,
      agentTurnBootstrapping: true,
      workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'running' },
    })
    const before = useUIStore.getState().timelineItems

    const result = await slimReloadExternalUpdate(FILE)
    expect(result).toEqual({ applied: false, followed: false, reason: 'local-turn-active' })
    // UAT2 fetch-first: the read happened, precedence discarded the snapshot.
    expect(invokeMock).toHaveBeenCalledTimes(1)
    // Local worker state is untouched: same timeline reference, placeholder markers kept.
    expect(useUIStore.getState().timelineItems).toBe(before)
    expect(useUIStore.getState().timelineItems.some((item) => item.id === 'opt-user-tui')).toBe(true)
    expect(useUIStore.getState().optimisticPendingUserText).toBe(prompt)
  })

  it('does not apply an external snapshot if a local worker starts while its read is in flight', async () => {
    bindLiveTuiOptimisticSend()
    const originalTimeline = useUIStore.getState().timelineItems
    const read = deferred<{ items: TimelineItem[]; sourceCount: number; totalCount: number }>()
    invokeMock.mockReturnValueOnce(read.promise)

    const reload = slimReloadExternalUpdate(FILE)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    useUIStore.setState({ workerLiveSnapshot: { sessionId: 's1', sessionFile: FILE, status: 'running' } })
    read.resolve({ items: diskTail(), sourceCount: 20, totalCount: 45 })

    const result = await reload
    expect(result).toEqual({ applied: false, followed: false, reason: 'local-turn-active' })
    expect(useUIStore.getState().timelineItems).toBe(originalTimeline)
  })

  it('merges the disk tail by anchor and KEEPS the loaded pages', async () => {
    registerTimelineScrollEl(scrollEl(600)) // mid-timeline: no follow
    const before = useUIStore.getState().timelineItems
    const res = await slimReloadExternalUpdate(FILE)
    expect(res.applied).toBe(true)

    const items = useUIStore.getState().timelineItems
    expect(items).toHaveLength(45)
    // The older page prefix is untouched (same objects, not re-fetched copies).
    expect(items.slice(0, 25).map((i) => i.id)).toEqual(before.slice(0, 25).map((i) => i.id))
    expect(items[0]).toBe(before[0])
    // New entries from disk are present.
    expect(items.at(-1)?.sessionEntryId).toBe('e45')
    expect(useUIStore.getState().historyTotalCount).toBe(45)
    expect(useUIStore.getState().historyLoadedCount).toBe(45)
  })

  it('keeps the scroll anchor mid-timeline (real scroll element, no follow request)', async () => {
    const el = scrollEl(600)
    registerTimelineScrollEl(el)
    const res = await slimReloadExternalUpdate(FILE)
    expect(res.applied).toBe(true)
    expect(res.followed).toBe(false)
    expect(el.scrollTop).toBe(1000) // untouched
    expect(anchorEvents).toHaveLength(0)
  })

  it('follows when reading near the bottom (through the real anchor event)', async () => {
    const el = scrollEl(TIMELINE_NEAR_BOTTOM_PX - 10)
    registerTimelineScrollEl(el)
    const res = await slimReloadExternalUpdate(FILE)
    expect(res.applied).toBe(true)
    expect(res.followed).toBe(true)
    expect(anchorEvents.map((e) => e?.reason)).toEqual(['resume-stream'])
  })

  it('ignores an empty tail (nothing to merge)', async () => {
    invokeMock.mockImplementation(async () => ({ items: [], sourceCount: 0, totalCount: 40 }))
    const res = await slimReloadExternalUpdate(FILE)
    expect(res).toEqual({ applied: false, followed: false })
  })
})

describe('scheduleExternalSlimReload debounce', () => {
  it('coalesces a burst into ONE reload 1.5s after the last event', async () => {
    vi.useFakeTimers()
    try {
      registerTimelineScrollEl(scrollEl(600))
      scheduleExternalSlimReload(FILE)
      scheduleExternalSlimReload(FILE)
      scheduleExternalSlimReload(FILE)
      await vi.advanceTimersByTimeAsync(1499)
      expect(invokeMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(invokeMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('running label via the runtime slice', () => {
  it('sets running from the payload and clears it on idle', () => {
    useUIStore.getState().setSessionRuntimeRunning(FILE, true)
    const state = useUIStore.getState()
    expect(Object.values(state.sessionRuntimeRunning).some((on) => on)).toBe(true)
    expect(state.sessionAttention[FILE.replace(/\\/g, '/')]).toBe('working')

    useUIStore.getState().setSessionRuntimeRunning(FILE, false)
    const after = useUIStore.getState()
    expect(Object.values(after.sessionRuntimeRunning).some((on) => on)).toBe(false)
    expect(Object.keys(after.sessionRuntimeRunning).length).toBe(0)
  })
})
