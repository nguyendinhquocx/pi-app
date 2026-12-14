// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostConnection } from '../transport/host-connection'
import { RpcRejectedError } from '../transport/host-connection'
import { Composer, type ComposerActions } from './Composer'
import { Timeline } from './Timeline'
import { Workbench } from './Workbench'
import { emptyTimeline, type SessionTimeline } from './timeline-store'
import { useWorkbench } from './workbench-store'

/**
 * UAT round 3 regressions (owner screenshots):
 *  1. NO success/awaiting/disposition notices or captions anywhere — not the
 *     "Đã gửi vào TUI…" status line, not the "Đang gửi…" caption under the user
 *     bubble, not a "TUI sở hữu" chip. Definite send errors ONLY: one dismissible
 *     line below the composer, draft restored. Ambiguous outcomes restore nothing
 *     and show nothing.
 *  2. Composer text stays cleared after send start in every non-definite lane
 *     (TUI-scheduled ack + scheduled retire on reply, worker ack, ambiguous
 *     timeout). aborted_before_start is definite-not-sent: draft comes back,
 *     silently (no notice line).
 *  3. Session switching A→B→C leaves exactly ONE timeline pane in the DOM,
 *     holding only C's items (no stacked/retained segments from A and B).
 *  4. Every create entry point (rail pencil, topbar compose, slash /new) enters
 *     a LOCAL draft — zero session.create (and zero turn.send of '/new') until
 *     the first real message send.
 */

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const baseActions = {
  onSend: vi.fn(async () => undefined),
  onAbort: vi.fn(async () => ({ aborted: true, wasRunning: true, stopped: true })),
  onDequeue: vi.fn(async () => [] as string[]),
  onFileSearch: vi.fn(async () => [] as { path: string }[]),
  onAttach: vi.fn(async () => ({ path: 'attachments/f.txt', name: 'f.txt', size: 1 })),
}

function renderComposer(actions: ComposerActions, extra: { onNewDraft?: () => void } = {}) {
  const view = () => (
    <Composer
      sessionKey="proj/s1.jsonl"
      running={false}
      queue={{ steering: [], followUp: [] }}
      commands={[{ name: 'new', description: 'new session', category: 'system' } as never]}
      context={null}
      usage={null}
      model={null}
      thinking={null}
      thinkingLevels={[]}
      models={[]}
      onSetModel={vi.fn()}
      onSetThinking={vi.fn()}
      actions={actions}
      onNewDraft={extra.onNewDraft}
    />
  )
  const utils = render(view())
  return {
    input: screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement,
    // A reply landing after the ack re-renders the composer with fresh timeline
    // props; nothing in that path may resurrect the sent text.
    rerenderWithReply: () => utils.rerender(view()),
  }
}

describe('UAT3 symptom 1+2: composer notices gone, text cleared in all non-definite lanes', () => {
  it('TUI-scheduled ack: no status line at all, editor cleared immediately and still cleared after the reply retires the attempt', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => ({ accepted: true, tuiOwned: true, disposition: 'scheduled' })),
    }
    const { input, rerenderWithReply } = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'sent words' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    expect(input.value).toBe('')
    await waitFor(() => expect(actions.onSend).toHaveBeenCalledTimes(1))
    // Scheduled retire: the host reply lands (new answered anchor + user text present).
    rerenderWithReply()
    await waitFor(() => expect(input.value).toBe(''))
    expect(document.body.textContent).not.toContain('Đã gửi vào TUI')
    expect(document.querySelector('.composer-status')).toBeNull()
    expect(screen.queryByText('TUI sở hữu')).toBeNull()
  })

  it('worker ack ({accepted:true}, no disposition): no notice, editor stays cleared', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => ({ accepted: true })),
    }
    const { input } = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'worker words' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(actions.onSend).toHaveBeenCalledTimes(1))
    expect(input.value).toBe('')
    expect(document.querySelector('.composer-status')).toBeNull()
  })

  it('ambiguous timeout: editor stays cleared (no restore) and NO awaiting/unverified line shows', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => { throw new Error('turn.send timed out') }),
    }
    const { input } = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'maybe sent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(actions.onSend).toHaveBeenCalledTimes(1))
    expect(input.value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.body.textContent).not.toContain('Chờ host/TUI xác nhận')
    expect(document.body.textContent).not.toContain('chưa xác minh được tin đã tới')
  })

  it('still-in-flight send shows NO awaiting line after 5s (pending is silent)', async () => {
    vi.useFakeTimers()
    try {
      const actions = {
        ...baseActions,
        onSend: vi.fn(async () => new Promise<never>(() => {})),
      }
      const { input } = renderComposer(actions)
      fireEvent.change(input, { target: { value: 'slow one' } })
      fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
      expect(input.value).toBe('')
      await vi.advanceTimersByTimeAsync(65_000)
      expect(document.body.textContent).not.toContain('Chờ host/TUI xác nhận')
      expect(document.body.textContent).not.toContain('Chưa xác minh được')
      expect(document.querySelector('.composer-status')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborted_before_start ack (definite not-sent): draft restored silently, no notice line', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => ({ accepted: true, tuiOwned: true, disposition: 'aborted_before_start' })),
    }
    const { input } = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'never started' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(input.value).toBe('never started'))
    expect(document.querySelector('.composer-status')).toBeNull()
    expect(document.body.textContent).not.toContain('Đã dừng trước khi bắt đầu')
  })

  it('definite error: draft restored, exactly one dismissible alert line below the composer', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => {
        throw new RpcRejectedError({ code: 'busy', message: 'running', retryable: false }, 'turn.send')
      }),
    }
    const { input } = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(input.value).toBe('keep me')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    // Dismissing the error line must not clear the restored draft.
    expect(input.value).toBe('keep me')
  })

  it('slash /new enters a local draft via onNewDraft — never sends "/new" as a turn', async () => {
    const onNewDraft = vi.fn()
    const actions = { ...baseActions, onSend: vi.fn(async () => undefined) }
    const { input } = renderComposer(actions, { onNewDraft })
    fireEvent.change(input, { target: { value: '/new' } })
    // First Enter picks the slash completion; second Enter would send.
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onNewDraft).toHaveBeenCalledTimes(1)
    expect(actions.onSend).not.toHaveBeenCalled()
  })
})

describe('UAT3 symptom 1: pending-echo caption gone', () => {
  it('optimistic bubble renders the sent text with NO "Đang gửi…" caption under it', () => {
    const timeline: SessionTimeline = {
      sessionKey: 'proj/s1.jsonl',
      turns: [],
      seq: 0,
      state: { running: false },
      pendingUi: [],
      hasOlder: false,
    }
    render(
      <Timeline
        timeline={timeline}
        sessionKey="proj/s1.jsonl"
        actions={{ onToolDetail: vi.fn(async () => '') }}
        onLoadOlder={vi.fn(async () => undefined)}
        pendingEcho={{ text: 'bubble words', nonce: 7, sessionKey: 'proj/s1.jsonl' }}
      />,
    )
    expect(screen.getByText('bubble words')).toBeTruthy()
    expect(screen.queryByText('Đang gửi…')).toBeNull()
    expect(document.querySelector('.pending-echo-hint')).toBeNull()
  })
})

/* ── Workbench-level harness (trimmed copy of the session-switch harness) ── */

const A = 'p1/alpha.jsonl'
const B = 'p1/beta.jsonl'
const C = 'p1/gamma.jsonl'

function makeTurn(userText: string, answer = ''): Record<string, unknown> {
  return {
    id: `turn-${userText}`,
    anchor: `anchor-${userText}`,
    status: 'done',
    user: { text: userText },
    activity: { counts: { read: 0, edit: 0, write: 0, run: 0, search: 0, think: 0, other: 0 }, failed: 0 },
    steps: [],
    answer,
    files: [],
  }
}

function snapshot(sessionKey: string, userTexts: string[]): Record<string, unknown> {
  const turns = userTexts.map((t, i) => makeTurn(t, i === userTexts.length - 1 ? `${t}-answer` : ''))
  return { sessionKey, title: sessionKey, epoch: 'e_1', seq: turns.length, kind: 'snapshot', turns, state: { running: false }, pendingUi: [] }
}

type Captured = {
  onState?: (s: never, d?: string | null) => void
  onEvent?: (e: string, p: never) => void
  onSessionOpen?: (sk: string, r: never) => void
  onSessionClosed?: (sk: string) => void
}

function makeHarness() {
  const log: Array<{ method: string; params: Record<string, unknown> }> = []
  const opens: Array<{ sessionKey: string; settled: boolean; resolve: (r: Record<string, unknown>) => void }> = []
  const watched = new Set<string>()
  let captured: Captured = {}
  const sessionsList = [
    { sessionKey: A, projectId: 'p1', title: 'Alpha', status: 'idle', updatedAt: 3 },
    { sessionKey: B, projectId: 'p1', title: 'Beta', status: 'idle', updatedAt: 2 },
    { sessionKey: C, projectId: 'p1', title: 'Gamma', status: 'idle', updatedAt: 1 },
  ]
  const conn = {
    hostId: 'h1',
    state: 'online',
    online: true,
    errorDetail: null,
    hello: { hostId: 'h1', hostName: 'Laptop', version: '1', epoch: 'e_1', deviceId: 'd1', role: 'operator', features: ['tuiInject'], assets: [], ownerProtocol: 1 },
    bindEvents(events: Captured) { captured = { ...captured, ...events } },
    hasSessionOpenListener: () => true,
    hasPendingOpen: (sk: string) => opens.some((o) => o.sessionKey === sk && !o.settled),
    watchList: () => [...watched],
    openSessionTracked: (sk: string) =>
      new Promise<{ result: unknown; current: boolean }>((resolve) => {
        const entry = {
          sessionKey: sk,
          settled: false,
          resolve: (result: Record<string, unknown>) => {
            entry.settled = true
            watched.add(sk)
            captured.onSessionOpen?.(sk, result as never)
            resolve({ result, current: true })
          },
        }
        opens.push(entry)
      }),
    closeSession: async (sk: string) => { watched.delete(sk); captured.onSessionClosed?.(sk); return {} },
    start() {}, stop() {}, dispose() {},
    subscribeEvents() { return () => {} },
    subscribeState(cb: (s: string, d: string | null) => void) { cb('online', null); return () => {} },
    request: async (method: string, params: Record<string, unknown>) => {
      log.push({ method, params })
      switch (method) {
        case 'project.list': return { projects: [{ id: 'p1', name: 'P1' }] }
        case 'session.watchList': return { sessions: sessionsList }
        case 'host.status': return { appVersion: '1.0.0', sdkVersion: '1' }
        case 'session.stats': return { context: null, usage: null }
        case 'command.list': return { commands: [{ name: 'new', description: 'new session', category: 'system' }] }
        case 'session.branches': return { branches: [] }
        case 'model.list': return { models: [], current: null, thinking: null, availableThinking: [] }
        case 'session.writerOwners': return { kind: 'worker' }
        case 'session.create': return { sessionKey: 'p1/created.jsonl' }
        case 'turn.send': return { accepted: true, tuiOwned: true, disposition: 'scheduled' }
        default: return {}
      }
    },
  } as unknown as HostConnection

  const calls = (method: string) => log.filter((l) => l.method === method)
  const resolveNextOpen = async (sessionKey: string, result: Record<string, unknown>): Promise<void> => {
    await waitFor(() => expect(opens.some((o) => o.sessionKey === sessionKey && !o.settled)).toBe(true), { timeout: 3000 })
    opens.find((o) => o.sessionKey === sessionKey && !o.settled)!.resolve(result)
  }
  return { conn, calls, resolveNextOpen, captured: () => captured, render: () => render(<Workbench connections={[{ hostId: 'h1', conn }]} />) }
}

function seedStore() {
  useWorkbench.setState({
    activeHostId: 'h1',
    notice: null,
    slices: {
      h1: {
        state: 'online', detail: null, role: 'operator', ownerProtocol: 1,
        projects: [{ id: 'p1', name: 'P1' }],
        selectedProjectId: null,
        sessions: [
          { sessionKey: A, projectId: 'p1', title: 'Alpha', status: 'idle', updatedAt: 3 },
          { sessionKey: B, projectId: 'p1', title: 'Beta', status: 'idle', updatedAt: 2 },
          { sessionKey: C, projectId: 'p1', title: 'Gamma', status: 'idle', updatedAt: 1 },
        ],
        sessionsLoaded: true,
        selectedSessionKey: null,
        timelines: {},
      },
    },
  } as never)
}

beforeEach(() => {
  vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation(() => null)
  seedStore()
})
afterEach(() => {
  useWorkbench.setState({ activeHostId: null, notice: null, slices: {} } as never)
})

describe('UAT3 symptom 3: stacked timelines', () => {
  it('open A, switch B, switch C → exactly one timeline pane, only C items in DOM, one scroll container', async () => {
    const h = makeHarness()
    h.render()

    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await h.resolveNextOpen(A, snapshot(A, ['alpha-marker']))
    await waitFor(() => expect(screen.getAllByText(/alpha-marker/)[0]).toBeTruthy(), { timeout: 3000 })
    expect(document.querySelectorAll('.timeline-wrap')).toHaveLength(1)

    fireEvent.click(screen.getByText('Beta').closest('button') as HTMLElement)
    await h.resolveNextOpen(B, snapshot(B, ['beta-marker']))
    await waitFor(() => expect(screen.getAllByText(/beta-marker/)[0]).toBeTruthy(), { timeout: 3000 })
    expect(document.querySelectorAll('.timeline-wrap')).toHaveLength(1)
    expect(screen.queryByText(/alpha-marker/)).toBeNull()

    fireEvent.click(screen.getByText('Gamma').closest('button') as HTMLElement)
    await h.resolveNextOpen(C, snapshot(C, ['gamma-marker']))
    await waitFor(() => expect(screen.getAllByText(/gamma-marker/)[0]).toBeTruthy(), { timeout: 3000 })

    // Exactly one timeline pane + one scroll container; only C content survives.
    expect(document.querySelectorAll('.timeline-wrap')).toHaveLength(1)
    expect(document.querySelectorAll('.timeline')).toHaveLength(1)
    expect(screen.queryByText(/alpha-marker/)).toBeNull()
    expect(screen.queryByText(/beta-marker/)).toBeNull()
    expect(screen.getAllByText(/gamma-marker/).length).toBeGreaterThan(0)

    // Late patches for A/B after landing on C must not resurrect their segments.
    h.captured().onEvent?.('turn.patch', {
      sessionKey: A,
      patches: [{ op: 'turn.upsert', seq: 99, turn: makeTurn('alpha-late-marker') }],
    } as never)
    h.captured().onEvent?.('turn.patch', {
      sessionKey: B,
      patches: [{ op: 'turn.upsert', seq: 99, turn: makeTurn('beta-late-marker') }],
    } as never)
    await waitFor(() => expect(screen.queryByText(/late-marker/)).toBeNull())
    expect(document.querySelectorAll('.timeline-wrap')).toHaveLength(1)
  })
})

describe('UAT3 symptom 2+4 at Workbench level', () => {
  it('rail pencil and topbar compose both enter a local draft: zero session.create', async () => {
    const h = makeHarness()
    h.render()

    // Rail header pencil/compose icon.
    fireEvent.click(document.querySelector('.new-session') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    expect(h.calls('session.create')).toHaveLength(0)
    expect(screen.getByLabelText('Tin nhắn')).toBeTruthy()

    // Open a session, then topbar '+' (SquarePen compose).
    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await h.resolveNextOpen(A, snapshot(A, ['alpha-marker']))
    await waitFor(() => expect(screen.getAllByText(/alpha-marker/)[0]).toBeTruthy(), { timeout: 3000 })
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    expect(h.calls('session.create')).toHaveLength(0)
    expect(useWorkbench.getState().slices.h1?.sessions).toHaveLength(3)
  })

  it('slash /new typed in an existing session enters a local draft — no turn.send("/new"), no session.create', async () => {
    const h = makeHarness()
    h.render()
    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await h.resolveNextOpen(A, snapshot(A, ['alpha-marker']))
    await waitFor(() => expect(screen.getAllByText(/alpha-marker/)[0]).toBeTruthy(), { timeout: 3000 })

    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '/new' } })
    fireEvent.keyDown(input, { key: 'Enter' }) // pick completion → "/new "
    fireEvent.keyDown(input, { key: 'Enter' }) // send → must become local draft instead

    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    expect(h.calls('session.create')).toHaveLength(0)
    expect(h.calls('turn.send')).toHaveLength(0)
  })

  it('TUI-scheduled send in an existing session: composer stays cleared after ack and after the reply lands', async () => {
    const h = makeHarness()
    h.render()
    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await h.resolveNextOpen(A, snapshot(A, ['alpha-marker']))
    await waitFor(() => expect(screen.getAllByText(/alpha-marker/)[0]).toBeTruthy(), { timeout: 3000 })

    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'scheduled words' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(h.calls('turn.send')).toHaveLength(1), { timeout: 3000 })
    expect(h.calls('turn.send')[0].params).toMatchObject({ text: 'scheduled words' })
    expect(input.value).toBe('')
    await new Promise((r) => setTimeout(r, 150))
    expect(input.value).toBe('')
    expect(document.body.textContent).not.toContain('Đã gửi vào TUI')
    expect(document.querySelector('.pending-echo-hint')).toBeNull()
  })
})
