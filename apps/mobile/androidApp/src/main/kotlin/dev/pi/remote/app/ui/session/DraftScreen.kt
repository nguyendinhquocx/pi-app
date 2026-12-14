package dev.pi.remote.app.ui.session

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.pi.remote.R
import dev.pi.remote.app.data.Attachment
import dev.pi.remote.app.data.AttachmentPrep
import dev.pi.remote.app.data.RemoteRepository
import dev.pi.remote.app.theme.Pi
import dev.pi.remote.app.ui.Banner
import dev.pi.remote.app.ui.ConnectionBanner
import dev.pi.remote.app.ui.Spinner
import dev.pi.remote.app.ui.TopBar
import dev.pi.remote.net.HostConnection
import dev.pi.remote.protocol.ModelListResult
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Draft-session screen: an empty composer bound to [projectId] on the current host.
 * Opening it (and typing, attaching or picking model/thinking) makes no host call and
 * creates no inbox row — `session.create` runs only when the first prompt is sent,
 * via [DraftSessionController].
 *
 * Lifecycle: the controller, submit coroutine and attachments live in [DraftViewModel]
 * scoped to this nav entry, so rotation cannot cancel a create mid-flight; the create
 * transaction persists in SavedStateHandle and the draft text / picker picks are
 * saveable, so process recreation restores the draft instead of losing it. Intentional
 * leave goes through [DraftViewModel.discard] (Back is blocked while a submit runs).
 * Attachments upload through the host-level `attachment.upload` (not session-scoped),
 * so they work before the session exists. The model catalog, commands and file mentions
 * are session-scoped (`model.list`/`command.list`/`file.list` need a session key), so
 * in the draft the model picker shows its empty surface with an explanation, slash
 * suggestions stay empty, and the attach menu omits commands/mentions/tools; the
 * thinking picker works from the full built-in scale and its pick is applied to the new
 * session before the first send — if applying it fails, the prompt is not sent.
 */
@Composable
fun DraftScreen(
    repo: RemoteRepository,
    projectId: String,
    onBack: () -> Unit,
    onSession: (String) -> Unit,
) {
    val connection by repo.connection.collectAsState()
    val inbox by repo.inbox.collectAsState()
    val context = LocalContext.current
    val appContext = context.applicationContext
    val prefs = dev.pi.remote.app.data.LocalUiPrefs.current

    // Localized messages reach the ViewModel as providers so a locale change (which
    // recreates the activity but retains the ViewModel) never shows a stale language.
    val notReadyMessage = stringResource(R.string.session_syncing)
    val unknownCreateMessage = stringResource(R.string.draft_unknown_create)
    val thinkingFailedMessage = stringResource(R.string.draft_thinking_failed)
    val modelFailedMessage = stringResource(R.string.draft_model_failed)
    val attachPendingMessage = stringResource(R.string.attach_pending)
    val tooLargePattern = stringResource(R.string.attach_too_large, "%s")
    val notReadyState = rememberUpdatedState(notReadyMessage)
    val unknownCreateState = rememberUpdatedState(unknownCreateMessage)
    val thinkingFailedState = rememberUpdatedState(thinkingFailedMessage)
    val modelFailedState = rememberUpdatedState(modelFailedMessage)
    val attachPendingState = rememberUpdatedState(attachPendingMessage)
    val tooLargeState = rememberUpdatedState(tooLargePattern)

    val vm: DraftViewModel = viewModel(factory = remember(projectId, repo) {
        DraftViewModel.Factory(
            appContext = appContext,
            projectId = projectId,
            create = { repo.createSessionOutcome(it, null) },
            ensureReady = { key ->
                repo.openSession(key)
                withTimeoutOrNull(10_000) {
                    while (!repo.canSendSession(key)) delay(250)
                    true
                } ?: repo.canSendSession(key)
            },
            send = { key, text, mode -> repo.send(key, text, mode) },
            applyModel = { key, id -> repo.setModel(key, id) },
            applyThinking = { key, level -> repo.setThinking(key, level) },
            uploadPrepared = { repo.upload(it) },
            tooLargeMessage = { name -> tooLargeState.value.replace("%s", name) },
            attachPendingMessage = { attachPendingState.value },
            notReadyMessage = { notReadyState.value },
            unknownCreateMessage = { unknownCreateState.value },
            modelFailedMessage = { modelFailedState.value },
            thinkingFailedMessage = { thinkingFailedState.value },
        )
    })
    val controller = vm.controller
    val draftState by controller.state.collectAsState()
    val attachments by vm.attachments.collectAsState()
    val submitNotice by vm.notice.collectAsState()
    val submitting by vm.submitting.collectAsState()

    fun leave() {
        if (vm.discard()) onBack()
    }
    // System back routes through discard() too: blocked while a submit is in flight
    // (the in-flight create may already have landed on the host).
    BackHandler { leave() }

    var text by rememberSaveable(projectId, stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue("")) }
    var notice by rememberSaveable(projectId) { mutableStateOf<String?>(null) }
    var pickedModel by rememberSaveable(projectId) { mutableStateOf<String?>(null) }
    var pickedThinking by rememberSaveable(projectId) { mutableStateOf<String?>(null) }
    var sheet by rememberSaveable(projectId) { mutableStateOf<String?>(null) }
    var attachSheet by rememberSaveable(projectId) { mutableStateOf(false) }
    var cameraUri by rememberSaveable(projectId) { mutableStateOf<String?>(null) }

    val cameraDenied = stringResource(R.string.camera_denied)
    val inFlight = draftState.inFlight || submitting

    // Restored picker picks (rotation/process recreation) re-enter the controller.
    LaunchedEffect(pickedModel, pickedThinking) {
        controller.pickedModel = pickedModel
        controller.pickedThinking = pickedThinking
    }

    val takePicture = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = cameraUri?.let(Uri::parse)
        cameraUri = null
        if (ok && uri != null) vm.addAttachments(listOf(uri))
    }
    fun launchCamera() {
        val uri = AttachmentPrep.newCameraUri(context)
        cameraUri = uri.toString()
        takePicture.launch(uri)
    }
    val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchCamera() else notice = cameraDenied
    }
    val pickPhotos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(9)) { vm.addAttachments(it) }
    val pickFiles = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { vm.addAttachments(it) }
    val notifPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    /** First send: ask for notifications so a finished run can reach the user in the background. */
    fun askNotificationsOnce() {
        if (android.os.Build.VERSION.SDK_INT < 33 || prefs == null || prefs.askedNotifications) return
        prefs.askedNotifications = true
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
    // Content shared from another app lands in the first composer opened afterwards.
    LaunchedEffect(projectId) {
        repo.takeShare()?.let { s ->
            if (s.text.isNotBlank()) text = TextFieldValue(listOf(text.text, s.text).filter { it.isNotBlank() }.joinToString("\n"))
            vm.onText(text.text)
            vm.addAttachments(s.uris)
        }
    }

    val projectName = inbox.projects.firstOrNull { it.id == projectId }?.name
        ?: projectId.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\')

    DraftContent(
        projectName = projectName,
        connection = connection,
        canWrite = repo.canWrite,
        draft = text,
        onDraft = {
            if (!vm.submitting.value && !controller.state.value.inFlight) {
                text = it
                vm.onText(it.text)
            }
        },
        notice = notice ?: submitNotice ?: draftState.error,
        creating = inFlight,
        attachments = attachments,
        // Editing is locked while a submit is in flight: the send captured its snapshot
        // at tap time, so late edits/attachments would be silently dropped on handoff.
        onAttach = { if (!inFlight) attachSheet = true },
        onRemoveAttachment = { id -> vm.removeAttachment(id) },
        onRetryAttachment = { id -> vm.retryAttachment(id) },
        onReceiveUris = { uris -> vm.addAttachments(uris) },
        modelLabel = pickedModel?.substringAfter('/')?.ifEmpty { null } ?: stringResource(R.string.model),
        thinkingLabel = pickedThinking?.let { thinkingLabel(it) },
        onModel = { if (!inFlight) sheet = "model" },
        onThinkingSheet = { if (!inFlight) sheet = "thinking" },
        onBack = { leave() },
        onRetry = repo::retry,
        onSend = { mode ->
            askNotificationsOnce()
            vm.submit(mode, text.text) { key -> onSession(key) }
        },
    )

    if (attachSheet) {
        AttachSheet(
            onCamera = {
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) launchCamera()
                else cameraPermission.launch(Manifest.permission.CAMERA)
            },
            onPhotos = { pickPhotos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
            onFiles = { pickFiles.launch(arrayOf("*/*")) },
            onDismiss = { attachSheet = false },
            canWrite = repo.canWrite,
        )
    }
    when (sheet) {
        // No session yet => no model catalog (model.list is session-scoped): the sheet
        // renders its empty surface with an explanation; picking happens in the session screen.
        "model" -> ModelSheet(
            ModelListResult(models = emptyList(), current = pickedModel, thinking = pickedThinking, availableThinking = emptyList()),
            repo.canWrite,
            currentOverride = pickedModel,
            emptyText = stringResource(R.string.draft_model_none),
            onModel = { id ->
                pickedModel = id
                sheet = null
            },
            onDismiss = { sheet = null },
        )
        "thinking" -> ThinkingSheet(
            pickedThinking, emptyList(), repo.canWrite,
            onCommit = { level ->
                pickedThinking = level
            },
            onDismiss = { sheet = null },
        )
    }
}

/** Stateless draft composer (compose tests drive it directly). */
@Composable
fun DraftContent(
    projectName: String,
    connection: HostConnection.State,
    canWrite: Boolean,
    draft: TextFieldValue,
    onDraft: (TextFieldValue) -> Unit,
    notice: String?,
    creating: Boolean,
    attachments: List<Attachment> = emptyList(),
    onAttach: () -> Unit = {},
    onRemoveAttachment: (String) -> Unit = {},
    onRetryAttachment: (String) -> Unit = {},
    onReceiveUris: (List<Uri>) -> Unit = {},
    modelLabel: String,
    thinkingLabel: String? = null,
    onModel: () -> Unit,
    onThinkingSheet: () -> Unit,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onSend: (String) -> Unit,
) {
    val ready = connection is HostConnection.State.Ready
    Column(Modifier.fillMaxSize().background(Pi.c.bg).imePadding()) {
        TopBar(
            title = stringResource(R.string.new_session_title),
            subtitle = {
                androidx.compose.material3.Text(
                    projectName,
                    style = Pi.t.meta.copy(color = Pi.c.fg3),
                    maxLines = 1,
                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                )
            },
            onBack = onBack,
            backLabel = stringResource(R.string.back),
            showHairline = false,
        )
        ConnectionBanner(connection, onRetry)
        notice?.let { Banner(it) }
        if (!canWrite) Banner(stringResource(R.string.readonly))
        if (creating) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 6.dp).testTag("draft-progress"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Spinner(Pi.c.fg3, 16.dp)
                Spacer(Modifier.width(10.dp))
                androidx.compose.material3.Text(stringResource(R.string.creating), style = Pi.t.secondary.copy(color = Pi.c.fg3))
            }
        }
        Box(Modifier.weight(1f).fillMaxWidth())
        Spacer(Modifier.height(4.dp))
        Composer(
            text = draft,
            onText = onDraft,
            running = false,
            enabled = canWrite && ready && !creating,
            // Locked while creating: the in-flight send captured its snapshot at tap time.
            editable = canWrite && !creating,
            modelLabel = modelLabel,
            thinkingLabel = thinkingLabel,
            onThinking = onThinkingSheet,
            queue = null,
            onSend = onSend,
            onStop = {},
            slashItems = emptyList(),
            onSlashPick = {},
            onModel = onModel,
            attachments = attachments,
            onAttach = onAttach,
            onRemoveAttachment = onRemoveAttachment,
            onRetryAttachment = onRetryAttachment,
            onReceiveUris = onReceiveUris,
        )
    }
}
