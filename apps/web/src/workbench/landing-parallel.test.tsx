// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostConnection } from '../transport/host-connection'
import { Workbench } from './Workbench'
import { emptyTimeline } from './timeline-store'
import { useWorkbench } from './workbench-store'

/**
 * SPEC T5 acceptance (web): landing context must not block the first turn, and a late
 * context model.list must not stomp a model the user just picked (Gemini P2-5).
 */

const requested: Array<{ method: string; at: number }> = []
let responses: Record<string, (method: string) => unknown> = {}

function makeConn(): HostConnection {
  return {
    hostId: 'h1',
    state: 'online',
    online: true,
    errorDetail: null,
    hello: { hostId: 'h1', hostName: 'Laptop', role: 'operator', ownerProtocol: 1 },
    bindEvents() {},
    hasSessionOpenListener: () => false,
    openSessionTracked: async (sessionKey: string) => ({
      current: true,
      result: { sessionKey, title: sessionKey, epoch: 'e_1', seq: 0, kind: 'snapshot', turns: [], state: { running: false }, pendingUi: [] },
    }),
    closeSession: async () => ({}),
    start() {},
    stop() {},
    dispose() {},
    subscribeEvents() { return () => {} },
    subscribeState() { return () => {} },
    request: async (method: string) => {
      requested.push({ method, at: Date.now() })
      const handler = responses[method]
      if (!handler) return {}
      return handler(method)
    },
  } as unknown as HostConnection
}

function seedStore(selectedSessionKey: string | null, sessions: Array<Record<string, unknown>> = []) {
  useWorkbench.setState({
    activeHostId: 'h1',
    notice: null,
    slices: {
      h1: {
        state: 'online', detail: null, role: 'operator', ownerProtocol: 1,
        projects: [], selectedProjectId: null,
        sessions: sessions as never,
        sessionsLoaded: true,
        selectedSessionKey,
        timelines: selectedSessionKey ? { [selectedSessionKey]: { ...emptyTimeline(), sessionKey: selectedSessionKey } } : {},
      },
    },
    conns: { h1: { state: 'online', detail: null, role: 'operator', ownerProtocol: 1 } },
  } as never)
}

beforeEach(() => {
  requested.length = 0
  responses = {}
  vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation(() => null)
  seedStore(null)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useWorkbench.setState({ activeHostId: null, notice: null, slices: {} } as never)
})

describe('landing parallel (SPEC T5 web)', () => {
  it('a hung command.list does not block turn.send on the landing flow', async () => {
    responses = {
      'project.list': () => ({ projects: [{ id: 'p1', name: 'P1' }] }),
      'session.create': () => ({ sessionKey: 'p1/new.jsonl' }),
      'session.watchList': () => ({
        sessions: [{ sessionKey: 'p1/new.jsonl', projectId: 'p1', title: 'new', status: 'idle', updatedAt: 1 }],
      }),
      'model.set': () => ({}),
      'turn.send': () => ({ accepted: true }),
      // These three hang forever: the landing turn must not wait for them.
      'command.list': () => new Promise(() => {}),
      'session.stats': () => new Promise(() => {}),
      'session.branches': () => new Promise(() => {}),
      'model.list': () => ({ models: [], current: null, thinking: null, availableThinking: [] }),
    }
    render(<Workbench connections={[{ hostId: 'h1', conn: makeConn() }]} />)

    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))

    await waitFor(() => expect(requested.some((r) => r.method === 'turn.send')).toBe(true), { timeout: 1500 })
    // The send fired while the landing context RPCs are still hanging.
    expect(requested.some((r) => r.method === 'command.list')).toBe(true)
    expect(requested.find((r) => r.method === 'turn.send')!.at - requested.find((r) => r.method === 'session.create')!.at)
      .toBeLessThan(1500)
  })

  it('a late context model.list does not overwrite the model the user just picked', async () => {
    responses = {
      'project.list': () => ({ projects: [{ id: 'p1', name: 'P1' }] }),
      'session.create': () => ({ sessionKey: 'p1/new.jsonl' }),
      'session.watchList': () => ({
        sessions: [{ sessionKey: 'p1/new.jsonl', projectId: 'p1', title: 'new', status: 'idle', updatedAt: 1 }],
      }),
      'model.set': () => ({}),
      'turn.send': () => ({ accepted: true }),
      // Borrowed catalog before the session exists: the picker gets one model.
      'model.list': () => ({
        models: [
          { id: 'user/picked', name: 'User Picked', provider: 'zai', group: 'login' },
          { id: 'host/late', name: 'Host Late', provider: 'zai', group: 'login' },
        ],
        current: null,
        thinking: null,
        availableThinking: ['off', 'medium'],
      }),
      'command.list': () => ({ commands: [] }),
      'session.stats': () => ({ context: null, usage: null }),
      'session.branches': () => ({ branches: [] }),
    }
    // The CONTEXT model.list (after openSession) resolves late with a different host default.
    const contextModelList = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 250))
      return {
        models: [
          { id: 'user/picked', name: 'User Picked', provider: 'zai', group: 'login' },
          { id: 'host/late', name: 'Host Late', provider: 'zai', group: 'login' },
        ],
        current: 'host/late',
        thinking: null,
        availableThinking: ['off', 'medium'],
      }
    })

    const conn = makeConn()
    const baseRequest = (conn.request as unknown as (method: string) => Promise<unknown>).bind(conn)
    conn.request = (async (method: string) => {
      if (method === 'model.list' && requested.filter((r) => r.method === 'session.create').length > 0) {
        requested.push({ method, at: Date.now() })
        return contextModelList()
      }
      return baseRequest(method)
    }) as unknown as HostConnection['request']

    render(<Workbench connections={[{ hostId: 'h1', conn }]} />)

    // Open the picker; the borrowed catalog lands async as flat rows.
    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }))
    const option = await screen.findByRole('option', { name: /picked \[zai\]/ }, { timeout: 3000 })
    fireEvent.click(option)

    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))

    await waitFor(() => expect(requested.some((r) => r.method === 'turn.send')).toBe(true), { timeout: 2000 })
    // The late context model.list DID arrive — and the picked model still wins.
    await waitFor(() => expect(contextModelList).toHaveBeenCalled(), { timeout: 3000 })
    await waitFor(
      () => {
        const label = screen.getByRole('button', { name: /^Model:/ }).getAttribute('aria-label') || ''
        expect(label).toMatch(/^Model: (User Picked|user\/picked)$/)
      },
      { timeout: 3000 },
    )
  })

  it('reload restores the last session used on this host (owner UAT 2026-12-10)', async () => {
    seedStore(null, [
      { sessionKey: 'p1/a.jsonl', projectId: 'p1', title: 'A', status: 'idle', updatedAt: 2 },
      { sessionKey: 'p1/b.jsonl', projectId: 'p1', title: 'B', status: 'idle', updatedAt: 1 },
    ])
    vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation((k: unknown) => (k === 'li-web-last-sessions' ? JSON.stringify({ h1: 'p1/b.jsonl' }) : null))
    render(<Workbench connections={[{ hostId: 'h1', conn: makeConn() }]} />)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBe('p1/b.jsonl'))
  })

  it('a remembered session that no longer exists is forgotten and the landing view stays', async () => {
    seedStore(null, [
      { sessionKey: 'p1/a.jsonl', projectId: 'p1', title: 'A', status: 'idle', updatedAt: 2 },
    ])
    vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation((k: unknown) => (k === 'li-web-last-sessions' ? JSON.stringify({ h1: 'p1/gone.jsonl' }) : null))
    const setItem = vi.spyOn(window.localStorage.__proto__, 'setItem')
    render(<Workbench connections={[{ hostId: 'h1', conn: makeConn() }]} />)
    await waitFor(() => expect(setItem).toHaveBeenCalledWith('li-web-last-sessions', '{}'))
    expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull()
  })

  it('an incremental delta before the watchList snapshot does not forget a still-existing session', async () => {
    seedStore(null, [
      { sessionKey: 'p1/a.jsonl', projectId: 'p1', title: 'A', status: 'idle', updatedAt: 2 },
    ])
    useWorkbench.setState((s) => ({ slices: { ...s.slices, h1: { ...s.slices.h1, sessionsLoaded: false } } }) as never)
    // The mount-time watchList snapshot never lands in this test: only the manual
    // setSessions below may mark the snapshot loaded.
    responses = {
      'project.list': () => ({ projects: [] }),
      'session.watchList': () => new Promise(() => {}),
    }
    vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation((k: unknown) => (k === 'li-web-last-sessions' ? JSON.stringify({ h1: 'p1/b.jsonl' }) : null))
    const setItem = vi.spyOn(window.localStorage.__proto__, 'setItem')
    render(<Workbench connections={[{ hostId: 'h1', conn: makeConn() }]} />)
    // Give effects a chance to (incorrectly) run: nothing may be forgotten or restored yet.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toBeTruthy())
    expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBeNull()
    expect(setItem).not.toHaveBeenCalledWith('li-web-last-sessions', '{}')
    // The full snapshot lands with the remembered session present -> restore fires.
    useWorkbench.getState().setSessions('h1', [
      { sessionKey: 'p1/a.jsonl', projectId: 'p1', title: 'A', status: 'idle', updatedAt: 2 },
      { sessionKey: 'p1/b.jsonl', projectId: 'p1', title: 'B', status: 'idle', updatedAt: 1 },
    ] as never)
    await waitFor(() => expect(useWorkbench.getState().slices.h1?.selectedSessionKey).toBe('p1/b.jsonl'))
  })

  it('a model pick resolving after the user switched sessions does not stomp the new session', async () => {
    seedStore(null, [
      { sessionKey: 'p1/a.jsonl', projectId: 'p1', title: 'Alpha', status: 'idle', updatedAt: 2 },
      { sessionKey: 'p1/b.jsonl', projectId: 'p1', title: 'Beta', status: 'idle', updatedAt: 1 },
    ])
    let resolveSet: () => void = () => {}
    responses = {
      'project.list': () => ({ projects: [{ id: 'p1', name: 'P1' }] }),
      'session.watchList': () => ({
        sessions: [
          { sessionKey: 'p1/a.jsonl', projectId: 'p1', title: 'Alpha', status: 'idle', updatedAt: 2 },
          { sessionKey: 'p1/b.jsonl', projectId: 'p1', title: 'Beta', status: 'idle', updatedAt: 1 },
        ],
      }),
      'model.list': () => ({
        models: [
          { id: 'openai-codex/gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai-codex', group: 'custom' },
          { id: 'zai/glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'zai', group: 'apiKey' },
        ],
        current: 'openai-codex/gpt-6-luna',
        thinking: 'low',
        availableThinking: ['low', 'high'],
      }),
      'model.set': () => new Promise<void>((resolve) => { resolveSet = resolve }),
      'session.stats': () => ({ context: null, usage: null }),
      'command.list': () => ({ commands: [] }),
      'session.branches': () => ({ branches: [] }),
    }
    render(<Workbench connections={[{ hostId: 'h1', conn: makeConn() }]} />)
    // Open session A through the rail so its landing context (model.list) runs.
    fireEvent.click(screen.getByText('Alpha').closest('button') as HTMLElement)
    await waitFor(() => expect(screen.getByRole('button', { name: /Model: GPT-6 Luna/ })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Model: GPT-6 Luna/ }))
    fireEvent.click(await screen.findByRole('option', { name: /glm-5\.3-flash \[zai\]/ }))
    // User switches to session B (full open + landing) while model.set is in flight.
    fireEvent.click(screen.getByText('Beta').closest('button') as HTMLElement)
    await waitFor(() => expect(screen.getByRole('button', { name: /Model: GPT-6 Luna/ })).toBeTruthy())
    resolveSet()
    // The stale pick must not overwrite B's model after its landing completed.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ }).getAttribute('aria-label') || '').toContain('GPT-6 Luna'))
    expect(screen.getByRole('button', { name: /^Model:/ }).getAttribute('aria-label') || '').not.toContain('GLM 5.3 Flash')
  })
})
