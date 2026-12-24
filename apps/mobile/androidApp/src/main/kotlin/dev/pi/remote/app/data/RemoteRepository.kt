package dev.pi.remote.app.data

import dev.pi.remote.protocol.CommandInfo
import dev.pi.remote.protocol.ContextStats
import dev.pi.remote.protocol.canonicalSessionKey
import dev.pi.remote.protocol.SessionStatsResult
import dev.pi.remote.protocol.ReviewDiffResult
import dev.pi.remote.protocol.BranchInfo
import dev.pi.remote.protocol.ForkResult
import dev.pi.remote.protocol.TimelineReset
import dev.pi.remote.protocol.FileEntry
import dev.pi.remote.protocol.FileListResult
import dev.pi.remote.crypto.Hs2Payload
import dev.pi.remote.net.HostConnection
import dev.pi.remote.net.RemoteApi
import dev.pi.remote.protocol.AppInfo
import dev.pi.remote.protocol.Base64Url
import dev.pi.remote.protocol.CapabilityRow
import dev.pi.remote.protocol.ClientCaps
import dev.pi.remote.protocol.HelloParams
import dev.pi.remote.protocol.HelloResult
import dev.pi.remote.protocol.ModelListResult
import dev.pi.remote.protocol.PairOffer
import dev.pi.remote.protocol.ProjectInfo
import dev.pi.remote.protocol.RemoteJson
import dev.pi.remote.protocol.SessionSummary
import dev.pi.remote.protocol.SessionsUpdate
import dev.pi.remote.protocol.SettingsChanged
import dev.pi.remote.protocol.ToolDetailResult
import dev.pi.remote.protocol.TurnPatchEvent
import dev.pi.remote.protocol.UiAskQuestions
import dev.pi.remote.protocol.UiDismiss
import dev.pi.remote.protocol.UiRespondResult
import dev.pi.remote.protocol.WriterOwnerInfo
import dev.pi.remote.protocol.UiRequest
import dev.pi.remote.protocol.UiResponse
import dev.pi.remote.protocol.uiSubmissionFingerprint
import dev.pi.remote.sync.ApplyResult
import dev.pi.remote.sync.SessionSyncResult
import dev.pi.remote.sync.SessionTimeline
import dev.pi.remote.sync.SessionTimelineSync
import dev.pi.remote.sync.TurnStore
import java.io.File
import java.net.URI
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** Templates / components / dialog kinds this build renders natively (sent in host.hello). */
val CLIENT_CAPS = ClientCaps(
    templates = listOf("bash", "read", "edit", "write", "search", "default", "list", "kv", "media", "tree"),
    piUi = listOf("stat-grid", "chart", "data-table", "card-grid", "diff", "quiz", "decision-tree", "gantt"),
    uiKinds = listOf("select", "confirm", "input", "editor", "notify", "ask_user_question", "ask_user_question.v1", "image_review"),
)

data class InboxState(
    val sessions: List<SessionSummary> = emptyList(),
    val projects: List<ProjectInfo> = emptyList(),
    val loaded: Boolean = false,
)

/**
 * Typed `session.create` outcome for the draft lane: the legacy [RemoteRepository.createSession]
 * collapses every failure to null, which cannot tell "host said no" (safe to retry create) from
 * "socket died mid-call" (the host may have created the session; retrying would duplicate it).
 */
sealed interface CreateOutcome {
    data class Created(val sessionKey: String) : CreateOutcome
    /** Transport dropped/timed out before the answer: a session may exist on the host. */
    data object Unknown : CreateOutcome
    /** Definitive answer (host rejection or not connected): no session was created. */
    data class Failed(val message: String, val code: String? = null) : CreateOutcome
}

/**
 * RPC error codes treated as pre-create rejections on `session.create`. `unauthorized`
 * is a defensive protocol code with no current host emitter; the others are emitted by
 * dispatch schema/role gates (`bad_request`/`not_supported`/`forbidden`) and the handler's
 * `isAllowedProject` check (`forbidden`) in `src/main/remote/rpc.ts` all run before
 * `port.createSession`. Every other code — notably `internal` from a post-creation failure
 * in `announceSession`/`setSessionCapabilities`, which the dispatch wrapper maps through
 * `toRpcFail` — may already have created the session, so it is [CreateOutcome.Unknown].
 */
val DefinitiveCreateCodes: Set<String> = setOf("forbidden", "bad_request", "unauthorized", "not_supported")

/** Classifies a `session.create` [HostConnection.CallException]: default [CreateOutcome.Unknown]. */
fun classifyCreateError(code: String, message: String?): CreateOutcome =
    if (code in DefinitiveCreateCodes) CreateOutcome.Failed(message ?: "create failed", code = code)
    else CreateOutcome.Unknown

enum class UiSubmissionPhase { OPEN, SUBMITTING, UNKNOWN, OWNER_CHANGED }

data class UiSubmissionProgress(
    val phase: UiSubmissionPhase = UiSubmissionPhase.OPEN,
    val submissionId: String? = null,
    val fingerprint: String? = null,
    val response: UiResponse? = null,
    val status: String? = null,
    val retryAfterMs: Long? = null,
    /** Locally retained request lets an owner-changed draft survive timeline refreshes. */
    val request: UiAskQuestions? = null,
)

internal fun ownerChangedProgressAfterAck(
    current: UiSubmissionProgress?,
    request: UiAskQuestions?,
    ack: UiRespondResult,
): UiSubmissionProgress? =
    if (ack.accepted || ack.status != "not_owner") null
    else (current ?: UiSubmissionProgress()).copy(
        phase = UiSubmissionPhase.OWNER_CHANGED,
        status = "not_owner",
        retryAfterMs = null,
        request = request ?: current?.request,
    )

internal fun ownerChangedProgressAfterDismiss(
    current: UiSubmissionProgress?,
    request: UiAskQuestions?,
    outcome: String?,
): UiSubmissionProgress? =
    if (outcome != "not_owner") null
    else (current ?: UiSubmissionProgress()).copy(
        phase = UiSubmissionPhase.OWNER_CHANGED,
        status = "not_owner",
        retryAfterMs = null,
        request = request ?: current?.request,
    )

fun uiSubmissionKey(sessionKey: String, requestId: String): String = "${canonicalSessionKey(sessionKey)}\u0000$requestId"

sealed interface SendOutcome {
    /** Accepted; [disposition] is the trusted TUI-inject disposition (spec §D) or null on the legacy lane. */
    data class Sent(val disposition: String? = null, val text: String = "") : SendOutcome
    data object SessionNotReady : SendOutcome
    /** The socket dropped before the answer: the message may or may not have arrived. */
    data object Unknown : SendOutcome
    /**
     * Definitive rejection: the draft is restored by the caller. [code] maps to §D copy
     * when present; [text] carries the original send text for draft restoration on retries.
     */
    data class Failed(val message: String, val code: String? = null, val text: String = "") : SendOutcome
}

/**
 * App-wide remote state for the active host: one [HostConnection], the inbox, and the
 * timeline of the open session. Survives screen changes; connects only while the app is in
 * the foreground (30 s grace after backgrounding).
 */
class RemoteRepository(
    private val scope: CoroutineScope,
    private val hostStore: HostStore,
    private val keyVault: KeyVault,
    private val cache: TimelineCache,
    private val assetDir: File,
    private val deviceName: String,
    private val platform: String,
    private val appVersion: String,
) {
    private val _hosts = MutableStateFlow(hostStore.hosts)
    val hosts: StateFlow<List<SavedHost>> = _hosts
    private val _active = MutableStateFlow(hostStore.hosts.firstOrNull { it.hostId == hostStore.activeHostId })
    val active: StateFlow<SavedHost?> = _active
    private val _connection = MutableStateFlow<HostConnection.State>(HostConnection.State.Idle)
    val connection: StateFlow<HostConnection.State> = _connection
    private val _inbox = MutableStateFlow(InboxState())
    val inbox: StateFlow<InboxState> = _inbox
    private val _timelines = MutableStateFlow<Map<String, SessionTimeline>>(emptyMap())
    val timelines: StateFlow<Map<String, SessionTimeline>> = _timelines
    private val _pendingSends = MutableStateFlow<Map<String, List<PendingSend>>>(emptyMap())
    /** Per-session optimistic bubbles, tracked until a matching host turn is observed. */
    val pendingSends: StateFlow<Map<String, List<PendingSend>>> = _pendingSends
    private val _uiSubmissions = MutableStateFlow<Map<String, UiSubmissionProgress>>(emptyMap())
    /** TUI-owned submission state; exact response/id survive reconnects inside this process. */
    val uiSubmissions: StateFlow<Map<String, UiSubmissionProgress>> = _uiSubmissions
    private val _writerOwners = MutableStateFlow<Map<String, WriterOwnerInfo?>>(emptyMap())
    /** Passive writer-owner hints keyed by canonical session key (spec C); display-only. */
    val writerOwners: StateFlow<Map<String, WriterOwnerInfo?>> = _writerOwners
    private val timelineSyncLock = Any()
    /** Mutable reducer state is owned by timelineSyncLock; UI observes the immutable StateFlow. */
    private val timelineSync = HashMap<String, SessionTimelineSync>()
    private val _settingsVersion = MutableStateFlow(0)
    val settingsVersion: StateFlow<Int> = _settingsVersion
    private val _syncVersion = MutableStateFlow(0)
    val syncVersion: StateFlow<Int> = _syncVersion
    private val _notices = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val notices: SharedFlow<String> = _notices

    private var conn: HostConnection? = null
    private var api: RemoteApi? = null
    private var jobs = mutableListOf<Job>()
    private val activeSessionGate = ActiveSessionGate()

    /** External-session fallback: debounced fresh-reopen decisions for the open session. */
    private val externalRefreshGate = ExternalRefreshGate()

    /** Completion/question notification decisions: transitions, open-screen suppression, dedupe. */
    private val notifyGate = SessionNotifyGate()
    /** Keep the socket alive briefly when the host's file-silence backstop says idle without proof. */
    private val backstopKeepAliveGate = BackstopKeepAliveGate()

    /** Whether completion notifications are enabled (Settings → Notifications); questions always pass. */
    var completionsEnabled: () -> Boolean = { true }

    /** Per-session stamps feeding [externalRefreshGate]: last summary stamp, last live patch
     *  time, last reset/resync trigger (spec: lastSnapshotUpdatedAt / lastPatchAt / lastResetAt). */
    private val summaryStamps = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private val patchStamps = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private val resetStamps = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private var stopJob: Job? = null
    private var backstopGraceJob: Job? = null
    private var hello: HelloResult? = null
    private var foreground = false

    private val helloParams get() = HelloParams(AppInfo("pi-remote", appVersion, platform), CLIENT_CAPS)

    private fun sessionKey(raw: String): String = canonicalSessionKey(raw)

    private fun activateOpenKey(key: String): Long = activeSessionGate.activate(key)
    private fun deactivateOpenKey(key: String): Long = activeSessionGate.deactivate(key)
    private fun clearActiveOpenKey() { activeSessionGate.clear() }
    private fun activeOpenSnapshot(): Pair<String?, Long> = activeSessionGate.snapshot()
    private fun isActiveOpen(key: String, generation: Long): Boolean = activeSessionGate.isCurrent(key, generation)
    private fun isActiveOpen(key: String): Boolean = activeSessionGate.isActive(key)

    private fun abandonStaleOpen(key: String, openId: Long, apiAtStart: RemoteApi) {
        withTimelineSync(key) { sync ->
            val result = sync.failOpen(openId)
            if (result is SessionSyncResult.Applied || result is SessionSyncResult.NeedsResync) {
                publishTimelineLocked(key, sync)
            }
        }
        val (activeKey, activeGeneration) = activeOpenSnapshot()
        if (activeKey != key) {
            // session.open subscribes the gateway client before its RPC response arrives. If a
            // late inactive open completed last, close only that old subscription then restore
            // the currently visible session's stream.
            scope.launch { runCatching { apiAtStart.close(key) } }
            if (activeKey != null && isActiveOpen(activeKey, activeGeneration)) {
                requestResync(activeKey, fresh = false)
            }
        }
    }

    private fun normalizeSummary(summary: SessionSummary): SessionSummary =
        summary.copy(sessionKey = sessionKey(summary.sessionKey))

    private fun normalizeSummaries(sessions: List<SessionSummary>): List<SessionSummary> =
        sessions.map(::normalizeSummary)

    private inline fun <T> withTimelineSync(key: String, block: (SessionTimelineSync) -> T): T =
        synchronized(timelineSyncLock) {
            val canonical = sessionKey(key)
            block(timelineSync.getOrPut(canonical) { SessionTimelineSync(canonical) })
        }

    init {
        _active.value?.let { h ->
            _inbox.value = InboxState(sessions = cache.loadInbox(h.hostId).map(::normalizeSummary))
        }
    }

    // ── Hosts / pairing ──

    /** Pair with a scanned/pasted offer. Resolves once the host accepted and answered hello. */
    suspend fun pair(offer: PairOffer): Result<SavedHost> {
        disconnect()
        var saved: SavedHost? = null
        val c = HostConnection(
            scope, offer.endpoints, Base64Url.decode(offer.hostPub), keyVault.identity(), deviceName, platform, helloParams, offer.pairToken,
            onPaired = { p: Hs2Payload ->
                // Re-pairing the same computer keeps the addresses the user typed in.
                val manual = hostStore.hosts.firstOrNull { it.hostId == p.hostId }?.manualEndpoints.orEmpty()
                saved = SavedHost(p.hostId, p.hostName, offer.hostPub, offer.endpoints, p.deviceId, p.role, System.currentTimeMillis(), manual).also {
                    hostStore.upsert(it)
                    _hosts.value = hostStore.hosts
                }
            },
        )
        c.start()
        val end = withTimeoutOrNull(20_000) { c.state.first { it is HostConnection.State.Ready || it is HostConnection.State.Refused } }
        c.stop()
        return when {
            end is HostConnection.State.Ready && saved != null -> {
                select(saved!!.hostId)
                Result.success(saved!!)
            }
            end is HostConnection.State.Refused -> Result.failure(IllegalStateException(end.code))
            else -> Result.failure(IllegalStateException("unreachable"))
        }
    }

    fun select(hostId: String) {
        val host = hostStore.hosts.firstOrNull { it.hostId == hostId } ?: return
        hostStore.setActive(hostId)
        if (_active.value?.hostId != hostId) {
            disconnect()
            clearActiveOpenKey()
            _timelines.value = emptyMap()
            synchronized(timelineSyncLock) { timelineSync.clear() }
            _pendingSends.value = emptyMap()
            _uiSubmissions.value = emptyMap()
            resyncing.clear()
            pendingResyncScheduled.clear()
            externalRefreshGate.clear()
            notifyGate.clear()
            backstopKeepAliveGate.clear()
            backstopGraceJob?.cancel()
            backstopGraceJob = null
            summaryStamps.clear()
            patchStamps.clear()
            resetStamps.clear()
            _inbox.value = InboxState(sessions = cache.loadInbox(hostId).map(::normalizeSummary))
        }
        _active.value = host
        if (foreground) connect()
    }

    /** Replace a host's typed-in addresses; the active connection tries them on its next attempt. */
    fun setManualEndpoints(hostId: String, list: List<String>) {
        val host = hostStore.hosts.firstOrNull { it.hostId == hostId } ?: return
        val updated = host.copy(manualEndpoints = list.distinct())
        hostStore.update(updated)
        _hosts.value = hostStore.hosts
        if (_active.value?.hostId == hostId) {
            _active.value = updated
            conn?.updateEndpoints(updated.allEndpoints)
            if (_connection.value !is HostConnection.State.Ready) conn?.kick()
        }
    }

    fun forget(hostId: String) {
        if (_active.value?.hostId == hostId) {
            disconnect()
            clearActiveOpenKey()
            _active.value = null
            _inbox.value = InboxState()
            _timelines.value = emptyMap()
            synchronized(timelineSyncLock) { timelineSync.clear() }
            _pendingSends.value = emptyMap()
            _uiSubmissions.value = emptyMap()
            resyncing.clear()
            pendingResyncScheduled.clear()
            externalRefreshGate.clear()
            notifyGate.clear()
            backstopKeepAliveGate.clear()
            backstopGraceJob?.cancel()
            backstopGraceJob = null
            summaryStamps.clear()
            patchStamps.clear()
            resetStamps.clear()
        }
        hostStore.remove(hostId)
        cache.clearHost(hostId)
        _hosts.value = hostStore.hosts
    }

    // ── Lifecycle ──

    fun onForeground() {
        foreground = true
        activeOpenSnapshot().first?.let { notifier?.clear(it) }
        updateKeepAlive()
        stopJob?.cancel()
        stopJob = null
        val c = conn
        if (c == null) connect() else c.kick()
    }

    fun onBackground() {
        foreground = false
        scheduleDisconnect()
        updateKeepAlive()
    }

    fun retry() {
        conn?.kick() ?: connect()
    }

    /**
     * Pull to refresh: re-list projects and sessions (the host rescans its session files, which
     * catches desktop changes that never reached us as `sessions.update`). Offline, it reconnects
     * instead (the list reloads on ready) and waits briefly for the link. False on failure.
     */
    suspend fun refreshInbox(): Boolean {
        if (_connection.value !is HostConnection.State.Ready) {
            retry()
            return withTimeoutOrNull(8_000) { _connection.first { it is HostConnection.State.Ready } } != null
        }
        val a = api ?: return false
        return runCatching {
            val projects = a.projects()
            val sessions = normalizeSummaries(a.watchList())
            _inbox.value = InboxState(sessions, projects, loaded = true)
            persistInbox()
        }.onFailure { _notices.tryEmit(it.message ?: "list failed") }.isSuccess
    }

    private fun connect() {
        val host = _active.value ?: return
        if (conn != null) return
        val c = HostConnection(scope, host.allEndpoints, Base64Url.decode(host.hostPub), keyVault.identity(), deviceName, platform, helloParams)
        conn = c
        api = RemoteApi(c)
        jobs += scope.launch { c.state.collect { s -> _connection.value = s; if (s is HostConnection.State.Ready) onReady(s) } }
        jobs += scope.launch { c.events.collect { event -> onEventSafely(event) } }
        c.start()
    }

    private fun disconnect() {
        jobs.forEach { it.cancel() }
        jobs.clear()
        conn?.stop()
        conn = null
        api = null
        _connection.value = HostConnection.State.Idle
    }

    private suspend fun onReady(s: HostConnection.State.Ready) {
        hello = s.hello
        _active.value?.let { h ->
            // Remember what worked (first) plus the host's current addresses, so the next start
            // connects at once and a DHCP change does not need a new QR scan.
            val endpoints = (listOf(s.endpoint) + s.hello.endpoints + h.endpoints).distinct().take(8)
            val updated = h.copy(hostName = s.hello.hostName, role = s.hello.role, endpoints = endpoints, lastConnectedAt = System.currentTimeMillis())
            conn?.updateEndpoints(updated.allEndpoints)
            hostStore.upsert(updated)
            _active.value = updated
            _hosts.value = hostStore.hosts
        }
        val a = api ?: return
        runCatching {
            val projects = a.projects()
            val sessions = normalizeSummaries(a.watchList())
            val cached = _inbox.value.sessions.associateBy { it.sessionKey }
            _inbox.value = InboxState(sessions, projects, loaded = true)
            persistInbox()
            catchUpNotifications(cached, sessions)
        }.onFailure { _notices.tryEmit(it.message ?: "list failed") }
        activeOpenSnapshot().let { (key, generation) ->
            if (key != null) reopen(key, expectedOpenGeneration = generation)
        }
    }

    private fun persistInbox() {
        val host = _active.value ?: return
        val sessions = _inbox.value.sessions
        scope.launch(Dispatchers.IO) { cache.saveInbox(host.hostId, sessions) }
    }

    private suspend fun onEvent(e: HostConnection.Event) {
        when (e.method) {
            "sessions.update" -> {
                val u = RemoteJson.decodeFromJsonElement(SessionsUpdate.serializer(), e.payload)
                val before = _inbox.value.sessions.associateBy { sessionKey(it.sessionKey) }
                val updated = normalizeSummaries(u.sessions)
                val removed = u.removed.orEmpty().map(::sessionKey).toSet()
                _inbox.update { inbox ->
                    val byKey = inbox.sessions.associateBy { sessionKey(it.sessionKey) }.toMutableMap()
                    updated.forEach { byKey[it.sessionKey] = it }
                    removed.forEach { byKey.remove(it) }
                    inbox.copy(sessions = byKey.values.sortedByDescending { it.updatedAt })
                }
                persistInbox()
                // Prune per-session bookkeeping so a long-running phone doesn't grow maps for
                // every session that ever appeared in a summary.
                removed.forEach { key ->
                    summaryStamps.remove(key)
                    patchStamps.remove(key)
                    resetStamps.remove(key)
                    externalRefreshGate.forget(key)
                    notifyGate.forget(key)
                    before[key]?.pendingUiRequestId?.let { notifier?.clearTuiQuestion(key, it) }
                    _uiSubmissions.update { states -> states.filterKeys { !it.startsWith("$key\u0000") } }
                }
                noticeTransitions(before, updated)
                maybeExternalRefresh(updated)
            }
            "turn.patch" -> {
                val event = RemoteJson.decodeFromJsonElement(TurnPatchEvent.serializer(), e.payload)
                val key = sessionKey(event.sessionKey)
                val at = System.currentTimeMillis()
                patchStamps[key] = at
                val result = withTimelineSync(key) { it.onPatch(event, hello?.epoch) }
                if (result is SessionSyncResult.NeedsResync) resetStamps[key] = at
                handleSyncResult(key, result)
            }
            "ui.request" -> {
                val req = RemoteJson.decodeFromJsonElement(UiRequest.serializer(), e.payload)
                val key = sessionKey(req.sessionKey)
                clearReplacedOwnerChangedRequests(key, req.id)
                if (req is UiAskQuestions && req.schemaVersion == 1 && req.source == "tui-owner") {
                    val routeKey = uiSubmissionKey(key, req.id)
                    _uiSubmissions.update { states ->
                        val current = states[routeKey]
                        if (current?.phase == UiSubmissionPhase.OWNER_CHANGED) states
                        else states + (routeKey to (current ?: UiSubmissionProgress()).copy(request = req))
                    }
                }
                handleSyncResult(key, withTimelineSync(key) { it.onUiRequest(req) })
            }
            "ui.dismiss" -> {
                val wire = RemoteJson.decodeFromJsonElement(UiDismiss.serializer(), e.payload)
                val key = sessionKey(wire.sessionKey)
                var retainOwnerChanged = false
                if (wire.source == "tui-owner") {
                    val routeKey = uiSubmissionKey(key, wire.id)
                    val current = _uiSubmissions.value[routeKey]
                    val request = current?.request ?: _timelines.value[key]?.pendingUi?.firstOrNull { it.id == wire.id } as? UiAskQuestions
                    val ownerChanged = ownerChangedProgressAfterDismiss(current, request, wire.outcome)
                    if (ownerChanged != null) {
                        _uiSubmissions.update { it + (routeKey to ownerChanged) }
                        retainOwnerChanged = true
                    } else {
                        val receiptMatches = current != null && wire.submissionId == current.submissionId && wire.fingerprint == current.fingerprint
                        // Only a matching receipt is our success. A terminal event with another receipt
                        // still means the request was answered elsewhere and must not be retried here.
                        if (receiptMatches || wire.outcome in setOf("answered_elsewhere", "expired", "generation_stale", "owner_closed", "accepted", "cancelled")) {
                            _uiSubmissions.update { it - routeKey }
                        }
                    }
                    notifier?.clearTuiQuestion(key, wire.id)
                }
                if (!retainOwnerChanged) handleSyncResult(key, withTimelineSync(key) { it.onUiDismiss(wire) })
            }
            "settings.changed" -> {
                RemoteJson.decodeFromJsonElement(SettingsChanged.serializer(), e.payload)
                _settingsVersion.update { it + 1 }
            }
            "host.notice" -> _notices.tryEmit(e.payload.toString())
        }
    }

    /**
     * One malformed event must not kill the collector — a dead collector silently freezes every
     * live update until reconnect. Decode failures usually mean payloads were dropped, so the
     * affected session (or the visible one) resyncs instead.
     */
    private suspend fun onEventSafely(e: HostConnection.Event) {
        try {
            onEvent(e)
        } catch (ce: kotlinx.coroutines.CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val resyncKey = when (e.method) {
                "sessions.update", "turn.patch", "ui.request", "ui.dismiss", "settings.changed" ->
                    (e.payload as? JsonObject)?.get("sessionKey")?.jsonPrimitive?.contentOrNull
                        ?.let(::sessionKey) ?: activeOpenSnapshot().first
                else -> null
            }
            if (resyncKey != null) requestResync(resyncKey, fresh = true)
        }
    }

    /**
     * External-session fallback (spec T3): sessions running outside the LiX slot pool can change
     * without a patch reaching the ring. When a fresh summary of the open session differs from
     * what the local view last reflected and no live patch/reset covers it, [ExternalRefreshGate]
     * debounces one `reopen(fresh = true)` — pending sends survive via the reconciler, older
     * pages refetch through loadOlder. Runs after [noticeTransitions]: notification behavior is
     * untouched by this path.
     */
    private fun maybeExternalRefresh(summaries: List<SessionSummary>) {
        val (activeKey, _) = activeOpenSnapshot()
        val key = activeKey ?: return
        val summary = summaries.firstOrNull { it.sessionKey == key } ?: return
        val known = summaryStamps[key]
        summaries.forEach { summaryStamps[it.sessionKey] = it.updatedAt }
        if (synchronized(timelineSyncLock) { timelineSync[key]?.current() } == null) return
        if (externalRefreshGate.shouldReopen(
                key = key,
                fingerprint = ExternalRefreshGate.summaryFingerprint(summary.status, summary.preview),
                updatedAt = summary.updatedAt,
                knownUpdatedAt = known,
                lastPatchAt = patchStamps[key],
                lastResetAt = resetStamps[key],
                running = summary.status == "running",
            )
        ) {
            requestResync(key, fresh = true)
        }
    }

    private suspend fun handleSyncResult(key: String, result: SessionSyncResult) {
        when (result) {
            is SessionSyncResult.Applied -> publishCurrentTimeline(key)
            is SessionSyncResult.Buffered, SessionSyncResult.Ignored, SessionSyncResult.StaleOpen -> Unit
            is SessionSyncResult.NeedsResync -> {
                publishCurrentTimeline(key)
                requestResync(key, fresh = true)
            }
        }
    }

    /** Cache/open/page mutations enter the same per-session reducer used by live patches. */
    private suspend fun putTimeline(raw: SessionTimeline) {
        val key = sessionKey(raw.sessionKey)
        val normalized = raw.copy(sessionKey = key)
        withTimelineSync(key) { sync ->
            sync.seed(normalized)
            publishTimelineLocked(key, sync)
        }
    }

    /** Must be called while holding timelineSyncLock so StateFlow cannot lag behind reducer state. */
    private fun publishTimelineLocked(key: String, sync: SessionTimelineSync): SessionTimeline? {
        val timeline = sync.current()?.let { if (it.sessionKey == key) it else it.copy(sessionKey = key) } ?: return null
        _timelines.update { it + (key to timeline) }
        reconcilePendingSends(key, timeline)
        reconcileUiSubmissions(key, timeline)
        return timeline
    }

    private fun publishCurrentTimeline(rawKey: String): SessionTimeline? {
        val key = sessionKey(rawKey)
        return synchronized(timelineSyncLock) {
            timelineSync[key]?.let { publishTimelineLocked(key, it) }
        }
    }

    private fun updateTimeline(rawKey: String, transform: (SessionTimeline) -> SessionTimeline): SessionTimeline? {
        val key = sessionKey(rawKey)
        return withTimelineSync(key) { sync ->
            val current = sync.current() ?: return@withTimelineSync null
            sync.seed(transform(current).copy(sessionKey = key))
            publishTimelineLocked(key, sync)
        }
    }

    private fun reconcilePendingSends(key: String, timeline: SessionTimeline) {
        _pendingSends.update { current ->
            val unmatched = PendingSendReconciler.reconcile(current[key].orEmpty(), timeline)
            if (unmatched.isEmpty()) current - key else current + (key to unmatched)
        }
    }

    private fun reconcileUiSubmissions(key: String, timeline: SessionTimeline) {
        val prefix = "$key\u0000"
        val pendingIds = timeline.pendingUi.mapTo(HashSet()) { it.id }
        _uiSubmissions.update { states ->
            states.filterKeys { route -> !route.startsWith(prefix) || route.removePrefix(prefix) in pendingIds }
        }
    }

    private fun updatePending(key: String, messageId: String, transform: (PendingSend) -> PendingSend?) {
        _pendingSends.update { current ->
            val sends = current[sessionKey(key)].orEmpty()
            val next = sends.mapNotNull { send -> if (send.messageId == messageId) transform(send) else send }
            if (next.isEmpty()) current - sessionKey(key) else current + (sessionKey(key) to next)
        }
    }

    private val resyncing = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    private fun requestResync(rawKey: String, fresh: Boolean = true) {
        val key = sessionKey(rawKey)
        val openGeneration = activeOpenSnapshot().takeIf { it.first == key }?.second ?: return
        if (!resyncing.add(key)) return
        scope.launch {
            try {
                if (isActiveOpen(key, openGeneration)) {
                    reopen(key, fresh = fresh, maxResyncs = 1, expectedOpenGeneration = openGeneration)
                }
            } finally {
                resyncing.remove(key)
            }
        }
    }

    private var saveJob: Job? = null
    private fun persistTimeline(rawKey: String) {
        val host = _active.value ?: return
        val key = sessionKey(rawKey)
        saveJob?.cancel()
        saveJob = scope.launch(Dispatchers.IO) {
            delay(1500)
            _timelines.value[key]?.let { cache.saveTimeline(host.hostId, it) }
        }
    }

    // ── Sessions ──

    /** Show cache immediately, then sync (replay from the current cursor when possible). */
    suspend fun openSession(rawKey: String) {
        val key = sessionKey(rawKey)
        val openToken = activateOpenKey(key)
        if (foreground) notifier?.clear(key)
        val host = _active.value
        if (_timelines.value[key] == null && host != null) {
            // Try the old raw-path cache name once for upgrades; new writes always use canonical keys.
            val cached = withContext(Dispatchers.IO) {
                cache.loadTimeline(host.hostId, rawKey) ?: cache.loadTimeline(host.hostId, key)
            }
            cached?.let { putTimeline(it) }
        }
        reopen(key, expectedOpenGeneration = openToken)
    }

    private suspend fun reopen(
        rawKey: String,
        fresh: Boolean = false,
        maxResyncs: Int = 1,
        expectedOpenGeneration: Long? = null,
    ) {
        val key = sessionKey(rawKey)
        val generation = expectedOpenGeneration ?: activeOpenSnapshot().takeIf { it.first == key }?.second ?: return
        if (!isActiveOpen(key, generation)) return
        val a = api ?: return
        if (conn?.isReady != true) return
        var requestFresh = fresh
        repeat(maxResyncs + 1) { attempt ->
            if (!isActiveOpen(key, generation)) return
            val (openId, cursor) = withTimelineSync(key) { sync ->
                val id = sync.beginOpen(hello?.epoch, fresh = requestFresh)
                _syncVersion.update { it + 1 }
                val current = sync.current()
                val nextCursor = if (requestFresh) null else current?.cursor?.takeIf { it.epoch == hello?.epoch }
                id to nextCursor
            }
            val response = try {
                Result.success(a.open(key, cursor))
            } catch (e: kotlinx.coroutines.CancellationException) {
                abandonStaleOpen(key, openId, a)
                throw e
            } catch (e: Exception) {
                Result.failure(e)
            }
            if (!isActiveOpen(key, generation)) {
                abandonStaleOpen(key, openId, a)
                return
            }
            if (response.isFailure) {
                val failure = response.exceptionOrNull()!!
                val syncResult = withTimelineSync(key) { sync ->
                    val result = sync.failOpen(openId)
                    _syncVersion.update { it + 1 }
                    if (result is SessionSyncResult.Applied || result is SessionSyncResult.NeedsResync) {
                        publishTimelineLocked(key, sync)
                    }
                    result
                }
                when (syncResult) {
                    is SessionSyncResult.NeedsResync -> {
                        if (attempt < maxResyncs && conn?.isReady == true) {
                            requestFresh = true
                            return@repeat
                        }
                    }
                    is SessionSyncResult.Applied -> Unit
                    is SessionSyncResult.Buffered,
                    is SessionSyncResult.StaleOpen,
                    SessionSyncResult.Ignored -> Unit
                }
                _notices.tryEmit(failure.message ?: "open failed")
                return
            }

            val opened = response.getOrThrow().copy(sessionKey = key)
            if (opened.kind == "replay" && opened.patches.orEmpty().any { it is TimelineReset }) {
                requestFresh = true
                if (attempt < maxResyncs) return@repeat
                withTimelineSync(key) { sync ->
                    sync.failOpen(openId)
                    publishTimelineLocked(key, sync)
                }
                _notices.tryEmit("session changed while opening; retry sync")
                return
            }

            when (val result = withTimelineSync(key) { sync ->
                val outcome = sync.completeOpen(openId, opened)
                _syncVersion.update { it + 1 }
                if (outcome is SessionSyncResult.Applied || outcome is SessionSyncResult.NeedsResync) {
                    publishTimelineLocked(key, sync)
                }
                outcome
            }) {
                is SessionSyncResult.Applied -> {
                    persistTimeline(key)
                    return
                }
                is SessionSyncResult.NeedsResync -> {
                    if (attempt < maxResyncs) {
                        requestFresh = true
                    } else {
                        _notices.tryEmit("session stream has a sequence gap; reopen the session to resync")
                        return
                    }
                }
                is SessionSyncResult.StaleOpen,
                is SessionSyncResult.Buffered,
                SessionSyncResult.Ignored -> return
            }
        }
    }

    fun closeSession(rawKey: String) {
        val key = sessionKey(rawKey)
        deactivateOpenKey(key)
        persistTimeline(key)
        val a = api ?: return
        scope.launch {
            if (isActiveOpen(key)) return@launch
            runCatching { a.close(key) }
            activeOpenSnapshot().first?.let { requestResync(it, fresh = false) }
        }
    }

    suspend fun loadOlder(rawKey: String) {
        val key = sessionKey(rawKey)
        val a = api ?: return
        val t = withTimelineSync(key) { it.current() } ?: return
        val first = t.turns.firstOrNull() ?: return
        runCatching { a.page(key, first.anchor) }.onSuccess { r ->
            updateTimeline(key) { TurnStore.prependOlder(it, r.turns, r.hasOlder) }
        }
    }

    suspend fun send(rawKey: String, text: String, mode: String): SendOutcome {
        val key = sessionKey(rawKey)
        val a = api ?: return SendOutcome.Failed("offline")
        val (sessionReady, timeline) = withTimelineSync(key) { it.isReady(hello?.epoch) to it.current() }
        if (!sessionReady || timeline == null) {
            requestResync(key, fresh = true)
            return SendOutcome.SessionNotReady
        }
        val messageId = "m_${UUID.randomUUID()}"
        // Pending identity exists for every mode (same-id retry after an ambiguous outcome
        // must reuse mode + id, spec §D); only prompt inserts the optimistic bubble upfront.
        val pending = PendingSend(
            messageId = messageId,
            text = text.trim(),
            status = PendingSendStatus.Sending,
            baselineAnchors = timeline.turns.mapTo(HashSet()) { it.anchor },
            baselineTailAnchor = timeline.turns.lastOrNull()?.anchor,
            createdAt = System.currentTimeMillis(),
            mode = mode,
        )
        if (mode == "prompt") {
            _pendingSends.update { current -> current + (key to (current[key].orEmpty() + pending)) }
        }
        return sendWithId(a, key, text, mode, messageId, pending)
    }

    /** Retry an ambiguous delivery with the same ID so the desktop can deduplicate it. */
    suspend fun retryPendingSend(rawKey: String, messageId: String): SendOutcome {
        val key = sessionKey(rawKey)
        val pending = _pendingSends.value[key].orEmpty().firstOrNull { it.messageId == messageId }
            ?: return SendOutcome.Failed("pending message not found")
        val a = api ?: return SendOutcome.Unknown
        if (!canSendSession(key)) return SendOutcome.SessionNotReady
        updatePending(key, messageId) { it.copy(status = PendingSendStatus.Sending) }
        return sendWithId(a, key, pending.text, pending.mode, messageId, pending, retainPendingOnFailure = true)
    }

    /**
     * Caps bound to the hello of the currently published Ready connection state — never a
     * separately-mutated hello var, so a reconnect/host switch can neither leak the old
     * host's feature set nor drop the new host's (spec B2).
     */
    private fun tuiCapsNow(): List<String>? =
        TuiSend.capsFor((_connection.value as? HostConnection.State.Ready)?.hello?.features)

    /** Insert-or-update the pending entry as Unknown (retention channel for ambiguous outcomes). */
    private fun retainUnknownPending(key: String, pending: PendingSend) {
        _pendingSends.update { current ->
            val sends = current[key].orEmpty()
            val next = if (sends.any { it.messageId == pending.messageId }) {
                sends.map { if (it.messageId == pending.messageId) it.copy(status = PendingSendStatus.Unknown) else it }
            } else {
                sends + pending.copy(status = PendingSendStatus.Unknown)
            }
            current + (key to next)
        }
    }

    private suspend fun sendWithId(
        a: RemoteApi,
        key: String,
        text: String,
        mode: String,
        messageId: String,
        pending: PendingSend?,
        retainPendingOnFailure: Boolean = false,
    ): SendOutcome {
        return try {
            val result = a.send(key, text, mode, messageId, tuiCapsNow())
            val disposition = TuiSend.dispositionOf(result.tuiOwned, result.disposition)
            if (!result.accepted || disposition == "aborted_before_start") {
                // Definitive non-delivery (also terminal on retry): the pending bubble is
                // dropped — an Unknown bubble must never suggest retrying a settled verdict.
                // aborted_before_start never entered the transcript either (spec §D).
                pending?.let { updatePending(key, it.messageId) { null } }
                if (disposition == "aborted_before_start") SendOutcome.Failed("aborted_before_start", code = "aborted_before_start", text = text)
                else SendOutcome.Failed("host did not accept the message", text = text)
            } else if (disposition == "handled") {
                // Extension swallowed the text: it never enters the transcript, so the
                // pending bubble must end now — never park it awaiting a turn (spec §D).
                pending?.let { updatePending(key, it.messageId) { null } }
                SendOutcome.Sent(disposition, text = text)
            } else {
                pending?.let { updatePending(key, it.messageId) { it.copy(status = PendingSendStatus.Accepted) } }
                pending?.let { schedulePendingReconcile(key) }
                SendOutcome.Sent(disposition, text = text)
            }
        } catch (e: HostConnection.CallException) {
            // Coded host rejection (spec §D): ONE resend channel — the pending bubble is
            // always dropped (unknown_state included) and Failed carries the text so the
            // UI restores the draft exactly once; resending happens only explicitly from
            // the composer. (Transport-unknown below keeps the bubble instead: there the
            // draft was never restored, so the bubble is the single retention channel.)
            pending?.let { updatePending(key, it.messageId) { null } }
            SendOutcome.Failed(e.message ?: "send failed", code = e.code, text = text)
        } catch (e: HostConnection.ConnectionLost) {
            pending?.let { retainUnknownPending(key, it) }
            pending?.let { schedulePendingReconcile(key) }
            SendOutcome.Unknown
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            pending?.let { retainUnknownPending(key, it) }
            pending?.let { schedulePendingReconcile(key) }
            SendOutcome.Unknown
        } catch (e: kotlinx.coroutines.CancellationException) {
            pending?.let { retainUnknownPending(key, it) }
            pending?.let { schedulePendingReconcile(key) }
            throw e
        } catch (e: Exception) {
            pending?.let {
                updatePending(key, it.messageId) { current ->
                    if (retainPendingOnFailure) current.copy(status = PendingSendStatus.Unknown) else null
                }
            }
            // Retry keeps the Unknown bubble as the single resend channel (same message ID):
            // reporting Failed here would also restore the draft and offer two retries.
            if (retainPendingOnFailure) SendOutcome.Unknown
            else SendOutcome.Failed(e.message ?: "send failed", text = text)
        }
    }

    private val pendingResyncScheduled = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    private fun schedulePendingReconcile(rawKey: String) {
        val key = sessionKey(rawKey)
        if (!pendingResyncScheduled.add(key)) return
        scope.launch {
            delay(1_500)
            pendingResyncScheduled.remove(key)
            val stillPending = _pendingSends.value[key].orEmpty().any {
                it.status == PendingSendStatus.Accepted || it.status == PendingSendStatus.Unknown
            }
            if (stillPending) requestResync(key, fresh = false)
        }
    }

    /** Stop outcome for the open session: restored queue texts plus bridge-lane honesty (spec §D). */
    suspend fun abort(rawKey: String): AbortOutcome? = runCatching {
        api?.abort(sessionKey(rawKey), tuiCapsNow())?.let {
            AbortOutcome(restored = it.restored.orEmpty(), tuiAbortAccepted = it.tuiAbortAccepted == true, aborted = it.aborted)
        }
    }.getOrNull()

    /**
     * Poll `session.writerOwners` for display (spec C/T9), scoped to the canonical session
     * key so a slow answer can never paint another session's ownership cue. Only ever
     * called behind the `tuiInject` hello feature — an old host never sees the method.
     */
    suspend fun pollWriterOwner(rawKey: String) {
        val key = sessionKey(rawKey)
        val a = api ?: return
        if (tuiCapsNow() == null) {
            _writerOwners.update { it - key }
            return
        }
        val info = runCatching { a.writerOwners(key) }.getOrNull()
        _writerOwners.update { it + (key to info) }
    }

    private val commandCache = HashMap<String, Pair<Long, List<CommandInfo>>>()

    /** Slash commands for the session's project; cached briefly so the panel opens instantly. */
    suspend fun commands(rawKey: String, maxAgeMs: Long = 15_000): List<CommandInfo>? {
        val key = sessionKey(rawKey)
        commandCache[key]?.let { (at, list) -> if (System.currentTimeMillis() - at < maxAgeMs) return list }
        val list = runCatching { api?.commands(key) }.getOrNull() ?: return commandCache[key]?.second
        commandCache[key] = System.currentTimeMillis() to list
        return list
    }

    fun cachedCommands(rawKey: String): List<CommandInfo>? = commandCache[sessionKey(rawKey)]?.second

    suspend fun listFiles(rawKey: String, path: String): FileListResult? = runCatching { api?.listFiles(sessionKey(rawKey), path) }.getOrNull()

    suspend fun searchFiles(rawKey: String, query: String): List<FileEntry>? = runCatching { api?.searchFiles(sessionKey(rawKey), query) }.getOrNull()

    /** Rewind before the turn's user message; the message text on success, failure message otherwise. */
    suspend fun rewind(rawKey: String, anchor: String): Result<String> {
        val key = sessionKey(rawKey)
        return runCatching {
            val a = api ?: error("offline")
            a.rewind(key, anchor).editorText.orEmpty()
        }.onSuccess { reopen(key, fresh = true) }
    }

    suspend fun branches(rawKey: String): Result<List<BranchInfo>> {
        val key = sessionKey(rawKey)
        return runCatching { api?.branches(key) ?: error("offline") }
    }

    /** Make another branch active; viewers re-open like after a rewind. */
    suspend fun switchBranch(rawKey: String, leafId: String): Result<Unit> {
        val key = sessionKey(rawKey)
        return runCatching {
            (api ?: error("offline")).switchBranch(key, leafId)
            Unit
        }.onSuccess { reopen(key, fresh = true) }
    }

    /** Fork before a user message: the new session's key and the message to edit there. */
    suspend fun fork(rawKey: String, anchor: String): Result<ForkResult> = runCatching {
        (api ?: error("offline")).fork(sessionKey(rawKey), anchor).let { it.copy(sessionKey = sessionKey(it.sessionKey)) }
    }

    /** `review.diff`: file list (no [path]) or one file's lines; failure carries the host's message. */
    suspend fun reviewDiff(rawKey: String, scope: String, turnId: String? = null, path: String? = null): Result<ReviewDiffResult> {
        val key = sessionKey(rawKey)
        return runCatching { api?.reviewDiff(key, scope, turnId, path) ?: error("offline") }
    }

    suspend fun sessionStats(rawKey: String): SessionStatsResult? = runCatching { api?.stats(sessionKey(rawKey)) }.getOrNull()

    suspend fun dequeue(rawKey: String): Result<List<String>> = runCatching {
        (api ?: error("offline")).dequeue(sessionKey(rawKey)).restored.orEmpty()
    }

    suspend fun respondUi(rawKey: String, response: UiResponse): UiRespondResult {
        val key = sessionKey(rawKey)
        val tuiOwned = response.sessionKey != null && response.submissionId != null
        if (!tuiOwned) {
            val ack = runCatching { api?.respondUi(response) }.getOrNull() ?: return UiRespondResult(false)
            if (ack.accepted) updateTimeline(key) { TurnStore.removeUi(it, response.id) }
            return ack
        }
        if (response.cancelled == true) return submitTuiCancellation(key, response.id, response.submissionId!!)
        val result = response.result ?: return UiRespondResult(false, "invalid_result")
        val fingerprint = runCatching { uiSubmissionFingerprint(fingerprintResult(result)) }.getOrNull()
            ?: return UiRespondResult(false, "invalid_result")
        return submitTuiResponse(key, response, fingerprint)
    }

    suspend fun retryUi(rawKey: String, id: String): UiRespondResult {
        val key = sessionKey(rawKey)
        val previous = _uiSubmissions.value[uiSubmissionKey(key, id)]?.response ?: return UiRespondResult(false, "unknown_state")
        return respondUi(key, previous)
    }

    suspend fun cancelUi(rawKey: String, id: String, submissionId: String? = null): UiRespondResult {
        val key = sessionKey(rawKey)
        if (submissionId != null) return submitTuiCancellation(key, id, submissionId)
        val ack = runCatching { api?.cancelUi(id) }.getOrNull() ?: return UiRespondResult(false)
        if (ack.accepted) updateTimeline(key) { TurnStore.removeUi(it, id) }
        return ack
    }

    suspend fun activityUi(rawKey: String, id: String): Boolean {
        val key = sessionKey(rawKey)
        return runCatching { api?.activityUi(id, key)?.accepted ?: false }.getOrDefault(false)
    }

    /** Explicitly closes the local, read-only recovery card after the owner fence changed. */
    fun dismissOwnerChangedUi(rawKey: String, id: String) {
        val key = sessionKey(rawKey)
        val routeKey = uiSubmissionKey(key, id)
        if (_uiSubmissions.value[routeKey]?.phase != UiSubmissionPhase.OWNER_CHANGED) return
        updateTimeline(key) { TurnStore.removeUi(it, id) }
        _uiSubmissions.update { it - routeKey }
        notifier?.clearTuiQuestion(key, id)
    }

    private fun clearReplacedOwnerChangedRequests(key: String, replacementId: String) {
        val prefix = "$key\u0000"
        val routeKeys = _uiSubmissions.value
            .filter { (routeKey, progress) -> routeKey.startsWith(prefix) && progress.phase == UiSubmissionPhase.OWNER_CHANGED }
            .keys
            .filter { it.removePrefix(prefix) != replacementId }
        if (routeKeys.isEmpty()) return
        val ids = routeKeys.map { it.removePrefix(prefix) }.toSet()
        updateTimeline(key) { timeline -> ids.fold(timeline) { current, id -> TurnStore.removeUi(current, id) } }
        _uiSubmissions.update { states -> states - routeKeys.toSet() }
        ids.forEach { notifier?.clearTuiQuestion(key, it) }
    }

    fun clearTuiQuestionNotification(rawKey: String, id: String) {
        notifier?.clearTuiQuestion(sessionKey(rawKey), id)
    }

    private suspend fun submitTuiCancellation(key: String, id: String, submissionId: String): UiRespondResult {
        val response = UiResponse(id = id, cancelled = true, sessionKey = key, submissionId = submissionId)
        val result = buildJsonObject { put("cancelled", true); put("answers", JsonArray(emptyList())) }
        val fingerprint = uiSubmissionFingerprint(result)
        return submitTuiResponse(key, response, fingerprint, cancellation = true)
    }

    private suspend fun submitTuiResponse(
        key: String,
        response: UiResponse,
        fingerprint: String,
        cancellation: Boolean = false,
    ): UiRespondResult {
        val routeKey = uiSubmissionKey(key, response.id)
        val submissionId = response.submissionId ?: return UiRespondResult(false, "invalid_result")
        val current = _uiSubmissions.value[routeKey] ?: UiSubmissionProgress()
        if (current.phase == UiSubmissionPhase.OWNER_CHANGED) return UiRespondResult(false, "not_owner")
        if (current.phase == UiSubmissionPhase.SUBMITTING) return UiRespondResult(false, "unknown_state")
        if (current.phase == UiSubmissionPhase.UNKNOWN && (current.submissionId != submissionId || current.fingerprint != fingerprint)) {
            return UiRespondResult(false, "unknown_state")
        }
        if (current.phase == UiSubmissionPhase.OPEN && current.submissionId == submissionId && current.fingerprint != fingerprint) {
            return UiRespondResult(false, "submission_conflict")
        }
        val request = current.request ?: _timelines.value[key]?.pendingUi?.firstOrNull { it.id == response.id } as? UiAskQuestions
        _uiSubmissions.update { it + (routeKey to UiSubmissionProgress(UiSubmissionPhase.SUBMITTING, submissionId, fingerprint, response, request = request)) }
        val a = api ?: run {
            setUiProgressIfCurrent(routeKey, submissionId, fingerprint, UiSubmissionProgress(UiSubmissionPhase.OPEN, submissionId, fingerprint, response, "offline", request = request))
            return UiRespondResult(false, "unsupported")
        }
        val ack = try {
            if (cancellation) a.cancelUi(response.id, key, submissionId) else a.respondUi(response)
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            setUiProgressIfCurrent(routeKey, submissionId, fingerprint, UiSubmissionProgress(UiSubmissionPhase.UNKNOWN, submissionId, fingerprint, response, "unknown_state", request = request))
            return UiRespondResult(false, "unknown_state")
        }
        // ui.dismiss may race the RPC response; do not resurrect a request the receipt already closed.
        if (_uiSubmissions.value[routeKey]?.submissionId != submissionId) return ack
        val ownerChanged = ownerChangedProgressAfterAck(_uiSubmissions.value[routeKey], request, ack)
        if (ownerChanged != null) {
            _uiSubmissions.update { it + (routeKey to ownerChanged) }
            notifier?.clearTuiQuestion(key, response.id)
        } else if (ack.accepted) {
            setUiProgressIfCurrent(routeKey, submissionId, fingerprint, UiSubmissionProgress(UiSubmissionPhase.SUBMITTING, submissionId, fingerprint, response, ack.status ?: "accepted", request = request))
        } else when (ack.status) {
            "invalid_result", "rate_limited" -> setUiProgressIfCurrent(
                routeKey, submissionId, fingerprint,
                UiSubmissionProgress(UiSubmissionPhase.OPEN, submissionId, fingerprint, response, ack.status, ack.retryAfterMs, request),
            )
            "already_answered", "expired", "generation_stale", "unauthorized", "unsupported" -> {
                updateTimeline(key) { TurnStore.removeUi(it, response.id) }
                _uiSubmissions.update { it - routeKey }
                notifier?.clearTuiQuestion(key, response.id)
            }
            else -> setUiProgressIfCurrent(routeKey, submissionId, fingerprint, UiSubmissionProgress(UiSubmissionPhase.UNKNOWN, submissionId, fingerprint, response, ack.status ?: "unknown_state", ack.retryAfterMs, request))
        }
        return ack
    }

    private fun setUiProgressIfCurrent(routeKey: String, submissionId: String, fingerprint: String, next: UiSubmissionProgress) {
        _uiSubmissions.update { states ->
            val current = states[routeKey]
            if (current?.submissionId == submissionId && current.fingerprint == fingerprint) states + (routeKey to next) else states
        }
    }

    private fun fingerprintResult(result: kotlinx.serialization.json.JsonElement): kotlinx.serialization.json.JsonElement = when (result) {
        is JsonObject -> JsonObject(result.filterKeys { it != "cancelled" })
        else -> result
    }

    suspend fun models(rawKey: String): ModelListResult? = runCatching { api?.models(sessionKey(rawKey)) }.getOrNull()
    suspend fun setModel(rawKey: String, id: String): Result<Unit> {
        val a = api ?: return Result.failure(IllegalStateException("offline"))
        return runCatching { a.setModel(sessionKey(rawKey), id) }.map { }
    }
    private val _pendingShare = MutableStateFlow<SharedContent?>(null)
    /** Shared from another app; the next opened session takes it into its composer. */
    val pendingShare: StateFlow<SharedContent?> = _pendingShare
    fun share(content: SharedContent) { _pendingShare.value = content }
    fun takeShare(): SharedContent? = _pendingShare.value.also { _pendingShare.value = null }

    /** Set by [dev.pi.remote.app.AppGraph]: run notifications and the background keep-alive. */
    var notifier: RunNotifier? = null
    private var keptAlive = false

    /** Notify on running → done/failed and on a new question, unless the user is looking at it. */
    private fun noticeTransitions(before: Map<String, SessionSummary>, after: List<SessionSummary>) {
        val n = notifier ?: return
        val completionsOn = completionsEnabled()
        for (s in after) {
            val previous = before[s.sessionKey]
            val openAndVisible = foreground && isActiveOpen(s.sessionKey)
            previous?.pendingUiRequestId?.let { previousId ->
                if (previousId != s.pendingUiRequestId) n.clearTuiQuestion(s.sessionKey, previousId)
            }
            if (notifyGate.shouldNotify(s.sessionKey, previous?.status, s.status, s.updatedAt, s.settledOutcome, s.settledAt, previous?.settledAt, openAndVisible, completionsOn, s.pendingUiSource)) n.notifySession(s)
            if (notifyGate.shouldNotifyTuiAsk(s.sessionKey, s.pendingUiSource, s.pendingUiRequestId, foreground)) n.notifySession(s)
            backstopKeepAliveGate.observe(s.sessionKey, previous?.status, s.status, s.settledOutcome, System.currentTimeMillis())
        }
        updateKeepAlive()
    }

    /**
     * Reconnect catch-up: a run that finished while we were disconnected never delivered its
     * transition. The host attaches `settledOutcome` only for the bounded freshness window, so
     * trust that proof rather than subtracting summary updatedAt stamps: their delta includes
     * the entire run duration and would discard every long build even when it finished moments ago.
     * Pending questions remain catch-up eligible until answered. Shares [notifyGate] with the live
     * path, so cached status/timestamp and dedupe prevent replaying an already-delivered outcome.
     */
    private fun catchUpNotifications(cached: Map<String, SessionSummary>, fresh: List<SessionSummary>) {
        val n = notifier ?: return
        val completionsOn = completionsEnabled()
        for (s in fresh) {
            val prev = cached[s.sessionKey]
            if (prev == null) {
                if (notifyGate.shouldNotifyTuiAsk(s.sessionKey, s.pendingUiSource, s.pendingUiRequestId, foreground)) n.notifySession(s)
                continue
            }
            val openAndVisible = foreground && isActiveOpen(s.sessionKey)
            prev.pendingUiRequestId?.let { previousId ->
                if (previousId != s.pendingUiRequestId) n.clearTuiQuestion(s.sessionKey, previousId)
            }
            if (notifyGate.shouldNotify(s.sessionKey, prev.status, s.status, s.updatedAt, s.settledOutcome, s.settledAt, prev.settledAt, openAndVisible, completionsOn, s.pendingUiSource)) n.notifySession(s)
            if (notifyGate.shouldNotifyTuiAsk(s.sessionKey, s.pendingUiSource, s.pendingUiRequestId, foreground)) n.notifySession(s)
            backstopKeepAliveGate.observe(s.sessionKey, prev.status, s.status, s.settledOutcome, System.currentTimeMillis())
        }
        updateKeepAlive()
    }

    /** In the background, stay connected while running or while a backstop-idle session may still settle. */
    private fun updateKeepAlive() {
        val now = System.currentTimeMillis()
        val running = _inbox.value.sessions.count { it.status == "running" }
        val uncertain = backstopKeepAliveGate.activeCount(now)
        val watched = running + uncertain
        val want = !foreground && watched > 0
        if (want) {
            stopJob?.cancel()
            stopJob = null
            notifier?.keepAlive(watched)
            keptAlive = true
        } else if (keptAlive) {
            notifier?.keepAlive(0)
            keptAlive = false
            if (!foreground) scheduleDisconnect()
        }
        scheduleBackstopGraceExpiry(now)
    }

    /** Re-evaluate keep-alive when an uncertain backstop grace expires, even without new wire events. */
    private fun scheduleBackstopGraceExpiry(now: Long) {
        val expiresAt = backstopKeepAliveGate.nextExpiry(now)
        if (expiresAt == null) {
            backstopGraceJob?.cancel()
            backstopGraceJob = null
            return
        }
        backstopGraceJob?.cancel()
        backstopGraceJob = scope.launch {
            delay((expiresAt - System.currentTimeMillis()).coerceAtLeast(0))
            backstopGraceJob = null
            updateKeepAlive()
        }
    }

    private fun scheduleDisconnect() {
        stopJob?.cancel()
        stopJob = scope.launch {
            delay(30_000)
            disconnect()
        }
    }

    /** Set by [dev.pi.remote.app.AppGraph]; receives our own uploads so they show without a download. */
    var attachmentStore: AttachmentStore? = null

    /** Uploads one prepared attachment; returns the host path the prompt should reference. */
    suspend fun upload(prepared: PreparedAttachment): Result<String> = runCatching {
        val a = api ?: error("offline")
        val data = withContext(Dispatchers.Default) { android.util.Base64.encodeToString(prepared.bytes, android.util.Base64.NO_WRAP) }
        a.upload(prepared.name, prepared.mime, data).path.also { path -> attachmentStore?.put(path, prepared.bytes) }
    }

    suspend fun downloadAttachment(path: String): ByteArray? {
        val a = api ?: return null
        val r = a.attachment(path)
        return withContext(Dispatchers.Default) { android.util.Base64.decode(r.data, android.util.Base64.NO_WRAP) }
    }
    suspend fun setThinking(rawKey: String, level: String): Result<Unit> {
        val a = api ?: return Result.failure(IllegalStateException("offline"))
        return runCatching { a.setThinking(sessionKey(rawKey), level) }.map { }
    }
    suspend fun capabilities(rawKey: String): List<CapabilityRow> = runCatching { api?.capabilities(sessionKey(rawKey)) }.getOrNull().orEmpty()
    suspend fun setCapability(rawKey: String, id: String, on: Boolean) = runCatching { api?.setCapability(sessionKey(rawKey), id, on) }
    suspend fun cacheWarming(): String? = runCatching { api?.cacheWarming() }.getOrNull()
    suspend fun setCacheWarming(mode: String) = runCatching { api?.setCacheWarming(mode) }
    suspend fun toolDetail(rawKey: String, toolCallId: String): ToolDetailResult? = runCatching { api?.toolDetail(sessionKey(rawKey), toolCallId) }.getOrNull()
    suspend fun createSession(projectId: String, caps: List<String>?): String? = runCatching {
        api?.create(projectId, caps)?.sessionKey?.let(::sessionKey)
    }.getOrNull()

    /** Draft-lane create: keeps the failure kind so an unknown outcome is never retried blindly. */
    suspend fun createSessionOutcome(projectId: String, caps: List<String>?): CreateOutcome {
        val a = api ?: return CreateOutcome.Failed("offline")
        return try {
            CreateOutcome.Created(sessionKey(a.create(projectId, caps).sessionKey))
        } catch (e: HostConnection.CallException) {
            // Only codes provably thrown before session creation are definitive; the rest
            // (internal post-creation failures included) may already have created a session.
            classifyCreateError(e.code, e.message)
        } catch (e: HostConnection.ConnectionLost) {
            CreateOutcome.Unknown
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            CreateOutcome.Unknown
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            // Unclassified transport/decode failure: assume the create may have landed (safe side).
            CreateOutcome.Unknown
        }
    }

    fun canSendSession(rawKey: String): Boolean =
        withTimelineSync(sessionKey(rawKey)) { it.isReady(hello?.epoch) }

    val canWrite: Boolean get() = (hello?.role ?: _active.value?.role) == "operator"

    /** mermaid.min.js served by the desktop, verified against the hash from the encrypted hello. */
    suspend fun mermaidScript(): File? = withContext(Dispatchers.IO) {
        val info = hello?.assets?.firstOrNull { it.name == "mermaid.min.js" } ?: return@withContext null
        val file = File(assetDir, "${info.sha256}.js")
        if (file.exists()) return@withContext file
        val endpoint = (conn?.state?.value as? HostConnection.State.Ready)?.endpoint ?: return@withContext null
        val u = URI(endpoint)
        runCatching {
            val bytes = URI("http", null, u.host, u.port, "/assets/mermaid.min.js", null, null).toURL().openStream().use { it.readBytes() }
            val sha = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
            if (sha != info.sha256) return@runCatching null
            assetDir.mkdirs()
            file.writeBytes(bytes)
            file
        }.getOrNull()
    }
}
