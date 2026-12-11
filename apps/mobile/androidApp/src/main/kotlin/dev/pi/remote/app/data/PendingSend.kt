package dev.pi.remote.app.data

import dev.pi.remote.sync.SessionTimeline

/** One optimistic prompt bubble, correlated with the stable id used by turn.send retries. */
data class PendingSend(
    val messageId: String,
    val text: String,
    val status: PendingSendStatus,
    /** Turns already visible when this send started; old matching text must not clear this bubble. */
    val baselineAnchors: Set<String>,
    /** Last turn visible when this send started; later-loaded older pages stay before this boundary. */
    val baselineTailAnchor: String?,
    val createdAt: Long,
    /** Original send mode (`prompt`/`steer`/`followUp`); retries must reuse it verbatim (spec §D). */
    val mode: String = "prompt",
)

enum class PendingSendStatus { Sending, Accepted, Unknown }

/** Pure FIFO reconciliation: consume one new matching turn per pending prompt. */
object PendingSendReconciler {
    private val whitespace = Regex("\\s+")

    fun reconcile(pending: List<PendingSend>, timeline: SessionTimeline): List<PendingSend> {
        if (pending.isEmpty()) return emptyList()
        val available = timeline.turns.toMutableList()
        val unmatched = mutableListOf<PendingSend>()
        for (send in pending.sortedBy { it.createdAt }) {
            val wanted = normalize(send.text)
            val tailIndex = send.baselineTailAnchor?.let { anchor ->
                available.indexOfFirst { it.anchor == anchor }
            } ?: -1
            val index = available.indices.firstOrNull { turnIndex ->
                val turn = available[turnIndex]
                turnIndex > tailIndex &&
                    (send.baselineTailAnchor == null || tailIndex >= 0) &&
                    turn.anchor !in send.baselineAnchors &&
                    normalize(turn.user.text) == wanted
            } ?: -1
            if (index >= 0) available.removeAt(index) else unmatched += send
        }
        return unmatched
    }

    private fun normalize(text: String): String = text.trim().replace(whitespace, " ")
}
