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

    /** followUp-queued escalates to the unverified warning after 60s without a new reply. */
    fun shouldWarnFollowUp(
        kind: String,
        sentAt: Long,
        warned: Boolean,
        replyRev: Int,
        replyRevAtSend: Int,
        now: Long,
    ): Boolean = kind == "followUp-queued" && !warned && now - sentAt >= FOLLOWUP_WARN_MS && replyRev == replyRevAtSend

    /** `scheduled` clears once an assistant reply lands in the timeline (spec §D). */
    fun scheduledReplyArrived(kind: String, replyRev: Int, replyRevAtSend: Int): Boolean =
        kind == "scheduled" && replyRev > replyRevAtSend
}

/** Per-disposition notice held by SessionScreen until reply-arrival, warning, or dismiss. */
data class TuiNoticeState(
    val kind: String,
    val text: String,
    val sentAt: Long,
    val replyRevAtSend: Int,
    val warned: Boolean = false,
)

/** Stop result after the bridge lane: `tuiAbortAccepted` is signal-accepted, never "stopped". */
data class AbortOutcome(
    val restored: List<String>,
    val tuiAbortAccepted: Boolean,
    val aborted: Boolean,
)
