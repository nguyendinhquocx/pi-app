package dev.pi.remote.app.data

/**
 * Pure TUI-inject decisions for the Android client (SPEC-2026-12-07 §D/T9).
 *
 * The host routes a capped send into the Li TUI and answers with a disposition, or rejects
 * with a code. Draft/notice state in the app is memory-only: process death loses the
 * explanation while the turn may already be running in the TUI — documented §D limitation.
 */
object TuiSend {
    const val FEATURE = "tuiInject"

    /** Wire dispositions a capped client may trust (spec A0/D enum). */
    val DISPOSITIONS = setOf("scheduled", "steered", "followUp-queued", "handled", "aborted_before_start")

    /** `clientCaps` is declared only after the live hello advertised `tuiInject` (spec B2). */
    fun capsFor(features: List<String>?): List<String>? =
        if (features?.contains(FEATURE) == true) listOf(FEATURE) else null

    /** A disposition is trusted only on a bind the host explicitly marked TUI-owned. */
    fun dispositionOf(tuiOwned: Boolean?, disposition: String?): String? =
        if (tuiOwned == true && disposition != null && disposition in DISPOSITIONS) disposition else null

    const val FOLLOWUP_WARN_MS = 60_000L

    /**
     * followUp-queued escalates to the unverified warning after 60s without consumption.
     * Delivery proof is the queued text appearing as a NEW user turn ([consumed]), not
     * merely "some reply happened" — the running turn finishing must not mask a lost followUp.
     */
    fun shouldWarnFollowUp(
        kind: String,
        sentAt: Long,
        warned: Boolean,
        consumed: Boolean,
        now: Long,
    ): Boolean = kind == "followUp-queued" && !warned && !consumed && now - sentAt >= FOLLOWUP_WARN_MS

    /** Exact-text occurrences in a user-text list (trimmed compare, consumption proof). */
    fun countTextOccurrences(texts: List<String>, text: String): Int {
        val wanted = text.trim()
        if (wanted.isEmpty()) return 0
        return texts.count { it.trim() == wanted }
    }

    /** `scheduled` settles when a NEW answered-turn identity appears after send time. */
    fun scheduledSettled(kind: String, lastAnsweredNow: String?, lastAnsweredAtSend: String?): Boolean =
        kind == "scheduled" && lastAnsweredNow != null && lastAnsweredNow != lastAnsweredAtSend

    /** True for a coded `not_supported` rejection (TUI-owned mutation refusal, spec §D). */
    fun isNotSupported(t: Throwable?): Boolean =
        (t as? dev.pi.remote.net.HostConnection.CallException)?.code == "not_supported"
}

/** Per-disposition notice held by SessionScreen until reply-arrival, warning, or dismiss. */
data class TuiNoticeState(
    val kind: String,
    val text: String,
    val sentAt: Long,
    /** Anchor of the newest answered turn at send time; identity (not count) anchors settle. */
    val lastAnsweredAnchorAtSend: String? = null,
    /** Occurrences of [text] as a user turn at send time; growth proves followUp consumption. */
    val userTextCountAtSend: Int = 0,
    val warned: Boolean = false,
)

/** Stop result after the bridge lane: `tuiAbortAccepted` is signal-accepted, never "stopped". */
data class AbortOutcome(
    val restored: List<String>,
    val tuiAbortAccepted: Boolean,
    val aborted: Boolean,
)
