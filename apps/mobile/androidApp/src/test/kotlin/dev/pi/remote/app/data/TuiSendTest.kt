package dev.pi.remote.app.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** SPEC-2026-12-07 T9: capability gating + disposition trust (spec B2/D). */
class TuiSendTest {

    @Test
    fun capsDeclaredOnlyWhenHelloAdvertisesTuiInject() {
        assertEquals(listOf("tuiInject"), TuiSend.capsFor(listOf("templates", "tuiInject")))
        assertNull(TuiSend.capsFor(listOf("templates")))
        assertNull(TuiSend.capsFor(emptyList()))
        assertNull(TuiSend.capsFor(null))
    }

    @Test
    fun dispositionTrustedOnlyOnTuiOwnedBinds() {
        assertEquals("scheduled", TuiSend.dispositionOf(true, "scheduled"))
        assertEquals("steered", TuiSend.dispositionOf(true, "steered"))
        assertEquals("followUp-queued", TuiSend.dispositionOf(true, "followUp-queued"))
        assertEquals("handled", TuiSend.dispositionOf(true, "handled"))
        assertEquals("aborted_before_start", TuiSend.dispositionOf(true, "aborted_before_start"))
        assertNull(TuiSend.dispositionOf(false, "scheduled"))
        assertNull(TuiSend.dispositionOf(null, "scheduled"))
        assertNull(TuiSend.dispositionOf(true, null))
        assertNull(TuiSend.dispositionOf(true, "pending"))
        assertNull(TuiSend.dispositionOf(true, ""))
    }

    @Test
    fun followUpWarnsOnlyAfter60SecondsWhileUnconsumed() {
        val sentAt = 1_000_000L
        assertFalse(
            TuiSend.shouldWarnFollowUp("followUp-queued", sentAt, warned = false, consumed = false, now = sentAt + TuiSend.FOLLOWUP_WARN_MS - 1),
        )
        assertTrue(
            TuiSend.shouldWarnFollowUp("followUp-queued", sentAt, warned = false, consumed = false, now = sentAt + TuiSend.FOLLOWUP_WARN_MS),
        )
        assertFalse(
            TuiSend.shouldWarnFollowUp("followUp-queued", sentAt, warned = false, consumed = true, now = sentAt + TuiSend.FOLLOWUP_WARN_MS),
        )
        assertFalse(
            TuiSend.shouldWarnFollowUp("followUp-queued", sentAt, warned = true, consumed = false, now = sentAt + TuiSend.FOLLOWUP_WARN_MS),
        )
        assertFalse(
            TuiSend.shouldWarnFollowUp("steered", sentAt, warned = false, consumed = false, now = sentAt + TuiSend.FOLLOWUP_WARN_MS),
        )
    }

    @Test
    fun countsExactTrimmedOccurrencesOnly() {
        assertEquals(2, TuiSend.countTextOccurrences(listOf("later please", " later please ", "later please!"), "later please"))
        assertEquals(0, TuiSend.countTextOccurrences(listOf("x"), "  "))
    }

    @Test
    fun scheduledClearsOnlyOnReplyArrival() {
        assertFalse(TuiSend.scheduledReplyArrived("scheduled", replyRev = 3, replyRevAtSend = 3))
        assertTrue(TuiSend.scheduledReplyArrived("scheduled", replyRev = 4, replyRevAtSend = 3))
        assertFalse(TuiSend.scheduledReplyArrived("steered", replyRev = 4, replyRevAtSend = 3))
    }
}
