package dev.pi.remote.app.data

import dev.pi.remote.protocol.UiAskQuestions
import dev.pi.remote.protocol.UiQuestion
import dev.pi.remote.protocol.UiQuestionOption
import dev.pi.remote.protocol.UiRespondResult
import dev.pi.remote.protocol.UiResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UiOwnerChangedRecoveryTest {
    private val request = UiAskQuestions(
        id = "ask-owner-change",
        sessionKey = "/sessions/one.jsonl",
        method = "custom",
        kind = "ask_user_question",
        schemaVersion = 1,
        source = "tui-owner",
        questions = listOf(UiQuestion("Route?", multiSelect = false, options = listOf(UiQuestionOption("Alpha")))),
    )

    private val submitting = UiSubmissionProgress(
        phase = UiSubmissionPhase.SUBMITTING,
        submissionId = "submission-1",
        fingerprint = "a".repeat(64),
        response = UiResponse(
            id = request.id,
            sessionKey = request.sessionKey,
            submissionId = "submission-1",
        ),
        request = request,
    )

    @Test
    fun notOwnerAckRetainsTerminalRequestAndSubmissionIdentity() {
        val terminal = ownerChangedProgressAfterAck(submitting, request, UiRespondResult(accepted = false, status = "not_owner"))

        assertEquals(UiSubmissionPhase.OWNER_CHANGED, terminal?.phase)
        assertEquals("not_owner", terminal?.status)
        assertEquals("submission-1", terminal?.submissionId)
        assertEquals(request, terminal?.request)
        assertNull(ownerChangedProgressAfterAck(submitting, request, UiRespondResult(accepted = true, status = "accepted")))
        assertNull(ownerChangedProgressAfterAck(submitting, request, UiRespondResult(accepted = false, status = "expired")))
        assertNull(ownerChangedProgressAfterAck(submitting, request, UiRespondResult(accepted = false, status = "answered_elsewhere")))
    }

    @Test
    fun notOwnerDismissEventRetainsRequestButOtherTerminalEventsDismiss() {
        val terminal = ownerChangedProgressAfterDismiss(submitting, request, "not_owner")

        assertEquals(UiSubmissionPhase.OWNER_CHANGED, terminal?.phase)
        assertEquals(request, terminal?.request)
        assertNull(ownerChangedProgressAfterDismiss(submitting, request, "answered_elsewhere"))
        assertNull(ownerChangedProgressAfterDismiss(submitting, request, "expired"))
        assertNull(ownerChangedProgressAfterDismiss(submitting, request, "accepted"))
    }
}
