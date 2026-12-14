package dev.pi.remote.app.ui.session

import android.content.Context
import android.net.Uri
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.CreationExtras
import dev.pi.remote.app.data.Attachment
import dev.pi.remote.app.data.AttachmentPrep
import dev.pi.remote.app.data.AttachmentTooLarge
import dev.pi.remote.app.data.CreateOutcome
import dev.pi.remote.app.data.PreparedAttachment
import dev.pi.remote.app.data.PromptAttachments
import dev.pi.remote.app.data.SendOutcome
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Lifecycle owner for one draft nav entry: hoists [DraftSessionController] (and the
 * submit coroutine) out of composition so rotation cannot cancel a create mid-flight,
 * and persists the create transaction plus attachment descriptors in [SavedStateHandle]
 * so process recreation restores the no-second-create barrier and the draft attachments.
 *
 * Attachment URIs are restored as strings; picker grants may be temporary, so restored
 * `Uploading` attachments re-upload on init and surface a normal failure chip if the
 * grant is gone — the draft text and the transaction barrier are unaffected.
 */
class DraftViewModel(
    private val savedStateHandle: SavedStateHandle,
    private val appContext: Context,
    projectId: String,
    create: suspend (String) -> CreateOutcome,
    ensureReady: suspend (String) -> Boolean,
    send: suspend (sessionKey: String, text: String, mode: String) -> SendOutcome,
    applyModel: suspend (sessionKey: String, modelId: String) -> Result<Unit>,
    applyThinking: suspend (sessionKey: String, level: String) -> Result<Unit>,
    private val uploadPrepared: suspend (PreparedAttachment) -> Result<String>,
    private val prepareAttachment: suspend (Uri) -> PreparedAttachment,
    private val tooLargeMessage: (name: String) -> String,
    private val attachPendingMessage: () -> String,
    notReadyMessage: () -> String = { "Syncing session…" },
    unknownCreateMessage: () -> String = { "Couldn't send — the outcome is unclear." },
    modelFailedMessage: () -> String = { "Couldn't apply the model. Your message was not sent." },
    thinkingFailedMessage: () -> String = { "Couldn't apply the thinking level. Your message was not sent." },
) : ViewModel() {

    private companion object {
        const val KEY_CREATED_KEY = "draft_created_key"
        const val KEY_CREATE_UNKNOWN = "draft_create_unknown"
        const val KEY_ATTACHMENTS = "draft_attachments"
        const val SEP = "\u0001"
    }

    val controller: DraftSessionController = DraftSessionController(
        projectId = projectId,
        create = create,
        ensureReady = ensureReady,
        send = send,
        applyModel = applyModel,
        applyThinking = applyThinking,
        notReadyMessage = notReadyMessage,
        unknownCreateMessage = unknownCreateMessage,
        modelFailedMessage = modelFailedMessage,
        thinkingFailedMessage = thinkingFailedMessage,
        initialCreatedKey = savedStateHandle.get<String>(KEY_CREATED_KEY),
        initialCreateUnknown = savedStateHandle.get<Boolean>(KEY_CREATE_UNKNOWN) ?: false,
        onTransactionState = { key, unknown ->
            savedStateHandle[KEY_CREATED_KEY] = key
            savedStateHandle[KEY_CREATE_UNKNOWN] = unknown
        },
    )

    private val _attachments = MutableStateFlow(restoreAttachments())
    val attachments: StateFlow<List<Attachment>> = _attachments

    private val _notice = MutableStateFlow<String?>(null)
    /** Submit-blocking banner owned here so it survives rotation (attachment failures). */
    val notice: StateFlow<String?> = _notice

    private val prepared = HashMap<String, PreparedAttachment>()
    private var submitJob: Job? = null
    private val _submitting = MutableStateFlow(false)
    val submitting: StateFlow<Boolean> = _submitting

    fun onText(value: String) {
        if (!_submitting.value) controller.onText(value)
    }

    init {
        // Restored in-flight uploads died with the old process: re-upload them (and
        // rebuild thumbnails) in the ViewModel scope, which outlives recomposition.
        for (a in _attachments.value) {
            if (a.status == Attachment.Status.Uploading) upload(a.id, a.uri)
            else if (a.isImage && a.thumb == null) {
                viewModelScope.launch {
                    withContext(Dispatchers.IO) { AttachmentPrep.quickThumb(appContext, a.uri) }
                        ?.let { t -> updateAttachment(a.id) { it.copy(thumb = it.thumb ?: t) } }
                }
            }
        }
    }

    fun addAttachments(uris: List<Uri>) {
        if (controller.state.value.inFlight || _submitting.value || submitJob?.isActive == true) return
        for (uri in uris) {
            val a = Attachment(
                uri = uri,
                name = AttachmentPrep.displayName(appContext, uri),
                isImage = AttachmentPrep.mimeOf(appContext, uri, "").startsWith("image/"),
            )
            _attachments.update { it + a }
            persistAttachments()
            if (a.isImage) {
                viewModelScope.launch {
                    withContext(Dispatchers.IO) { AttachmentPrep.quickThumb(appContext, a.uri) }
                        ?.let { t -> updateAttachment(a.id) { cur -> cur.copy(thumb = cur.thumb ?: t) } }
                }
            }
            upload(a.id, a.uri)
        }
    }

    fun removeAttachment(id: String) {
        if (controller.state.value.inFlight || _submitting.value || submitJob?.isActive == true) return
        _attachments.update { list -> list.filterNot { it.id == id } }
        prepared.remove(id)
        persistAttachments()
    }

    fun retryAttachment(id: String) {
        if (controller.state.value.inFlight || _submitting.value || submitJob?.isActive == true) return
        _attachments.value.firstOrNull { it.id == id }?.let { upload(it.id, it.uri) }
    }

    fun clearAttachments() {
        _attachments.value = emptyList()
        prepared.clear()
        persistAttachments()
    }

    /**
     * First-send pipeline in [viewModelScope]: wait for in-flight uploads (a failed
     * upload blocks the send with [notice], draft untouched), compose the prompt from
     * the settled attachments, then run the controller submit. Rotation cannot cancel
     * this job; leaving the draft via [discard] is refused while a submit is in flight.
     */
    fun submit(mode: String, rawText: String, onHandedOff: (String) -> Unit) {
        if (_submitting.value || submitJob?.isActive == true) return
        _submitting.value = true
        val job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            _attachments.first { list -> list.none { it.status == Attachment.Status.Uploading } }
            if (_attachments.value.any { it.status == Attachment.Status.Failed }) {
                _notice.value = attachPendingMessage()
                return@launch
            }
            _notice.value = null
            val composed = PromptAttachments.compose(rawText.trim(), _attachments.value.mapNotNull { it.path })
            when (val r = controller.submit(composed, mode)) {
                is DraftSubmitResult.HandedOff -> {
                    clearAttachments()
                    onHandedOff(r.sessionKey)
                }
                else -> Unit
            }
        }
        submitJob = job
        job.invokeOnCompletion { _submitting.value = false }
        job.start()
    }

    /** Intentional leave (Back): refuse while a submit is in flight, else discard silently. */
    fun discard(): Boolean {
        if (_submitting.value || submitJob?.isActive == true) return false
        val ok = controller.discard()
        if (ok) clearAttachments()
        return ok
    }

    private fun updateAttachment(id: String, f: (Attachment) -> Attachment) {
        _attachments.update { list -> list.map { if (it.id == id) f(it) else it } }
        persistAttachments()
    }

    private fun upload(id: String, uri: Uri) {
        updateAttachment(id) { it.copy(status = Attachment.Status.Uploading, error = null) }
        viewModelScope.launch {
            val prep = prepared[id] ?: runCatching { prepareAttachment(uri) }
                .onSuccess { prepared[id] = it }
                .getOrElse { e ->
                    updateAttachment(id) {
                        it.copy(
                            status = Attachment.Status.Failed,
                            error = if (e is AttachmentTooLarge) tooLargeMessage(e.name) else e.message,
                        )
                    }
                    return@launch
                }
            updateAttachment(id) { it.copy(name = prep.name, thumb = it.thumb ?: prep.thumb) }
            uploadPrepared(prep)
                .onSuccess { path -> updateAttachment(id) { it.copy(status = Attachment.Status.Ready, path = path) } }
                .onFailure { e -> updateAttachment(id) { it.copy(status = Attachment.Status.Failed, error = e.message) } }
        }
    }

    private fun persistAttachments() {
        savedStateHandle[KEY_ATTACHMENTS] = ArrayList(_attachments.value.map(::encode))
    }

    private fun restoreAttachments(): List<Attachment> =
        savedStateHandle.get<List<String>>(KEY_ATTACHMENTS).orEmpty().mapNotNull(::decode)

    private fun encode(a: Attachment): String = listOf(
        a.id,
        a.uri.toString(),
        a.name,
        if (a.isImage) "1" else "0",
        a.path.orEmpty(),
        a.status.name,
    ).joinToString(SEP)

    private fun decode(encoded: String): Attachment? {
        val p = encoded.split(SEP)
        if (p.size != 6) return null
        return Attachment(
            id = p[0],
            uri = Uri.parse(p[1]),
            name = p[2],
            isImage = p[3] == "1",
            status = runCatching { Attachment.Status.valueOf(p[5]) }.getOrDefault(Attachment.Status.Uploading),
            path = p[4].takeIf { it.isNotEmpty() },
        )
    }

    class Factory(
        private val appContext: Context,
        private val projectId: String,
        private val create: suspend (String) -> CreateOutcome,
        private val ensureReady: suspend (String) -> Boolean,
        private val send: suspend (sessionKey: String, text: String, mode: String) -> SendOutcome,
        private val applyModel: suspend (sessionKey: String, modelId: String) -> Result<Unit>,
        private val applyThinking: suspend (sessionKey: String, level: String) -> Result<Unit>,
        private val uploadPrepared: suspend (PreparedAttachment) -> Result<String>,
        private val prepareAttachment: (Context, Uri) -> PreparedAttachment = { ctx, uri -> AttachmentPrep.prepare(ctx, uri) },
        private val tooLargeMessage: (name: String) -> String,
        private val attachPendingMessage: () -> String,
        private val notReadyMessage: () -> String,
        private val unknownCreateMessage: () -> String,
        private val modelFailedMessage: () -> String,
        private val thinkingFailedMessage: () -> String,
    ) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>, extras: CreationExtras): T = DraftViewModel(
            savedStateHandle = extras.createSavedStateHandle(),
            appContext = appContext,
            projectId = projectId,
            create = create,
            ensureReady = ensureReady,
            send = send,
            applyModel = applyModel,
            applyThinking = applyThinking,
            uploadPrepared = uploadPrepared,
            prepareAttachment = { uri -> withContext(Dispatchers.IO) { prepareAttachment(appContext, uri) } },
            tooLargeMessage = tooLargeMessage,
            attachPendingMessage = attachPendingMessage,
            notReadyMessage = notReadyMessage,
            unknownCreateMessage = unknownCreateMessage,
            modelFailedMessage = modelFailedMessage,
            thinkingFailedMessage = thinkingFailedMessage,
        ) as T
    }
}
