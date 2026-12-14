package dev.pi.remote.app

import android.content.Context
import android.net.Uri
import android.os.Looper
import androidx.lifecycle.SavedStateHandle
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.pi.remote.app.data.Attachment
import dev.pi.remote.app.data.CreateOutcome
import dev.pi.remote.app.data.PreparedAttachment
import dev.pi.remote.app.data.SendOutcome
import dev.pi.remote.app.ui.session.DraftViewModel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/**
 * DraftViewModel lifecycle: the create transaction and attachment descriptors persist in
 * SavedStateHandle, so rotation (ViewModel retained) and process recreation (handle
 * restored) keep the no-second-create barrier and the draft attachments. Robolectric can
 * prove handle restore + re-upload wiring; it cannot prove real process death mid-RPC —
 * that barrier rests on the write-ahead persist asserted in DraftSessionTest.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class DraftViewModelTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()

    private fun idleMain() {
        repeat(5) { shadowOf(Looper.getMainLooper()).idle() }
    }

    private fun vm(
        handle: SavedStateHandle = SavedStateHandle(),
        createCalls: MutableList<String> = mutableListOf(),
        uploads: MutableList<PreparedAttachment> = mutableListOf(),
    ): DraftViewModel = DraftViewModel(
        savedStateHandle = handle,
        appContext = context,
        projectId = "/work/pi-app",
        create = { createCalls += it; CreateOutcome.Created("/work/key-1") },
        ensureReady = { true },
        send = { key, _, _ -> SendOutcome.Sent(text = key) },
        applyModel = { _, _ -> Result.success(Unit) },
        applyThinking = { _, _ -> Result.success(Unit) },
        uploadPrepared = { uploads += it; Result.success("/host/${it.name}") },
        prepareAttachment = { uri -> PreparedAttachment(uri.lastPathSegment ?: "file", "application/octet-stream", byteArrayOf(1), null) },
        tooLargeMessage = { "too large: $it" },
        attachPendingMessage = { "attachments failed" },
        notReadyMessage = { "syncing" },
        unknownCreateMessage = { "unknown-banner" },
        modelFailedMessage = { "model failed" },
        thinkingFailedMessage = { "thinking failed" },
    )

    @Test fun restoredUnknownCreateBlocksSubmitWithoutCreating() {
        val createCalls = mutableListOf<String>()
        val v = vm(
            handle = SavedStateHandle(mapOf("draft_create_unknown" to true)),
            createCalls = createCalls,
        )
        assertTrue(v.controller.state.value.createUnknown)
        var handedOff: String? = null
        v.submit("prompt", "hello") { handedOff = it }
        idleMain()
        assertEquals("restored unknown barrier must never create a second session", emptyList<String>(), createCalls)
        assertEquals(null, handedOff)
        assertEquals("unknown-banner", v.controller.state.value.error)
    }

    @Test fun restoredCreatedKeyReusesSessionWithoutCreating() {
        val createCalls = mutableListOf<String>()
        val v = vm(
            handle = SavedStateHandle(mapOf("draft_created_key" to "/work/restored")),
            createCalls = createCalls,
        )
        assertEquals("/work/restored", v.controller.state.value.createdKey)
        var handedOff: String? = null
        v.submit("prompt", "hello") { handedOff = it }
        idleMain()
        assertEquals(emptyList<String>(), createCalls)
        assertEquals("/work/restored", handedOff)
    }

    @Test fun restoredReadyAttachmentKeepsHostPathWithoutReupload() {
        val uploads = mutableListOf<PreparedAttachment>()
        val encoded = listOf("id-1\u0001content://media/1\u0001photo.jpg\u00011\u0001/host/photo.jpg\u0001Ready")
        val v = vm(handle = SavedStateHandle(mapOf("draft_attachments" to ArrayList(encoded))), uploads = uploads)
        idleMain()
        val a = v.attachments.value.single()
        assertEquals(Attachment.Status.Ready, a.status)
        assertEquals("/host/photo.jpg", a.path)
        assertEquals("ready attachment already on host must not re-upload", 0, uploads.size)
    }

    @Test fun restoredUploadingAttachmentReuploads() {
        val uploads = mutableListOf<PreparedAttachment>()
        val encoded = listOf("id-2\u0001content://media/2\u0001notes.txt\u00010\u0001\u0001Uploading")
        val v = vm(handle = SavedStateHandle(mapOf("draft_attachments" to ArrayList(encoded))), uploads = uploads)
        idleMain()
        assertEquals("in-flight upload died with the old process: re-upload on restore", 1, uploads.size)
        val a = v.attachments.value.single()
        assertEquals(Attachment.Status.Ready, a.status)
        assertEquals("/host/2", a.path)
    }

    @Test fun submitCompletesHappyPathInViewModelScope() {
        val createCalls = mutableListOf<String>()
        val v = vm(createCalls = createCalls)
        var handedOff: String? = null
        v.submit("prompt", "hello") { handedOff = it }
        idleMain()
        assertEquals(listOf("/work/pi-app"), createCalls)
        assertEquals("/work/key-1", handedOff)
        assertTrue(v.attachments.value.isEmpty())
    }

    @Test fun submitLocksDraftWhileWaitingForUpload() {
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val sent = mutableListOf<String>()
        val creates = mutableListOf<String>()
        val encoded = listOf("id-1\u0001content://media/1\u0001notes.txt\u00010\u0001\u0001Uploading")
        var uploadCount = 0
        val v = DraftViewModel(
            savedStateHandle = SavedStateHandle(mapOf("draft_attachments" to ArrayList(encoded))),
            appContext = context,
            projectId = "/work/pi-app",
            create = { creates += it; CreateOutcome.Created("/work/key-1") },
            ensureReady = { true },
            send = { _, text, _ -> sent += text; SendOutcome.Sent(text = text) },
            applyModel = { _, _ -> Result.success(Unit) },
            applyThinking = { _, _ -> Result.success(Unit) },
            uploadPrepared = { uploadCount++; gate.await(); Result.success("/host/notes.txt") },
            prepareAttachment = { PreparedAttachment("notes.txt", "application/octet-stream", byteArrayOf(1), null) },
            tooLargeMessage = { "too large" },
            attachPendingMessage = { "attachments failed" },
        )
        v.onText("snapshot")
        var handedOff: String? = null
        v.submit("prompt", "snapshot") { handedOff = it }
        assertTrue(v.submitting.value)
        idleMain()
        assertFalse(v.controller.state.value.inFlight)
        v.onText("late edit")
        v.addAttachments(listOf(Uri.parse("content://media/9")))
        v.removeAttachment("id-1")
        v.retryAttachment("id-1")
        assertFalse(v.discard())
        idleMain()
        assertEquals("snapshot", v.controller.state.value.text)
        assertEquals(listOf("id-1"), v.attachments.value.map { it.id })
        assertEquals(1, uploadCount)
        assertTrue(creates.isEmpty())
        gate.complete(Unit)
        idleMain()
        assertEquals(listOf("/work/pi-app"), creates)
        assertEquals(dev.pi.remote.app.data.PromptAttachments.compose("snapshot", listOf("/host/notes.txt")), sent.single())
        assertEquals("/work/key-1", handedOff)
        assertFalse(v.submitting.value)
    }

    @Test fun addAttachmentsDuringSubmitIsIgnored() {
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val v = DraftViewModel(
            savedStateHandle = SavedStateHandle(),
            appContext = context,
            projectId = "/work/pi-app",
            create = { gate.await(); CreateOutcome.Created("/work/key-1") },
            ensureReady = { true },
            send = { _, text, _ -> SendOutcome.Sent(text = text) },
            applyModel = { _, _ -> Result.success(Unit) },
            applyThinking = { _, _ -> Result.success(Unit) },
            uploadPrepared = { Result.success("/host/x") },
            prepareAttachment = { uri -> PreparedAttachment(uri.lastPathSegment ?: "file", "application/octet-stream", byteArrayOf(1), null) },
            tooLargeMessage = { "too large" },
            attachPendingMessage = { "attachments failed" },
        )
        var handedOff: String? = null
        v.submit("prompt", "hello") { handedOff = it }
        idleMain()
        v.addAttachments(listOf(Uri.parse("content://media/9")))
        assertTrue("attachments added during flight would be dropped on handoff", v.attachments.value.isEmpty())
        gate.complete(Unit)
        idleMain()
        assertEquals("/work/key-1", handedOff)
        assertTrue(v.attachments.value.isEmpty())
    }
}
