package dev.pi.remote.app

import dev.pi.remote.app.data.CreateOutcome
import dev.pi.remote.app.data.SendOutcome
import dev.pi.remote.app.data.classifyCreateError
import dev.pi.remote.app.ui.session.DraftPhase
import dev.pi.remote.app.ui.session.DraftSessionController
import dev.pi.remote.app.ui.session.DraftSubmitResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Draft-session lane (owner UAT: '+' must not create a real session before typing):
 * no host create until the first prompt is sent, create exactly once, failures keep
 * the draft text, and an unknown create outcome never spawns a second session.
 */
class DraftSessionTest {

    private class Fake(
        var createResult: CreateOutcome = CreateOutcome.Created("/work/key-1"),
        var ready: Boolean = true,
        var sendResult: SendOutcome = SendOutcome.Sent(text = "hello"),
        restoredKey: String? = null,
        restoredUnknown: Boolean = false,
    ) {
        var createCalls = 0
        var ensureReadyCalls = 0
        var sendCalls = 0
        val sentKeys = mutableListOf<String>()
        val appliedModels = mutableListOf<Pair<String, String>>()
        val appliedThinkings = mutableListOf<Pair<String, String>>()
        val transactions = mutableListOf<Pair<String?, Boolean>>()
        var modelResult: Result<Unit> = Result.success(Unit)
        var thinkingResult: Result<Unit> = Result.success(Unit)
        var createGate: CompletableDeferred<Unit>? = null

        val controller = DraftSessionController(
            projectId = "/work/pi-app",
            create = { createCalls++; createGate?.await(); createResult },
            ensureReady = { ensureReadyCalls++; ready },
            send = { key, _, _ -> sendCalls++; sentKeys += key; sendResult },
            applyModel = { key, id -> appliedModels += key to id; modelResult },
            applyThinking = { key, level -> appliedThinkings += key to level; thinkingResult },
            notReadyMessage = { "syncing" },
            unknownCreateMessage = { "unknown" },
            modelFailedMessage = { "model failed" },
            thinkingFailedMessage = { "thinking failed" },
            initialCreatedKey = restoredKey,
            initialCreateUnknown = restoredUnknown,
            onTransactionState = { key, unknown -> transactions += key to unknown },
        )
    }

    @Test fun typingNeverCreates() {
        val f = Fake()
        f.controller.onText("hello")
        f.controller.onText("hello world")
        assertEquals("opening/typing a draft must not call session.create", 0, f.createCalls)
        assertEquals("hello world", f.controller.state.value.text)
        assertNull(f.controller.state.value.createdKey)
    }

    @Test fun blankSubmitCreatesNothing() = runBlocking {
        val f = Fake()
        assertEquals(DraftSubmitResult.IgnoredEmpty, f.controller.submit("  "))
        assertEquals(0, f.createCalls)
        assertEquals(0, f.sendCalls)
    }

    @Test fun firstSendCreatesExactlyOnceThenSends() = runBlocking {
        val f = Fake()
        f.controller.onText("hello")
        val r = f.controller.submit("hello")
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), r)
        assertEquals(1, f.createCalls)
        assertEquals(listOf("/work/key-1"), f.sentKeys)
        assertEquals(DraftPhase.HandedOff, f.controller.state.value.phase)
    }

    @Test fun doubleSubmitWhileCreateInFlightIsIgnored() = runBlocking {
        val f = Fake()
        val gate = CompletableDeferred<Unit>()
        f.createGate = gate
        val first = async { f.controller.submit("hello") }
        // Let the first submit reach the gated create.
        while (f.createCalls == 0) kotlinx.coroutines.delay(10)
        val second = f.controller.submit("hello again")
        assertEquals(DraftSubmitResult.IgnoredInFlight, second)
        gate.complete(Unit)
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), first.await())
        assertEquals("in-flight resend must not create a second session", 1, f.createCalls)
        assertEquals("in-flight resend must not send twice", 1, f.sendCalls)
    }

    @Test fun submitAfterHandoffNeverCreatesAgain() = runBlocking {
        val f = Fake()
        f.controller.submit("hello")
        val r = f.controller.submit("hello again")
        assertEquals(DraftSubmitResult.IgnoredInFlight, r)
        assertEquals(1, f.createCalls)
        assertEquals(1, f.sendCalls)
    }

    @Test fun definitiveCreateFailureKeepsTextAndAllowsExplicitRetry() = runBlocking {
        val f = Fake(createResult = CreateOutcome.Failed("no such project", code = "bad_project"))
        f.controller.onText("hello")
        val r1 = f.controller.submit("hello")
        assertEquals(DraftSubmitResult.Failed("no such project"), r1)
        assertEquals("hello", f.controller.state.value.text)
        assertNull(f.controller.state.value.createdKey)
        assertEquals("no such project", f.controller.state.value.error)
        assertEquals(0, f.sendCalls)

        // Definitive answer: the host said no, so an explicit resend may create again.
        f.createResult = CreateOutcome.Created("/work/key-2")
        val r2 = f.controller.submit("hello")
        assertEquals(DraftSubmitResult.HandedOff("/work/key-2"), r2)
        assertEquals(2, f.createCalls)
    }

    @Test fun unknownCreateOutcomeBlocksSecondCreateOnRetry() = runBlocking {
        val f = Fake(createResult = CreateOutcome.Unknown)
        f.controller.onText("hello")
        val r1 = f.controller.submit("hello")
        assertEquals(DraftSubmitResult.Failed("unknown"), r1)
        assertEquals("hello", f.controller.state.value.text)
        assertTrue(f.controller.state.value.createUnknown)
        assertEquals("unknown", f.controller.state.value.error)

        val r2 = f.controller.submit("hello")
        assertEquals(DraftSubmitResult.BlockedUnknownCreate, r2)
        assertEquals("unknown outcome must never auto-create a second session", 1, f.createCalls)
        assertEquals(0, f.sendCalls)
        assertEquals("hello", f.controller.state.value.text)
    }

    @Test fun notReadyAfterCreateKeepsKeyAndRetryDoesNotRecreate() = runBlocking {
        val f = Fake(ready = false)
        f.controller.onText("hello")
        val r1 = f.controller.submit("hello")
        assertEquals(DraftSubmitResult.Failed("syncing"), r1)
        assertEquals("/work/key-1", f.controller.state.value.createdKey)
        assertEquals("hello", f.controller.state.value.text)
        assertEquals(0, f.sendCalls)

        f.ready = true
        val r2 = f.controller.submit("hello")
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), r2)
        assertEquals("retry after create must reuse the session, not create another", 1, f.createCalls)
        assertEquals(listOf("/work/key-1"), f.sentKeys)
    }

    @Test fun sendFailureKeepsTextAndKeyAndRetryReusesSession() = runBlocking {
        val f = Fake(sendResult = SendOutcome.Failed("host did not accept the message", text = "hello"))
        f.controller.onText("hello")
        assertEquals(DraftSubmitResult.Failed("host did not accept the message"), f.controller.submit("hello"))
        assertEquals("hello", f.controller.state.value.text)
        assertEquals("/work/key-1", f.controller.state.value.createdKey)

        f.sendResult = SendOutcome.Sent(text = "hello")
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), f.controller.submit("hello"))
        assertEquals(1, f.createCalls)
        assertEquals(2, f.sendCalls)
    }

    @Test fun sendSessionNotReadyKeepsTextAndKey() = runBlocking {
        val f = Fake(sendResult = SendOutcome.SessionNotReady)
        f.controller.onText("hello")
        assertEquals(DraftSubmitResult.Failed("syncing"), f.controller.submit("hello"))
        assertEquals("hello", f.controller.state.value.text)
        assertEquals("/work/key-1", f.controller.state.value.createdKey)
        assertEquals(1, f.createCalls)
    }

    @Test fun sendUnknownHandsOffToCreatedSessionWithoutRecreating() = runBlocking {
        val f = Fake(sendResult = SendOutcome.Unknown)
        f.controller.onText("hello")
        // The session exists and the repository retained the pending bubble for
        // same-id retry in the session screen: hand off, never re-create/re-send here.
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), f.controller.submit("hello"))
        assertEquals(1, f.createCalls)
        assertEquals(1, f.sendCalls)
        assertEquals(DraftSubmitResult.IgnoredInFlight, f.controller.submit("hello"))
        assertEquals(1, f.createCalls)
        assertEquals(1, f.sendCalls)
    }

    @Test fun pickedModelAndThinkingApplyAfterCreateBeforeSend() = runBlocking {
        val f = Fake()
        f.controller.pickedModel = "openai/gpt-x"
        f.controller.pickedThinking = "high"
        f.controller.onText("hello")
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), f.controller.submit("hello"))
        assertEquals(listOf("/work/key-1" to "openai/gpt-x"), f.appliedModels)
        assertEquals(listOf("/work/key-1" to "high"), f.appliedThinkings)
    }

    @Test fun cancelledCreateIsUnknownOutcomeAndBlocksRecreate() = runBlocking {
        val f = Fake()
        val gate = CompletableDeferred<Unit>()
        f.createGate = gate
        f.controller.onText("hello")
        val job = async { f.controller.submit("hello") }
        while (f.createCalls == 0) kotlinx.coroutines.delay(10)
        job.cancel()
        var cancelled = false
        try {
            job.await()
        } catch (e: kotlinx.coroutines.CancellationException) {
            cancelled = true
        }
        assertTrue("cancellation must propagate, not become a definitive failure", cancelled)
        assertTrue(f.controller.state.value.createUnknown)
        assertEquals("unknown", f.controller.state.value.error)
        assertEquals(DraftPhase.Draft, f.controller.state.value.phase)
        assertEquals(null to true, f.transactions.last())
        // The barrier survives the cancellation: resubmitting must not create again.
        assertEquals(DraftSubmitResult.BlockedUnknownCreate, f.controller.submit("hello"))
        assertEquals(1, f.createCalls)
        assertEquals(0, f.sendCalls)
    }

    @Test fun writeAheadBarrierIsPersistedBeforeCreateReturns() = runBlocking {
        val f = Fake()
        val gate = CompletableDeferred<Unit>()
        f.createGate = gate
        f.controller.onText("hello")
        val job = async { f.controller.submit("hello") }
        while (f.createCalls == 0) kotlinx.coroutines.delay(10)
        // Process death right here must restore as unknown, never as "no attempt yet".
        assertEquals("write-ahead barrier persisted before create completes", null to true, f.transactions.last())
        gate.complete(Unit)
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), job.await())
        assertEquals("/work/key-1" to false, f.transactions.last())
    }

    @Test fun restoredCreatedKeySkipsCreateEntirely() = runBlocking {
        val f = Fake(restoredKey = "/work/restored")
        f.controller.onText("hello")
        assertEquals(DraftSubmitResult.HandedOff("/work/restored"), f.controller.submit("hello"))
        assertEquals("restored key must be reused, not re-created", 0, f.createCalls)
        assertEquals(listOf("/work/restored"), f.sentKeys)
    }

    @Test fun restoredCreateUnknownBlocksSubmitWithoutCreating() = runBlocking {
        val f = Fake(restoredUnknown = true)
        f.controller.onText("hello")
        assertEquals(DraftSubmitResult.BlockedUnknownCreate, f.controller.submit("hello"))
        assertEquals(0, f.createCalls)
        assertEquals(0, f.sendCalls)
        assertEquals("hello", f.controller.state.value.text)
    }

    @Test fun thinkingFailureKeepsDraftUnsentAndRetryable() = runBlocking {
        val f = Fake()
        f.thinkingResult = Result.failure(IllegalStateException("host refused"))
        f.controller.pickedThinking = "high"
        f.controller.onText("hello")
        assertEquals(DraftSubmitResult.Failed("thinking failed"), f.controller.submit("hello"))
        assertEquals("prompt must not be sent with a different thinking level", 0, f.sendCalls)
        assertEquals("/work/key-1", f.controller.state.value.createdKey)
        assertEquals("hello", f.controller.state.value.text)
        assertEquals("thinking failed", f.controller.state.value.error)

        f.thinkingResult = Result.success(Unit)
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), f.controller.submit("hello"))
        assertEquals(1, f.createCalls)
        assertEquals(1, f.sendCalls)
    }

    @Test fun modelFailureKeepsDraftUnsentAndRetryable() = runBlocking {
        val f = Fake()
        f.modelResult = Result.failure(IllegalStateException("host refused"))
        f.controller.pickedModel = "openai/gpt-x"
        f.controller.onText("hello")
        assertEquals(DraftSubmitResult.Failed("model failed"), f.controller.submit("hello"))
        assertEquals(0, f.sendCalls)
        assertEquals("/work/key-1", f.controller.state.value.createdKey)
        assertEquals("hello", f.controller.state.value.text)

        f.modelResult = Result.success(Unit)
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), f.controller.submit("hello"))
        assertEquals(1, f.createCalls)
        assertEquals(1, f.sendCalls)
    }

    @Test fun textEditDuringInFlightSubmitIsIgnored() = runBlocking {
        val f = Fake()
        val gate = CompletableDeferred<Unit>()
        f.createGate = gate
        f.controller.onText("hello")
        val job = async { f.controller.submit("hello") }
        while (f.createCalls == 0) kotlinx.coroutines.delay(10)
        f.controller.onText("sneaky late edit")
        assertEquals("edits during flight must not diverge from the sent snapshot", "hello", f.controller.state.value.text)
        gate.complete(Unit)
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), job.await())
        assertEquals("hello", f.controller.state.value.text)
    }

    @Test fun discardDuringInFlightSubmitIsRefused() = runBlocking {
        val f = Fake()
        val gate = CompletableDeferred<Unit>()
        f.createGate = gate
        f.controller.onText("hello")
        val job = async { f.controller.submit("hello") }
        while (f.createCalls == 0) kotlinx.coroutines.delay(10)
        assertEquals(false, f.controller.discard())
        gate.complete(Unit)
        assertEquals(DraftSubmitResult.HandedOff("/work/key-1"), job.await())
        assertEquals(1, f.createCalls)
    }

    @Test fun discardResetsDraftWithoutHostCall() = runBlocking {
        val f = Fake(createResult = CreateOutcome.Unknown)
        f.controller.onText("hello")
        f.controller.submit("hello")
        assertTrue(f.controller.state.value.createUnknown)
        assertTrue(f.controller.discard())
        assertEquals("", f.controller.state.value.text)
        assertNull(f.controller.state.value.createdKey)
        assertEquals(false, f.controller.state.value.createUnknown)
        // A fresh draft lifecycle may create again (user re-entered via '+').
        f.createResult = CreateOutcome.Created("/work/key-3")
        f.controller.onText("hi")
        assertEquals(DraftSubmitResult.HandedOff("/work/key-3"), f.controller.submit("hi"))
        assertEquals(2, f.createCalls)
    }
}

/**
 * `session.create` error classification (host `src/main/remote/rpc.ts`): only codes thrown
 * before `port.createSession` are definitive. Post-creation failures — `internal` from
 * `announceSession`/`setSessionCapabilities` via the dispatch `toRpcFail` wrapper included —
 * must stay Unknown so the draft never creates a second session.
 */
class CreateErrorClassificationTest {

    @Test fun postCreationCodesAreUnknown() {
        for (code in listOf("internal", "busy", "conflict", "writer_conflict", "owner_unavailable", "timeout", "unknown_state", "not_found", "rate_limited")) {
            assertEquals("code $code may already have created a session", CreateOutcome.Unknown, classifyCreateError(code, "boom"))
        }
    }

    @Test fun internalAnnounceStyleFailureIsUnknownNotFailed() {
        // The host creates the session file first, then announces it; an announce failure
        // arrives as a generic `internal` CallException AFTER the side effect landed.
        assertEquals(CreateOutcome.Unknown, classifyCreateError("internal", "announce failed"))
    }

    @Test fun preCreationCodesAreDefinitiveFailures() {
        for (code in listOf("forbidden", "bad_request", "unauthorized", "not_supported")) {
            assertEquals(CreateOutcome.Failed("boom", code), classifyCreateError(code, "boom"))
        }
    }

    @Test fun unknownFutureCodeDefaultsToUnknown() {
        assertEquals(CreateOutcome.Unknown, classifyCreateError("some_future_code", "boom"))
    }
}
