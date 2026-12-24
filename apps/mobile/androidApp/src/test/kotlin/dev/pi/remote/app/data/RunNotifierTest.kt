package dev.pi.remote.app.data

import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.pi.remote.R
import dev.pi.remote.protocol.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [32])
class RunNotifierTest {
    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
    }

    private fun summary(status: String, outcome: String?, preview: String? = null) = SessionSummary(
        sessionKey = "session",
        projectId = "project",
        title = "test",
        status = status,
        updatedAt = 1_000,
        preview = preview,
        settledOutcome = outcome,
        settledAt = outcome?.let { 1_000 },
    )

    @Test
    fun externalFailureOutcomeUsesFailureCopyEvenWhenInboxStatusWasIdle() {
        val s = summary("failed", "failed", "exit code 1")
        assertEquals(context.getString(R.string.notif_failed, "exit code 1"), notificationText(context, s))
    }

    @Test
    fun cancelledOutcomeDoesNotSayFinished() {
        val s = summary("idle", "cancelled")
        assertEquals(context.getString(R.string.notif_cancelled), notificationText(context, s))
    }

    @Test
    fun needsInputWinsOverAnyStaleCompletionMetadata() {
        val s = summary("needsInput", "success", "Choose an option")
        assertEquals(context.getString(R.string.notif_needs, "Choose an option"), notificationText(context, s))
    }

    @Test
    fun tuiAskNotificationIsGenericAndUsesRequestSpecificIdentity() {
        val s = summary("needsInput", "success", "PRIVATE QUESTION / path").copy(
            title = "private session title",
            pendingUiRequestId = "request-1",
            pendingUiSource = "tui-owner",
        )
        val body = context.getString(R.string.notif_tui_ask_body)
        assertEquals(body, notificationText(context, s))
        RunNotifier(context).notifySession(s)
        val posted = context.getSystemService(NotificationManager::class.java).activeNotifications
            .single { it.tag == "tui-ui:request-1" && it.id == s.sessionKey.hashCode() }
        val rendered = posted.notification.extras.getCharSequence(android.app.Notification.EXTRA_TITLE).toString() +
            posted.notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT).toString()
        assertEquals(context.getString(R.string.notif_tui_ask_title), posted.notification.extras.getCharSequence(android.app.Notification.EXTRA_TITLE))
        assertEquals(body, posted.notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT))
        assertFalse(rendered.contains("PRIVATE QUESTION"))
        assertFalse(rendered.contains("private session title"))
        assertFalse(rendered.contains("path"))
    }

    @Test
    fun tuiQuestionPendingIntentsHaveOpaqueDistinctIdentityAndKeepRoutingInExtras() {
        val first = RunNotifier.tuiQuestionIntent(context, "C:/private/session.jsonl", "request-1")
        val second = RunNotifier.tuiQuestionIntent(context, "C:/private/session.jsonl", "request-2")
        val differentSession = RunNotifier.tuiQuestionIntent(context, "C:/private/other.jsonl", "request-1")
        assertEquals(RunNotifier.ACTION_OPEN_TUI_ASK, first.action)
        assertFalse(first.data.toString().contains("C:/private"))
        assertEquals("C:/private/session.jsonl", first.getStringExtra(RunNotifier.EXTRA_SESSION))
        assertEquals("request-1", first.getStringExtra(RunNotifier.EXTRA_UI_REQUEST))
        assertNotEquals(first.data, second.data)
        assertNotEquals(first.data, differentSession.data)
        assertNotEquals(
            RunNotifier.tuiQuestionOpenIntent(context, "C:/private/session.jsonl", "request-1"),
            RunNotifier.tuiQuestionOpenIntent(context, "C:/private/session.jsonl", "request-2"),
        )
    }
}
