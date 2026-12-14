package dev.pi.remote.app

import android.content.Context
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.pi.remote.R
import dev.pi.remote.app.data.InboxState
import dev.pi.remote.app.theme.PiTheme
import dev.pi.remote.app.ui.inbox.InboxContent
import dev.pi.remote.app.ui.session.DraftContent
import dev.pi.remote.crypto.Hs2Payload
import dev.pi.remote.net.HostConnection
import dev.pi.remote.protocol.HelloResult
import dev.pi.remote.protocol.ProjectInfo
import dev.pi.remote.protocol.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Compose wiring for the draft lane: '+' must open a draft for a project (callback only,
 * no create), and the draft composer must send/back through callbacks while keeping the
 * typed text and error surface inside the draft.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w390dp-h844dp-xxhdpi")
class DraftLaneTest {
    @get:Rule val compose = createComposeRule()
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val ready = HostConnection.State.Ready(
        "ws://192.168.1.23:47900",
        Hs2Payload("d", "h", "desktop", "epoch", "operator"),
        HelloResult("h", "desktop", "0.7.3", "epoch", "d", "operator", emptyList(), emptyList()),
    )

    @Test fun topPlusAndProjectPlusOpenDraftForProjectWithoutCreating() {
        var newDraftFor: String? = null
        var topOpens = 0
        val inbox = InboxState(
            sessions = listOf(
                SessionSummary("/s1", "/work/alpha", "alpha session", "idle", System.currentTimeMillis()),
            ),
            projects = listOf(ProjectInfo("/work/alpha", "Alpha"), ProjectInfo("/work/beta", "Beta")),
            loaded = true,
        )
        compose.setContent {
            PiTheme(dark = false) {
                InboxContent(
                    "desktop", ready, inbox,
                    canCreate = true, onOpen = {}, onHosts = {}, onRetry = {},
                    onNew = { topOpens++ },
                    grouping = "project",
                    onNewIn = { newDraftFor = it },
                )
            }
        }
        compose.waitForIdle()
        val pluses = compose.onAllNodesWithContentDescription(context.getString(R.string.inbox_new))
        assertEquals("top + plus two project-header +", 3, pluses.fetchSemanticsNodes().size)
        // Top '+' only asks to pick/open a draft (no project bound yet).
        pluses[0].performClick()
        compose.waitForIdle()
        assertEquals(1, topOpens)
        assertEquals(null, newDraftFor)

        // Project '+' opens a draft bound to that project (still no session created here).
        pluses[1].performClick()
        compose.waitForIdle()
        assertEquals("/work/alpha", newDraftFor)
    }

    @Test fun draftComposerTypesSendsAndShowsErrorInsideDraft() {
        val text = mutableStateOf(androidx.compose.ui.text.input.TextFieldValue(""))
        var sends = 0
        var backs = 0
        compose.setContent {
            PiTheme(dark = false) {
                DraftContent(
                    projectName = "Alpha",
                    connection = ready,
                    canWrite = true,
                    draft = text.value,
                    onDraft = { text.value = it },
                    notice = "boom",
                    creating = false,
                    modelLabel = "Model",
                    onBack = { backs++ },
                    onRetry = {},
                    onSend = { sends++ },
                    onModel = {},
                    onThinkingSheet = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("boom").assertIsDisplayed()
        compose.onNodeWithContentDescription(context.getString(R.string.composer_label))
            .performTextInput("hello draft")
        compose.waitForIdle()
        assertEquals("hello draft", text.value.text)
        compose.onNodeWithContentDescription(context.getString(R.string.send)).performClick()
        compose.waitForIdle()
        assertEquals(1, sends)
        compose.onNodeWithContentDescription(context.getString(R.string.back)).performClick()
        compose.waitForIdle()
        assertEquals(1, backs)
        // Text stays in the draft after a failed send: still composed, still editable.
        assertEquals("hello draft", text.value.text)
    }

    @Test fun composerLockedWhileCreating() {
        val text = mutableStateOf(androidx.compose.ui.text.input.TextFieldValue("hello draft"))
        var sends = 0
        compose.setContent {
            PiTheme(dark = false) {
                DraftContent(
                    projectName = "Alpha",
                    connection = ready,
                    canWrite = true,
                    draft = text.value,
                    onDraft = { text.value = it },
                    notice = null,
                    creating = true,
                    modelLabel = "Model",
                    onBack = {},
                    onRetry = {},
                    onSend = { sends++ },
                    onModel = {},
                    onThinkingSheet = {},
                )
            }
        }
        compose.waitForIdle()
        // In-flight send captured its snapshot at tap time: typing is locked so a late
        // edit cannot be silently dropped when the draft hands off to the session.
        compose.onNodeWithContentDescription(context.getString(R.string.composer_label)).assertIsNotEnabled()
        compose.onNodeWithContentDescription(context.getString(R.string.send)).assertIsNotEnabled()
        compose.onNodeWithText("hello draft").assertIsDisplayed()
        assertEquals(0, sends)
    }

    @Test fun unknownCreateBannerExplainsANameMayAlreadyExist() {
        val message = context.getString(R.string.draft_unknown_create)
        compose.setContent {
            PiTheme(dark = false) {
                DraftContent(
                    projectName = "Alpha",
                    connection = ready,
                    canWrite = true,
                    draft = androidx.compose.ui.text.input.TextFieldValue(""),
                    onDraft = {},
                    notice = message,
                    creating = false,
                    modelLabel = "Model",
                    onBack = {},
                    onRetry = {},
                    onSend = {},
                    onModel = {},
                    onThinkingSheet = {},
                )
            }
        }
        compose.waitForIdle()
        // Never a bare "failed": the copy must say the outcome is unclear, a session may
        // already exist on the host, and sending is locked in this draft.
        compose.onNodeWithText(message).assertIsDisplayed()
    }
}
