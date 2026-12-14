// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostConnection } from '../transport/host-connection'
import { RpcRejectedError } from '../transport/host-connection'
import { Workbench } from './Workbench'
import { emptyTimeline } from './timeline-store'
import { useWorkbench } from './workbench-store'

/**
 * UAT2 regressions (web lane):
 *  1. Session switch: open A, switch to B — a late/mismatched A payload must never render
 *     under the B selection; B shows loading until its own payload lands.
 *  2. Draft session: '+' creates NO host session — first send creates exactly once
 *     (spam-safe), applies picked model/thinking before the turn.
 *  3. TUI-owned session: send routes with tuiInject caps even when the hello feature list
 *     is stale; an already-owned refusal fails cleanly (draft restored, dismissible error
 *     below the composer, no retry loop) and no "TUI sở hữu" chip is rendered.
 */

const A = 'p1/alpha.jsonl'
const B = 'p1/beta.jsonl'
const CREATED = 'p1/created.jsonl'

type Captured = {
  onState?: (s: never, d?: string | null) => void
  onEvent?: (e: string, p: never) => void
  onSessionOpen?: (sk: string, r: never) => void
  onSessionClosed?: (sk: string) => void
}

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
  return {
    sessionKey,
    title: sessionKey,
    epoch: 'e_1',
    seq: turns.length,
    kind: 'snapshot',
    turns,
    state: { running: false },
    pendingUi: [],
  }
}

type DeferredOpen = {
  sessionKey: string
  settled: boolean
  resolve: (result: Record<string, unknown>) => void
}

function makeHarness(opts: { features?: string[] } = {}) {
  const log: Array<{ method: string; params: Record<string, unknown> }> = []
  const opens: DeferredOpen[] = []
  const watched = new Set<string>()
  let captured: Captured = {}
  let sessionsList: Array<Record<string, unknown>> = [
    { sessionKey: A, projectId: 'p1', title: 'Alpha', status: 'idle', updatedAt: 2 },
    { sessionKey: B, projectId: 'p1', title: 'Beta', status: 'idle', updatedAt: 1 },
  ]
  let writerKind = 'worker'
  let createImpl: () => Promise<unknown> = async () => ({ sessionKey: CREATED })
  let turnSendImpl: (params: Record<string, unknown>) => Promise<unknown> = async () => ({ accepted: true })
  let projectListImpl: ((callIndex: number) => Promise<unknown>) | null = null
  let projectListCalls = 0
  let watchListImpl: ((sessions: Array<Record<string, unknown>>) => Promise<unknown>) | null = null
  let modelSetImpl: () => Promise<unknown> = async () => ({})
  let thinkingSetImpl: () => Promise<unknown> = async () => ({})
  const pushCreatedSession = () => {
    sessionsList = [...sessionsList, { sessionKey: CREATED, projectId: 'p1', title: 'created', status: 'idle', updatedAt: Date.now() }]
  }

  const conn = {
    hostId: 'h1',
    state: 'online',
    online: true,
    errorDetail: null,
    hello: { hostId: 'h1', hostName: 'Laptop', version: '1', epoch: 'e_1', deviceId: 'd1', role: 'operator', features: opts.features ?? ['tuiInject'], assets: [], ownerProtocol: 1 },
    bindEvents(events: Captured) { captured = { ...captured, ...events } },
    hasSessionOpenListener: () => true,
    hasPendingOpen: (sk: string) => opens.some((o) => o.sessionKey === sk && !o.settled),
    watchList: () => [...watched],
    openSessionTracked: (sk: string) =>
      new Promise<{ result: unknown; current: boolean }>((resolve) => {
        const entry: DeferredOpen = {
          sessionKey: sk,
          settled: false,
          resolve: (result) => {
            entry.settled = true
            watched.add(sk)
            captured.onSessionOpen?.(sk, result as never)
            resolve({ result, current: true })
          },
        }
        opens.push(entry)
      }),
    closeSession: async (sk: string) => { watched.delete(sk); captured.onSessionClosed?.(sk); return {} },
    start() {},
    stop() {},
    dispose() {},
    subscribeEvents() { return () => {} },
    subscribeState(cb: (s: string, d: string | null) => void) { cb('online', null); return () => {} },
    request: async (method: string, params: Record<string, unknown>) => {
      log.push({ method, params })
      switch (method) {
        case 'project.list': {
          projectListCalls += 1
          return projectListImpl ? projectListImpl(projectListCalls) : { projects: [{ id: 'p1', name: 'P1' }] }
        }
        case 'session.watchList': return watchListImpl ? watchListImpl(sessionsList) : { sessions: sessionsList }
        case 'host.status': return { appVersion: '1.0.0', sdkVersion: '1' }
        case 'session.stats': return { context: null, usage: null }
        case 'command.list': return { commands: [] }
        case 'session.branches': return { branches: [] }
        case 'file.list': return { entries: [] }
        case 'model.list': return {
          models: [
            { id: 'm/picked', name: 'Picked', provider: 'p', group: 'custom' },
            { id: 'm/default', name: 'Default', provider: 'p', group: 'custom' },
          ],
          current: 'm/default',
          thinking: null,
          availableThinking: ['low', 'high'],
        }
        case 'model.set': return modelSetImpl()
        case 'thinking.set': return thinkingSetImpl()
        case 'session.writerOwners': return { kind: writerKind }
        case 'session.create': return createImpl()
        case 'turn.send': return turnSendImpl(params)
        default: return {}
      }
    },
  } as unknown as HostConnection

  const calls = (method: string) => log.filter((l) => l.method === method)
  const resolveNextOpen = async (sessionKey: string, result: Record<string, unknown>): Promise<void> => {
    await waitFor(() => expect(opens.some((o) => o.sessionKey === sessionKey && !o.settled)).toBe(true), { timeout: 3000 })
    opens.find((o) => o.sessionKey === sessionKey && !o.settled)!.resolve(result)
  }

  return {
    conn,
    log,
    opens,
    watched,
    calls,
    resolveNextOpen,
    captured: () => captured,
    setWriterKind: (k: string) => { writerKind = k },
    setCreateImpl: (fn: typeof createImpl) => { createImpl = fn },
    setTurnSendImpl: (fn: typeof turnSendImpl) => { turnSendImpl = fn },
    setProjectListImpl: (fn: (callIndex: number) => Promise<unknown>) => { projectListImpl = fn },
    setWatchListImpl: (fn: (sessions: Array<Record<string, unknown>>) => Promise<unknown>) => { watchListImpl = fn },
    setModelSetImpl: (fn: () => Promise<unknown>) => { modelSetImpl = fn },
    setThinkingSetImpl: (fn: () => Promise<unknown>) => { thinkingSetImpl = fn },
    addCreatedSession: pushCreatedSession,
    render: () => render(<Workbench connections={[{ hostId: 'h1', conn }]} />),
  }
}

function seedStore(
  selectedSessionKey: string | null,
  overrides: { projects?: Array<{ id: string; name: string }>; selectedProjectId?: string | null } = {},
) {
  useWorkbench.setState({
    activeHostId: 'h1',
    notice: null,
    slices: {
      h1: {
        state: 'online', detail: null, role: 'operator', ownerProtocol: 1,
        projects: overrides.projects ?? [{ id: 'p1', name: 'P1' }],
        selectedProjectId: overrides.selectedProjectId ?? null,
        sessions: [
          { sessionKey: A, projectId: 'p1', title: 'Alpha', status: 'idle', updatedAt: 2 },
          { sessionKey: B, projectId: 'p1', title: 'Beta', status: 'idle', updatedAt: 1 },
        ],
        sessionsLoaded: true,
        selectedSessionKey,
        timelines: selectedSessionKey ? { [selectedSessionKey]: { ...emptyTimeline(), sessionKey: selectedSessionKey } } : {},
      },
    },
  } as never)
}

beforeEach(() => {
  vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation(() => null)
  seedStore(null)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useWorkbench.setState({ activeHostId: null, notice: null, slices: {} } as never)
})

describe('UAT2 session switch identity guard', () => {
  it('open A, switch B: late mismatched A payload never renders under B; B loads then renders its own content', async () => {
    const h = makeHarness()
    h.render()

    // Open A and land its snapshot.
    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await h.resolveNextOpen(A, snapshot(A, ['alpha-content']))
    await waitFor(() => expect(screen.getAllByText(/alpha-content/)[0]).toBeTruthy(), { timeout: 3000 })

    // Switch to B: B's open is still in flight — the view must be loading, not A's content.
    fireEvent.click(screen.getByText('Beta').closest('button') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBe(B))
    expect(screen.queryAllByText(/alpha-content/)).toHaveLength(0)
    expect(screen.getByRole('status').textContent).toContain('Đang tải phiên')

    // The in-flight B open resolves with a payload whose identity is A (subscribe/load race):
    // it must be discarded under B, and a fresh B open must recover.
    await h.resolveNextOpen(B, snapshot(A, ['alpha-content']))
    await waitFor(() => expect(screen.queryAllByText(/alpha-content/)).toHaveLength(0))
    expect(screen.getByRole('status').textContent).toContain('Đang tải phiên')

    await h.resolveNextOpen(B, snapshot(B, ['beta-content']))
    await waitFor(() => expect(screen.getAllByText(/beta-content/)[0]).toBeTruthy(), { timeout: 3000 })
    expect(screen.queryAllByText(/alpha-content/)).toHaveLength(0)
    // Recovery is bounded: the mismatched open plus one re-open, not a spin loop.
    expect(h.opens.filter((o) => o.sessionKey === B && o.settled).length).toBeLessThanOrEqual(2)

    // Late deltas for the previous session (A) after the switch must not leak into B's view.
    h.captured().onEvent?.('turn.patch', {
      sessionKey: A,
      patches: [{ op: 'turn.upsert', seq: 99, turn: makeTurn('alpha-late') }],
    } as never)
    await waitFor(() => expect(screen.queryByText(/alpha-late/)).toBeNull())
    expect(screen.getAllByText(/beta-content/)[0]).toBeTruthy()
  })
})

describe('UAT2 draft session', () => {
  it("'+' enters a draft with no host session; first send creates exactly once and applies pickers first", async () => {
    const h = makeHarness()
    h.render()

    // Open Alpha first so '+' is exercised from inside a session.
    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await h.resolveNextOpen(A, snapshot(A, ['alpha-content']))
    await waitFor(() => expect(screen.getAllByText(/alpha-content/)[0]).toBeTruthy(), { timeout: 3000 })

    // '+' must NOT create a host session or a rail row.
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    expect(h.calls('session.create')).toHaveLength(0)
    expect(useWorkbench.getState().slices.h1?.sessions).toHaveLength(2)
    // Draft composer is showing (landing), bound with no session.
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    expect(input).toBeTruthy()

    // Model picker works on the draft (borrowed catalog), without any RPC yet.
    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }))
    fireEvent.click(await screen.findByRole('option', { name: /picked \[p\]/ }, { timeout: 3000 }))
    expect(h.calls('model.set')).toHaveLength(0)
    // Thinking picker works on the draft too.
    fireEvent.click(screen.getByRole('button', { name: /^Thinking:/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'high' }, { timeout: 3000 }))
    expect(h.calls('thinking.set')).toHaveLength(0)

    // First send: create is deferred — Enter/click spam must still create exactly once.
    let releaseCreate!: (v: { sessionKey: string }) => void
    h.setCreateImpl(() => new Promise((r) => { releaseCreate = r }))
    fireEvent.change(input, { target: { value: 'first draft message' } })
    const sendBtn = screen.getByRole('button', { name: 'Gửi' })
    fireEvent.click(sendBtn)
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(sendBtn)
    await waitFor(() => expect(h.calls('session.create')).toHaveLength(1))
    expect(h.calls('session.create')).toHaveLength(1)

    h.addCreatedSession()
    releaseCreate({ sessionKey: CREATED })

    // Picked model/thinking are applied to the created session BEFORE the first turn.
    await waitFor(() => expect(h.calls('turn.send')).toHaveLength(1), { timeout: 3000 })
    const order = h.log.map((l) => l.method)
    expect(order.indexOf('model.set')).toBeGreaterThan(-1)
    expect(order.indexOf('model.set')).toBeLessThan(order.indexOf('turn.send'))
    expect(order.indexOf('thinking.set')).toBeLessThan(order.indexOf('turn.send'))
    expect(h.calls('turn.send')[0].params).toMatchObject({ sessionKey: CREATED, text: 'first draft message' })

    // After the ack the created session opens (preload may race — settle both opens).
    await h.resolveNextOpen(CREATED, snapshot(CREATED, ['first draft message'])).catch(() => undefined)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBe(CREATED), { timeout: 3000 })
    await h.resolveNextOpen(CREATED, snapshot(CREATED, ['first draft message'])).catch(() => undefined)
    await waitFor(() => expect(screen.getAllByText(/first draft message/)[0]).toBeTruthy(), { timeout: 3000 })
    expect(h.calls('session.create')).toHaveLength(1)
  })

  it('pressing + while already in a draft starts a fresh draft — typed text never carries over', async () => {
    const h = makeHarness()
    h.render()
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'draft A text' } })
    expect(input.value).toBe('draft A text')

    // '+' from the landing draft itself: a brand-new draft, empty editor.
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    const fresh = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    expect(fresh.value).toBe('')
    expect(h.calls('session.create')).toHaveLength(0)
  })

  it('stale draft-A pre-admission failure after + into fresh draft B never writes into B (no restore, no stale error)', async () => {
    const h = makeHarness()
    h.render()
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    const inputA = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(inputA, { target: { value: 'draft A secret' } })
    let rejectCreate!: (e: unknown) => void
    h.setCreateImpl(() => new Promise<never>((_, rej) => { rejectCreate = rej }))
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(h.calls('session.create')).toHaveLength(1), { timeout: 3000 })
    expect(inputA.value).toBe('')

    // User presses '+' into a fresh draft B and starts typing there.
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    const inputB = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    expect(inputB.value).toBe('')
    fireEvent.change(inputB, { target: { value: 'draft B text' } })

    // Draft A's create now fails definitively (pre-admission): its restore/error
    // completion must not touch draft B in any way.
    rejectCreate(new RpcRejectedError({ code: 'forbidden', message: 'no project access', retryable: false }, 'session.create'))
    await new Promise((r) => setTimeout(r, 150))
    expect(inputB.value).toBe('draft B text')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/draft A secret/)).toBeNull()
    expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull()
    expect(h.calls('turn.send')).toHaveLength(0)
  })

  it('leaving a draft by opening a session discards it silently (no create, nothing remembered)', async () => {
    const h = makeHarness()
    h.render()
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'unsent draft' } })

    fireEvent.click(screen.getByText('Beta').closest('button') as HTMLElement)
    await h.resolveNextOpen(B, snapshot(B, ['beta-content']))
    await waitFor(() => expect(screen.getAllByText(/beta-content/)[0]).toBeTruthy(), { timeout: 3000 })
    expect(h.calls('session.create')).toHaveLength(0)

    // Back to '+' — the abandoned draft text is gone, not resurrected.
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    const again = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    expect(again.value).toBe('')
  })
})

describe('UAT2 TUI-owned send routing', () => {
  it('routes with tuiInject caps when TUI-owned; already-owned refusal restores draft + dismissible error below composer, no retry', async () => {
    seedStore(A)
    const h = makeHarness({ features: [] })
    h.setWriterKind('tui')
    const sendParams: Array<Record<string, unknown>> = []
    h.setTurnSendImpl(async (params) => {
      sendParams.push(params)
      throw new RpcRejectedError(
        { code: 'internal', message: 'Session is already owned by another live process', retryable: false },
        'turn.send',
      )
    })
    h.render()

    await waitFor(() => expect(h.calls('session.writerOwners').length).toBeGreaterThan(0), { timeout: 3000 })
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'hello tui owner' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))

    await waitFor(() => expect(sendParams).toHaveLength(1), { timeout: 3000 })
    expect(sendParams[0]).toMatchObject({ sessionKey: A, text: 'hello tui owner' })
    // Known TUI-owned => the gateway TUI lane cap rides along even though the hello
    // feature list did not advertise it.
    expect(sendParams[0].clientCaps).toEqual(['tuiInject'])

    // Definite pre-admission refusal: draft restored, friendly error line, no chip.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('đường gửi vào TUI'), { timeout: 3000 })
    expect(input.value).toBe('hello tui owner')
    expect(screen.queryByText('TUI sở hữu')).toBeNull()
    // Error line sits BELOW the composer shell in flow (does not overlay/push it).
    const shell = document.querySelector('.composer-shell') as HTMLElement
    const alertEl = screen.getByRole('alert')
    expect(shell.compareDocumentPosition(alertEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Exactly one attempt — no retry loop against the owner.
    await new Promise((r) => setTimeout(r, 150))
    expect(sendParams).toHaveLength(1)

    // Dismissible.
    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})

describe('UAT2 review races: echo identity, draft token, pre-admission phases, captured project', () => {
  async function enterDraft(h: ReturnType<typeof makeHarness>, text: string) {
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: text } })
    return input
  }

  it('pending echo is keyed to its session: send in A, switch B before retire — B never shows A text', async () => {
    const h = makeHarness()
    h.render()
    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await h.resolveNextOpen(A, snapshot(A, ['alpha-content']))
    await waitFor(() => expect(screen.getAllByText(/alpha-content/)[0]).toBeTruthy(), { timeout: 3000 })

    let releaseSend!: () => void
    h.setTurnSendImpl(() => new Promise<unknown>((r) => { releaseSend = () => r({ accepted: true }) }))
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'echo-from-a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    // Echo renders inside A while the send is in flight.
    await waitFor(() => expect(document.querySelector('[data-pending-echo]')).toBeTruthy(), { timeout: 3000 })
    expect(screen.getByText('echo-from-a')).toBeTruthy()

    fireEvent.click(screen.getByText('Beta').closest('button') as HTMLElement)
    await h.resolveNextOpen(B, snapshot(B, ['beta-content']))
    await waitFor(() => expect(screen.getAllByText(/beta-content/)[0]).toBeTruthy(), { timeout: 3000 })
    expect(document.querySelector('[data-pending-echo]')).toBeNull()
    expect(screen.queryByText('echo-from-a')).toBeNull()
    releaseSend()
  })

  it('stale draft ack never yanks a newer draft: send A, open B, draft C typing, ack A lands — C intact', async () => {
    const h = makeHarness()
    h.render()
    const inputA = await enterDraft(h, 'draft A message')
    let releaseCreate!: (v: { sessionKey: string }) => void
    h.setCreateImpl(() => new Promise((r) => { releaseCreate = r }))
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(h.calls('session.create')).toHaveLength(1), { timeout: 3000 })
    expect(inputA.value).toBe('')

    // Leave the draft: open B, then start a NEW draft C and type into it.
    fireEvent.click(screen.getByText('Beta').closest('button') as HTMLElement)
    await h.resolveNextOpen(B, snapshot(B, ['beta-content']))
    await waitFor(() => expect(screen.getAllByText(/beta-content/)[0]).toBeTruthy(), { timeout: 3000 })
    const inputC = await enterDraft(h, 'draft C text')

    // The ack for draft A finally lands (create resolves, turn.send acks).
    h.addCreatedSession()
    releaseCreate({ sessionKey: CREATED })
    await waitFor(() => expect(h.calls('turn.send')).toHaveLength(1), { timeout: 3000 })
    expect(h.calls('turn.send')[0].params).toMatchObject({ sessionKey: CREATED, text: 'draft A message' })
    await new Promise((r) => setTimeout(r, 120))

    // No yank: still in draft C (no session selected), C text intact, created session not opened.
    expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull()
    expect(inputC.value).toBe('draft C text')
    expect(screen.queryByText('beta-content')).toBeNull()
  })

  it('project.list timeout BEFORE turn.send is definite not-sent: draft restored, no create, retry may proceed', async () => {
    const h = makeHarness()
    h.setProjectListImpl(async (call) => {
      if (call === 1) return { projects: [{ id: 'p1', name: 'P1' }] }
      throw new Error('project.list timed out')
    })
    h.render()
    const input = await enterDraft(h, 'keep this draft')
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Chưa gửi được tới host'), { timeout: 3000 })
    expect(input.value).toBe('keep this draft')
    expect(h.calls('session.create')).toHaveLength(0)
    expect(h.calls('turn.send')).toHaveLength(0)
  })

  it('session.create DEFINITE failure clears the cache: draft restored and a retry may create again', async () => {
    const h = makeHarness()
    h.setCreateImpl(async () => {
      throw new RpcRejectedError({ code: 'forbidden', message: 'no project access', retryable: false }, 'session.create')
    })
    h.render()
    const input = await enterDraft(h, 'retry me')
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Chưa gửi được tới host'), { timeout: 3000 })
    expect(input.value).toBe('retry me')
    expect(h.calls('session.create')).toHaveLength(1)
    expect(h.calls('turn.send')).toHaveLength(0)

    h.setCreateImpl(async () => ({ sessionKey: CREATED }))
    h.addCreatedSession()
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(h.calls('turn.send')).toHaveLength(1), { timeout: 3000 })
    expect(h.calls('session.create')).toHaveLength(2)
    expect(h.calls('turn.send')[0].params).toMatchObject({ sessionKey: CREATED, text: 'retry me' })
  })

  it('session.create UNKNOWN outcome (timeout): draft locks — retry never adopts a watchList candidate, never sends/applies pickers, never re-creates; leaving the draft discards the lock', async () => {
    const h = makeHarness()
    h.setCreateImpl(async () => {
      // The host DID create the session; only the response was lost to the timeout.
      // That candidate now sits in the watch list — adoption must STILL never happen:
      // without a correlation token it could be another client's session.
      h.addCreatedSession()
      throw new Error('session.create timed out')
    })
    h.render()
    const input = await enterDraft(h, 'locked draft send')
    // Pickers chosen before the send must never be applied to an adopted session.
    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }))
    fireEvent.click(await screen.findByRole('option', { name: /picked \[p\]/ }, { timeout: 3000 }))
    fireEvent.click(screen.getByRole('button', { name: /^Thinking:/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'high' }, { timeout: 3000 }))
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('có thể đã được tạo'), { timeout: 3000 })
    const lockedCopy = screen.getByRole('alert').textContent ?? ''
    expect(lockedCopy).toContain('kiểm tra hộp thư')
    expect(lockedCopy).toContain('đã khóa')
    expect(lockedCopy).toContain('bấm +')
    expect(input.value).toBe('locked draft send')
    expect(h.calls('session.create')).toHaveLength(1)
    expect(h.calls('turn.send')).toHaveLength(0)
    expect(h.calls('model.set')).toHaveLength(0)
    expect(h.calls('thinking.set')).toHaveLength(0)

    // Retry within the SAME draft stays blocked: no adoption of the watchList
    // candidate, no second create, no model.set/thinking.set/turn.send at all.
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await new Promise((r) => setTimeout(r, 150))
    expect(screen.getByRole('alert').textContent).toContain('đã khóa')
    expect(input.value).toBe('locked draft send')
    expect(h.calls('session.create')).toHaveLength(1)
    expect(h.calls('turn.send')).toHaveLength(0)
    expect(h.calls('model.set')).toHaveLength(0)
    expect(h.calls('thinking.set')).toHaveLength(0)
    expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull()

    // Leaving the draft discards the lock: a fresh '+' draft creates and sends normally.
    h.setCreateImpl(async () => ({ sessionKey: CREATED }))
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    const fresh = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    expect(fresh.value).toBe('')
    fireEvent.change(fresh, { target: { value: 'fresh send' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(h.calls('turn.send')).toHaveLength(1), { timeout: 3000 })
    expect(h.calls('session.create')).toHaveLength(2)
    expect(h.calls('turn.send')[0].params).toMatchObject({ sessionKey: CREATED, text: 'fresh send' })
  })

  it('model.set timeout BEFORE turn.send is definite not-sent: draft restored, turn never sent', async () => {
    const h = makeHarness()
    h.setModelSetImpl(async () => { throw new Error('model.set timed out') })
    h.render()
    const input = await enterDraft(h, 'model phase draft')
    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }))
    fireEvent.click(await screen.findByRole('option', { name: /picked \[p\]/ }, { timeout: 3000 }))
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Chưa gửi được tới host'), { timeout: 3000 })
    expect(input.value).toBe('model phase draft')
    expect(h.calls('session.create')).toHaveLength(1)
    expect(h.calls('turn.send')).toHaveLength(0)
  })

  it('thinking.set timeout BEFORE turn.send is definite not-sent: draft restored, turn never sent', async () => {
    const h = makeHarness()
    h.setThinkingSetImpl(async () => { throw new Error('thinking.set timed out') })
    h.render()
    const input = await enterDraft(h, 'thinking phase draft')
    fireEvent.click(screen.getByRole('button', { name: /^Thinking:/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'high' }, { timeout: 3000 }))
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Chưa gửi được tới host'), { timeout: 3000 })
    expect(input.value).toBe('thinking phase draft')
    expect(h.calls('turn.send')).toHaveLength(0)
  })

  it('refreshSessions failure BEFORE turn.send is definite not-sent: draft restored, turn never sent', async () => {
    const h = makeHarness()
    let failWatch = false
    h.setWatchListImpl(async (sessions) => {
      if (failWatch) throw new Error('session.watchList timed out')
      return { sessions }
    })
    h.render()
    const input = await enterDraft(h, 'refresh phase draft')
    failWatch = true
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Chưa gửi được tới host'), { timeout: 3000 })
    expect(input.value).toBe('refresh phase draft')
    expect(h.calls('session.create')).toHaveLength(1)
    expect(h.calls('turn.send')).toHaveLength(0)
  })

  it('captures host/project at submit: deferred project.list resolving after a project switch still creates in the captured project', async () => {
    seedStore(null, {
      projects: [{ id: 'pA', name: 'PA' }, { id: 'pB', name: 'PB' }],
      selectedProjectId: 'pA',
    })
    const h = makeHarness()
    let releaseList!: (v: unknown) => void
    h.setProjectListImpl((call) => {
      if (call === 2) return new Promise((r) => { releaseList = r })
      return Promise.resolve({ projects: [{ id: 'pA', name: 'PA' }, { id: 'pB', name: 'PB' }] })
    })
    h.render()
    const input = await enterDraft(h, 'project A draft')
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(h.calls('project.list')).toHaveLength(2), { timeout: 3000 })
    // User navigates to project B while project.list is still pending.
    useWorkbench.getState().selectProject('h1', 'pB')
    expect(useWorkbench.getState().slices.h1?.selectedProjectId).toBe('pB')
    releaseList({ projects: [{ id: 'pA', name: 'PA' }, { id: 'pB', name: 'PB' }] })
    await waitFor(() => expect(h.calls('turn.send')).toHaveLength(1), { timeout: 3000 })
    expect(h.calls('session.create')).toHaveLength(1)
    expect(h.calls('session.create')[0].params).toEqual({ projectId: 'pA' })
    expect(input.value).toBe('')
  })
})

describe('UAT2 store-level snapshot-gated restore still holds', () => {
  it('draft entry does not write last-session memory', async () => {
    const h = makeHarness()
    h.render()
    fireEvent.click(document.querySelector('.topbar-compose') as HTMLElement)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull())
    expect(localStorage.getItem('li-web-last-sessions')).toBeNull()
  })
})
