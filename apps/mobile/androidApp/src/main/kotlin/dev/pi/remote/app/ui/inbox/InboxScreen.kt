package dev.pi.remote.app.ui.inbox

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.draw.rotate
import dev.pi.remote.app.data.LocalUiPrefs
import dev.pi.remote.app.data.UiPrefs
import dev.pi.remote.app.ui.Banner
import dev.pi.remote.app.ui.Segmented
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.scrollBy
import androidx.compose.ui.semantics.scrollToIndex
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.pi.remote.R
import dev.pi.remote.app.data.InboxState
import dev.pi.remote.app.data.RemoteRepository
import dev.pi.remote.app.theme.Pi
import dev.pi.remote.app.theme.PiIcon
import dev.pi.remote.app.theme.PiIcons
import dev.pi.remote.app.ui.ConnectionBanner
import dev.pi.remote.app.ui.Dot
import dev.pi.remote.app.ui.Hairline
import dev.pi.remote.app.ui.IconAction
import dev.pi.remote.app.ui.PiSheet
import dev.pi.remote.app.ui.QuietSwitch
import dev.pi.remote.app.ui.SectionLabel
import dev.pi.remote.app.ui.ShimmerText
import dev.pi.remote.app.ui.Spinner
import dev.pi.remote.app.ui.countsLine
import dev.pi.remote.app.ui.formatAgo
import dev.pi.remote.app.ui.useTicker
import dev.pi.remote.app.ui.PullRefresh
import dev.pi.remote.app.ui.verbFor
import dev.pi.remote.net.HostConnection
import dev.pi.remote.protocol.SessionSummary
import dev.pi.remote.text.formatClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun InboxScreen(repo: RemoteRepository, onOpen: (String) -> Unit, onHosts: () -> Unit) {
    val inbox by repo.inbox.collectAsState()
    val active by repo.active.collectAsState()
    val connection by repo.connection.collectAsState()
    val prefs = LocalUiPrefs.current
    val grouping by (prefs?.grouping ?: remember { kotlinx.coroutines.flow.MutableStateFlow("status") }).collectAsState()
    val scope = rememberCoroutineScope()
    var picking by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var pendingProject by remember { mutableStateOf<String?>(null) }
    val shared by repo.pendingShare.collectAsState()
    val canCreate = repo.canWrite && connection is HostConnection.State.Ready

    fun create(projectId: String) {
        if (pendingProject != null) return
        pendingProject = projectId
        prefs?.lastProject = projectId
        scope.launch {
            // Creating starts a pi worker on the desktop (cold start, ~seconds): show progress meanwhile.
            val key = repo.createSession(projectId, null)
            pendingProject = null
            picking = false
            if (key != null) onOpen(key)
        }
    }

    Column {
        if (shared != null) Banner(stringResource(R.string.share_pending), stringResource(R.string.share_discard)) { repo.takeShare() }
        InboxContent(
            hostName = active?.hostName.orEmpty(),
            scrollStateKey = active?.hostId.orEmpty(),
            connection = connection,
            inbox = inbox,
            canCreate = canCreate,
            onOpen = onOpen,
            onHosts = onHosts,
            onRetry = repo::retry,
            onNew = { picking = true },
            grouping = grouping,
            onNewIn = { create(it) },
            onMenu = { menu = true },
            refreshing = refreshing,
            onRefresh = {
                if (!refreshing) scope.launch {
                    refreshing = true
                    val started = System.currentTimeMillis()
                    repo.refreshInbox()
                    // Let the ring turn at least once, so a fast reply does not read as a flicker.
                    delay((600 - (System.currentTimeMillis() - started)).coerceAtLeast(0))
                    refreshing = false
                }
            },
            modifier = Modifier.weight(1f),
        )
    }
    if (picking) {
        PiSheet(onDismiss = { picking = false }) {
            Column(Modifier.padding(bottom = 18.dp)) {
                Text(stringResource(R.string.new_session_title), style = Pi.t.bodyMedium.copy(color = Pi.c.fg), modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
                SectionLabel(stringResource(R.string.new_session_pick))
                // New chats go to real projects; desktop temporary chats are one-offs.
                val last = prefs?.lastProject
                for (p in inbox.projects.filter { !it.temporary }.sortedByDescending { it.id == last }) {
                    Row(
                        Modifier.fillMaxWidth().clickable(role = Role.Button) { create(p.id) }.padding(horizontal = 20.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(p.name, style = Pi.t.body.copy(color = Pi.c.fg))
                            Text(p.id, style = Pi.t.meta.copy(color = Pi.c.fg3), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        if (pendingProject == p.id) Text(stringResource(R.string.creating), style = Pi.t.meta.copy(color = Pi.c.fg3))
                        else PiIcon(PiIcons.ChevronRight, Pi.c.fg3)
                    }
                }
            }
        }
    }
    if (menu && prefs != null) InboxMenu(prefs, onHosts = { menu = false; onHosts() }, onDismiss = { menu = false })
}

/** Theme, language and inbox grouping. */
@Composable
private fun InboxMenu(prefs: UiPrefs, onHosts: () -> Unit, onDismiss: () -> Unit) {
    val theme by prefs.theme.collectAsState()
    val language by prefs.language.collectAsState()
    val activity = androidx.compose.ui.platform.LocalContext.current as? android.app.Activity
    val grouping by prefs.grouping.collectAsState()
    val notifyComplete by prefs.notifyComplete.collectAsState()
    PiSheet(onDismiss) {
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.menu_theme), style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(top = 6.dp))
            Segmented(listOf("system" to stringResource(R.string.theme_system), "light" to stringResource(R.string.theme_light), "dark" to stringResource(R.string.theme_dark)), theme, prefs::setTheme)
            Text(stringResource(R.string.menu_language), style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(top = 10.dp))
            // Language names stay in their own language.
            Segmented(listOf("system" to stringResource(R.string.theme_system), "vi" to "Tiếng Việt", "en" to "English", "zh" to "简体中文"), language, onSelect = { if (prefs.setLanguage(it)) activity?.recreate() })
            Text(stringResource(R.string.menu_grouping), style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(top = 10.dp))
            Segmented(listOf("status" to stringResource(R.string.group_status), "project" to stringResource(R.string.group_project)), grouping, prefs::setGrouping)
            Text(stringResource(R.string.menu_notifications), style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(top = 10.dp))
            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.notif_complete_title), style = Pi.t.body.copy(color = Pi.c.fg))
                    Text(stringResource(R.string.notif_complete_desc), style = Pi.t.meta.copy(color = Pi.c.fg3))
                }
                QuietSwitch(notifyComplete, prefs::setNotifyComplete, stringResource(R.string.notif_complete_title))
            }
            Hairline(Modifier.padding(top = 10.dp))
            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onHosts), verticalAlignment = Alignment.CenterVertically) {
                PiIcon(PiIcons.Monitor, Pi.c.fg2, 16.dp)
                Spacer(Modifier.width(12.dp))
                Text(stringResource(R.string.inbox_hosts), style = Pi.t.body.copy(color = Pi.c.fg))
            }
        }
    }
}

private const val TEMPORARY = "__temporary__"

private fun dayBucket(ms: Long, now: Long): Int {
    val day = 86_400_000L
    val off = java.util.TimeZone.getDefault().getOffset(now).toLong()
    val diff = Math.floorDiv(now + off, day) - Math.floorDiv(ms + off, day)
    return when {
        diff <= 0 -> 0
        diff == 1L -> 1
        diff < 7 -> 2
        else -> 3
    }
}

/** Lowercase + strip diacritics (đ→d) so the inbox filter matches regardless of case/accents. */
fun normalizeSearchText(text: String): String {
    val nfd = java.text.Normalizer.normalize(text.lowercase(), java.text.Normalizer.Form.NFD)
    return nfd.replace('đ', 'd').replace(Regex("\\p{Mn}+"), "")
}

/** Realtime inbox filter: title or preview contains the query (case/diacritic-insensitive). */
fun sessionMatchesQuery(s: SessionSummary, rawQuery: String): Boolean {
    val q = normalizeSearchText(rawQuery.trim())
    if (q.isEmpty()) return true
    return normalizeSearchText(s.title).contains(q) || normalizeSearchText(s.preview.orEmpty()).contains(q)
}

/** The failed status already conveys the outcome; hide its generic duplicate preview in inbox. */
internal fun inboxRowPreview(s: SessionSummary): String? =
    s.preview?.takeUnless { s.status == "failed" && it.trim().lowercase() in setOf("error", "failed") }

/** scrollToItem(0) that no-ops instead of throwing when the list has not laid out / shrank. */
private suspend fun LazyListState.scrollToTopSafely() {
    try {
        scrollToItem(0)
    } catch (e: CancellationException) {
        throw e
    } catch (e: IndexOutOfBoundsException) {
        // No items laid out yet: the list starts at the top by construction.
    } catch (e: IllegalArgumentException) {
        // Some Compose versions require() on a stale index instead of throwing IOOBE.
    }
}

/** Stateless inbox (also used by screenshot tests). */
@Composable
fun InboxContent(
    hostName: String,
    connection: HostConnection.State,
    inbox: InboxState,
    canCreate: Boolean,
    onOpen: (String) -> Unit,
    onHosts: () -> Unit,
    onRetry: () -> Unit,
    onNew: () -> Unit,
    grouping: String = "status",
    onNewIn: ((String) -> Unit)? = null,
    onMenu: (() -> Unit)? = null,
    refreshing: Boolean = false,
    onRefresh: () -> Unit = {},
    modifier: Modifier = Modifier.fillMaxSize(),
    listState: LazyListState = remember { LazyListState() },
    scrollStateKey: String = hostName,
) {
    var filter by remember { mutableStateOf<String?>(null) }
    var searchOpen by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf(TextFieldValue("")) }
    val queryText = query.text
    val focusRequester = remember { FocusRequester() }
    // Keep the old visual pill (text line + 9dp vertical padding on each side); the clear
    // control gets a separate 48dp target that may extend outside that visual surface.
    val searchSurfaceHeight = (Pi.t.secondary.lineHeight.value * LocalDensity.current.fontScale).dp + 18.dp
    val searchTargetHeight = maxOf(48.dp, searchSurfaceHeight)
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    LaunchedEffect(searchOpen) {
        if (searchOpen) {
            focusRequester.requestFocus()
        } else {
            focusManager.clearFocus()
            keyboardController?.hide()
        }
    }
    val collapsed = remember { mutableStateMapOf<String, Boolean>() }
    val byProject = grouping == "project"
    val temporaryIds = inbox.projects.filter { it.temporary }.map { it.id }.toSet()
    val regular = inbox.projects.filter { !it.temporary }
    // A filter pointing at a project gone from this host's snapshot (removed project,
    // last temporary chat ended) would strand the list empty with no chip row to escape
    // through; treat it as unfiltered and clear the stored value in an effect below.
    val staleFilter = inbox.loaded && filter != null && filter !in regular.map { it.id } && !(filter == TEMPORARY && temporaryIds.isNotEmpty())
    val effectiveFilter = if (staleFilter) null else filter
    val sessions = inbox.sessions.filter {
        byProject || effectiveFilter == null || (if (effectiveFilter == TEMPORARY) it.projectId in temporaryIds else it.projectId == effectiveFilter)
    }
    val searched = if (queryText.isBlank()) sessions else sessions.filter { sessionMatchesQuery(it, queryText) }
    val running = searched.filter { it.status == "running" }
    // Deliberate-scroll detection is deliberately simple, and everything here is plain
    // remember (per navigation entry, never saveable): exit + return is a fresh entry at
    // the top, not a restore. Record user scroll ONLY at genuine input dispatch points
    // where the list actually consumed movement:
    // - nested-scroll postScroll from a UserInput/Wheel source (drag/fling/wheel), and
    // - the semantics scroll actions below (TalkBack/a11y scroll), gated on consuming
    //   (out-of-range index or unconsumed delta is a no-op returning false, like LazyList).
    // Programmatic scrolls, data churn and row focus-gain are NOT user scroll: focus can
    // land on an already-visible row without scrolling (dpad/tab/mouse, focus restore),
    // so it must never suppress the entry correction. Known gap: dpad/TalkBack focus
    // navigation that only bringIntoView-scrolls reaches neither detector — device smoke
    // still owed there; functionality is preserved, no proof claimed.
    var userScrolled by remember { mutableStateOf(false) }
    var lastHostKey by remember { mutableStateOf(scrollStateKey) }
    val scrollScope = rememberCoroutineScope()
    val userScrollEffects = remember(listState) {
        object : NestedScrollConnection {
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if ((source == NestedScrollSource.UserInput || source == NestedScrollSource.Wheel) && consumed.y != 0f) {
                    userScrolled = true
                }
                return Offset.Zero
            }
        }
    }
    val userScrollSemantics = Modifier.semantics {
        scrollToIndex { index ->
            if (index !in 0 until listState.layoutInfo.totalItemsCount) {
                false
            } else {
                val movesViewport = index != listState.firstVisibleItemIndex || listState.firstVisibleItemScrollOffset != 0
                scrollScope.launch {
                    try {
                        // Re-check at execution time: a snapshot may have shrunk the list since
                        // the action, and scrollToItem throws on a stale index.
                        if (index < listState.layoutInfo.totalItemsCount) {
                            listState.scrollToItem(index)
                            if (movesViewport) userScrolled = true
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: IndexOutOfBoundsException) {
                        // Stale a11y index after a shrink: no-op instead of crashing.
                    } catch (e: IllegalArgumentException) {
                        // Some Compose versions require() on a stale index instead.
                    }
                }
                true
            }
        }
        scrollBy { _, deltaY ->
            if (deltaY == 0f || (deltaY > 0f && !listState.canScrollForward) || (deltaY < 0f && !listState.canScrollBackward)) {
                false
            } else {
                // dispatchRawDelta returns the consumed portion of the delta.
                val consumed = listState.dispatchRawDelta(deltaY)
                if (consumed != 0f) userScrolled = true
                consumed != 0f
            }
        }
    }
    // Every entry starts at the top (Running above Today when present), whatever position
    // a restored LazyListState or a previous visit left behind.
    LaunchedEffect(Unit) { listState.scrollToTopSafely() }
    LaunchedEffect(scrollStateKey) {
        // An empty key means the host has not resolved yet (cold start / restore): never
        // a host switch, never a reset. A real switch between two resolved hosts starts
        // fresh at the new host's top with no per-host UI state carried over (a foreign
        // project id would strand the new host empty). A switch that happened while
        // disposed needs no branch: re-entry composed fresh state and the entry effect
        // above already put the list at the top.
        if (scrollStateKey.isNotEmpty()) {
            if (lastHostKey.isNotEmpty() && lastHostKey != scrollStateKey) {
                userScrolled = false
                filter = null
                query = TextFieldValue("")
                collapsed.clear()
                searchOpen = false
                listState.scrollToTopSafely()
            }
            lastHostKey = scrollStateKey
        }
    }
    LaunchedEffect(running.isNotEmpty()) {
        if (running.isNotEmpty() && !userScrolled) listState.scrollToTopSafely()
    }
    LaunchedEffect(staleFilter) {
        if (staleFilter) filter = null
    }
    // Everything else (idle / needsInput / failed) falls into the normal time/project groups.
    val rest = searched.filter { it.status != "running" }
    val online = connection is HostConnection.State.Ready
    val now = useTicker(running.isNotEmpty())
    val dayLabels = listOf(stringResource(R.string.bucket_today), stringResource(R.string.bucket_yesterday), stringResource(R.string.bucket_week), stringResource(R.string.bucket_older))

    Column(modifier.background(Pi.c.bg)) {
        Row(Modifier.fillMaxWidth().height(56.dp).padding(start = 12.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) {
                Row(Modifier.clickable(role = Role.Button, onClick = onHosts).padding(horizontal = 6.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Dot(if (online) Pi.c.ok else Pi.c.fg3)
                    Spacer(Modifier.width(8.dp))
                    Text(hostName.ifEmpty { "pi" }, style = Pi.t.title.copy(color = Pi.c.fg), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    Spacer(Modifier.width(4.dp))
                    PiIcon(PiIcons.ChevronDown, Pi.c.fg3, 14.dp)
                }
            }
            IconAction(PiIcons.Search, stringResource(R.string.inbox_search), onClick = {
                searchOpen = !searchOpen
                if (!searchOpen) query = TextFieldValue("")
            })
            if (canCreate) IconAction(PiIcons.Plus, stringResource(R.string.inbox_new), onNew)
            onMenu?.let { IconAction(PiIcons.More, stringResource(R.string.more), it) }
        }
        ConnectionBanner(connection, onRetry)
        if (searchOpen) {
            val searchLabel = stringResource(R.string.inbox_search)
            val clearLabel = stringResource(R.string.inbox_search_clear)
            Box(Modifier.fillMaxWidth().padding(horizontal = 18.dp).height(searchTargetHeight).testTag("inbox-search-hit-area")) {
                Box(
                    Modifier.fillMaxWidth().height(searchSurfaceHeight).align(Alignment.Center)
                        .clip(RoundedCornerShape(10.dp)).background(Pi.c.surface).testTag("inbox-search-surface"),
                )
                Row(
                    Modifier.fillMaxWidth().height(searchTargetHeight).align(Alignment.Center).padding(start = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    BasicTextField(
                        query, { query = it }, textStyle = Pi.t.secondary.copy(color = Pi.c.fg), cursorBrush = SolidColor(Pi.c.fg), singleLine = true,
                        modifier = Modifier.weight(1f).height(searchTargetHeight).focusRequester(focusRequester)
                            .semantics { contentDescription = searchLabel }.testTag("inbox-search-input"),
                        decorationBox = { inner ->
                            Box(Modifier.fillMaxWidth().height(searchTargetHeight), contentAlignment = Alignment.CenterStart) {
                                if (queryText.isEmpty()) Text(searchLabel, style = Pi.t.secondary.copy(color = Pi.c.fg3))
                                inner()
                            }
                        },
                    )
                    Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                        if (queryText.isNotEmpty()) {
                            Box(
                                Modifier.fillMaxSize().clickable(role = Role.Button) { query = TextFieldValue("") }
                                    .semantics { contentDescription = clearLabel }.testTag("inbox-search-clear"),
                                contentAlignment = Alignment.Center,
                            ) { PiIcon(PiIcons.X, Pi.c.fg3, 16.dp) }
                        }
                    }
                }
            }
        }
        if (!byProject && inbox.projects.size > 1) {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                FilterTab(stringResource(R.string.inbox_all), effectiveFilter == null) { filter = null }
                for (p in regular) FilterTab(p.name, effectiveFilter == p.id) { filter = p.id }
                if (temporaryIds.isNotEmpty()) FilterTab(stringResource(R.string.temporary_chats), effectiveFilter == TEMPORARY) { filter = TEMPORARY }
            }
            Hairline()
        }
        PullRefresh(refreshing, onRefresh, Modifier.fillMaxSize()) {
            if (searched.isEmpty()) {
                // Scrollable so the empty state can be pulled too.
                LazyColumn(
                    Modifier.fillMaxSize().nestedScroll(userScrollEffects).then(userScrollSemantics).testTag("inbox-session-list"),
                    state = listState,
                ) {
                    item("empty") {
                        Box(Modifier.fillParentMaxSize(), contentAlignment = Alignment.Center) {
                            if (!inbox.loaded && online) Spinner(Pi.c.fg3, 18.dp) else Text(stringResource(if (queryText.isNotBlank()) R.string.inbox_no_match else R.string.inbox_empty), style = Pi.t.secondary.copy(color = Pi.c.fg3))
                        }
                    }
                }
                return@PullRefresh
            }
            LazyColumn(
                Modifier.fillMaxSize().nestedScroll(userScrollEffects).then(userScrollSemantics).testTag("inbox-session-list"),
                state = listState,
            ) {
                if (running.isNotEmpty()) {
                    item("h-run") { SectionLabel("${stringResource(R.string.inbox_running)} · ${running.size}") }
                    items(running, key = { it.sessionKey }) { SessionRow(it, now, onOpen, showProject = true) }
                }
                if (byProject) {
                    // One collapsible group per project (running sessions stay in their group on top).
                    for (p in regular) {
                        val list = rest.filter { it.projectId == p.id }
                        // Searching forces groups open visually (stored collapse state untouched).
                        val closed = queryText.isBlank() && collapsed[p.id] == true
                        item("p-${p.id}") {
                            ProjectHeader(p.name, list.size, closed, onToggle = { if (queryText.isBlank()) collapsed[p.id] = !closed }, onNew = if (canCreate && onNewIn != null) ({ onNewIn(p.id) }) else null)
                        }
                        if (!closed) items(list, key = { it.sessionKey }) { SessionRow(it, now, onOpen, showProject = false) }
                    }
                    // All desktop temporary chats in one group, folded by default.
                    val temp = rest.filter { it.projectId in temporaryIds }
                    if (temp.isNotEmpty()) {
                        val closed = queryText.isBlank() && (collapsed[TEMPORARY] ?: true)
                        item("p-temp") { ProjectHeader(stringResource(R.string.temporary_chats), temp.size, closed, onToggle = { if (queryText.isBlank()) collapsed[TEMPORARY] = !closed }, onNew = null) }
                        if (!closed) items(temp, key = { it.sessionKey }) { SessionRow(it, now, onOpen, showProject = false) }
                    }
                    // Sessions whose project is not (yet) in the project list (cache restore,
                    // deleted project) still get a group per project id — never invisible.
                    val knownIds = regular.map { it.id }.toSet() + temporaryIds
                    val orphanGroups = rest.filter { it.projectId !in knownIds }.groupBy { it.projectId }
                        .entries.sortedByDescending { e -> e.value.maxOf { it.updatedAt } }
                    for ((pid, list) in orphanGroups) {
                        val key = "orphan-$pid"
                        val closed = queryText.isBlank() && collapsed[key] == true
                        item("p-$key") { ProjectHeader(pid, list.size, closed, onToggle = { if (queryText.isBlank()) collapsed[key] = !closed }, onNew = null) }
                        if (!closed) items(list, key = { it.sessionKey }) { SessionRow(it, now, onOpen, showProject = false) }
                    }
                } else {
                    val buckets = rest.groupBy { dayBucket(it.updatedAt, now) }.toSortedMap()
                    for ((b, list) in buckets) {
                        item("d-$b") { SectionLabel(dayLabels[b]) }
                        items(list, key = { it.sessionKey }) { SessionRow(it, now, onOpen, showProject = effectiveFilter == null) }
                    }
                }
                item("bottom") { Spacer(Modifier.height(24.dp)) }
            }
        }
    }
}

@Composable
private fun ProjectHeader(name: String, count: Int, closed: Boolean, onToggle: () -> Unit, onNew: (() -> Unit)?) {
    val angle by animateFloatAsState(if (closed) 0f else 90f, label = "group")
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onToggle).padding(start = 18.dp, end = 6.dp).heightIn(min = 40.dp), verticalAlignment = Alignment.CenterVertically) {
        PiIcon(PiIcons.ChevronRight, Pi.c.fg3, 12.dp, Modifier.rotate(angle))
        Spacer(Modifier.width(8.dp))
        Text(name, style = Pi.t.secondary.copy(color = Pi.c.fg), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        Spacer(Modifier.width(6.dp))
        Text("$count", style = Pi.t.meta.copy(color = Pi.c.fg3))
        Spacer(Modifier.weight(1f))
        onNew?.let { IconAction(PiIcons.Plus, stringResource(R.string.inbox_new), it, tint = Pi.c.fg3, size = 16.dp) }
    }
}

@Composable
private fun FilterTab(label: String, selected: Boolean, onClick: () -> Unit) {
    Column(Modifier.clickable(role = Role.Tab, onClick = onClick).padding(top = 10.dp)) {
        Text(label, style = Pi.t.secondary.copy(color = if (selected) Pi.c.fg else Pi.c.fg3))
        Spacer(Modifier.height(9.dp))
        Box(Modifier.height(1.5.dp).width(if (selected) 24.dp else 0.dp).background(Pi.c.fg))
    }
}

@Composable
private fun SessionRow(s: SessionSummary, now: Long, onOpen: (String) -> Unit, showProject: Boolean = true) {
    val temporaryLabel = stringResource(R.string.temporary_chats)
    val preview = inboxRowPreview(s)
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button) { onOpen(s.sessionKey) }.padding(horizontal = 18.dp, vertical = 11.dp)) {
        Box(Modifier.width(14.dp).padding(top = 3.dp), contentAlignment = Alignment.TopCenter) {
            when (s.status) {
                "needsInput" -> PiIcon(PiIcons.Question, Pi.c.warn, 14.dp)
                "running" -> Spinner(Pi.c.blue, 14.dp)
                else -> Unit
            }
        }
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(s.title.ifEmpty { stringResource(R.string.session_untitled) }, style = Pi.t.bodyMedium.copy(color = if (s.status == "idle") Pi.c.fg2 else Pi.c.fg), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Spacer(Modifier.width(10.dp))
                val right = if (s.status == "running" && s.startedAt != null) formatClock(now - s.startedAt!!) else formatAgo(s.updatedAt, now)
                Text(right, style = Pi.t.meta.copy(color = Pi.c.fg3))
            }
            when (s.status) {
                "running" -> {
                    val live = s.live?.takeIf { it.isNotEmpty() }?.let { "${s.liveCategory?.let { c -> verbFor(c) } ?: ""} $it".trim() } ?: "Thinking"
                    ShimmerText(live, Pi.t.secondary)
                }
                "needsInput" -> preview?.let { Text("${stringResource(R.string.status_needs)}：$it", style = Pi.t.secondary.copy(color = Pi.c.warn), maxLines = 1, overflow = TextOverflow.Ellipsis) }
                "failed" -> preview?.let { Text(it, style = Pi.t.secondary.copy(color = Pi.c.bad), maxLines = 1, overflow = TextOverflow.Ellipsis) }
                else -> preview?.let { Text(it, style = Pi.t.secondary.copy(color = Pi.c.fg3), maxLines = 1, overflow = TextOverflow.Ellipsis) }
            }
            val project = when {
                !showProject -> ""
                s.projectId.replace('\\', '/').contains("/sandbox-workspaces/") -> temporaryLabel
                else -> s.projectId.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\')
            }
            val counts = s.counts?.let { countsLine(it) }.orEmpty()
            Text(listOf(project, counts).filter { it.isNotEmpty() }.joinToString(" · "), style = Pi.t.meta.copy(color = Pi.c.fg3), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
