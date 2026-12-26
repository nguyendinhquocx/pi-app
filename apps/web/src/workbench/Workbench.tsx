import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { CommandInfo, BranchInfo, ContextStats, SessionUsage, MethodResult } from '@shared/remote'
import { useWorkbench, activeSlice, activeTimeline, connectStore, forgetLastSession, loadLastSessions } from './workbench-store'
import { openSessionInStore } from './workbench-store'
import { fetchOlderPageIfCurrent } from './timeline-store'
import { latestTurnMeta, mergeModelList } from './session-context'
import { DisconnectedError, RpcRejectedError, type HostConnection } from '../transport/host-connection'
import { PreAdmissionSendError } from './tui-send'
import { rpc } from './workbench-store'
import { SessionRail, type SessionRailActions } from './SessionRail'
import { Timeline } from './Timeline'
import { Composer, type ComposerActions } from './Composer'
import { Inspector, downloadExport, type InspectorTab } from './Inspector'
import { ExtensionDialogs } from './ExtensionDialogs'
import { SettingsPanel, loadSettings, type SettingsData } from './SettingsPanel'
import { ShareDialog, isLiveShare } from './ShareDialog'
import { SHARE_CREATE_FEATURE, type ShareSummary } from '@shared/remote'
import { normalizeSessionFileKey } from '@shared/session-file-key'
import type { PreparedAttachment } from '../features/upload'
import { Menu, PanelRightClose, PanelRightOpen, SquarePen } from 'lucide-react'

/**
 * Workbench shell (spec T4 UX contract): host rail → session rail → timeline/composer →
 * inspector. States surface in-place (banner, rail notices, stream indicator) — no modal ever
 * hides a running task or claims a false stop.
 */

export type WorkbenchConnection = { hostId: string; conn: HostConnection }

export type WorkbenchGuest = {
  sessionKey: string
  sessionLabel: string
  mode: 'viewer' | 'operator'
  status?: { kind: string; message?: string }
  passRequired?: boolean
  passValue?: string
  onPassChange?(value: string): void
  onConnectWithPass?(pass: string): void
  onInvalid?(code: string, message?: string): void
  onReconnect?(): void
}

/** Operator host-menu entry event: W5 owns navigation; the settings panel is implemented separately. */
export const OPEN_INSPECTOR_SETTINGS_EVENT = 'li-web-open-inspector-settings'

/** Guest links can be minted only by a paired operator on a host that advertises it. */
const canMintShares = (conn: HostConnection): boolean =>
  conn.hello?.role === 'operator' && !!conn.hello.features?.includes(SHARE_CREATE_FEATURE)

/**
 * `clientCaps: ["tuiInject"]` is declared per request, read from the live hello at call
 * time (spec B2): after a reconnect the fresh hello re-declares automatically, and an
 * old host whose hello lacks the feature makes every send byte-identical legacy.
 */
function tuiInjectCaps(conn: HostConnection): ['tuiInject'] | undefined {
  return conn.online && conn.hello?.features?.includes('tuiInject') ? ['tuiInject'] : undefined
}

/**
 * Caps for one turn.send (UAT2 already-owned routing): the hello-advertised feature wins,
 * but a session KNOWN to be TUI-owned always declares the cap — a stale hello must never
 * demote the send to the worker-init path that fails 'already owned by another process'.
 * The gateway ignores caps when its router is absent, so this is safe on old hosts.
 */
function sendCaps(conn: HostConnection, writerOwnerKind: string | null): ['tuiInject'] | undefined {
  return tuiInjectCaps(conn) ?? (writerOwnerKind === 'tui' ? ['tuiInject'] : undefined)
}

/**
 * Cached exactly-once draft creation (UAT2 review): one record per draft identity
 * (generation token + host). `unknown` = session.create timed out / disconnected
 * mid-flight — the host may have created the session, but with no correlation token
 * the client can never prove WHICH watchList row is its own (another client creating
 * in the same project would look identical), so the draft LOCKS: retries in the same
 * draft fail fast with the locked notice — no adoption, no second create, no
 * model/thinking/send into an unverified session. Leaving the draft discards the
 * record. The record is deleted only on a DEFINITE create failure (host rejected
 * the create, or the request provably never left this client).
 */
type DraftCreateCache = {
  token: number
  hostId: string
  projectId: string | null
  state: 'pending' | 'resolved' | 'unknown'
  sessionKey: string | null
  promise: Promise<string> | null
}

/** Locked-draft failure for a session.create whose outcome could not be verified. */
function createUnknownLockedError(cause?: unknown): PreAdmissionSendError {
  return new PreAdmissionSendError(
    'session.create',
    cause instanceof Error ? cause.message : cause ? String(cause) : 'session.create outcome unknown',
    true,
  )
}

/** A create failure is definite only when the host rejected it or it never left the client. */
function isDefiniteCreateFailure(e: unknown): boolean {
  if (e instanceof RpcRejectedError) return true
  if (e instanceof DisconnectedError) return e.beforeSend
  return false
}

function asPreAdmission(phase: string, e: unknown): PreAdmissionSendError {
  return new PreAdmissionSendError(phase, e instanceof Error ? e.message : String(e))
}

const FOCUSABLE_SELECTOR = 'a[href],button:not([disabled]):not([tabindex="-1"]),input:not([disabled]):not([tabindex="-1"]),select:not([disabled]):not([tabindex="-1"]),textarea:not([disabled]):not([tabindex="-1"]),[tabindex]:not([tabindex="-1"])'

function trapTabKey(event: KeyboardEvent, container: HTMLElement | null): void {
  if (event.key !== 'Tab' || !container) return
  const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  if (focusable.length === 0) {
    event.preventDefault()
    return
  }
  const activeIndex = focusable.indexOf(document.activeElement as HTMLElement)
  if (activeIndex === -1) {
    event.preventDefault()
    ;(event.shiftKey ? focusable[focusable.length - 1] : focusable[0])?.focus()
  } else if (event.shiftKey && activeIndex === 0) {
    event.preventDefault()
    focusable[focusable.length - 1].focus()
  } else if (!event.shiftKey && activeIndex === focusable.length - 1) {
    event.preventDefault()
    focusable[0].focus()
  }
}

export function Workbench({ connections, hostPicker, guest }: { connections: WorkbenchConnection[]; hostPicker?: ReactNode; guest?: WorkbenchGuest }) {
  const guestMode = !!guest
  const guestSessionKey = guest?.sessionKey
  const guestSessionLabel = guest?.sessionLabel
  const guestReadOnly = guest?.mode === 'viewer'
  const slices = useWorkbench((s) => s.slices)
  const activeHostId = useWorkbench((s) => s.activeHostId)
  const setActiveHost = useWorkbench((s) => s.setActiveHost)
  const setSessions = useWorkbench((s) => s.setSessions)
  const notice = useWorkbench((s) => s.notice)

  const [settings, setSettings] = useState<Record<string, SettingsData>>({})
  const [hostStatuses, setHostStatuses] = useState<Record<string, { appVersion: string; sdkVersion: string }>>({})
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('terminal')
  const [reviewDiff, setReviewDiff] = useState<MethodResult<'review.diff'> | null>(null)
  const [branches, setBranches] = useState<BranchInfo[]>([])
  const [files, setFiles] = useState<{ path: string; kind: string }[]>([])
  const [commands, setCommands] = useState<CommandInfo[]>([])
  const [models, setModels] = useState<{ id: string; name: string; provider?: string; group?: string }[]>([])
  const [sessionMeta, setSessionMeta] = useState<{ model: string | null; thinking: string | null; thinkingLevels: string[]; context: ContextStats | null; usage: SessionUsage | null }>({ model: null, thinking: null, thinkingLevels: [], context: null, usage: null })
  // Model picked on the new-session view (host/project-level choice); applied to the freshly
  // created session before its first turn (owner UAT R4: the picker was empty there).
  const [newSessionModel, setNewSessionModel] = useState<string | null>(null)
  // Draft-session pickers (UAT2): model/thinking chosen before the first send exists only
  // locally; they are applied to the created session just before its first turn.
  const [draftThinking, setDraftThinking] = useState<string | null>(null)
  const [draftThinkingLevels, setDraftThinkingLevels] = useState<string[]>([])
  // Exactly-once draft creation: the in-flight/completed session.create for the current
  // draft is cached here so Enter/click spam (or a send retry after a post-create failure)
  // can never mint a second host session for one draft. Cleared only on a definite create
  // failure and whenever the draft is left (host/session change / '+' replacement).
  const draftCreateRef = useRef<DraftCreateCache | null>(null)
  // Draft generation token (UAT2 review): captured at submit, bumped whenever the draft
  // is left or replaced (session/host change, '+'). Async completions (ack-driven select,
  // picker/meta writes) may only touch the CURRENT view when their token still matches —
  // a stale draft ack must never yank the user out of a newer draft/session.
  const draftGenerationRef = useRef(0)
  // Reactive mirror of the draft generation: '+' while already in a draft changes no
  // sessionKey, so the ref bump alone would neither re-render nor remount the draft
  // Composer (it kept draft A's text/errors alive into draft B). The draft Composer
  // is keyed by host + this generation, so every '+' mounts a fresh instance.
  const [draftGeneration, setDraftGeneration] = useState(0)
  const bumpDraftGeneration = useCallback(() => {
    draftGenerationRef.current += 1
    setDraftGeneration(draftGenerationRef.current)
  }, [])
  // Last model the user picked, PER SESSION (SPEC T5 P2-5): a late context model.list must
  // not overwrite it. Session-scoped so the landing session-selection effect (which resets
  // transient state) cannot clear the pick before the late context response lands.
  const modelUserOverrideRef = useRef<{ sk: string; modelId: string } | null>(null)
  // Monotonic sequence for model picks: late/stale model.set|list responses (session or
  // host switched mid-flight, two picks racing) must not write into the current view.
  const modelPickSeqRef = useRef(0)
  const [mobileSessionListOpen, setMobileSessionListOpen] = useState(false)
  const [layout, setLayout] = useState<WorkbenchLayout>(loadLayout)
  // Mount the Inspector lazily the first time it is opened, then keep it in the tree while
  // collapsed. CSS hides the closed panel; preserving the component preserves its remote PTY.
  const [inspectorMounted, setInspectorMounted] = useState(layout.inspectorOpen)
  const [viewportWidth, setViewportWidth] = useState(() => typeof window === 'undefined' ? 1280 : window.innerWidth)
  const layoutWidths = useMemo(() => resolveWorkbenchWidths(layout, viewportWidth), [layout, viewportWidth])
  const inspectorIsModal = viewportWidth <= MOBILE_BREAKPOINT || (viewportWidth < TABLET_WIDE_BREAKPOINT && layout.railOpen)
  const mobileToggleRef = useRef<HTMLButtonElement | null>(null)
  const inspectorToggleRef = useRef<HTMLButtonElement | null>(null)
  const historyGeneration = useRef(0)
  const restoreAttemptedRef = useRef<Set<string>>(new Set())
  const guestOpenedConnectionRef = useRef<HostConnection | null>(null)
  const guestCursorRef = useRef<{ epoch: string; seq: number } | null>(null)
  const sessionContextGeneration = useRef(0)
  const wiredHosts = useRef(new Map<string, HostConnection>())
  const hostStatusLoading = useRef(new Set<string>())

  const active = activeHostId ? connections.find((c) => c.hostId === activeHostId) ?? null : null
  const slice = activeSlice(useWorkbench.getState()) ?? (activeHostId ? slices[activeHostId] ?? null : null)
  const sessionKey = slice?.selectedSessionKey ?? null
  // UAT2 identity guard: the timeline handed to the view must be stamped for the selected
  // session. A late/mismatched load for the previous session (or a payload naming another
  // session) must never render under the new selection — the loading branch covers the gap.
  const rawTimeline = activeTimeline(useWorkbench.getState())
  // UAT3 hardening: render ONLY a timeline stamped for the selected session. The
  // old `sessionKey == null` pass-through let an unstamped/reset timeline from a
  // previous view render under the new selection; snapshots always stamp
  // (applyOpenResult), so an unstamped record means "not this session's data yet".
  const timeline =
    rawTimeline &&
    normalizeSessionFileKey(rawTimeline.sessionKey ?? '') === normalizeSessionFileKey(sessionKey ?? '') &&
    sessionKey
      ? rawTimeline
      : null
  // Optimistic user echo (owner UAT 2026-12-07): render the prompt immediately while
  // turn.send is in flight; cleared when the host-projected turn with the same text lands.
  // Keyed by host + session (or draft generation while no session exists yet): the echo is
  // rendered ONLY for its own identity, so switching sessions can never leak the previous
  // session's text into the new timeline (UAT2 review P1). A draft echo is re-keyed to the
  // created session once session.create resolves.
  const [pendingEcho, setPendingEcho] = useState<{
    text: string
    nonce: number
    hostId: string
    sessionKey: string | null
    draftToken: number | null
  } | null>(null)
  const echoMatchesCurrent = !!pendingEcho &&
    pendingEcho.hostId === (activeHostId ?? '') &&
    (sessionKey
      ? pendingEcho.sessionKey !== null && normalizeSessionFileKey(pendingEcho.sessionKey) === normalizeSessionFileKey(sessionKey)
      : pendingEcho.sessionKey === null && pendingEcho.draftToken === draftGenerationRef.current)
  useEffect(() => {
    if (!pendingEcho || !timeline || !echoMatchesCurrent) return
    if (timeline.turns.some((t) => t.user.text === pendingEcho.text)) setPendingEcho(null)
  }, [timeline, pendingEcho, echoMatchesCurrent])
  const selectedSummary = useMemo(
    () => slice?.sessions?.find((s) => s.sessionKey === sessionKey) ?? null,
    [slice, sessionKey],
  )
  // Writer-owner routing fact (spec C/T8, UAT2): poll session.writerOwners on session open
  // and whenever sessions.update refreshes the selected row (updatedAt changes). This is no
  // longer a display hint (the composer chip is gone) — it decides whether sends must ride
  // the gateway TUI lane. Old hosts reject the method; the catch leaves the kind null.
  const [writerOwnerKind, setWriterOwnerKind] = useState<string | null>(null)
  const selectedUpdatedAt = selectedSummary?.updatedAt ?? null
  useEffect(() => {
    if (!active || !sessionKey) {
      setWriterOwnerKind(null)
      return
    }
    let cancelled = false
    rpc(active.conn, 'session.writerOwners', { sessionKey })
      .then((r) => { if (!cancelled) setWriterOwnerKind(r.kind) })
      .catch(() => { if (!cancelled) setWriterOwnerKind(null) })
    return () => { cancelled = true }
    // slice.state in deps: a reconnect re-hellos, so re-poll with the fresh feature set.
    // slice.sessions: every sessions.update merge yields a new array, re-polling the hint.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.hostId, sessionKey, selectedUpdatedAt, slice?.sessions, slice?.state])

  useEffect(() => {
    // These details belong to one host/session; never let a fast host switch flash stale
    // model, usage, branch, review or command data from the previous namespace.
    setSessionMeta({ model: null, thinking: null, thinkingLevels: [], context: null, usage: null })
    // Drop the model pick ONLY when moving to a DIFFERENT session — the landing flow selects
    // the very session the pick was applied to, and its late context response still needs it.
    if (modelUserOverrideRef.current && modelUserOverrideRef.current.sk !== sessionKey) {
      modelUserOverrideRef.current = null
    }
    setNewSessionModel(null)
    setDraftThinking(null)
    setDraftThinkingLevels([])
    // Leaving the draft (host/session change) invalidates its generation token: any
    // in-flight draft send completing later must not select/write into the new view.
    bumpDraftGeneration()
    draftCreateRef.current = null
    setBranches([])
    setCommands([])
    setModels([])
    setReviewDiff(null)
  }, [activeHostId, sessionKey, bumpDraftGeneration])

  // Layout preference is device-local only (spec T2): widths/collapse never reach the host.
  useEffect(() => {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)) } catch { /* private mode */ }
  }, [layout])

  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', updateViewportWidth)
    return () => window.removeEventListener('resize', updateViewportWidth)
  }, [])

  useEffect(() => {
    if (guestMode) return
    const openSettings = () => {
      setInspectorTab('settings')
      setInspectorMounted(true)
      setLayout((current) => ({ ...current, inspectorOpen: true }))
    }
    window.addEventListener(OPEN_INSPECTOR_SETTINGS_EVENT, openSettings)
    return () => window.removeEventListener(OPEN_INSPECTOR_SETTINGS_EVENT, openSettings)
  }, [guestMode])

  // Host switch invalidates all outstanding history page requests, even if the user switches
  // away and back to the same session before the old RPC response arrives.
  useEffect(() => { historyGeneration.current += 1 }, [activeHostId])

  useEffect(() => {
    if (viewportWidth > MOBILE_BREAKPOINT) setMobileSessionListOpen(false)
  }, [viewportWidth])

  // Mobile session drawer: trap focus while modal; Escape, scrim and focus return all work.
  useEffect(() => {
    if (!mobileSessionListOpen || viewportWidth > MOBILE_BREAKPOINT) return
    const rail = document.getElementById('session-rail')
    rail?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMobileSessionListOpen(false)
      } else {
        trapTabKey(event, rail)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (window.innerWidth <= MOBILE_BREAKPOINT) mobileToggleRef.current?.focus()
    }
  }, [mobileSessionListOpen, viewportWidth])

  // Inspector becomes a modal sheet/overlay only where the CSS overlays the center pane.
  useEffect(() => {
    if (!layout.inspectorOpen) return
    const panel = document.getElementById('workbench-inspector')
    if (inspectorIsModal) panel?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setLayout((current) => ({ ...current, inspectorOpen: false }))
      } else if (inspectorIsModal) {
        trapTabKey(event, panel)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      inspectorToggleRef.current?.focus()
    }
  }, [layout.inspectorOpen, inspectorIsModal])

  // Wire each live host once; listeners stay host-scoped so session paths never merge.
  useEffect(() => {
    for (const item of connections) {
      if (wiredHosts.current.get(item.hostId) === item.conn) continue
      // Guest endpoint failover may replace a failed connection for the same host. Rebind
      // without discarding the already-rendered session timeline/cursor.
      connectStore(item.conn, item.hostId)
      useWorkbench.getState().setConnState(item.hostId, item.conn.state, item.conn.errorDetail)
      if (item.conn.hello) useWorkbench.getState().setSessionInfo(item.hostId, { role: item.conn.hello.role, ownerProtocol: item.conn.hello.ownerProtocol ?? null })
      wiredHosts.current.set(item.hostId, item.conn)
    }
    for (const hostId of [...wiredHosts.current.keys()]) {
      if (!connections.some((item) => item.hostId === hostId)) {
        useWorkbench.getState().resetHost(hostId)
        wiredHosts.current.delete(hostId)
      }
    }
  }, [connections])

  // Host restore (owner UAT R3/R4): the saved host wins as soon as its connection object
  // exists — hosts connect asynchronously, so a fast first host must never win by race.
  // A deliberate user choice is never yanked; only an auto fallback is replaced.
  // activeHostId stays in deps so forgetting the active host re-triggers the fallback.
  const autoFallbackRef = useRef<string | null>(null)
  useEffect(() => {
    if (connections.length === 0) return
    if (guestMode) {
      if (activeHostId !== connections[0].hostId) setActiveHost(connections[0].hostId)
      return
    }
    let saved: string | null = null
    try { saved = localStorage.getItem(LAST_HOST_KEY) } catch { /* private mode */ }
    const savedMatch = saved ? connections.find((c) => c.hostId === saved) : undefined
    const current = useWorkbench.getState().activeHostId
    if (savedMatch) {
      if (!current || current === autoFallbackRef.current) setActiveHost(savedMatch.hostId)
      return
    }
    if (!current) {
      autoFallbackRef.current = connections[0].hostId
      setActiveHost(connections[0].hostId)
    }
  }, [activeHostId, connections, guestMode, setActiveHost])

  // Model picker on the new-session view: model.list needs a sessionKey, so borrow the first
  // one (same trick as the terminal) — the catalog is host/project-level in practice.
  // slice?.sessions identity in deps: the watch-list lands asynchronously after mount.
  // Stale-response guards mirror refreshSessionContext: a host switch (which does not bump
  // the session generation) must still discard an in-flight foreign catalog (GLM/Luna/Gemini R4).
  useEffect(() => {
    if (guestMode || sessionKey || !active || models.length > 0) return
    const borrowed = slice?.sessions?.[0]?.sessionKey
    if (!borrowed) return
    const requestHostId = active.hostId
    const generation = sessionContextGeneration.current
    void rpc(active.conn, 'model.list', { sessionKey: borrowed }).then((r) => {
      if (generation !== sessionContextGeneration.current) return
      const current = useWorkbench.getState()
      if (current.activeHostId !== requestHostId) return
      if (current.slices[requestHostId]?.selectedSessionKey) return
      setModels(r.models.map((m) => ({ id: m.id, name: m.name ?? m.id, provider: m.provider, group: m.group })))
      setDraftThinkingLevels(r.availableThinking ?? [])
    }).catch(() => undefined)
  }, [guestMode, sessionKey, active, models.length, slice?.sessions])

  const refreshSessionContext = useCallback(
    async (conn: HostConnection, hostId: string, sk: string, generation: number) => {
      const stillSelected = (): boolean => {
        const current = useWorkbench.getState()
        return generation === sessionContextGeneration.current && current.activeHostId === hostId && current.slices[hostId]?.selectedSessionKey === sk
      }
      // SPEC T5: the four landing RPCs run in parallel — the first turn must not wait for
      // the slowest one (command.list walks the fs on the host). Per-section failures stay
      // empty; the rail shows the error banner.
      const pickSeqAtStart = modelPickSeqRef.current
      const [statsR, cmdsR, modelsR, branchesR] = await Promise.allSettled([
        rpc(conn, 'session.stats', { sessionKey: sk }),
        // Guest scope deliberately excludes command.list (project-wide catalog). The
        // composer gets no host commands in guest mode; slash command text stays local.
        guestMode ? Promise.resolve({ commands: [] as CommandInfo[] }) : rpc(conn, 'command.list', { sessionKey: sk }),
        rpc(conn, 'model.list', { sessionKey: sk }),
        rpc(conn, 'session.branches', { sessionKey: sk }),
      ])
      if (!stillSelected()) return
      // Host catalogs may return slash-prefixed names (`/kaneo-card`); the Web composer owns
      // the single displayed slash, so strip leading slashes once at this boundary
      // (SPEC-2026-11-27-li-kaneo-card-command).
      if (cmdsR.status === 'fulfilled') {
        setCommands(cmdsR.value.commands.map((c) => ({ ...c, name: c.name.replace(/^\/+/, '') })))
      } else {
        setCommands([])
      }
      if (statsR.status === 'fulfilled') {
        const stats = statsR.value
        setSessionMeta((m) => ({ ...m, context: stats.context, usage: stats.usage ?? null }))
      }
      if (modelsR.status === 'fulfilled') {
        const modelsResult = modelsR.value
        // A late model.list must not stomp a model the user just picked (Gemini P2-5):
        // any context response for THIS session arriving after the explicit pick keeps the
        // pick. If the pick happened AFTER this landing request started, its response
        // predates the post-pick refresh — skip the merge entirely so stale thinking
        // levels cannot overwrite the new model's catalog.
        const override = modelUserOverrideRef.current
        const pickMovedDuringLanding = Boolean(override && override.sk === sk && modelPickSeqRef.current !== pickSeqAtStart)
        if (!pickMovedDuringLanding) {
          setSessionMeta((m) =>
            mergeModelList(m, modelsResult, override && override.sk === sk ? { modelId: override.modelId } : null),
          )
        }
        setModels(modelsResult.models.map((m) => ({ id: m.id, name: m.name ?? m.id, provider: m.provider, group: m.group })))
      }
      if (branchesR.status === 'fulfilled') {
        setBranches(branchesR.value.branches)
      }
    },
    [guestMode],
  )

  const openSession = useCallback(
    async (conn: HostConnection, hostId: string, sk: string, cursor?: { epoch: string; seq: number }) => {
      const contextGeneration = ++sessionContextGeneration.current
      // Reopening the same session can restore the same first anchor; use a generation token so
      // page responses from the previous open still cannot append after that reopen.
      historyGeneration.current += 1
      const previous = useWorkbench.getState().slices[hostId]?.selectedSessionKey
      if (previous && previous !== sk) void conn.closeSession(previous).catch(() => undefined)
      useWorkbench.getState().selectSession(hostId, sk)
      try {
        const session = useWorkbench.getState().slices[hostId]?.sessions?.find((item) => item.sessionKey === sk)
        if (session) useWorkbench.getState().selectProject(hostId, session.projectId)
        const opened = await openSessionInStore(conn, hostId, sk, cursor)
        if (guestMode && sk === guestSessionKey && opened.current) {
          guestCursorRef.current = { epoch: opened.result.epoch, seq: opened.result.seq }
          guestOpenedConnectionRef.current = conn
        }
        const current = useWorkbench.getState()
        if (!opened.current || current.activeHostId !== hostId || current.slices[hostId]?.selectedSessionKey !== sk) return
        await refreshSessionContext(conn, hostId, sk, contextGeneration)
      } catch (e) {
        useWorkbench.getState().setNotice('error', e instanceof Error ? e.message : String(e))
        if (guestMode && e instanceof RpcRejectedError) guest?.onInvalid?.(e.rpcError.code, e.rpcError.message)
      }
    },
    [guest?.onInvalid, guestMode, guestSessionKey, refreshSessionContext],
  )

  const [hostShares, setHostShares] = useState<{ hostId: string; shares: ShareSummary[] } | null>(null)
  const [shareTarget, setShareTarget] = useState<{ hostId: string; sessionKey: string; title: string; hadShare: boolean } | null>(null)
  const shareSeqRef = useRef(0)

  // `strict` rethrows after the notice: the draft-send path must treat a failed refresh
  // BEFORE turn.send as a definite pre-admission failure (draft restored) instead of
  // sending into a session list that never landed. Legacy callers keep swallow+notice.
  const refreshSessions = useCallback(
    async (conn: HostConnection, opts?: { strict?: boolean }) => {
      try {
        if (guestSessionKey) {
          // ShareOffer is the sole session authority. Never enumerate projects or watchList
          // in the guest lane; session.open installs its own scoped watch for reconnects.
          const current = useWorkbench.getState().slices[conn.hostId]
          const timeline = current?.timelines[guestSessionKey]
          if (guestOpenedConnectionRef.current !== conn || current?.selectedSessionKey !== guestSessionKey || !timeline) {
            const cursor = guestCursorRef.current && timeline ? { epoch: guestCursorRef.current.epoch, seq: timeline.seq } : undefined
            await openSession(conn, conn.hostId, guestSessionKey, cursor)
          }
          return
        }
        // One unfiltered watch registers every allowed project. Repeated project-specific
        // watchList calls replace the host's watcher scope and silently leave only the last one.
        const [projectResult, watched] = await Promise.all([
          rpc(conn, 'project.list', {}),
          rpc(conn, 'session.watchList', {}),
        ])
        useWorkbench.getState().setProjects(conn.hostId, projectResult.projects)
        setSessions(conn.hostId, watched.sessions)
        // Rail marks piggyback on the session refresh; no extra polling loop.
        if (canMintShares(conn)) {
          const seq = ++shareSeqRef.current
          void conn.request('share.list', {})
            .then((listed) => { if (seq === shareSeqRef.current) setHostShares({ hostId: conn.hostId, shares: listed.shares }) })
            .catch(() => undefined)
        }
      } catch (e) {
        useWorkbench.getState().setNotice('error', e instanceof Error ? e.message : String(e))
        if (opts?.strict) throw e
      }
    },
    [guestSessionKey, openSession, setSessions],
  )

  const activeConnState = activeHostId ? slices[activeHostId]?.state : null
  useEffect(() => {
    if (!active || activeConnState !== 'online') return
    void refreshSessions(active.conn).catch(() => undefined)
  }, [active, activeConnState, refreshSessions])

  // Reconnect recovery (UAT4): a switch whose session.open died with the socket (or raced a
  // drop) leaves the selection with no timeline — the view would sit on "Đang tải phiên…"
  // forever, since afterOnline only reopens sessions the connection still watches and the
  // failed open never landed in the watch set. On each transition INTO online, re-open the
  // selected session when its stamped timeline is missing. Bounded: one attempt per
  // online transition per host+generation; a still-missing timeline retries only after the
  // next drop/reconnect of THAT host. The previous-state guard is keyed BY HOST (UAT4
  // review): a single shared prev state let A(online)→B(already online) swallow B's
  // recovery. It is also keyed by CONNECTION GENERATION: an entry is only written while
  // its host is active, so a host that dropped and reconnected while INACTIVE still
  // carries a frozen 'online' entry from its last active period — same conn object, older
  // generation. That stale entry must not read as continuous online, or switching back
  // would swallow its recovery forever; generation mismatch makes it a fresh transition.
  // Concurrent opens are deduped inside HostConnection.openSessionTracked, so recovery
  // racing afterOnline costs one RPC.
  const prevConnStateByHostRef = useRef(new Map<string, { conn: HostConnection; generation: number; state: string }>())
  useEffect(() => {
    if (!active) return
    const hostId = active.hostId
    // A replaced connection object (re-pair / rebuilt latch) is a NEW connection: its
    // first observed state is a transition even if the same hostId was online before.
    // Same object but a newer onlineGeneration means the socket dropped and reconnected
    // (possibly while this host was inactive, unobserved) — also a fresh transition.
    // Only conn AND generation matching reads as the previously observed state.
    const generation = active.conn.onlineGeneration
    const prevEntry = prevConnStateByHostRef.current.get(hostId)
    const prev = prevEntry && prevEntry.conn === active.conn && prevEntry.generation === generation ? prevEntry.state : null
    prevConnStateByHostRef.current.set(hostId, { conn: active.conn, generation, state: activeConnState ?? 'idle' })
    if (prev === 'online' || activeConnState !== 'online' || !sessionKey) return
    const stamped = useWorkbench.getState().slices[hostId]?.timelines[sessionKey]
    const hasTimeline = !!stamped && normalizeSessionFileKey(stamped.sessionKey ?? '') === normalizeSessionFileKey(sessionKey)
    if (!hasTimeline) void openSession(active.conn, hostId, sessionKey)
  }, [active, activeConnState, sessionKey, openSession])

  useEffect(() => {
    if (guestMode) return
    for (const item of connections) {
      if (!item.conn.online || hostStatuses[item.hostId] || hostStatusLoading.current.has(item.hostId)) continue
      hostStatusLoading.current.add(item.hostId)
      void rpc(item.conn, 'host.status', {}).then((status) => {
        setHostStatuses((current) => ({ ...current, [item.hostId]: { appVersion: status.appVersion, sdkVersion: status.sdkVersion } }))
      }).catch(() => undefined).finally(() => hostStatusLoading.current.delete(item.hostId))
    }
  }, [connections, guestMode, hostStatuses, slices])

  const refreshFiles = useCallback(async (conn: HostConnection, sk: string, path = '.') => {
    const result = await rpc(conn, 'file.list', { sessionKey: sk, path })
    setFiles(result.entries.map((entry) => ({ path: entry.path, kind: entry.dir ? 'dir' : 'file' })))
  }, [])

  useEffect(() => {
    if (guestMode || !active || !sessionKey) {
      setFiles([])
      return
    }
    void refreshFiles(active.conn, sessionKey).catch(() => setFiles([]))
  }, [active, guestMode, sessionKey, refreshFiles])

  // Restore the last session used on this host after a reload (owner UAT 2026-12-10):
  // once per host per mount, only when that session still exists in the loaded list;
  // a remembered session that no longer exists is forgotten, leaving the landing view.
  useEffect(() => {
    if (guestMode || !active || sessionKey) return
    const hostId = active.hostId
    if (restoreAttemptedRef.current.has(hostId)) return
    const sliceNow = useWorkbench.getState().slices[hostId]
    // Only a completed watchList snapshot proves anything about existence: incremental
    // sessions.update deltas may arrive first and must not trigger restore-or-forget.
    if (sliceNow?.state !== 'online' || !sliceNow.sessionsLoaded) return
    restoreAttemptedRef.current.add(hostId)
    const last = loadLastSessions()[hostId]
    if (!last) return
    if (sliceNow.sessions.some((s) => s.sessionKey === last)) {
      void openSession(active.conn, hostId, last)
    } else {
      forgetLastSession(hostId, last)
    }
  }, [active, guestMode, sessionKey, slice?.state, slice?.sessions, openSession])

  // Single local-draft entry shared by every create surface (rail pencil, topbar
  // compose, slash /new — UAT3 audit): bump the draft generation (invalidating any
  // in-flight draft send/create), drop the cached create, bind to the host/project
  // and clear the selection. Zero host RPCs — session.create happens only on the
  // first real send from inside the draft composer.
  const enterLocalDraft = useCallback(
    (projectId: string) => {
      if (!active) return
      bumpDraftGeneration()
      draftCreateRef.current = null
      if (projectId) useWorkbench.getState().selectProject(active.hostId, projectId)
      useWorkbench.getState().selectSession(active.hostId, null)
    },
    [active, bumpDraftGeneration],
  )

  const mayShare = !guestMode && !!active && canMintShares(active.conn)
  const sharedKeys = useMemo(() => {
    if (!hostShares || hostShares.hostId !== activeHostId) return undefined
    const at = Date.now()
    return new Set(hostShares.shares.filter((share) => isLiveShare(share, at)).map((share) => normalizeSessionFileKey(share.sessionKey)))
  }, [activeHostId, hostShares])
  // The sheet stays bound to the host it was opened on, even if the active host changes.
  const shareHostId = shareTarget?.hostId
  const shareConn = connections.find((c) => c.hostId === shareHostId)?.conn
  const onShares = useCallback((shares: ShareSummary[]) => {
    if (!shareHostId) return
    shareSeqRef.current++
    setHostShares({ hostId: shareHostId, shares })
  }, [shareHostId])
  const closeShare = useCallback(() => {
    setShareTarget(null)
    // The row button that opened the sheet lives in the closed mobile drawer.
    if (window.innerWidth <= MOBILE_BREAKPOINT) setTimeout(() => mobileToggleRef.current?.focus(), 0)
  }, [])

  const railActions: SessionRailActions = useMemo(
    () => ({
      onOpen: (sk) => {
        if (active) void openSession(active.conn, active.hostId, sk)
      },
      onRename: async (sk, title) => {
        if (!active) return
        await rpc(active.conn, 'session.rename', { sessionKey: sk, title })
        await refreshSessions(active.conn)
      },
      onDelete: async (sk) => {
        if (!active) return
        await rpc(active.conn, 'session.delete', { sessionKey: sk })
        forgetLastSession(active.hostId, sk)
        if (sessionKey === sk) useWorkbench.getState().selectSession(active.hostId, null)
        await refreshSessions(active.conn)
      },
      onClone: async (sk) => {
        if (!active) return
        const r = await rpc(active.conn, 'session.clone', { sessionKey: sk })
        await refreshSessions(active.conn)
        await openSession(active.conn, active.hostId, r.sessionKey)
      },
      // UAT2 draft session: '+' only enters the local draft (bound to the current
      // host/project) — NO session.create RPC and no rail row until the first send.
      // Leaving the draft (opening any session) discards it silently; the reset effect
      // on sessionKey clears the draft pickers and the cached create promise.
      onCreate: async (projectId) => {
        enterLocalDraft(projectId)
      },
    }),
    [active, openSession, refreshSessions, sessionKey, enterLocalDraft],
  )

  const timelineActions = useMemo(
    () => ({
      onToolDetail: async (sk: string, toolCallId: string) => {
        if (!active) return ''
        const r = await rpc(active.conn, 'turn.toolDetail', { sessionKey: sk, toolCallId })
        return r.output ?? (r.node.preview ?? r.node.fallbackText)
      },
    }),
    [active],
  )

  const composerActions: ComposerActions = useMemo(
    () => ({
      onSend: async (text, mode, clientMessageId) => {
        if (!active) throw new Error('Chưa chọn host')
        // Capture identity SYNCHRONOUSLY at submit (UAT2 review): host, connection,
        // draft generation token, and project. Async phases below must use these even
        // if the user navigates (project switch, session open, host switch) meanwhile.
        const submitHostId = active.hostId
        const submitConn = active.conn
        const submitToken = draftGenerationRef.current
        const capturedProjectId = slice?.selectedProjectId ?? slice?.projects?.[0]?.id ?? null
        // True only while the submit-time draft is still the current view: same host,
        // same draft generation, still no session selected. Gates ack-driven selection
        // and every local UI write of this send.
        const tokenStillCurrent = (): boolean => {
          const now = useWorkbench.getState()
          return draftGenerationRef.current === submitToken &&
            now.activeHostId === submitHostId &&
            now.slices[submitHostId]?.selectedSessionKey === null
        }
        let echoNonce: number | null = null
        if (mode === 'prompt') {
          const nonce = Date.now()
          echoNonce = nonce
          setPendingEcho({
            text,
            nonce,
            hostId: submitHostId,
            sessionKey: sessionKey ?? null,
            draftToken: sessionKey ? null : submitToken,
          })
          // Safety: a failed send never matches a host turn — retire the echo after 20s
          // (the composer error line stays visible regardless).
          window.setTimeout(() => setPendingEcho((cur) => (cur?.nonce === nonce ? null : cur)), 20000)
        }
        if (!sessionKey) {
          // Landing draft (UAT2): the first message creates the session exactly once, then
          // sends. The create record is cached in draftCreateRef keyed by draft token +
          // host — Enter/click spam and retries reuse it instead of minting a second host
          // session for one draft. Every failure BEFORE turn.send is a definite
          // pre-admission failure (PreAdmissionSendError): the turn was never admitted,
          // so the composer restores the draft text. turn.send-phase errors pass through
          // untouched (their ambiguity rules are unchanged).
          let cache = draftCreateRef.current
          if (!cache || cache.token !== submitToken || cache.hostId !== submitHostId) {
            const rec: DraftCreateCache = {
              token: submitToken,
              hostId: submitHostId,
              projectId: capturedProjectId,
              state: 'pending',
              sessionKey: null,
              promise: null,
            }
            draftCreateRef.current = rec
            cache = rec
            rec.promise = (async (): Promise<string> => {
              let projects: MethodResult<'project.list'>
              try {
                projects = await rpc(submitConn, 'project.list', {})
              } catch (e) {
                // Create never attempted: definite — drop the record so a retry may create.
                if (draftCreateRef.current === rec) draftCreateRef.current = null
                throw asPreAdmission('project.list', e)
              }
              // Captured project wins even if the user switched projects while the list
              // was in flight; only an unselected draft falls back to the first project.
              const projectId = capturedProjectId ?? projects.projects[0]?.id
              if (!projectId) {
                if (draftCreateRef.current === rec) draftCreateRef.current = null
                throw new PreAdmissionSendError('session.create', 'Host chưa có project khả dụng để tạo phiên.')
              }
              rec.projectId = projectId
              try {
                const created = await rpc(submitConn, 'session.create', { projectId })
                rec.state = 'resolved'
                rec.sessionKey = created.sessionKey
                return created.sessionKey
              } catch (e) {
                if (isDefiniteCreateFailure(e)) {
                  // Delete the cache ONLY on definite create failure.
                  if (draftCreateRef.current === rec) draftCreateRef.current = null
                } else {
                  // Timeout/disconnect: outcome unknown — keep the record so every
                  // retry in this draft stays locked. The host may have created a
                  // session, but no watchList row can be proven ours (no correlation
                  // token), so adoption is forbidden outright — NEVER send into a
                  // guessed session and never mint a blind second create either.
                  rec.state = 'unknown'
                  throw createUnknownLockedError(e)
                }
                throw asPreAdmission('session.create', e)
              }
            })()
          }
          // Locked draft: a previous create in THIS draft ended unknown. Stay blocked
          // before any RPC — no watchList adoption, no second create, no picker
          // application, no turn.send. The lock clears only when the draft is left
          // (generation bump + cache clear in onCreate / the sessionKey reset effect).
          if (cache.state === 'unknown') throw createUnknownLockedError()
          let createdKey: string
          try {
            createdKey = cache.state === 'resolved' && cache.sessionKey
              ? cache.sessionKey
              : await cache.promise!
          } catch (e) {
            if (e instanceof PreAdmissionSendError) throw e
            // A promise rejected outside the typed paths above (e.g. a concurrent
            // sharer observes the unknown outcome): once unknown, always locked.
            // (Widened live read: TS narrows cache.state on the checks above.)
            const liveState: string = cache.state
            if (liveState === 'unknown') throw createUnknownLockedError(e)
            throw asPreAdmission('session.create', e)
          }
          // Re-key the draft echo to its created session (render guard does the rest).
          if (echoNonce !== null) {
            const nonce = echoNonce
            setPendingEcho((cur) => (cur?.nonce === nonce ? { ...cur, sessionKey: createdKey } : cur))
          }
          if (newSessionModel) {
            // Apply the picked model BEFORE the session opens/context refreshes, otherwise the UI
            // flashes the host default model (Gemini R4). model.set only needs the session
            // to exist in the host registry — no session.open required.
            try {
              await rpc(submitConn, 'model.set', { sessionKey: createdKey, modelId: newSessionModel })
            } catch (e) {
              throw asPreAdmission('model.set', e)
            }
            if (tokenStillCurrent()) {
              modelUserOverrideRef.current = { sk: createdKey, modelId: newSessionModel }
              setSessionMeta((m) => ({ ...m, model: newSessionModel }))
              setNewSessionModel(null)
            }
          }
          if (draftThinking) {
            try {
              await rpc(submitConn, 'thinking.set', { sessionKey: createdKey, level: draftThinking })
            } catch (e) {
              throw asPreAdmission('thinking.set', e)
            }
            if (tokenStillCurrent()) setSessionMeta((m) => ({ ...m, thinking: draftThinking }))
          }
          // SPEC T5: the watch list must land before the first send (the timeline keys off
          // sessionKey). The history preload runs in parallel with the send WITHOUT
          // selecting the session (UAT2): selection switches only after the send acks, so a
          // create/send failure leaves the landing composer mounted with its draft intact
          // instead of stranding the user in an opened-but-unsent session.
          try {
            await refreshSessions(submitConn, { strict: true })
          } catch (e) {
            throw asPreAdmission('refreshSessions', e)
          }
          const caps = sendCaps(submitConn, writerOwnerKind)
          const sendPromise = rpc(submitConn, 'turn.send', { sessionKey: createdKey, text, mode: 'prompt', clientMessageId, ...(caps ? { clientCaps: caps } : {}) })
          void openSessionInStore(submitConn, submitHostId, createdKey).catch(() => undefined)
          const outcome = await sendPromise
          // Acked: enter the session only if THIS draft is still the current view —
          // same generation token, same host, still unselected. A stale ack (user opened
          // another session / started a newer draft and is typing) must never yank.
          if (tokenStillCurrent()) {
            await openSession(submitConn, submitHostId, createdKey).catch(() => undefined)
          }
          return outcome
        }
        const caps = sendCaps(active.conn, writerOwnerKind)
        const send = () => rpc(active.conn, 'turn.send', { sessionKey, text, mode, clientMessageId, ...(caps ? { clientCaps: caps } : {}) })
        try {
          return await send()
        } catch (e) {
          // Definitive pre-admission rejection only: a typed not_found naming the missing
          // session (host registry dropped it on restart). Substring matches on other
          // errors — unknown_state, transport failures — must NEVER enter this branch.
          const isNoSession = e instanceof RpcRejectedError &&
            e.rpcError.code === 'not_found' &&
            /session/i.test(e.rpcError.message)
          if (!isNoSession) throw e
          await openSession(active.conn, active.hostId, sessionKey)
          return send()
        }
      },
      onAbort: async () => {
        if (!active || !sessionKey) throw new Error('Chưa chọn phiên')
        const caps = sendCaps(active.conn, writerOwnerKind)
        return rpc(active.conn, 'turn.abort', { sessionKey, ...(caps ? { clientCaps: caps } : {}) })
      },
      onDequeue: async () => {
        if (!active || !sessionKey) throw new Error('Chưa chọn phiên')
        const r = await rpc(active.conn, 'turn.dequeue', { sessionKey })
        return r.restored
      },
      onFileSearch: async (query) => {
        if (!active || !sessionKey) return []
        const r = await rpc(active.conn, 'file.search', { sessionKey, query })
        return r.entries.map((e) => ({ path: e.path }))
      },
      onAttach: async (att: PreparedAttachment) => {
        if (!active || !sessionKey) throw new Error('Chưa chọn phiên')
        return rpc(active.conn, 'attachment.upload', {
          name: att.name,
          mime: att.mime,
          data: att.base64,
        })
      },
    }),
    [active, sessionKey, openSession, refreshSessions, slice?.selectedProjectId, slice?.projects, newSessionModel, draftThinking, writerOwnerKind],
  )

  const inspectorProps = {
    // Terminal chỉ cần một sessionKey hợp lệ để host resolve project (PTY là host-level);
    // ở phiên mới mới ta mượn session đầu trong slice để terminal mở được ngay (owner UAT R3).
    sessionKey: sessionKey ?? slice?.sessions?.[0]?.sessionKey ?? '',
    tab: inspectorTab,
    onTab: setInspectorTab,
    reviewDiff,
    onLoadDiff: async (scope: 'git' | 'turn', path?: string) => {
      if (!active || !sessionKey) return
      const d = await rpc(active.conn, 'review.diff', { sessionKey, scope, ...(path ? { path } : {}) })
      setReviewDiff(d)
    },
    files,
    onListFiles: async (path: string) => {
      if (!active || !sessionKey) return
      const result = await rpc(active.conn, 'file.list', { sessionKey, path })
      setFiles(result.entries.map((entry) => ({ path: entry.path, kind: entry.dir ? 'dir' : 'file' })))
    },
    onReadFile: async (path: string) => {
      if (!active) return ''
      const r = await rpc(active.conn, 'file.read', { sessionKey: sessionKey ?? '', path })
      return r.content
    },
    onCreateFile: async (path: string, dir: boolean) => {
      if (!active || !sessionKey) return
      await rpc(active.conn, 'file.create', { sessionKey, path, dir })
      const parent = path.replace(/\\/g, '/').split('/').slice(0, -1).join('/') || '.'
      await refreshFiles(active.conn, sessionKey, parent)
    },
    onRenameFile: async (path: string, newName: string) => {
      if (!active || !sessionKey) return
      await rpc(active.conn, 'file.rename', { sessionKey, path, newName })
      const parent = path.replace(/\\/g, '/').split('/').slice(0, -1).join('/') || '.'
      await refreshFiles(active.conn, sessionKey, parent)
    },
    stats: { context: sessionMeta.context, usage: sessionMeta.usage },
    branches,
    onSwitchBranch: async (leafId: string) => {
      if (!active || !sessionKey) return
      await rpc(active.conn, 'session.switchBranch', { sessionKey, leafId })
      await openSession(active.conn, active.hostId, sessionKey)
    },
    onAgentSteer: async (text: string) => {
      if (!active || !sessionKey) return
      const caps = sendCaps(active.conn, writerOwnerKind)
      await rpc(active.conn, 'turn.send', { sessionKey, text, mode: 'steer', clientMessageId: webMessageId(), ...(caps ? { clientCaps: caps } : {}) })
    },
    onAgentAbort: async () => {
      if (!active || !sessionKey) return
      const caps = sendCaps(active.conn, writerOwnerKind)
      await rpc(active.conn, 'turn.abort', { sessionKey, ...(caps ? { clientCaps: caps } : {}) })
    },
    onAgentResume: async (text: string) => {
      if (!active || !sessionKey) return
      const caps = sendCaps(active.conn, writerOwnerKind)
      await rpc(active.conn, 'turn.send', { sessionKey, text, mode: 'followUp', clientMessageId: webMessageId(), ...(caps ? { clientCaps: caps } : {}) })
    },
    conn: active?.conn ?? null,
    onExport: (format: 'markdown' | 'html') => {
      if (timeline) downloadExport(format, selectedSummary?.title ?? 'session', timeline.turns)
    },
    timelineTurns: timeline?.turns ?? [],
    sessionTitle: selectedSummary?.title ?? 'session',
    settingsPanel: active && sessionKey ? (
      <div className="settings-panel-wrap">
        <SettingsPanel
          hostId={active.hostId}
          conn={active.conn}
          sessionKey={sessionKey}
          data={settings[active.hostId] ?? null}
          hostVersions={connections.map((c) => ({
            hostId: c.hostId,
            appVersion: hostStatuses[c.hostId]?.appVersion ?? c.conn.hello?.version ?? '?',
            sdkVersion: hostStatuses[c.hostId]?.sdkVersion ?? '?',
          }))}
          onDataRefresh={async () => {
            const data = await loadSettings(active.conn, sessionKey)
            setSettings((s) => ({ ...s, [active.hostId]: data }))
          }}
        />
        <div className="settings-actions">
          <button
            onClick={() => {
              void (async () => {
                const data = await loadSettings(active.conn, sessionKey)
                setSettings((s) => ({ ...s, [active.hostId]: data }))
              })()
            }}
          >
            Tải settings
          </button>
        </div>
      </div>
    ) : undefined,
  }

  if (connections.length === 0) {
    return <div className="workbench-empty">Chưa ghép nối host nào — ghép nối từ LiX desktop để bắt đầu.</div>
  }

  const guestPassRetry = guest?.passRequired ? (
    <form onSubmit={(event) => { event.preventDefault(); if (guest.passValue) guest.onConnectWithPass?.(guest.passValue) }} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
      <label htmlFor="guest-retry-pass">Mật khẩu chia sẻ</label>
      <input id="guest-retry-pass" type="password" autoComplete="current-password" value={guest.passValue ?? ''} onChange={(event) => guest.onPassChange?.(event.target.value)} style={{ minHeight: 40 }} />
      <button type="submit" disabled={!guest.passValue}>Kết nối</button>
    </form>
  ) : null

  return (
    <div className="workbench">
      <div className="workbench-topbar">
        {!guestMode && <button
          ref={mobileToggleRef}
          className="mobile-session-toggle"
          aria-label={mobileSessionListOpen ? 'Đóng danh sách phiên' : 'Mở danh sách phiên'}
          aria-controls="session-rail"
          aria-expanded={mobileSessionListOpen}
          title={mobileSessionListOpen ? 'Đóng danh sách phiên' : 'Mở danh sách phiên'}
          onClick={() => {
            setLayout((l) => ({ ...l, inspectorOpen: false }))
            setMobileSessionListOpen((open) => !open)
          }}
        >
          <Menu size={18} aria-hidden="true" />
        </button>}
        {!guestMode && <button
          className="rail-toggle"
          aria-label={layout.railOpen ? 'Thu gọn danh sách phiên' : 'Mở danh sách phiên'}
          aria-controls="session-rail"
          aria-expanded={layout.railOpen}
          title={layout.railOpen ? 'Thu gọn danh sách phiên' : 'Mở danh sách phiên'}
          onClick={() => setLayout((l) => ({ ...l, railOpen: !l.railOpen }))}
        >
          <Menu size={18} aria-hidden="true" />
        </button>}
        {!guestMode && <button
          className={layout.railOpen ? 'topbar-compose rail-open' : 'topbar-compose'}
          aria-label="Tạo phiên mới"
          title="Tạo phiên mới"
          onClick={() => {
            if (!active) return
            setMobileSessionListOpen(false)
            const projectId = slice?.selectedProjectId ?? slice?.projects[0]?.id ?? ''
            void railActions.onCreate(projectId).catch((e) => useWorkbench.getState().setNotice('error', e instanceof Error ? e.message : String(e)))
          }}
        >
          <SquarePen size={18} aria-hidden="true" />
        </button>}
        <div className="topbar-spacer" />
        {guestMode && <span className="guest-session-label" style={{ minWidth: 0, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>{guestSessionLabel || guestSessionKey}</span>}
        {guestMode && <span className="guest-mode-label" aria-label={guestReadOnly ? 'Chỉ xem' : 'Chỉnh sửa'} style={{ flex: 'none', border: '1px solid var(--border-base)', borderRadius: 999, padding: '3px 9px', color: 'var(--text-secondary)', background: 'var(--bg-1)', fontSize: 11 }}>{guestReadOnly ? 'Chỉ xem' : 'Chỉnh sửa'}</span>}
        {!guestMode && <button
          ref={inspectorToggleRef}
          className="inspector-toggle"
          aria-label={layout.inspectorOpen ? 'Đóng Inspector' : 'Mở Inspector'}
          aria-controls="workbench-inspector"
          aria-expanded={layout.inspectorOpen}
          title={layout.inspectorOpen ? 'Đóng Inspector' : 'Mở Inspector'}
          onClick={() => {
            setMobileSessionListOpen(false)
            setInspectorMounted(true)
            setLayout((l) => ({ ...l, inspectorOpen: !l.inspectorOpen }))
          }}
        >
          {layout.inspectorOpen ? <PanelRightClose size={18} aria-hidden="true" /> : <PanelRightOpen size={18} aria-hidden="true" />}
        </button>}
      </div>
      {!guestMode && shareTarget && shareConn && (
        <ShareDialog
          key={`${shareTarget.hostId}:${shareTarget.sessionKey}`}
          conn={shareConn}
          sessionKey={shareTarget.sessionKey}
          title={shareTarget.title}
          hadShare={shareTarget.hadShare}
          onClose={closeShare}
          onShares={onShares}
          onSessionGone={() => {
            closeShare()
            useWorkbench.getState().setNotice('error', 'Phiên này không còn.')
            if (active) void refreshSessions(active.conn)
          }}
        />
      )}
      {notice && <div className={`banner ${notice.level}`} role="status">{notice.text}</div>}
      {slice?.state === 'connecting' || slice?.state === 'handshaking' ? <div className="banner" role="status">Đang kết nối tới host…</div> : null}
      {slice?.state === 'reconnecting' && <div className="banner warning" role="status">Mất kết nối — đang thử lại…</div>}
      {slice?.state === 'error' && (guestMode ? (
        <div className="banner error" role="alert">
          <span>{guest?.status?.message ?? `Host offline hoặc gateway không truy cập được. ${slice.detail ?? 'Kiểm tra host/mạng rồi kết nối lại.'}`}</span>
          <button type="button" onClick={() => guest?.onReconnect?.()}>Kết nối lại</button>
          {guestPassRetry}
        </div>
      ) : <div className="banner error" role="alert">{slice.detail ?? 'Không kết nối được tới host.'}</div>)}
      {slice?.state === 'closed' && (guestMode ? (
        <div className="banner warning" role={guest?.status?.kind === 'permission' || guest?.status?.kind === 'error' ? 'alert' : 'status'}>
          <span>{guest?.status?.message ?? 'Kết nối host đã đóng.'}</span>
          <button type="button" onClick={() => guest?.onReconnect?.()}>Kết nối lại</button>
          {guestPassRetry}
        </div>
      ) : <div className="banner warning" role="status">Kết nối host đã đóng.</div>)}
      {slice?.detail?.includes('writer_conflict') && <div className="banner warning">Phiên đang có writer khác — chỉ xem cho tới khi handoff.</div>}
      <div
        className={guestMode ? 'workbench-main guest-locked rail-closed inspector-closed' : `workbench-main ${layout.railOpen ? 'rail-open' : 'rail-closed'} ${layout.inspectorOpen ? 'inspector-open' : 'inspector-closed'} ${mobileSessionListOpen ? 'session-drawer-open' : ''}`.trim()}
        style={{
          '--rail-w': `${layoutWidths.railWidth}px`,
          '--inspector-w': `${layoutWidths.inspectorWidth}px`,
          ...(guestMode ? { gridTemplateColumns: 'minmax(0, 1fr)', gridTemplateRows: 'minmax(0, 1fr)' } : {}),
        } as CSSProperties}
      >
        {!guestMode && mobileSessionListOpen && viewportWidth <= MOBILE_BREAKPOINT && <div className="scrim session-scrim" aria-hidden="true" onClick={() => setMobileSessionListOpen(false)} />}
        {!guestMode && layout.inspectorOpen && inspectorIsModal && <div className="scrim inspector-scrim" aria-hidden="true" onClick={() => setLayout((l) => ({ ...l, inspectorOpen: false }))} />}
        {!guestMode && <SessionRail
          footer={hostPicker}
          mobileOpen={mobileSessionListOpen && viewportWidth <= MOBILE_BREAKPOINT}
          hostId={activeHostId ?? ''}
          sessions={slice?.sessions ?? []}
          projects={slice?.projects ?? []}
          selectedProjectId={slice?.selectedProjectId ?? null}
          onSelectProject={(projectId) => activeHostId && useWorkbench.getState().selectProject(activeHostId, projectId)}
          selectedSessionKey={sessionKey}
          className={`${layout.railOpen ? '' : 'rail-collapsed'} ${mobileSessionListOpen ? 'mobile-visible' : ''}`.trim()}
          sharedKeys={sharedKeys}
          actions={{
            ...railActions,
            onOpen: (key) => { railActions.onOpen(key); setMobileSessionListOpen(false) },
            ...(mayShare ? {
              onShare: (key: string, title: string) => {
                setMobileSessionListOpen(false)
                setShareTarget({ hostId: active.hostId, sessionKey: key, title, hadShare: !!sharedKeys?.has(normalizeSessionFileKey(key)) })
              },
            } : {}),
          }}
        />}
        {!guestMode && layout.railOpen && (
          <ResizeSeparator
            className="rail-sep"
            label="Độ rộng panel phiên"
            min={RAIL_MIN}
            max={layoutWidths.railMax}
            value={layoutWidths.railWidth}
            onChange={(w) => setLayout((l) => ({ ...l, railWidth: clampWidth(w, RAIL_MIN, layoutWidths.railMax) }))}
          />
        )}
        <div className="workbench-center">
          {!sessionKey && guestMode && <div className="session-loading" role="status">Đang mở phiên được chia sẻ…</div>}
          {!sessionKey && !guestMode && (
            <div className="empty-session">
              <Composer
                key={`${activeHostId ?? ''}:draft:${draftGeneration}`}
                draftIdentity={`${activeHostId ?? ''}:draft:${draftGeneration}`}
                sessionKey={''}
                running={false}
                queue={{ steering: [], followUp: [] }}
                commands={[]}
                context={null}
                usage={null}
                model={newSessionModel}
                thinking={draftThinking}
                thinkingLevels={draftThinkingLevels}
                models={models}
                onSetModel={async (modelId) => setNewSessionModel(modelId)}
                onSetThinking={async (level) => setDraftThinking(level)}
                actions={composerActions}
                onNewDraft={() => enterLocalDraft(slice?.selectedProjectId ?? slice?.projects?.[0]?.id ?? '')}
              />
            </div>
          )}
          {sessionKey && !timeline && (
            <div className="session-loading" role="status">Đang tải phiên…</div>
          )}
          {sessionKey && timeline && (
            <>
              <ExtensionDialogs
                requests={timeline.pendingUi}
                sessionKey={sessionKey}
                hostId={activeHostId ?? ''}
                readOnly={guestReadOnly}
                actions={{
                  onRespond: async (id, response) => {
                    if (!active) return { accepted: false, status: 'unauthorized' }
                    return await rpc(active.conn, 'ui.respond', { id, ...response })
                  },
                  onCancel: async (id, details) => {
                    if (!active) return { accepted: false, status: 'unauthorized' }
                    return await rpc(active.conn, 'ui.cancel', { id, ...(details ?? {}) })
                  },
                  onActivity: async (id, activitySessionKey) => {
                    if (!active) return false
                    const result = await rpc(active.conn, 'ui.activity', { id, sessionKey: activitySessionKey })
                    return result.accepted
                  },
                  onResolved: (id, resolvedSessionKey) => {
                    if (active) useWorkbench.getState().dismissUi(active.hostId, resolvedSessionKey, id)
                  },
                }}
              />
              <Timeline key={`timeline:${activeHostId}:${sessionKey}`} timeline={timeline} sessionKey={sessionKey} actions={timelineActions} pendingEcho={echoMatchesCurrent ? pendingEcho : null} onLoadOlder={async (sk, before) => {
                if (!active) return
                const initialTimeline = useWorkbench.getState().slices[active.hostId]?.timelines[sk]
                const first = initialTimeline?.turns[0]?.anchor
                if (!first || first !== before) return
                const requestGeneration = historyGeneration.current
                const timelineGeneration = initialTimeline?.timelineGeneration ?? 0
                // Discard a response raced by reset/reopen/host switch/anchor change (spec T3).
                await fetchOlderPageIfCurrent(
                  () => rpc(active.conn, 'turn.page', { sessionKey: sk, before, limit: 20 }),
                  { hostId: active.hostId, sessionKey: sk, firstAnchor: first, generation: requestGeneration, timelineGeneration },
                  () => {
                    const now = useWorkbench.getState()
                    const sliceNow = now.slices[active.hostId]
                    return {
                      activeHostId: now.activeHostId,
                      selectedSessionKey: sliceNow?.selectedSessionKey ?? null,
                      firstAnchor: sliceNow?.timelines[sk]?.turns[0]?.anchor ?? null,
                      generation: historyGeneration.current,
                      timelineGeneration: sliceNow?.timelines[sk]?.timelineGeneration ?? 0,
                    }
                  },
                  (page) => useWorkbench.getState().prependOlderTurns(active.hostId, sk, page.turns, page.hasOlder),
                )
              }} />
              {!guestReadOnly && <Composer
                key={`composer:${activeHostId}:${sessionKey}`}
                sessionKey={sessionKey}
                running={timeline.state.running}
                queue={timeline.state.queue ?? { steering: [], followUp: [] }}
                commands={commands}
                context={sessionMeta.context}
                usage={sessionMeta.usage}
                model={selectedSummary ? (latestTurnMeta(timeline.turns).model ?? sessionMeta.model) : null}
                thinking={sessionMeta.thinking ?? latestTurnMeta(timeline.turns).thinking ?? null}
                thinkingLevels={sessionMeta.thinkingLevels}
                models={models}
                onSetModel={async (modelId) => {
                  if (!active || !sessionKey) return
                  const hostId = active.hostId
                  const sk = sessionKey
                  const seq = ++modelPickSeqRef.current
                  const stillCurrent = (): boolean => {
                    const s = useWorkbench.getState()
                    return modelPickSeqRef.current === seq && s.activeHostId === hostId && s.slices[hostId]?.selectedSessionKey === sk
                  }
                  await rpc(active.conn, 'model.set', { sessionKey: sk, modelId })
                  if (!stillCurrent()) return
                  // SPEC T5 P2-5: remember the explicit pick so a late context model.list
                  // cannot overwrite it (scoped to this session).
                  modelUserOverrideRef.current = { sk, modelId }
                  setSessionMeta((m) => ({ ...m, model: modelId }))
                  // Thinking levels and the effective level are per-model (the TUI keeps
                  // the session level, clamped to what the new model supports): refresh
                  // from the host so the thinking picker mirrors the TUI after a switch.
                  try {
                    const list = await rpc(active.conn, 'model.list', { sessionKey: sk })
                    if (!stillCurrent()) return
                    setSessionMeta((m) => {
                      const merged = mergeModelList(m, list, { modelId })
                      return { ...merged, thinking: list.thinking ?? merged.thinking }
                    })
                    setModels(list.models.map((m) => ({ id: m.id, name: m.name ?? m.id, provider: m.provider, group: m.group })))
                  } catch { /* pick already applied; levels re-sync on the next landing refresh */ }
                }}
                onSetThinking={async (level) => {
                  if (!active || !sessionKey) return
                  await rpc(active.conn, 'thinking.set', { sessionKey, level })
                  setSessionMeta((m) => ({ ...m, thinking: level }))
                }}
                actions={composerActions}
                {...(!guestMode ? { onNewDraft: () => enterLocalDraft(slice?.selectedProjectId ?? slice?.projects?.[0]?.id ?? '') } : {})}
              />}
            </>
          )}
        </div>
        {!guestMode && layout.inspectorOpen && (
          <ResizeSeparator
            className="inspector-sep"
            label="Độ rộng Inspector"
            min={INSPECTOR_MIN}
            max={layoutWidths.inspectorMax}
            value={layoutWidths.inspectorWidth}
            invert
            onChange={(w) => setLayout((l) => ({ ...l, inspectorWidth: clampWidth(w, INSPECTOR_MIN, layoutWidths.inspectorMax) }))}
          />
        )}
        {!guestMode && inspectorMounted && <Inspector {...inspectorProps} modal={layout.inspectorOpen && inspectorIsModal} />}
      </div>
    </div>
  )
}

function webMessageId(): string {
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/* ── Layout: collapsible/resizable rails (spec T2) ─────────────────────── */

export type WorkbenchLayout = { railOpen: boolean; railWidth: number; inspectorOpen: boolean; inspectorWidth: number }

export const LAYOUT_KEY = 'li-web-layout'
export { LAST_HOST_KEY } from './workbench-store'
import { LAST_HOST_KEY } from './workbench-store'
export const RAIL_MIN = 240
/** Roomy cap: the effective ceiling stays min(half viewport, viewport − 360px center floor). */
export const RAIL_MAX = 1600
export const INSPECTOR_MIN = 280
/** Legacy default width; the live ceiling is half the viewport (owner UAT R3: terminal-first usage). */
export const INSPECTOR_MAX = 380
/** Sanity cap for stored widths; resolveWorkbenchWidths applies the real per-viewport ceiling. */
export const INSPECTOR_STORE_CAP = 4096
export const MIN_CENTER_WIDTH = 360
export const RESIZE_GUTTER = 8
export const MOBILE_BREAKPOINT = 768
export const TABLET_WIDE_BREAKPOINT = 1000
export const DESKTOP_RESIZE_BREAKPOINT = 1025

const DEFAULT_LAYOUT: WorkbenchLayout = { railOpen: true, railWidth: 280, inspectorOpen: false, inspectorWidth: 310 }

const clampWidth = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.round(v)))

export type ResolvedWorkbenchWidths = { railWidth: number; railMax: number; inspectorWidth: number; inspectorMax: number }

/** Fit remembered panel widths to the viewport without shrinking the reading pane below its desktop floor. */
export function resolveWorkbenchWidths(layout: WorkbenchLayout, viewportWidth: number): ResolvedWorkbenchWidths {
  const width = Math.max(320, Math.floor(viewportWidth))
  let railWidth = clampWidth(layout.railWidth, RAIL_MIN, RAIL_MAX)
  let inspectorWidth = clampWidth(layout.inspectorWidth, INSPECTOR_MIN, INSPECTOR_STORE_CAP)

  // At 769–999px Inspector overlays the main pane when the rail is open; it only reserves
  // a grid column in the right-only layout. At 1000px it can become the third track.
  const inspectorDocked = layout.inspectorOpen && (width >= TABLET_WIDE_BREAKPOINT || (width > MOBILE_BREAKPOINT && !layout.railOpen))
  if (width > MOBILE_BREAKPOINT && width < TABLET_WIDE_BREAKPOINT && layout.inspectorOpen) {
    inspectorWidth = Math.min(inspectorWidth, Math.floor(width * 0.44))
  }

  const gutterWidth = width >= DESKTOP_RESIZE_BREAKPOINT
    ? (layout.railOpen ? RESIZE_GUTTER : 0) + (layout.inspectorOpen ? RESIZE_GUTTER : 0)
    : 0
  if (width >= TABLET_WIDE_BREAKPOINT) {
    const railTrack = layout.railOpen ? railWidth : 0
    const inspectorTrack = inspectorDocked ? inspectorWidth : 0
    let deficit = railTrack + inspectorTrack + gutterWidth + MIN_CENTER_WIDTH - width
    if (deficit > 0 && inspectorDocked && inspectorWidth > INSPECTOR_MIN) {
      const shrink = Math.min(deficit, inspectorWidth - INSPECTOR_MIN)
      inspectorWidth -= shrink
      deficit -= shrink
    }
    if (deficit > 0 && layout.railOpen && railWidth > RAIL_MIN) {
      const shrink = Math.min(deficit, railWidth - RAIL_MIN)
      railWidth -= shrink
    }
  }

  const inspectorReservation = layout.inspectorOpen && width >= TABLET_WIDE_BREAKPOINT ? inspectorWidth : 0
  const railGutter = width >= DESKTOP_RESIZE_BREAKPOINT && layout.railOpen ? RESIZE_GUTTER : 0
  const inspectorGutter = width >= DESKTOP_RESIZE_BREAKPOINT && layout.inspectorOpen ? RESIZE_GUTTER : 0
  const railMax = Math.max(RAIL_MIN, Math.min(
    RAIL_MAX,
    Math.floor(width / 2),
    width - MIN_CENTER_WIDTH - inspectorReservation - railGutter - inspectorGutter,
  ))
  railWidth = clampWidth(railWidth, RAIL_MIN, railMax)

  // Owner UAT R3: the Inspector must be draggable to half the viewport (terminal-first usage),
  // bounded by the 360px center floor and gutters — same contract as the session rail.
  const inspectorViewportCap = Math.floor(width / 2)
  const inspectorMax = width >= TABLET_WIDE_BREAKPOINT && layout.inspectorOpen
    ? Math.max(INSPECTOR_MIN, Math.min(inspectorViewportCap, width - MIN_CENTER_WIDTH - (layout.railOpen ? railWidth : 0) - railGutter - inspectorGutter))
    : width > MOBILE_BREAKPOINT
      ? Math.max(INSPECTOR_MIN, Math.min(Math.floor(width * 0.44), width - MIN_CENTER_WIDTH))
      : INSPECTOR_MAX
  inspectorWidth = clampWidth(inspectorWidth, INSPECTOR_MIN, inspectorMax)

  return { railWidth, railMax, inspectorWidth, inspectorMax }
}

/** Device-local layout preference; corrupt/unset values fall back to the defaults. */
export function loadLayout(): WorkbenchLayout {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY)
    if (!raw) return DEFAULT_LAYOUT
    const parsed = JSON.parse(raw) as Partial<WorkbenchLayout>
    return {
      railOpen: parsed.railOpen ?? DEFAULT_LAYOUT.railOpen,
      railWidth: clampWidth(parsed.railWidth ?? DEFAULT_LAYOUT.railWidth, RAIL_MIN, RAIL_MAX),
      inspectorOpen: parsed.inspectorOpen ?? DEFAULT_LAYOUT.inspectorOpen,
      inspectorWidth: clampWidth(parsed.inspectorWidth ?? DEFAULT_LAYOUT.inspectorWidth, INSPECTOR_MIN, INSPECTOR_STORE_CAP),
    }
  } catch {
    return DEFAULT_LAYOUT
  }
}

/** Grid separator: pointer drag + Arrow/Home/End keyboard resize (spec T2 UX contract). */
export function ResizeSeparator({ className, label, min, max, value, onChange, invert = false }: {
  className: string
  label: string
  min: number
  max: number
  value: number
  invert?: boolean
  onChange(width: number): void
}) {
  const drag = useRef<{ start: number; base: number } | null>(null)
  const toWidth = (delta: number): number => value + (invert ? -delta : delta)
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      className={`resize-sep ${className}`}
      onPointerDown={(e) => {
        try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* jsdom/no pointer capture */ }
        drag.current = { start: e.clientX, base: value }
      }}
      onPointerMove={(e) => {
        if (!drag.current) return
        onChange(drag.current.base + (invert ? drag.current.start - e.clientX : e.clientX - drag.current.start))
      }}
      onPointerUp={(e) => {
        drag.current = null
        try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
      }}
      onPointerCancel={() => { drag.current = null }}
      onLostPointerCapture={() => { drag.current = null }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 48 : 24
        if (e.key === 'ArrowLeft') { e.preventDefault(); onChange(clampWidth(toWidth(-step), min, max)) }
        else if (e.key === 'ArrowRight') { e.preventDefault(); onChange(clampWidth(toWidth(step), min, max)) }
        else if (e.key === 'Home') { e.preventDefault(); onChange(min) }
        else if (e.key === 'End') { e.preventDefault(); onChange(max) }
      }}
    />
  )
}

// SessionSummary type re-declared locally to avoid widening the import surface in this shell.
type SessionSummaryFor = import('@shared/remote').SessionSummary

/** Device-local theme (same key the anti-FOUC bootstrap in main.tsx reads). */
export function loadTheme(): 'light' | 'dark' {
  try {
    const raw = localStorage.getItem('lix-web-ui')
    const theme = raw ? ((JSON.parse(raw).state ?? {}) as { theme?: unknown }).theme : null
    if (theme === 'light' || theme === 'dark') return theme
  } catch { /* first run */ }
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

/** Apply + persist the device-local theme (owned by HostManager's Cài đặt panel). */
export function applyTheme(next: 'light' | 'dark'): void {
  document.documentElement.classList.toggle('dark', next === 'dark')
  try {
    const raw = localStorage.getItem('lix-web-ui')
    const parsed = raw ? (JSON.parse(raw) as { state?: Record<string, unknown> }) : {}
    localStorage.setItem('lix-web-ui', JSON.stringify({ ...parsed, state: { ...(parsed.state ?? {}), theme: next } }))
  } catch { /* private mode */ }
}
