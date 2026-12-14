package dev.pi.remote.app.ui.session

import dev.pi.remote.app.data.CreateOutcome
import dev.pi.remote.app.data.SendOutcome
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex

enum class DraftPhase { Draft, Creating, Opening, Sending, HandedOff }

data class DraftSessionState(
    val text: String = "",
    val phase: DraftPhase = DraftPhase.Draft,
    /** Set once `session.create` definitively returned a key; every retry reuses it. */
    val createdKey: String? = null,
    /** Create outcome unknown: a session may exist, so this draft blocks another create. */
    val createUnknown: Boolean = false,
    val error: String? = null,
) {
    val inFlight: Boolean get() = phase == DraftPhase.Creating || phase == DraftPhase.Opening || phase == DraftPhase.Sending
}

sealed interface DraftSubmitResult {
    /** A submit is already running (or already handed off): double-tap / Enter spam lands here. */
    data object IgnoredInFlight : DraftSubmitResult
    data object IgnoredEmpty : DraftSubmitResult
    /** Create outcome unknown: submitting again must not create a second session. */
    data object BlockedUnknownCreate : DraftSubmitResult
    /** Session exists and the prompt was accepted (or its outcome is unknown and the
     * repository's pending bubble owns the same-id retry in the session screen). */
    data class HandedOff(val sessionKey: String) : DraftSubmitResult
    /** Draft text is kept; [DraftSessionState.error] carries the message for the banner. */
    data class Failed(val message: String) : DraftSubmitResult
}

/**
 * State machine for the Android draft-session lane (owner UAT: '+' used to create a real
 * session on the host before the user typed anything).
 *
 * Invariants:
 * - Opening/typing never calls the host: [create] runs only inside [submit].
 * - Create runs at most once per definitive success: [DraftSessionState.createdKey] is
 *   retained across send failures, not-ready waits and retries.
 * - A transport-unknown or cancelled create blocks further creates
 *   ([DraftSessionState.createUnknown]) instead of risking a duplicate empty session; the
 *   user leaves and re-enters via '+' to start a genuinely fresh draft.
 * - Concurrent submits are serialized by [submitMutex] (`tryLock`): the second tap is
 *   ignored, never queued into a second create/send.
 * - The draft text is never cleared by a failure path, so it survives in the composer.
 *
 * Lifecycle: the controller is owned by a lifecycle ViewModel scoped to the draft nav
 * entry (see DraftViewModel), so rotation does not cancel an in-flight submit. The
 * create transaction ([DraftSessionState.createdKey]/[DraftSessionState.createUnknown])
 * is reported through [onTransactionState] before the create call (write-ahead barrier)
 * and on every change, so process recreation can restore the no-second-create barrier
 * when Android has saved the handle state.
 * A cancelled create is an unknown outcome, never a definitive failure.
 *
 * Pure orchestration (host calls are injected lambdas) so the lane is unit-testable
 * without Android or a repository.
 */
class DraftSessionController(
    private val projectId: String,
    private val create: suspend (String) -> CreateOutcome,
    private val ensureReady: suspend (String) -> Boolean,
    private val send: suspend (sessionKey: String, text: String, mode: String) -> SendOutcome,
    private val applyModel: suspend (sessionKey: String, modelId: String) -> Result<Unit> = { _, _ -> Result.success(Unit) },
    private val applyThinking: suspend (sessionKey: String, level: String) -> Result<Unit> = { _, _ -> Result.success(Unit) },
    private val notReadyMessage: () -> String,
    private val unknownCreateMessage: () -> String,
    private val modelFailedMessage: () -> String = { "Couldn't apply the model. Your message was not sent." },
    private val thinkingFailedMessage: () -> String = { "Couldn't apply the thinking level. Your message was not sent." },
    initialCreatedKey: String? = null,
    initialCreateUnknown: Boolean = false,
    private val onTransactionState: ((createdKey: String?, createUnknown: Boolean) -> Unit)? = null,
) {
    private val _state = MutableStateFlow(
        DraftSessionState(createdKey = initialCreatedKey, createUnknown = initialCreateUnknown),
    )
    val state: StateFlow<DraftSessionState> = _state

    /** Picker intent chosen in the draft; applied to the new session right before first send. */
    var pickedModel: String? = null
    var pickedThinking: String? = null

    private val submitMutex = Mutex()

    private fun persistTransaction() {
        val s = _state.value
        onTransactionState?.invoke(s.createdKey, s.createUnknown)
    }

    fun onText(value: String) {
        // Editing is locked while a submit is in flight: the send captured its composed
        // snapshot at tap time, so late edits would be silently dropped on handoff.
        if (_state.value.inFlight) return
        _state.update { it.copy(text = value, error = null) }
    }

    /**
     * First-send sequence: create (once) → open/wait-ready → apply picker intent → send.
     * [composedText] is the exact prompt text (typed text plus attachment references),
     * composed by the UI at tap time from its current draft snapshot.
     *
     * Picker intent is not best-effort: if applying the picked model/thinking fails, the
     * prompt is NOT sent (the user asked for that configuration) and the draft stays put
     * with an error banner so an explicit resend can retry the apply.
     */
    suspend fun submit(composedText: String, mode: String = "prompt"): DraftSubmitResult {
        if (composedText.isBlank()) return DraftSubmitResult.IgnoredEmpty
        if (!submitMutex.tryLock()) return DraftSubmitResult.IgnoredInFlight
        try {
            val before = _state.value
            if (before.phase == DraftPhase.HandedOff) return DraftSubmitResult.IgnoredInFlight
            if (before.createdKey == null) {
                if (before.createUnknown) {
                    _state.update { it.copy(error = unknownCreateMessage()) }
                    return DraftSubmitResult.BlockedUnknownCreate
                }
                // Write-ahead barrier: persist "create may land" BEFORE calling create, so
                // rotation/process death mid-create restores as unknown, never re-creates.
                _state.update { it.copy(phase = DraftPhase.Creating, createUnknown = true, error = null) }
                persistTransaction()
                when (val created = create(projectId)) {
                    is CreateOutcome.Created -> {
                        _state.update {
                            it.copy(phase = DraftPhase.Opening, createdKey = created.sessionKey, createUnknown = false)
                        }
                        persistTransaction()
                    }
                    CreateOutcome.Unknown -> {
                        _state.update {
                            it.copy(phase = DraftPhase.Draft, createUnknown = true, error = unknownCreateMessage())
                        }
                        persistTransaction()
                        return DraftSubmitResult.Failed(unknownCreateMessage())
                    }
                    is CreateOutcome.Failed -> {
                        // Definitive "no" (provably before creation): nothing was created,
                        // clear the barrier so an explicit resend may retry the create.
                        _state.update { it.copy(phase = DraftPhase.Draft, createUnknown = false, error = created.message) }
                        persistTransaction()
                        return DraftSubmitResult.Failed(created.message)
                    }
                }
            } else {
                _state.update { it.copy(phase = DraftPhase.Opening, error = null) }
            }
            val key = _state.value.createdKey ?: return DraftSubmitResult.Failed(notReadyMessage())
            if (!ensureReady(key)) {
                _state.update { it.copy(phase = DraftPhase.Draft, error = notReadyMessage()) }
                return DraftSubmitResult.Failed(notReadyMessage())
            }
            pickedModel?.let { id ->
                if (applyModel(key, id).isFailure) {
                    _state.update { it.copy(phase = DraftPhase.Draft, error = modelFailedMessage()) }
                    return DraftSubmitResult.Failed(modelFailedMessage())
                }
            }
            pickedThinking?.let { level ->
                if (applyThinking(key, level).isFailure) {
                    _state.update { it.copy(phase = DraftPhase.Draft, error = thinkingFailedMessage()) }
                    return DraftSubmitResult.Failed(thinkingFailedMessage())
                }
            }
            _state.update { it.copy(phase = DraftPhase.Sending) }
            return when (val outcome = send(key, composedText, mode)) {
                is SendOutcome.Sent -> {
                    _state.update { it.copy(phase = DraftPhase.HandedOff, error = null) }
                    DraftSubmitResult.HandedOff(key)
                }
                SendOutcome.Unknown -> {
                    // The prompt may have arrived. The repository retained the pending
                    // bubble under this session key, so the session screen owns the
                    // same-id retry — handing off keeps exactly one resend channel.
                    _state.update { it.copy(phase = DraftPhase.HandedOff, error = null) }
                    DraftSubmitResult.HandedOff(key)
                }
                SendOutcome.SessionNotReady -> {
                    _state.update { it.copy(phase = DraftPhase.Draft, error = notReadyMessage()) }
                    DraftSubmitResult.Failed(notReadyMessage())
                }
                is SendOutcome.Failed -> {
                    // Definitive rejection: bubble dropped by the repository, text kept here.
                    _state.update { it.copy(phase = DraftPhase.Draft, error = outcome.message) }
                    DraftSubmitResult.Failed(outcome.message)
                }
            }
        } catch (e: CancellationException) {
            // Cancellation mid-create is an unknown outcome (the host may have created the
            // session before the cancel landed), never a definitive failure. Past create,
            // the persisted createdKey already protects the retry.
            val s = _state.value
            if (s.createdKey == null && s.phase == DraftPhase.Creating) {
                _state.update { it.copy(phase = DraftPhase.Draft, createUnknown = true, error = unknownCreateMessage()) }
            } else if (s.inFlight) {
                _state.update { it.copy(phase = DraftPhase.Draft) }
            }
            persistTransaction()
            throw e
        } finally {
            submitMutex.unlock()
        }
    }

    /**
     * Discard the draft silently (back navigation): no host call is made — in particular
     * `session.create` is never invoked for a discarded draft. Refused while a submit is
     * in flight (the in-flight submit owns the state until it settles); callers route
     * intentional leave through here and stay on the draft when it returns false.
     */
    fun discard(): Boolean {
        if (!submitMutex.tryLock()) return false
        try {
            pickedModel = null
            pickedThinking = null
            _state.value = DraftSessionState()
            persistTransaction()
            return true
        } finally {
            submitMutex.unlock()
        }
    }
}
