package dev.pi.remote.app.ui.session

import android.graphics.BitmapFactory
import android.os.SystemClock
import android.util.Base64
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.pi.remote.R
import dev.pi.remote.app.data.UiSubmissionPhase
import dev.pi.remote.app.data.UiSubmissionProgress
import dev.pi.remote.app.theme.Pi
import dev.pi.remote.app.theme.PiIcon
import dev.pi.remote.app.theme.PiIcons
import dev.pi.remote.app.ui.PrimaryButton
import dev.pi.remote.app.ui.QuietButton
import dev.pi.remote.protocol.UiAskQuestions
import dev.pi.remote.protocol.UiConfirm
import dev.pi.remote.protocol.UiEditor
import dev.pi.remote.protocol.UiImageReview
import dev.pi.remote.protocol.UiInput
import dev.pi.remote.protocol.UiRequest
import dev.pi.remote.protocol.UiResponse
import dev.pi.remote.protocol.UiSelect
import dev.pi.remote.protocol.uiSubmissionFingerprint
import java.util.UUID
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val IMAGE_CHOICES = listOf("approve", "revise", "reject", "cancel")

/** Docked questionnaire card. TUI-owned v1 and legacy worker requests keep their distinct wire shapes. */
@Composable
fun QuestionCard(
    req: UiRequest,
    enabled: Boolean,
    progress: UiSubmissionProgress? = null,
    onAnswer: (UiResponse) -> Unit,
    onRetry: () -> Unit = {},
    onActivity: (String) -> Unit = {},
    onDefer: () -> Unit = {},
    onCancel: (String?) -> Unit = {},
    onDismiss: () -> Unit = {},
    onSkip: () -> Unit = {},
) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp)).background(Pi.c.bg)
            .border(1.dp, Pi.c.line, RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp))
            .heightIn(max = 520.dp).verticalScroll(rememberScrollState()).padding(start = 12.dp, end = 12.dp, top = 14.dp, bottom = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(Modifier.padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            PiIcon(PiIcons.Question, Pi.c.fg3, 13.dp)
            Spacer(Modifier.width(7.dp))
            Text(stringResource(R.string.question_title), style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.weight(1f))
        }
        when (req) {
            is UiSelect -> SelectBody(req.title, req.options, enabled) { onAnswer(UiResponse(req.id, value = it)) }
            is UiConfirm -> ConfirmBody(req, enabled) { onAnswer(UiResponse(req.id, confirmed = it)) }
            is UiInput -> TextBody(req.title, req.placeholder, "", multiline = false, enabled) { onAnswer(UiResponse(req.id, value = it)) }
            is UiEditor -> TextBody(req.title, null, req.prefill.orEmpty(), multiline = true, enabled) { onAnswer(UiResponse(req.id, value = it)) }
            is UiAskQuestions -> AskBody(req, enabled, progress, onAnswer, onRetry, onActivity, onDefer, onCancel, onDismiss)
            is UiImageReview -> ImageReviewBody(req, enabled, onAnswer)
            else -> Text(stringResource(R.string.question_unsupported), style = Pi.t.body.copy(color = Pi.c.fg2), modifier = Modifier.padding(horizontal = 6.dp))
        }
        if (req !is UiAskQuestions) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                QuietButton(stringResource(R.string.question_desktop), onDefer, icon = PiIcons.Monitor, color = Pi.c.fg3, modifier = Modifier.heightIn(min = 48.dp))
                Spacer(Modifier.weight(1f))
                QuietButton(stringResource(R.string.question_skip), onSkip, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp))
            }
        }
    }
}

@Composable
private fun Prompt(text: String) = Text(text, style = Pi.t.body.copy(color = Pi.c.fg), modifier = Modifier.padding(horizontal = 6.dp))

@Composable
private fun OptionRow(label: String, description: String?, selected: Boolean, multi: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(12.dp)).background(if (selected) Pi.c.surface else Pi.c.bg)
            .toggleable(value = selected, enabled = enabled, role = if (multi) Role.Checkbox else Role.RadioButton) { onClick() }
            .padding(horizontal = 12.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val shape = if (multi) RoundedCornerShape(4.dp) else CircleShape
        Box(
            Modifier.padding(top = 2.dp).size(16.dp).clip(shape).then(
                if (selected) Modifier.background(Pi.c.fg) else Modifier.border(1.5.dp, Pi.c.fg3, shape),
            ),
            contentAlignment = Alignment.Center,
        ) {
            if (selected && multi) PiIcon(PiIcons.Check, Pi.c.bg, 11.dp)
            else if (selected) Box(Modifier.size(6.dp).clip(CircleShape).background(Pi.c.bg))
        }
        Spacer(Modifier.width(12.dp))
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(label, style = Pi.t.body.copy(color = Pi.c.fg))
            description?.let { Text(it, style = Pi.t.secondary.copy(color = Pi.c.fg3)) }
        }
    }
}

@Composable
private fun InputBox(value: String, onChange: (String) -> Unit, placeholder: String, multiline: Boolean, label: String? = null, enabled: Boolean = true) {
    Box(Modifier.fillMaxWidth().heightIn(min = if (multiline) 96.dp else 48.dp).clip(RoundedCornerShape(12.dp)).background(Pi.c.surface).padding(horizontal = 14.dp, vertical = 11.dp)) {
        if (value.isEmpty()) Text(placeholder, style = Pi.t.body.copy(color = Pi.c.fg3))
        val fieldModifier = Modifier.fillMaxWidth().then(if (label != null) Modifier.semantics { contentDescription = label } else Modifier)
        BasicTextField(value, onChange, enabled = enabled, textStyle = Pi.t.body.copy(color = Pi.c.fg), cursorBrush = SolidColor(Pi.c.fg), singleLine = !multiline, modifier = fieldModifier)
    }
}

@Composable
private fun SubmitRow(enabled: Boolean, onSubmit: () -> Unit) {
    Row(Modifier.fillMaxWidth()) {
        Spacer(Modifier.weight(1f))
        PrimaryButton(stringResource(R.string.question_submit), onSubmit, modifier = Modifier.heightIn(min = 48.dp), enabled = enabled)
    }
}

@Composable
private fun SelectBody(title: String, options: List<String>, enabled: Boolean, onPick: (String) -> Unit) {
    var picked by remember { mutableStateOf<String?>(null) }
    Prompt(title)
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) { options.forEach { o -> OptionRow(o, null, picked == o, false) { picked = o } } }
    SubmitRow(enabled && picked != null) { picked?.let(onPick) }
}

@Composable
private fun ConfirmBody(req: UiConfirm, enabled: Boolean, onDecide: (Boolean) -> Unit) {
    Prompt(req.title)
    Text(req.message, style = Pi.t.secondary.copy(color = Pi.c.fg2), modifier = Modifier.padding(horizontal = 6.dp))
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        QuietButton(stringResource(R.string.confirm_no), { onDecide(false) }, enabled = enabled)
        Spacer(Modifier.width(6.dp))
        PrimaryButton(stringResource(R.string.confirm_yes), { onDecide(true) }, enabled = enabled)
    }
}

@Composable
private fun TextBody(title: String, placeholder: String?, initial: String, multiline: Boolean, enabled: Boolean, onSubmit: (String) -> Unit) {
    var text by remember { mutableStateOf(initial) }
    Prompt(title)
    InputBox(text, { text = it }, placeholder ?: stringResource(R.string.question_input_hint), multiline)
    SubmitRow(enabled && (multiline || text.isNotBlank())) { onSubmit(text) }
}

/** One question's in-progress answer (desktop `QuestionDraft`). */
private data class Draft(
    val selected: List<String> = emptyList(),
    val custom: String = "",
    val showCustom: Boolean = false,
    val note: String = "",
    val showNote: Boolean = false,
) {
    fun answered(multi: Boolean): Boolean = if (multi) selected.isNotEmpty() || custom.isNotBlank() else if (showCustom) custom.isNotBlank() else selected.isNotEmpty()
    val dirty get() = selected.isNotEmpty() || custom.isNotBlank() || note.isNotBlank()
}

private data class SavedQuestionnaireDraft(val answers: List<Draft>, val overallNote: String = "", val showOverallNote: Boolean = false)

/** Drafts survive defer/unmount/remount in this process, including notes and the overall note. */
private object QuestionDrafts {
    private val map = LinkedHashMap<String, SavedQuestionnaireDraft>()
    fun load(id: String, n: Int): SavedQuestionnaireDraft {
        val saved = map[id] ?: SavedQuestionnaireDraft(emptyList())
        return saved.copy(answers = List(n) { saved.answers.getOrNull(it) ?: Draft() })
    }
    fun save(id: String, draft: SavedQuestionnaireDraft) {
        map.remove(id)
        map[id] = draft
        if (map.size > 20) map.remove(map.keys.first())
    }
    fun clear(id: String) = map.remove(id)
}

private const val AUTO_ADVANCE_MS = 240L
private const val ACTIVITY_INTERVAL_MS = 5_000L

/** Multi-page questionnaire with per-question notes, an overall note and defer-safe drafts. */
@Composable
private fun AskBody(
    req: UiAskQuestions,
    enabled: Boolean,
    progress: UiSubmissionProgress?,
    onAnswer: (UiResponse) -> Unit,
    onRetry: () -> Unit,
    onActivity: (String) -> Unit,
    onDefer: () -> Unit,
    onCancel: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    val qs = req.questions
    val initial = remember(req.id) { QuestionDrafts.load(req.id, qs.size) }
    var drafts by remember(req.id) { mutableStateOf(initial.answers) }
    var overallNote by remember(req.id) { mutableStateOf(initial.overallNote) }
    var showOverallNote by remember(req.id) { mutableStateOf(initial.showOverallNote) }
    var tab by remember(req.id) { mutableStateOf(qs.indices.firstOrNull { !initial.answers[it].answered(qs[it].multiSelect == true) } ?: 0) }
    var forward by remember { mutableStateOf(true) }
    var notice by remember { mutableStateOf<String?>(null) }
    var confirmCancel by remember { mutableStateOf(false) }
    val many = qs.size > 1
    val tuiV1 = req.schemaVersion == 1
    var locallySubmitting by remember(req.id) { mutableStateOf(false) }
    var rateLimitWaiting by remember(req.id) { mutableStateOf(false) }
    LaunchedEffect(progress) {
        if (!tuiV1 || progress?.phase == null || progress.phase == UiSubmissionPhase.OPEN || progress.phase == UiSubmissionPhase.OWNER_CHANGED) locallySubmitting = false
        if (progress?.status == "rate_limited" && (progress.retryAfterMs ?: 0L) > 0L) {
            rateLimitWaiting = true
            delay(progress.retryAfterMs ?: 0L)
            rateLimitWaiting = false
        } else rateLimitWaiting = false
    }
    val scope = rememberCoroutineScope()
    var advance by remember { mutableStateOf<Job?>(null) }
    var activityJob by remember(req.id) { mutableStateOf<Job?>(null) }
    var lastActivityAt by remember(req.id) { mutableStateOf(SystemClock.elapsedRealtime() - ACTIVITY_INTERVAL_MS) }
    val ownerChanged = progress?.phase == UiSubmissionPhase.OWNER_CHANGED
    val frozen = progress?.phase == UiSubmissionPhase.SUBMITTING || progress?.phase == UiSubmissionPhase.UNKNOWN
    val canNavigate = ownerChanged || (enabled && !frozen && !locallySubmitting)
    val canEdit = enabled && !frozen && !ownerChanged && !locallySubmitting
    val canDefer = (progress?.phase == null || progress.phase == UiSubmissionPhase.OPEN || ownerChanged) && !locallySubmitting
    val unansweredText = stringResource(R.string.question_unanswered)

    fun signalActivity() {
        if (req.source != "tui-owner" || req.schemaVersion != 1 || activityJob?.isActive == true) return
        val wait = (ACTIVITY_INTERVAL_MS - (SystemClock.elapsedRealtime() - lastActivityAt)).coerceAtLeast(0L)
        activityJob = scope.launch {
            delay(wait)
            lastActivityAt = SystemClock.elapsedRealtime()
            onActivity(req.id)
            activityJob = null
        }
    }

    fun save(nextDrafts: List<Draft> = drafts, nextOverallNote: String = overallNote, nextShowOverallNote: Boolean = showOverallNote) {
        drafts = nextDrafts
        overallNote = nextOverallNote
        showOverallNote = nextShowOverallNote
        QuestionDrafts.save(req.id, SavedQuestionnaireDraft(nextDrafts, nextOverallNote, nextShowOverallNote))
    }

    fun goTo(i: Int) {
        advance?.cancel()
        if (i == tab || i !in qs.indices || !canNavigate) return
        forward = i > tab
        tab = i
        notice = null
        signalActivity()
    }

    fun update(d: Draft, index: Int = tab) {
        val next = drafts.toMutableList().also { it[index] = d }
        save(next)
        notice = null
        signalActivity()
    }

    fun buildResult(): JsonObject {
        val answers = JsonArray(qs.mapIndexed { i, q ->
            val d = drafts[i]
            val labels = q.options.map { it.label }.filter { it in d.selected }
            buildJsonObject {
                put("questionIndex", i)
                if (!tuiV1) put("question", q.question)
                if (q.multiSelect == true) {
                    put("kind", "multi")
                    if (tuiV1) {
                        put("selectedLabels", JsonArray(labels.map(::JsonPrimitive)))
                        if (d.custom.isNotBlank()) put("customText", d.custom)
                    } else {
                        put("answer", JsonNull)
                        put("selected", JsonArray(labels.map(::JsonPrimitive)))
                        if (d.custom.isNotBlank()) put("customText", d.custom)
                    }
                } else if (d.showCustom) {
                    put("kind", "custom")
                    if (tuiV1) put("text", d.custom) else put("answer", d.custom.trim())
                } else {
                    put("kind", "option")
                    val selected = labels.firstOrNull()
                    if (selected != null) put(if (tuiV1) "value" else "answer", selected)
                }
            }
        })
        val notes = linkedMapOf<String, JsonPrimitive>()
        qs.forEachIndexed { i, q -> if (drafts[i].note.isNotBlank()) notes[q.question] = JsonPrimitive(drafts[i].note) }
        return buildJsonObject {
            put("cancelled", false)
            put("answers", answers)
            if (notes.isNotEmpty()) put("notes", JsonObject(notes))
            if (overallNote.isNotBlank()) put("overallNote", overallNote)
        }
    }

    fun submit() {
        if (!canEdit || rateLimitWaiting) return
        advance?.cancel()
        val open = drafts.indices.filter { !drafts[it].answered(qs[it].multiSelect == true) }
        if (open.isNotEmpty()) {
            if (open[0] != tab) goTo(open[0])
            notice = unansweredText.format(open.size)
            return
        }
        val result = buildResult()
        if (tuiV1) {
            val fingerprintInput = JsonObject(result.filterKeys { it != "cancelled" })
            val fingerprint = uiSubmissionFingerprint(fingerprintInput)
            val submissionId = progress?.takeIf { it.phase == UiSubmissionPhase.OPEN && it.fingerprint == fingerprint }?.submissionId
                ?: UUID.randomUUID().toString()
            locallySubmitting = true
            onAnswer(UiResponse(req.id, cancelled = false, result = result, sessionKey = req.sessionKey, submissionId = submissionId))
        } else onAnswer(UiResponse(req.id, result = result))
    }

    fun cancel() {
        if (!canDefer) return
        confirmCancel = false
        if (tuiV1) locallySubmitting = true
        onCancel(if (tuiV1) UUID.randomUUID().toString() else null)
    }

    fun dismissOwnerChanged() {
        if (!ownerChanged) return
        QuestionDrafts.clear(req.id)
        onDismiss()
    }

    fun requestCancel() {
        if (!canDefer) return
        if (drafts.any { it.dirty } || overallNote.isNotBlank()) confirmCancel = true else cancel()
    }

    val progressText = when (progress?.phase) {
        UiSubmissionPhase.SUBMITTING -> stringResource(R.string.question_submitting)
        UiSubmissionPhase.UNKNOWN -> stringResource(R.string.question_unknown)
        UiSubmissionPhase.OPEN -> when (progress.status) {
            "invalid_result" -> stringResource(R.string.question_submit_invalid)
            "rate_limited" -> stringResource(R.string.question_rate_limited)
            else -> null
        }
        UiSubmissionPhase.OWNER_CHANGED -> stringResource(R.string.question_owner_changed)
        null -> null
    }
    progressText?.let { Text(it, style = Pi.t.meta.copy(color = Pi.c.warn), modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp)) }

    if (many) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                qs.forEachIndexed { i, q ->
                    val current = i == tab
                    val answered = drafts[i].answered(q.multiSelect == true)
                    Column(
                        Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(6.dp))
                            .selectable(selected = current, enabled = canNavigate, role = Role.Tab) { goTo(i) }
                            .padding(horizontal = 8.dp, vertical = 6.dp).widthIn(max = 140.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            if (answered) {
                                PiIcon(PiIcons.Check, if (current) Pi.c.fg else Pi.c.fg3, 11.dp)
                                Spacer(Modifier.width(3.dp))
                            }
                            Text(q.header?.takeIf { it.isNotBlank() } ?: "${i + 1}", style = Pi.t.meta.copy(color = if (current) Pi.c.fg else if (answered) Pi.c.fg2 else Pi.c.fg3), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        Box(Modifier.padding(top = 4.dp).fillMaxWidth().height(1.5.dp).background(if (current) Pi.c.fg else Color.Transparent))
                    }
                }
            }
            Text("${tab + 1} / ${qs.size}", style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(start = 6.dp, end = 6.dp))
        }
    }

    AnimatedContent(
        targetState = tab,
        transitionSpec = {
            val dir = if (forward) 1 else -1
            (slideInHorizontally(tween(200)) { it / 6 * dir } + fadeIn(tween(160))) togetherWith fadeOut(tween(100))
        },
        label = "question",
        modifier = Modifier.pointerInput(qs.size) {
            var dx = 0f
            detectHorizontalDragGestures(onDragStart = { dx = 0f }, onDragEnd = {
                if (dx < -60.dp.toPx()) goTo(tab + 1) else if (dx > 60.dp.toPx()) goTo(tab - 1)
            }) { _, delta -> dx += delta }
        },
    ) { i ->
        val q = qs[i]
        val d = drafts[i]
        val multi = q.multiSelect == true
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (!many) q.header?.takeIf { it.isNotBlank() }?.let { Text(it, style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(horizontal = 6.dp)) }
            Prompt(q.question)
            if (multi) Text(stringResource(R.string.question_multi_hint), style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(horizontal = 6.dp))
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                q.options.forEach { option ->
                    OptionRow(option.label, option.description, option.label in d.selected, multi, canEdit) {
                        val selected = if (option.label in d.selected) d.selected - option.label else d.selected + option.label
                        update(if (multi) d.copy(selected = selected) else d.copy(selected = listOf(option.label), showCustom = false))
                        if (!multi && i < qs.lastIndex) {
                            advance?.cancel()
                            advance = scope.launch { delay(AUTO_ADVANCE_MS); goTo(i + 1) }
                        }
                    }
                }
                OptionRow(stringResource(R.string.question_other), stringResource(R.string.question_other_desc), d.showCustom, false, canEdit) {
                    update(d.copy(showCustom = true))
                }
            }
            if (d.showCustom) InputBox(d.custom, { update(d.copy(custom = it)) }, stringResource(R.string.question_input_hint), false, stringResource(R.string.question_other), canEdit)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                QuietButton(stringResource(R.string.question_note), { update(d.copy(showNote = !d.showNote)) }, modifier = Modifier.heightIn(min = 48.dp), color = if (d.note.isNotBlank()) Pi.c.fg2 else Pi.c.fg3, enabled = canEdit)
            }
            if (d.showNote) InputBox(d.note, { update(d.copy(note = it)) }, stringResource(R.string.question_note_hint), true, stringResource(R.string.question_note), canEdit)
            val preview = q.options.firstOrNull { it.label == d.selected.firstOrNull() && !it.preview.isNullOrEmpty() }?.preview
            if (!multi && !d.showCustom && preview != null) {
                Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Pi.c.surface).padding(10.dp)) {
                    Text(stringResource(R.string.question_preview), style = Pi.t.small.copy(color = Pi.c.fg3))
                    Spacer(Modifier.height(4.dp))
                    Text(preview, style = Pi.t.monoSmall.copy(color = Pi.c.fg), modifier = Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()))
                }
            }
        }
    }

    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        QuietButton(stringResource(R.string.question_overall_note), {
            save(nextShowOverallNote = !showOverallNote)
            signalActivity()
        }, modifier = Modifier.heightIn(min = 48.dp), color = if (overallNote.isNotBlank()) Pi.c.fg2 else Pi.c.fg3, enabled = canEdit)
    }
    if (showOverallNote) InputBox(overallNote, { save(nextOverallNote = it); signalActivity() }, stringResource(R.string.question_overall_note_hint), true, stringResource(R.string.question_overall_note), canEdit)
    notice?.let { Text(it, style = Pi.t.meta.copy(color = Pi.c.warn), textAlign = TextAlign.End, modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp)) }

    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        if (canDefer) {
            QuietButton(stringResource(R.string.question_defer), onDefer, modifier = Modifier.heightIn(min = 48.dp))
            if (!ownerChanged) {
                Spacer(Modifier.width(4.dp))
                QuietButton(stringResource(R.string.question_cancel), ::requestCancel, modifier = Modifier.heightIn(min = 48.dp), color = Pi.c.fg2, enabled = enabled)
            }
        }
        Spacer(Modifier.weight(1f))
        if (ownerChanged) {
            if (tab > 0) QuietButton(stringResource(R.string.detail_prev), { goTo(tab - 1) }, modifier = Modifier.heightIn(min = 48.dp), enabled = true)
            Spacer(Modifier.width(4.dp))
            if (tab < qs.lastIndex) QuietButton(stringResource(R.string.detail_next), { goTo(tab + 1) }, modifier = Modifier.heightIn(min = 48.dp), enabled = true)
            Spacer(Modifier.weight(1f))
            QuietButton(stringResource(R.string.close), ::dismissOwnerChanged, modifier = Modifier.heightIn(min = 48.dp))
        } else if (progress?.phase == UiSubmissionPhase.UNKNOWN) {
            PrimaryButton(stringResource(R.string.question_retry), onRetry, modifier = Modifier.heightIn(min = 48.dp), enabled = enabled)
        } else {
            if (tab > 0) QuietButton(stringResource(R.string.detail_prev), { goTo(tab - 1) }, modifier = Modifier.heightIn(min = 48.dp), enabled = canEdit)
            Spacer(Modifier.width(4.dp))
            val last = tab == qs.lastIndex
            val submitLabel = if (progress?.phase == UiSubmissionPhase.SUBMITTING) stringResource(R.string.question_submitting) else if (last) stringResource(R.string.question_submit) else stringResource(R.string.detail_next)
            PrimaryButton(submitLabel, { if (last) submit() else goTo(tab + 1) }, modifier = Modifier.heightIn(min = 48.dp), enabled = canEdit && (!last || !rateLimitWaiting))
        }
    }

    if (confirmCancel) {
        AlertDialog(
            onDismissRequest = { confirmCancel = false },
            title = { Text(stringResource(R.string.question_cancel_confirm_title)) },
            text = { Text(stringResource(R.string.question_cancel_confirm_body)) },
            confirmButton = { PrimaryButton(stringResource(R.string.question_cancel), ::cancel, modifier = Modifier.heightIn(min = 48.dp)) },
            dismissButton = { QuietButton(stringResource(R.string.confirm_no), { confirmCancel = false }, modifier = Modifier.heightIn(min = 48.dp)) },
        )
    }
}

@Composable
private fun ImageReviewBody(req: UiImageReview, enabled: Boolean, onAnswer: (UiResponse) -> Unit) {
    var picked by remember { mutableStateOf<Int?>(null) }
    var feedback by remember { mutableStateOf("") }
    val bitmap = remember(req.image) {
        runCatching {
            val b64 = req.image.substringAfter("base64,", req.image)
            val bytes = Base64.decode(b64, Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }.getOrNull()
    }
    Prompt(req.title)
    bitmap?.let { Image(it, contentDescription = req.title, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxWidth().heightIn(max = 240.dp).clip(RoundedCornerShape(10.dp))) }
    Text(req.question, style = Pi.t.secondary.copy(color = Pi.c.fg2), modifier = Modifier.padding(horizontal = 6.dp))
    req.context?.let { Text(it, style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(horizontal = 6.dp)) }
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) { req.options.forEachIndexed { i, o -> OptionRow(o, null, picked == i, false) { picked = i } } }
    if (req.allowFeedback) InputBox(feedback, { feedback = it }, stringResource(R.string.question_feedback), multiline = false)
    SubmitRow(enabled && picked != null) {
        val i = picked ?: return@SubmitRow
        onAnswer(UiResponse(req.id, result = buildJsonObject {
            put("choice", IMAGE_CHOICES.getOrElse(i) { "approve" })
            put("label", req.options[i])
            if (req.allowFeedback && feedback.isNotBlank()) put("feedback", feedback)
        }))
    }
}
