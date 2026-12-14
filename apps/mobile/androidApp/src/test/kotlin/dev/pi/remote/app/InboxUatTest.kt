package dev.pi.remote.app

import android.content.Context
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.test.click
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.pi.remote.R
import dev.pi.remote.app.data.InboxState
import dev.pi.remote.app.theme.PiTheme
import dev.pi.remote.app.ui.inbox.InboxContent
import dev.pi.remote.app.ui.inbox.inboxRowPreview
import dev.pi.remote.crypto.Hs2Payload
import dev.pi.remote.net.HostConnection
import dev.pi.remote.protocol.HelloResult
import dev.pi.remote.protocol.ProjectInfo
import dev.pi.remote.protocol.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w390dp-h844dp-xxhdpi")
class InboxUatTest {
    @get:Rule val compose = createComposeRule()
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val ready = HostConnection.State.Ready(
        "ws://192.168.1.23:47900",
        Hs2Payload("d", "h", "desktop", "epoch", "operator"),
        HelloResult("h", "desktop", "0.7.3", "epoch", "d", "operator", emptyList(), emptyList()),
    )

    private fun summary(
        id: String,
        status: String = "idle",
        preview: String? = null,
    ) = SessionSummary(
        sessionKey = "/$id",
        projectId = "/work/pi-app",
        title = id,
        status = status,
        updatedAt = System.currentTimeMillis(),
        preview = preview,
    )

    /** Invoke the merged node's scrollToIndex semantics action (the TalkBack dispatch path). */
    private fun SemanticsNodeInteraction.scrollToIndexHandled(index: Int): Boolean =
        requireNotNull(fetchSemanticsNode().config[SemanticsActions.ScrollToIndex].action) { "no scrollToIndex action" }.invoke(index)

    /** Invoke the merged node's scrollBy semantics action (the TalkBack dispatch path). */
    private fun SemanticsNodeInteraction.scrollByHandled(delta: Offset): Boolean =
        requireNotNull(fetchSemanticsNode().config[SemanticsActions.ScrollBy].action) { "no scrollBy action" }.invoke(delta.x, delta.y)

    /** Lowest-numbered composed row with [prefix] — the visible anchor row used by scroll assertions. */
    private fun firstVisibleRowText(prefix: String, range: IntRange): String? =
        range.firstOrNull { n ->
            compose.onAllNodesWithText("$prefix$n").fetchSemanticsNodes().isNotEmpty()
        }?.let { "$prefix$it" }

    @Test fun entryStartsAtTopAndLateRunningSnapshotStaysAtTop() {
        val listState = LazyListState(firstVisibleItemIndex = 6)
        val cachedSessions = (1..18).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cachedSessions, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        assertEquals("entry must discard a restored scroll position and start at the top", 0, listState.firstVisibleItemIndex)

        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cachedSessions, loaded = true)
        compose.waitForIdle()

        assertEquals("late running data must reveal the running group above Today", 0, listState.firstVisibleItemIndex)
        compose.onNodeWithText(context.getString(R.string.inbox_running), substring = true).assertIsDisplayed()
        compose.onNodeWithText("live").assertIsDisplayed()
    }

    @Test fun hostSwitchFromRunningToRunningRemovesOldScrollAndRunsFocusCorrection() {
        val listState = LazyListState()
        val stateKey = mutableStateOf("host-a")
        fun sessions(prefix: String) = listOf(summary("$prefix-live", "running", "Thinking")) + (1..24).map { summary("$prefix-idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = sessions("a"), loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value, scrollStateKey = stateKey.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(9)
        compose.waitForIdle()
        assertTrue(listState.firstVisibleItemIndex > 0)

        stateKey.value = "host-b"
        inbox.value = InboxState(sessions = sessions("b"), loaded = true)
        compose.waitForIdle()

        assertEquals("host B must start at its own running section", 0, listState.firstVisibleItemIndex)
        compose.onNodeWithText(context.getString(R.string.inbox_running), substring = true).assertIsDisplayed()
        compose.onNodeWithText("b-live").assertIsDisplayed()

        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(9)
        compose.waitForIdle()
        assertTrue(listState.firstVisibleItemIndex > 0)
        val bIndex = listState.firstVisibleItemIndex
        val bOffset = listState.firstVisibleItemScrollOffset
        val bAnchor = firstVisibleRowText("b-idle-", 1..24)
        assertTrue(bAnchor != null)
        // Genuine guard proof: running empties and returns, so the correction effect really reruns
        // (false->true) and only the user-scroll guard can stop it.
        inbox.value = InboxState(sessions = (1..24).map { summary("b-idle-$it") }, loaded = true)
        compose.waitForIdle()
        inbox.value = InboxState(sessions = listOf(summary("b-live", "running", "Thinking")) + (1..24).map { summary("b-idle-$it") }, loaded = true)
        compose.waitForIdle()
        assertEquals("returning running data must not steal a deliberately scrolled viewport", bAnchor, firstVisibleRowText("b-idle-", 1..24))
        assertEquals(bOffset, listState.firstVisibleItemScrollOffset)
        assertEquals("viewport must return to the same anchored index after the flip round-trip", bIndex, listState.firstVisibleItemIndex)

        stateKey.value = "host-a"
        inbox.value = InboxState(sessions = sessions("a"), loaded = true)
        compose.waitForIdle()
        assertEquals("switching back to host A is a fresh entry; its running section is corrected to top", 0, listState.firstVisibleItemIndex)
    }

    @Test fun laterRunningDataDoesNotStealAUserScrolledViewport() {
        val cachedSessions = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cachedSessions, loaded = false))
        val listState = LazyListState()

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(12)
        compose.waitForIdle()
        assertTrue("a11y scrollToIndex counts as an intentional scroll", listState.firstVisibleItemIndex > 0)

        val beforeIndex = listState.firstVisibleItemIndex
        val beforeOffset = listState.firstVisibleItemScrollOffset
        val beforeVisibleText = (1..30).map { "idle-$it" }.firstOrNull { text ->
            compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(beforeIndex > 0)
        assertEquals("idle-12", beforeVisibleText)
        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cachedSessions, loaded = true)
        compose.waitForIdle()

        assertEquals("running insertion must shift the anchored index by its section and row", beforeIndex + 2, listState.firstVisibleItemIndex)
        assertEquals("scroll offset must not jump when running rows insert above", beforeOffset, listState.firstVisibleItemScrollOffset)
        val afterVisibleText = (1..30).map { "idle-$it" }.firstOrNull { text ->
            compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals("the same row must remain composed as the anchor", beforeVisibleText, afterVisibleText)
        assertEquals("scroll offset must not jump when running rows insert above", beforeOffset, listState.firstVisibleItemScrollOffset)
    }

    @Test fun returningToListStartsAtTopDespiteSavedScrollAndRunningData() {
        val restoration = StateRestorationTester(compose)
        val cachedSessions = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cachedSessions, loaded = true))
        var observedListState: LazyListState? = null

        restoration.setContent {
            PiTheme(dark = false) {
                val state = rememberLazyListState()
                SideEffect { observedListState = state }
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = state,
                )
            }
        }
        compose.onNodeWithTag("inbox-session-list").performTouchInput { swipeUp() }
        compose.waitForIdle()
        assertTrue("test must create a real user scroll", observedListState!!.firstVisibleItemIndex > 0)
        val gestureIndex = observedListState!!.firstVisibleItemIndex
        val gestureOffset = observedListState!!.firstVisibleItemScrollOffset
        val gestureAnchor = firstVisibleRowText("idle-", 1..30)
        assertTrue(gestureAnchor != null)

        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cachedSessions, loaded = true)
        compose.waitForIdle()
        assertEquals("running insertion must anchor-shift the gesture viewport by header+row", gestureIndex + 2, observedListState!!.firstVisibleItemIndex)
        assertEquals("a running snapshot must not override the user's gesture position", gestureOffset, observedListState!!.firstVisibleItemScrollOffset)
        assertEquals(gestureAnchor, firstVisibleRowText("idle-", 1..30))

        restoration.emulateSavedInstanceStateRestore()
        compose.waitForIdle()
        assertEquals("returning is a fresh entry: saved scroll must not be preserved", 0, observedListState!!.firstVisibleItemIndex)
        assertEquals(0, observedListState!!.firstVisibleItemScrollOffset)
        compose.onNodeWithText("live").assertIsDisplayed()
    }

    @Test fun hostSwitchToIdleHostStartsAtTopAndSwitchBackIsFresh() {
        val listState = LazyListState()
        val stateKey = mutableStateOf("host-a")
        fun idle(prefix: String) = (1..30).map { summary("$prefix-idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = listOf(summary("a-live", "running", "Thinking")) + idle("a"), loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value, scrollStateKey = stateKey.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(10)
        compose.waitForIdle()
        assertTrue(listState.firstVisibleItemIndex > 0)

        stateKey.value = "host-b"
        inbox.value = InboxState(sessions = idle("b"), loaded = true)
        compose.waitForIdle()
        assertEquals("idle host B must start at its own top, not inherit A's scroll", 0, listState.firstVisibleItemIndex)
        assertEquals(0, listState.firstVisibleItemScrollOffset)
        compose.onNodeWithText("b-idle-1").assertIsDisplayed()

        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(10)
        compose.waitForIdle()
        assertTrue(listState.firstVisibleItemIndex > 0)

        stateKey.value = "host-a"
        inbox.value = InboxState(sessions = idle("a"), loaded = true)
        compose.waitForIdle()
        assertEquals("switching back to host A is a fresh entry at top", 0, listState.firstVisibleItemIndex)
        assertEquals(0, listState.firstVisibleItemScrollOffset)
        compose.onNodeWithText("a-idle-1").assertIsDisplayed()
    }

    @Test fun asyncRemovalAndWholesaleReplaceDoNotCountAsUserScroll() {
        val listState = LazyListState(firstVisibleItemIndex = 6)
        var capturedScope: CoroutineScope? = null
        val cached = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cached, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                val s = rememberCoroutineScope()
                SideEffect { capturedScope = s }
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        assertEquals("entry starts at top even from a restored position", 0, listState.firstVisibleItemIndex)
        // Stationary (no user scroll) positioning away from top is programmatic here.
        capturedScope!!.launch { listState.scrollToItem(6) }
        compose.waitForIdle()
        assertTrue(listState.firstVisibleItemIndex > 0)
        val anchorBefore = firstVisibleRowText("idle-", 1..30)
        assertTrue(anchorBefore != null)

        // Async snapshot removes the first-visible row while the user is stationary.
        inbox.value = InboxState(sessions = cached.filter { it.title != anchorBefore }, loaded = true)
        compose.waitForIdle()
        assertTrue("removal alone must not snap the stationary list to top", listState.firstVisibleItemIndex > 0)

        // Wholesale replacement (every key changes) while still stationary at the same index.
        inbox.value = InboxState(sessions = (1..30).map { summary("fresh-$it") }, loaded = true)
        compose.waitForIdle()
        assertTrue(listState.firstVisibleItemIndex > 0)

        inbox.value = InboxState(
            sessions = listOf(summary("live", "running", "Thinking")) + (1..30).map { summary("fresh-$it") },
            loaded = true,
        )
        compose.waitForIdle()
        assertEquals("data churn is not user scroll: delayed running must still correct to top", 0, listState.firstVisibleItemIndex)
        assertEquals(0, listState.firstVisibleItemScrollOffset)
        compose.onNodeWithText("live").assertIsDisplayed()
    }

    @Test fun programmaticScrollAndEmptyRefillDoNotCountAsUserScroll() {
        val listState = LazyListState()
        var capturedScope: CoroutineScope? = null
        val cached = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cached, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                val s = rememberCoroutineScope()
                SideEffect { capturedScope = s }
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        capturedScope!!.launch { listState.scrollToItem(8) }
        compose.waitForIdle()
        assertEquals(8, listState.firstVisibleItemIndex)

        // Empty transient + refill while stationary must not manufacture user intent either.
        inbox.value = InboxState(sessions = emptyList(), loaded = true)
        compose.waitForIdle()
        inbox.value = InboxState(sessions = cached, loaded = true)
        compose.waitForIdle()
        capturedScope!!.launch { listState.scrollToItem(8) }
        compose.waitForIdle()
        assertEquals(8, listState.firstVisibleItemIndex)

        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        assertEquals("programmatic positioning is not deliberate scroll: delayed running corrects to top", 0, listState.firstVisibleItemIndex)
        compose.onNodeWithText("live").assertIsDisplayed()
    }

    @Test fun correctionThenA11yScrollThenRunningFlipDoesNotHijack() {
        val listState = LazyListState(firstVisibleItemIndex = 6)
        val cached = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cached, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        assertEquals("entry starts at top even from a restored position", 0, listState.firstVisibleItemIndex)

        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        assertEquals("running on entry stays at top above Today", 0, listState.firstVisibleItemIndex)

        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(12)
        compose.waitForIdle()
        val capturedIndex = listState.firstVisibleItemIndex
        val capturedOffset = listState.firstVisibleItemScrollOffset
        val capturedAnchor = firstVisibleRowText("idle-", 1..30)
        assertTrue(capturedIndex > 0)
        assertTrue(capturedAnchor != null)

        // Running flips off and back on: the correction effect reruns but must not hijack.
        inbox.value = InboxState(sessions = cached, loaded = true)
        compose.waitForIdle()
        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        assertEquals(capturedAnchor, firstVisibleRowText("idle-", 1..30))
        assertEquals(capturedOffset, listState.firstVisibleItemScrollOffset)
        assertEquals(capturedIndex, listState.firstVisibleItemIndex)
    }

    @Test fun correctionThenGestureScrollThenRunningFlipDoesNotHijack() {
        val listState = LazyListState(firstVisibleItemIndex = 6)
        val cached = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cached, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        assertEquals("entry starts at top even from a restored position", 0, listState.firstVisibleItemIndex)

        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        assertEquals("running on entry stays at top above Today", 0, listState.firstVisibleItemIndex)

        compose.onNodeWithTag("inbox-session-list").performTouchInput { swipeUp() }
        compose.waitForIdle()
        val capturedIndex = listState.firstVisibleItemIndex
        val capturedOffset = listState.firstVisibleItemScrollOffset
        val capturedAnchor = firstVisibleRowText("idle-", 1..30)
        assertTrue("gesture must create a real scroll", capturedIndex > 0)
        assertTrue(capturedAnchor != null)

        inbox.value = InboxState(sessions = cached, loaded = true)
        compose.waitForIdle()
        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        assertEquals(capturedAnchor, firstVisibleRowText("idle-", 1..30))
        assertEquals(capturedOffset, listState.firstVisibleItemScrollOffset)
        assertEquals(capturedIndex, listState.firstVisibleItemIndex)
    }

    // Row focus-gain is deliberately NOT treated as user scroll (it fires for already-
    // visible rows via dpad/tab/mouse/focus-restore, which poisoned the old correction).
    // Dpad/TalkBack focus navigation that only bringIntoView-scrolls reaches neither the
    // gesture nor the semantics detector; that path is a documented gap pending device
    // smoke, so no focus test is kept here claiming coverage it cannot execute.

    /**
     * The inbox is disposed (NavHost entry) while the host changes (hosts screen).
     * On return the new host starts at its own top: per-entry state is fresh and the
     * entry effect discards any restored list position from the old host.
     */
    @Test fun hostChangeWhileDisposedStartsNewHostAtTop() {
        val show = mutableStateOf(true)
        val key = mutableStateOf("host-a")
        val inbox = mutableStateOf(InboxState(sessions = (1..30).map { summary("a-idle-$it") }, loaded = true))
        var observed: LazyListState? = null

        compose.setContent {
            PiTheme(dark = false) {
                val holder = rememberSaveableStateHolder()
                if (show.value) holder.SaveableStateProvider("inbox") {
                    val state = rememberLazyListState()
                    SideEffect { observed = state }
                    InboxContent(
                        "desktop", ready, inbox.value, scrollStateKey = key.value,
                        canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = state,
                    )
                }
            }
        }
        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(10)
        compose.waitForIdle()
        assertTrue("test must create an explicit old-host position", observed!!.firstVisibleItemIndex > 0)

        show.value = false
        compose.waitForIdle()

        // Host changes while the inbox composition is disposed.
        key.value = "host-b"
        inbox.value = InboxState(sessions = (1..30).map { summary("b-idle-$it") }, loaded = true)
        show.value = true
        compose.waitForIdle()

        assertEquals("new host must start at its own top, not restore the old host scroll", 0, observed!!.firstVisibleItemIndex)
        assertEquals(0, observed!!.firstVisibleItemScrollOffset)
        compose.onNodeWithText("b-idle-1").assertIsDisplayed()
    }

    /** Returning to the same host after disposal is still a fresh entry at the top. */
    @Test fun sameHostReturnFromDisposalStartsAtTop() {
        val show = mutableStateOf(true)
        val cached = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cached, loaded = true))
        var observed: LazyListState? = null

        compose.setContent {
            PiTheme(dark = false) {
                val holder = rememberSaveableStateHolder()
                if (show.value) holder.SaveableStateProvider("inbox") {
                    val state = rememberLazyListState()
                    SideEffect { observed = state }
                    InboxContent(
                        "desktop", ready, inbox.value, scrollStateKey = "host-a",
                        canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = state,
                    )
                }
            }
        }
        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(10)
        compose.waitForIdle()
        assertTrue(observed!!.firstVisibleItemIndex > 0)
        assertTrue(firstVisibleRowText("idle-", 1..30) != null)

        show.value = false
        compose.waitForIdle()

        // Running data arrives while disposed; returning to the same host must keep position.
        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        show.value = true
        compose.waitForIdle()

        // Fresh entry on return: the saved position is discarded, running is at the top.
        assertEquals(0, observed!!.firstVisibleItemIndex)
        assertEquals(0, observed!!.firstVisibleItemScrollOffset)
        compose.onNodeWithText("live").assertIsDisplayed()
    }

    /** Review F1: a stale/out-of-range scrollToIndex must be a no-op (false, no crash,
     * no user-scroll flag), so a later running snapshot still corrects to the top. */
    @Test fun scrollToIndexOutOfBoundsDoesNotCrashOrPoisonCorrection() {
        val listState = LazyListState()
        var capturedScope: CoroutineScope? = null
        val cached = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cached, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                val s = rememberCoroutineScope()
                SideEffect { capturedScope = s }
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        capturedScope!!.launch { listState.scrollToItem(6) }
        compose.waitForIdle()
        assertTrue(listState.firstVisibleItemIndex > 0)

        val handled = compose.onNodeWithTag("inbox-session-list").scrollToIndexHandled(999)
        compose.waitForIdle()
        assertFalse("out-of-range scrollToIndex must not be handled", handled)

        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        assertEquals("bogus scrollToIndex must not block the running correction", 0, listState.firstVisibleItemIndex)
        compose.onNodeWithText("live").assertIsDisplayed()
    }

    /** Review F2: scrollBy that consumes nothing (at top going backward, zero delta)
     * must return false and not poison the user-scroll flag; a scrollBy that really
     * moves the list must count as deliberate navigation (also proves our semantics
     * handler, not LazyList's internal one, receives the action). */
    @Test fun scrollByNoOpsDoNotPoisonCorrectionButRealScrollByCounts() {
        val listState = LazyListState()
        var capturedScope: CoroutineScope? = null
        val cached = (1..30).map { summary("idle-$it") }
        val inbox = mutableStateOf(InboxState(sessions = cached, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                val s = rememberCoroutineScope()
                SideEffect { capturedScope = s }
                InboxContent(
                    "desktop", ready, inbox.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()
        assertEquals(0, listState.firstVisibleItemIndex)

        val list = compose.onNodeWithTag("inbox-session-list")
        assertFalse("backward scrollBy at top consumes nothing", list.scrollByHandled(Offset(0f, -100f)))
        assertFalse("zero scrollBy consumes nothing", list.scrollByHandled(Offset.Zero))
        compose.waitForIdle()

        capturedScope!!.launch { listState.scrollToItem(6) }
        compose.waitForIdle()
        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        assertEquals("no-op scrollBy must not block the running correction", 0, listState.firstVisibleItemIndex)
        compose.onNodeWithText("live").assertIsDisplayed()

        assertTrue("forward scrollBy away from top must be handled", list.scrollByHandled(Offset(0f, 800f)))
        compose.waitForIdle()
        assertTrue("real scrollBy must move the viewport", listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 0)
        val capturedIndex = listState.firstVisibleItemIndex
        val capturedOffset = listState.firstVisibleItemScrollOffset
        inbox.value = InboxState(sessions = cached, loaded = true)
        compose.waitForIdle()
        inbox.value = InboxState(sessions = listOf(summary("live", "running", "Thinking")) + cached, loaded = true)
        compose.waitForIdle()
        // Index+offset equality is the precise no-hijack proof here (a lowest-composed-text
        // anchor is unstable because LazyList prefetch composes items above the viewport).
        assertEquals(capturedOffset, listState.firstVisibleItemScrollOffset)
        assertEquals(capturedIndex, listState.firstVisibleItemIndex)
    }

    /** Review F4: a project filter chosen on host A must not strand host B on an
     * empty list (worst case: B has one project, so no chip row is even shown). */
    @Test fun hostSwitchClearsForeignProjectFilter() {
        fun projSession(title: String, projectId: String) = summary(title).copy(projectId = projectId)
        val stateKey = mutableStateOf("host-a")
        val projectsA = listOf(ProjectInfo("/work/pa1", "Alpha"), ProjectInfo("/work/pa2", "Beta"))
        val sessionsA = listOf(projSession("a-one", "/work/pa1"), projSession("a-two", "/work/pa2"))
        val inbox = mutableStateOf(InboxState(sessions = sessionsA, projects = projectsA, loaded = true))

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value, scrollStateKey = stateKey.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Beta").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("a-two").assertIsDisplayed()

        // Host B has a single, different project: the chip row disappears entirely.
        stateKey.value = "host-b"
        inbox.value = InboxState(
            sessions = listOf(projSession("b-one", "/work/pb1")),
            projects = listOf(ProjectInfo("/work/pb1", "Gamma")), loaded = true,
        )
        compose.waitForIdle()

        compose.onNodeWithText("b-one").assertIsDisplayed()
    }

    /** Empty scrollStateKey (host unresolved during init, or flapping null) is never a
     * host switch: project filter and deliberate-scroll state survive "" -> host and
     * host -> "" -> host, and running data still must not hijack the viewport. */
    @Test fun unresolvedHostKeyIsNotAHostSwitch() {
        fun projSession(title: String, projectId: String) = summary(title).copy(projectId = projectId)
        val listState = LazyListState()
        val stateKey = mutableStateOf("")
        val projects = listOf(ProjectInfo("/work/pa1", "Alpha"), ProjectInfo("/work/pa2", "Beta"))
        fun betaSessions() = (1..15).map { projSession("b-$it", "/work/pa2") }
        val inbox = mutableStateOf(
            InboxState(
                sessions = listOf(projSession("a-one", "/work/pa1")) + betaSessions(),
                projects = projects, loaded = true,
            )
        )

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value, scrollStateKey = stateKey.value,
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {}, listState = listState,
                )
            }
        }
        compose.waitForIdle()

        // Choose a project filter and deliberately scroll while the host key is "".
        compose.onNodeWithText("Beta").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("inbox-session-list").performScrollToIndex(10)
        compose.waitForIdle()
        val capturedIndex = listState.firstVisibleItemIndex
        val capturedOffset = listState.firstVisibleItemScrollOffset
        val capturedAnchor = firstVisibleRowText("b-", 1..15)
        assertTrue(capturedIndex > 0)
        assertTrue(capturedAnchor != null)

        // Host resolves late during init: not a switch, nothing resets.
        stateKey.value = "host-a"
        compose.waitForIdle()
        assertEquals("late host resolution must not reset a deliberate scroll", capturedIndex, listState.firstVisibleItemIndex)
        assertEquals("late host resolution must not clear the project filter", 0, compose.onAllNodesWithText("a-one").fetchSemanticsNodes().size)

        // Flap through null and back to the same host: still not a switch.
        stateKey.value = ""
        compose.waitForIdle()
        stateKey.value = "host-a"
        compose.waitForIdle()
        assertEquals("null flap must not reset a deliberate scroll", capturedIndex, listState.firstVisibleItemIndex)
        assertEquals(capturedOffset, listState.firstVisibleItemScrollOffset)

        // Running data arriving now still must not yank the deliberately scrolled viewport.
        inbox.value = InboxState(
            sessions = listOf(summary("live", "running", "Thinking").copy(projectId = "/work/pa2")) + listOf(projSession("a-one", "/work/pa1")) + betaSessions(),
            projects = projects, loaded = true,
        )
        compose.waitForIdle()
        assertTrue("running snapshot must not hijack after null-host flaps", listState.firstVisibleItemIndex > 0)
        assertEquals(capturedAnchor, firstVisibleRowText("b-", 1..15))
        assertEquals(capturedOffset, listState.firstVisibleItemScrollOffset)
    }

    /** Filtering by a project that then disappears from the snapshot must clear the
     * filter instead of stranding the inbox on an empty list with no chip row. */
    @Test fun filterForRemovedProjectClearsInsteadOfStrandingList() {
        fun projSession(title: String, projectId: String) = summary(title).copy(projectId = projectId)
        val projectsA = listOf(ProjectInfo("/work/pa1", "Alpha"), ProjectInfo("/work/pa2", "Beta"))
        val inbox = mutableStateOf(
            InboxState(
                sessions = listOf(projSession("a-one", "/work/pa1"), projSession("b-one", "/work/pa2")),
                projects = projectsA, loaded = true,
            )
        )

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox.value, scrollStateKey = "host-a",
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Beta").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("b-one").assertIsDisplayed()

        // Beta is removed from the host snapshot entirely.
        inbox.value = InboxState(
            sessions = listOf(projSession("a-one", "/work/pa1")),
            projects = listOf(ProjectInfo("/work/pa1", "Alpha")), loaded = true,
        )
        compose.waitForIdle()

        compose.onNodeWithText("a-one").assertIsDisplayed()
    }

    @Test fun searchStartsClosedAndVisualHeightStaysCompactAtNormalAndLargeFontScale() {
        val inbox = InboxState(sessions = listOf(summary("session")), loaded = true)
        val fontScale = mutableStateOf(1f)
        compose.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale.value)) {
                PiTheme(dark = false) {
                    InboxContent(
                        "desktop", ready, inbox, canCreate = false,
                        onOpen = {}, onHosts = {}, onRetry = {}, onNew = {},
                    )
                }
            }
        }

        assertEquals(0, compose.onAllNodesWithTag("inbox-search-surface").fetchSemanticsNodes().size)
        assertEquals(0, compose.onAllNodesWithTag("inbox-search-input").fetchSemanticsNodes().size)
        compose.onNodeWithContentDescription(context.getString(R.string.inbox_search)).performClick()
        compose.onNodeWithTag("inbox-search-surface").assertIsDisplayed()
        compose.onNodeWithTag("inbox-search-input").assertIsFocused()

        val emptyBounds = compose.onNodeWithTag("inbox-search-surface").getBoundsInRoot()
        val emptyHeight = emptyBounds.bottom - emptyBounds.top
        val emptyHitArea = compose.onNodeWithTag("inbox-search-hit-area").getBoundsInRoot()
        assertEquals("surface retains its old text + 9dp-per-side height", 36.dp, emptyHeight)
        assertEquals(48.dp, emptyHitArea.bottom - emptyHitArea.top)
        compose.onNodeWithTag("inbox-search-input").performTextInput("a")
        compose.waitForIdle()

        val typedTextBounds = compose.onNodeWithText("a").getUnclippedBoundsInRoot()
        val emptyCenter = (emptyBounds.top + emptyBounds.bottom) / 2
        val typedCenter = (typedTextBounds.top + typedTextBounds.bottom) / 2
        assertEquals("typed glyphs must be centered in the compact surface", emptyCenter.value, typedCenter.value, 0.1f)
        val typedBounds = compose.onNodeWithTag("inbox-search-surface").getBoundsInRoot()
        val typedHeight = typedBounds.bottom - typedBounds.top
        val clear = compose.onNodeWithTag("inbox-search-clear")
        val clearBounds = clear.getBoundsInRoot()
        assertEquals("typing and showing X must not resize the visual surface", emptyHeight, typedHeight)
        assertEquals(48.dp, clearBounds.bottom - clearBounds.top)
        assertEquals(48.dp, clearBounds.right - clearBounds.left)
        assertTrue("clear hit target must remain inside the unclipped outer target", clearBounds.top >= emptyHitArea.top && clearBounds.bottom <= emptyHitArea.bottom)
        clear.performTouchInput { click(center) }
        compose.onNodeWithTag("inbox-search-input").assertTextEquals("", context.getString(R.string.inbox_search))
        compose.onNodeWithTag("inbox-search-input").performTextInput("a")
        compose.waitForIdle()
        assertEquals(1, compose.onAllNodesWithContentDescription(context.getString(R.string.inbox_search_clear)).fetchSemanticsNodes().size)
        clear.assertHasClickAction()
        clear.performClick()
        compose.onNodeWithTag("inbox-search-input").assertTextEquals("", context.getString(R.string.inbox_search))

        fontScale.value = 1.5f
        compose.waitForIdle()
        val largeEmpty = compose.onNodeWithTag("inbox-search-surface").getBoundsInRoot()
        assertEquals(45f, (largeEmpty.bottom - largeEmpty.top).value, 0.01f)
        compose.onNodeWithTag("inbox-search-input").performClick()
        compose.onNodeWithTag("inbox-search-input").performTextInput("a")
        val largeTyped = compose.onNodeWithTag("inbox-search-surface").getBoundsInRoot()
        assertEquals("large-font surface stays stable while typing", largeEmpty.bottom - largeEmpty.top, largeTyped.bottom - largeTyped.top)
        val largeClear = compose.onNodeWithTag("inbox-search-clear").getBoundsInRoot()
        assertEquals(48.dp, largeClear.bottom - largeClear.top)
        assertEquals(48.dp, largeClear.right - largeClear.left)

        fontScale.value = 2f
        compose.waitForIdle()
        val xlargeEmpty = compose.onNodeWithTag("inbox-search-surface").getBoundsInRoot()
        assertEquals(54f, (xlargeEmpty.bottom - xlargeEmpty.top).value, 0.01f)
        compose.onNodeWithTag("inbox-search-input").performTextInput("b")
        compose.waitForIdle()
        val xlargeTyped = compose.onNodeWithTag("inbox-search-surface").getBoundsInRoot()
        assertEquals("surface stays stable at fontScale 2.0", xlargeEmpty.bottom - xlargeEmpty.top, xlargeTyped.bottom - xlargeTyped.top)
    }

    @Test fun inboxHidesOnlyGenericFailedPreview() {
        val generic = summary("math", status = "failed", preview = " error ")
        val detailed = summary("failed-detail", status = "failed", preview = "Provider request timed out")
        assertNull(inboxRowPreview(generic))
        assertNull(inboxRowPreview(summary("fallback", status = "failed", preview = " failed ")))
        assertEquals("Provider request timed out", inboxRowPreview(detailed))

        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, InboxState(sessions = listOf(generic), loaded = true),
                    canCreate = false, onOpen = {}, onHosts = {}, onRetry = {}, onNew = {},
                )
            }
        }
        compose.onNodeWithText("math").assertIsDisplayed()
        assertEquals(0, compose.onAllNodesWithText("error", substring = true).fetchSemanticsNodes().size)
    }
}
