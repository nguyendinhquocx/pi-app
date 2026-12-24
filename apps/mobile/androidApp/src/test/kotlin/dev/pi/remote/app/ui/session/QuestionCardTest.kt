package dev.pi.remote.app.ui.session

import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.mutableStateOf
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.pi.remote.R
import dev.pi.remote.app.data.UiSubmissionPhase
import dev.pi.remote.app.data.UiSubmissionProgress
import dev.pi.remote.app.data.ownerChangedProgressAfterAck
import dev.pi.remote.app.data.ownerChangedProgressAfterDismiss
import dev.pi.remote.app.data.uiSubmissionKey
import dev.pi.remote.app.theme.PiTheme
import dev.pi.remote.protocol.UiAskQuestions
import dev.pi.remote.protocol.UiQuestion
import dev.pi.remote.protocol.UiQuestionOption
import dev.pi.remote.protocol.UiRespondResult
import dev.pi.remote.protocol.UiResponse
import dev.pi.remote.net.HostConnection
import dev.pi.remote.sync.SessionTimeline
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
@Config(sdk = [35], qualifiers = "w320dp-h700dp")
class QuestionCardTest {
    @get:Rule val compose = createComposeRule()

    private fun tuiAsk(id: String = "ask-1") = UiAskQuestions(
        id = id,
        sessionKey = "/sessions/one.jsonl",
        method = "custom",
        kind = "ask_user_question",
        schemaVersion = 1,
        source = "tui-owner",
        questions = listOf(
            UiQuestion(
                question = "Choose a route",
                multiSelect = true,
                options = listOf(UiQuestionOption("Alpha"), UiQuestionOption("Beta")),
            ),
        ),
    )

    @Test
    fun tuiSubmissionKeepsMultiSelectionCustomTextAndBothNotes() {
        var sent: UiResponse? = null
        compose.setContent {
            PiTheme(dark = false) {
                QuestionCard(req = tuiAsk("ask-submit"), enabled = true, onAnswer = { sent = it })
            }
        }

        compose.onNodeWithText("Alpha").performClick()
        compose.onNodeWithText("Alpha").assertIsOn().assertHeightIsAtLeast(48.dp)
        compose.onNodeWithText("Other…").performClick()
        compose.onNodeWithContentDescription("Other…").performTextInput("Keep both")
        // Typing custom text must not clear a previously chosen option; a second option can also be selected.
        compose.onNodeWithText("Beta").performClick()
        compose.onNodeWithText("Alpha").assertIsOn()
        compose.onNodeWithText("Beta").assertIsOn()

        compose.onNodeWithText("Note").performClick()
        compose.onNodeWithContentDescription("Note").performTextInput("Per-question note")
        compose.onNodeWithText("Overall note").performScrollTo().performClick()
        compose.onNodeWithContentDescription("Overall note").performScrollTo().performTextInput("Shared note")
        compose.onNodeWithText("Submit").performScrollTo().assertHasClickAction().assertHeightIsAtLeast(48.dp).performClick()

        val response = sent ?: error("submit did not produce a response")
        assertEquals("/sessions/one.jsonl", response.sessionKey)
        assertNotNull(response.submissionId)
        val result = response.result as JsonObject
        assertEquals(JsonPrimitive(false), result["cancelled"])
        val answer = (result["answers"] as JsonArray).single() as JsonObject
        assertEquals(JsonPrimitive("multi"), answer["kind"])
        assertEquals(JsonArray(listOf(JsonPrimitive("Alpha"), JsonPrimitive("Beta"))), answer["selectedLabels"])
        assertEquals(JsonPrimitive("Keep both"), answer["customText"])
        assertFalse(answer.containsKey("answer"))
        assertEquals(JsonPrimitive("Per-question note"), (result["notes"] as JsonObject)["Choose a route"])
        assertEquals(JsonPrimitive("Shared note"), result["overallNote"])
    }

    @Test
    fun tuiSingleOptionUsesV1ValueWithoutNullLegacyFields() {
        var sent: UiResponse? = null
        val single = tuiAsk("ask-single").copy(
            questions = listOf(UiQuestion("Choose one", multiSelect = false, options = listOf(UiQuestionOption("Alpha"), UiQuestionOption("Beta")))),
        )
        compose.setContent { PiTheme(dark = false) { QuestionCard(req = single, enabled = true, onAnswer = { sent = it }) } }
        compose.onNodeWithText("Beta").performClick()
        compose.onNodeWithText("Submit").performScrollTo().performClick()
        val result = (sent ?: error("single choice did not submit")).result as JsonObject
        val answer = (result["answers"] as JsonArray).single() as JsonObject
        assertEquals(JsonPrimitive("option"), answer["kind"])
        assertEquals(JsonPrimitive("Beta"), answer["value"])
        assertFalse(answer.containsKey("answer"))
    }

    @Test
    fun tuiSingleCustomUsesV1TextWithoutLegacyAnswer() {
        var sent: UiResponse? = null
        val custom = tuiAsk("ask-single-custom").copy(
            questions = listOf(UiQuestion("Choose one", multiSelect = false, options = listOf(UiQuestionOption("Alpha"), UiQuestionOption("Beta")))),
        )
        compose.setContent { PiTheme(dark = false) { QuestionCard(req = custom, enabled = true, onAnswer = { sent = it }) } }
        compose.onNodeWithText("Other…").performClick()
        compose.onNodeWithContentDescription("Other…").performTextInput("typed answer")
        compose.onNodeWithText("Submit").performScrollTo().performClick()
        val result = (sent ?: error("custom answer did not submit")).result as JsonObject
        val answer = (result["answers"] as JsonArray).single() as JsonObject
        assertEquals(JsonPrimitive("custom"), answer["kind"])
        assertEquals(JsonPrimitive("typed answer"), answer["text"])
        assertFalse(answer.containsKey("answer"))
    }

    @Test
    fun unknownSubmissionFreezesDraftAndOnlyOffersExactRetry() {
        val retries = AtomicInteger()
        val response = UiResponse(
            id = "ask-unknown",
            cancelled = false,
            result = kotlinx.serialization.json.buildJsonObject { put("answers", JsonArray(emptyList())) },
            sessionKey = "/sessions/one.jsonl",
            submissionId = "submit-1",
        )
        val progress = UiSubmissionProgress(
            phase = UiSubmissionPhase.UNKNOWN,
            submissionId = "submit-1",
            fingerprint = "a".repeat(64),
            response = response,
            status = "unknown_state",
        )
        compose.setContent {
            PiTheme(dark = false) {
                QuestionCard(req = tuiAsk("ask-unknown"), enabled = true, progress = progress, onAnswer = {}, onRetry = { retries.incrementAndGet() })
            }
        }
        compose.onNodeWithText("Alpha").assertIsOff()
        compose.onNodeWithText("Alpha").performClick()
        compose.onNodeWithText("Alpha").assertIsOff()
        compose.onNodeWithText("Retry", substring = false).performScrollTo().assertHasClickAction().performClick()
        compose.runOnIdle { assertEquals(1, retries.get()) }
    }

    @Test
    fun notOwnerAckShowsReadOnlyDraftAndBlocksSubmit() {
        assertOwnerChangedDraft("ask-owner-changed-ack") { request ->
            ownerChangedProgressAfterAck(null, request, UiRespondResult(accepted = false, status = "not_owner"))
                ?: error("not_owner ack must retain the request")
        }
    }

    @Test
    fun notOwnerDismissEventShowsReadOnlyDraftAndBlocksSubmit() {
        assertOwnerChangedDraft("ask-owner-changed-event") { request ->
            ownerChangedProgressAfterDismiss(null, request, "not_owner")
                ?: error("not_owner dismiss must retain the request")
        }
    }

    private fun assertOwnerChangedDraft(id: String, ownerChanged: (UiAskQuestions) -> UiSubmissionProgress) {
        var submitted = 0
        var dismissed = 0
        val ask = tuiAsk(id)
        val progress = mutableStateOf<UiSubmissionProgress?>(null)
        compose.setContent {
            PiTheme(dark = false) {
                QuestionCard(
                    req = ask,
                    enabled = true,
                    progress = progress.value,
                    onAnswer = { submitted++ },
                    onDismiss = { dismissed++ },
                )
            }
        }

        compose.onNodeWithText("Alpha").performClick()
        compose.onNodeWithText("Other…").performClick()
        compose.onNodeWithContentDescription("Other…").performTextInput("Draft answer")
        compose.onNodeWithText("Note").performScrollTo().performClick()
        compose.onNodeWithContentDescription("Note").performScrollTo().performTextInput("Draft note")
        compose.runOnIdle { progress.value = ownerChanged(ask) }

        compose.onNodeWithText("This session has a new owner. Your draft is kept for review, but can’t be sent.").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Alpha").assertIsOn().assertIsNotEnabled()
        compose.onNodeWithContentDescription("Other…").assertTextEquals("Draft answer").assertIsNotEnabled()
        compose.onNodeWithContentDescription("Note").assertTextEquals("Draft note").assertIsNotEnabled()
        compose.onNodeWithText("Later").assertHasClickAction()
        compose.runOnIdle {
            assertEquals(0, compose.onAllNodesWithText("Submit").fetchSemanticsNodes().size)
            assertEquals(0, compose.onAllNodesWithText("Retry").fetchSemanticsNodes().size)
            assertEquals(0, submitted)
        }

        compose.onNodeWithText("Close").performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(1, dismissed)
            assertEquals(0, submitted)
        }
    }

    @Test
    fun deferredOwnerChangedRowCanReopenOrCloseTheSavedRequest() {
        var reopened = 0
        var closed = 0
        val ask = tuiAsk("ask-owner-changed-row")
        val progress = ownerChangedProgressAfterDismiss(null, ask, "not_owner") ?: error("not_owner dismiss must retain the request")
        compose.setContent {
            PiTheme(dark = false) {
                SessionContent(
                    title = "Session",
                    project = "pi-app",
                    timeline = SessionTimeline(ask.sessionKey, pendingUi = listOf(ask)),
                    sessionKey = ask.sessionKey,
                    connection = HostConnection.State.Idle,
                    canWrite = false,
                    draft = TextFieldValue(),
                    onDraft = {},
                    notice = null,
                    toolsOn = 0,
                    deferredUi = setOf(ask.id),
                    uiSubmissions = mapOf(uiSubmissionKey(ask.sessionKey, ask.id) to progress),
                    mermaid = null,
                    onBack = {},
                    onRetry = {},
                    onLoadOlder = {},
                    onSend = {},
                    onStop = {},
                    onModel = {},
                    onAnswer = {},
                    onSkip = {},
                    onDefer = {},
                    onReopenUi = { reopened++ },
                    onDismissOwnerChangedUi = { closed++ },
                    loadDetail = { null },
                )
            }
        }

        compose.onNodeWithText("This session has a new owner. Your draft is kept for review, but can’t be sent.").assertIsDisplayed()
        compose.onNodeWithText("Reopen").performClick()
        compose.onNodeWithText("Close").performClick()
        compose.runOnIdle {
            assertEquals(1, reopened)
            assertEquals(1, closed)
        }
    }

    @Test
    fun legacyRequestKeepsLegacyWireShapeAndAddsNotes() {
        var sent: UiResponse? = null
        compose.setContent {
            PiTheme(dark = false) {
                QuestionCard(req = tuiAsk("ask-legacy").copy(schemaVersion = null, source = null), enabled = true, onAnswer = { sent = it })
            }
        }
        compose.onNodeWithText("Alpha").performClick()
        compose.onNodeWithText("Other…").performClick()
        compose.onNodeWithContentDescription("Other…").performTextInput("custom")
        compose.onNodeWithText("Submit").performScrollTo().assertHasClickAction().performClick()
        val result = (sent ?: error("submit did not produce a response")).result as JsonObject
        val answer = (result["answers"] as JsonArray).single() as JsonObject
        assertEquals(JsonPrimitive("multi"), answer["kind"])
        assertEquals(JsonArray(listOf(JsonPrimitive("Alpha"))), answer["selected"])
        assertEquals(JsonPrimitive("custom"), answer["customText"])
        assertFalse(answer.containsKey("selectedLabels"))
        assertFalse(answer.containsKey("sessionKey"))
    }
}
