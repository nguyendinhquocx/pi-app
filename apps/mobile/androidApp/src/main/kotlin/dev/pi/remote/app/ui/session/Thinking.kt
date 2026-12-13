package dev.pi.remote.app.ui.session

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.pi.remote.R
import dev.pi.remote.app.theme.Pi
import dev.pi.remote.app.theme.PiIcon
import dev.pi.remote.app.theme.PiIcons
import dev.pi.remote.app.ui.PiSheet

/** pi's thinking scale, as on the desktop (`THINKING_LEVELS`). Names stay English. */
val THINKING_LEVELS = listOf("off", "minimal", "low", "medium", "high", "xhigh", "max")

fun thinkingLabel(level: String?): String = when (level) {
    null, "" -> "Off"
    "xhigh" -> "XHigh"
    else -> level.replaceFirstChar { it.uppercase() }
}

@Composable
private fun thinkingDesc(level: String): String = stringResource(
    when (level) {
        "off" -> R.string.think_off
        "minimal" -> R.string.think_minimal
        "low" -> R.string.think_low
        "medium" -> R.string.think_medium
        "high" -> R.string.think_high
        "xhigh" -> R.string.think_xhigh
        else -> R.string.think_max
    },
)

/**
 * Levels the picker lists for a model: known scale levels in scale order plus any unknown
 * host levels in host order; no catalog answer (empty available) keeps the full scale
 * (web picker fallback).
 */
fun thinkingLevelsFor(available: List<String>): List<String> {
    if (available.isEmpty()) return THINKING_LEVELS
    val known = THINKING_LEVELS.filter { it in available }
    val unknown = available.filter { it !in THINKING_LEVELS }
    return known + unknown
}

/** One selectable thinking level: label (bold when current) + description, tap picks directly. */
@Composable
fun ThinkingSheet(current: String?, available: List<String>, canWrite: Boolean, onCommit: (String) -> Unit, onDismiss: () -> Unit) {
    val baseLevels = thinkingLevelsFor(available)
    val selected = current ?: "off"
    // Pin the effective current like the model picker: a level outside the model's available
    // list still renders as the selected row instead of leaving the sheet with no selection.
    val levels = if (selected in baseLevels) baseLevels else listOf(selected) + baseLevels
    PiSheet(onDismiss) {
        Column(Modifier.padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 18.dp).heightIn(max = 560.dp).verticalScroll(rememberScrollState())) {
            Text(stringResource(R.string.thinking), style = Pi.t.meta.copy(color = Pi.c.fg3), modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp))
            for (level in levels) {
                val on = level == selected
                Row(
                    Modifier.fillMaxWidth().background(if (on) Pi.c.surface else Color.Transparent)
                        .clickable(enabled = canWrite, role = Role.RadioButton) { onCommit(level); onDismiss() }
                        .heightIn(min = 46.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(thinkingLabel(level), style = Pi.t.body.copy(color = Pi.c.fg, fontWeight = if (on) FontWeight.Bold else FontWeight.Normal))
                        if (level in THINKING_LEVELS) Text(thinkingDesc(level), style = Pi.t.small.copy(color = Pi.c.fg3))
                    }
                    if (on) PiIcon(PiIcons.Check, Pi.c.fg2, 14.dp)
                }
            }
        }
    }
}
