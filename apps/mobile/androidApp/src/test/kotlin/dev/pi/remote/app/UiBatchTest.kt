package dev.pi.remote.app

import dev.pi.remote.app.ui.inbox.normalizeSearchText
import dev.pi.remote.app.ui.inbox.sessionMatchesQuery
import dev.pi.remote.app.ui.session.CURATED_MODEL_IDS
import dev.pi.remote.app.ui.session.effectiveComposerModel
import dev.pi.remote.app.ui.session.effectiveComposerThinking
import dev.pi.remote.app.ui.session.latestTurnMeta
import dev.pi.remote.app.ui.session.modelPickerRows
import dev.pi.remote.app.ui.session.modelRowLabel
import dev.pi.remote.app.ui.session.thinkingLevelsFor
import dev.pi.remote.protocol.ActivityCounts
import dev.pi.remote.protocol.ModelInfo
import dev.pi.remote.protocol.ModelListResult
import dev.pi.remote.protocol.SessionSummary
import dev.pi.remote.protocol.Turn
import dev.pi.remote.protocol.TurnActivity
import dev.pi.remote.protocol.TurnMeta
import dev.pi.remote.protocol.TurnUser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class UiBatchTest {
    private fun summary(title: String, preview: String? = null) =
        SessionSummary(sessionKey = "/s/1", projectId = "/work/p", title = title, status = "idle", updatedAt = 0L, preview = preview)

    private fun turn(id: String, meta: TurnMeta?) = Turn(
        id = id, anchor = id, status = "done", user = TurnUser(""), activity = TurnActivity(ActivityCounts.Empty, 0),
        steps = emptyList(), answer = "", files = emptyList(), meta = meta,
    )

    private fun models(vararg ids: String, current: String? = null) = ModelListResult(
        models = ids.map { ModelInfo(it) }, current = current, availableThinking = emptyList(),
    )

    @Test fun normalizeStripsCaseAndDiacritics() {
        assertEquals("can ban day d", normalizeSearchText("CẦN Bạn ĐẤY đ"))
        assertEquals("hello world", normalizeSearchText("Hello World"))
    }

    @Test fun inboxSearchMatchesTitleAndPreview() {
        assertTrue(sessionMatchesQuery(summary("Cần bạn xử lý"), "can ban"))
        assertTrue(sessionMatchesQuery(summary("x", preview = "Đang chạy lint"), "DANG CHAY"))
        assertTrue(sessionMatchesQuery(summary("abc"), ""))
        assertFalse(sessionMatchesQuery(summary("abc", preview = "def"), "xyz"))
    }

    @Test fun latestTurnMetaScansFieldsIndependently() {
        val m = latestTurnMeta(
            listOf(
                turn("t1", TurnMeta(model = "a/old", thinking = "low")),
                turn("t2", TurnMeta(model = null, thinking = "high")),
            ),
        )
        assertEquals("a/old", m.model)
        assertEquals("high", m.thinking)
        assertEquals(null, latestTurnMeta(emptyList()).model)
        // Blank fields count as missing and fall through to older turns.
        val blank = latestTurnMeta(listOf(turn("t1", TurnMeta("a/old", "low")), turn("t2", TurnMeta(" ", null))))
        assertEquals("a/old", blank.model)
        assertEquals("low", blank.thinking)
    }

    @Test fun modelRowsAreCuratedIntersectionInCuratedOrder() {
        val rows = modelPickerRows(models("deepseek/deepseek-flash", "other/x", "openai-codex/gpt-6.2-sol", "openai-codex/gpt-6-luna"))
        assertEquals(
            listOf("openai-codex/gpt-6-luna", "openai-codex/gpt-6.2-sol", "deepseek/deepseek-flash"),
            rows.map { it.id },
        )
    }

    @Test fun modelRowsFallBackToFullCatalogWhenIntersectionEmpty() {
        val rows = modelPickerRows(models("other/a", "other/b"))
        assertEquals(listOf("other/a", "other/b"), rows.map { it.id })
    }

    @Test fun modelRowsPinCurrentOutsideList() {
        val inCatalog = modelPickerRows(models("openai-codex/gpt-6-luna", "other/z", current = "other/z"))
        assertEquals("other/z", inCatalog.first().id)
        val synthetic = modelPickerRows(models("openai-codex/gpt-6-luna", current = "foo/bar"))
        assertEquals("foo/bar", synthetic.first().id)
        assertEquals("foo", synthetic.first().provider)
        // Current already in the curated rows: no duplicate pin.
        val already = modelPickerRows(models("openai-codex/gpt-6-luna", current = "openai-codex/gpt-6-luna"))
        assertEquals(listOf("openai-codex/gpt-6-luna"), already.map { it.id })
    }

    @Test fun modelRowLabelIsShortPlusProvider() {
        assertEquals("gpt-6-luna [openai-codex]", modelRowLabel(ModelInfo("openai-codex/gpt-6-luna", provider = "openai-codex")))
        assertEquals("glm-5.3-flash [zai]", modelRowLabel(ModelInfo("zai/glm-5.3-flash")))
        assertEquals("plain", modelRowLabel(ModelInfo("plain")))
    }

    @Test fun curatedModelIdsMirrorSharedTsSource() {
        // Parity guard: web/desktop read packages/shared/remote/model-curation.ts; the Kotlin
        // mirror in Sheets.kt must carry the identical ordered list.
        val ts = generateSequence(File(System.getProperty("user.dir") ?: ".").absoluteFile) { it.parentFile }
            .map { it.resolve("packages/shared/remote/model-curation.ts") }
            .firstOrNull { it.isFile }
            ?: error("model-curation.ts not found walking up from ${System.getProperty("user.dir")}")
        val text = ts.readText()
        val start = text.indexOf("CURATED_MODEL_IDS")
        assertTrue("CURATED_MODEL_IDS not found in $ts", start >= 0)
        val end = text.indexOf("] as const", start)
        assertTrue("CURATED_MODEL_IDS terminator not found in $ts", end > start)
        val ids = Regex("""'([^']+)'""").findAll(text.substring(start, end)).map { it.groupValues[1] }.toList()
        assertEquals(CURATED_MODEL_IDS, ids)
    }

    @Test fun composerModelChainPickedBeatsStaleTurnMeta() {
        // Post-handoff P1 regression: after an explicit pick, the composer must keep showing
        // the pick even though the newest completed turn still carries the old model meta
        // and the host selection has not confirmed yet.
        assertEquals(
            "openai-codex/gpt-6.2-sol",
            effectiveComposerModel("openai-codex/gpt-6.2-sol", "openai-codex/gpt-6-luna", null, "openai-codex/gpt-6-luna"),
        )
        // No pick: turn meta wins (history sessions), then host state, then catalog selection.
        assertEquals("a/turn", effectiveComposerModel(null, "a/turn", "a/state", "a/selected"))
        assertEquals("a/state", effectiveComposerModel(null, null, "a/state", "a/selected"))
        assertEquals("a/selected", effectiveComposerModel(null, null, null, "a/selected"))
        assertEquals(null, effectiveComposerModel(null, null, null, null))
    }

    @Test fun composerThinkingChainHostBeforeTurnMeta() {
        // Web parity: thinking prefers host state/selection over the last turn's recorded meta.
        assertEquals("high", effectiveComposerThinking("high", "low", "low", "low"))
        assertEquals("max", effectiveComposerThinking(null, "max", "low", "low"))
        assertEquals("medium", effectiveComposerThinking(null, null, "medium", "low"))
        assertEquals("low", effectiveComposerThinking(null, null, null, "low"))
    }

    @Test fun modelRowsPinOverrideOutsideList() {
        // Effective-current override (picked / turn meta) pins even when host current-in-catalog differs.
        val rows = modelPickerRows(
            models("openai-codex/gpt-6-luna", "openai-codex/gpt-6.2-sol", current = "openai-codex/gpt-6-luna"),
            currentOverride = "other/picked",
        )
        assertEquals("other/picked", rows.first().id)
        assertEquals("other", rows.first().provider)
        // Override inside curated list: no duplicate pin, override is the selected one in the sheet.
        val inside = modelPickerRows(
            models("openai-codex/gpt-6-luna", "openai-codex/gpt-6.2-sol", current = "openai-codex/gpt-6-luna"),
            currentOverride = "openai-codex/gpt-6.2-sol",
        )
        assertEquals(listOf("openai-codex/gpt-6-luna", "openai-codex/gpt-6.2-sol"), inside.map { it.id })
    }

    @Test fun thinkingLevelsFollowModelCatalog() {
        assertEquals(
            listOf("off", "low", "medium", "high", "xhigh", "max"),
            thinkingLevelsFor(listOf("off", "low", "medium", "high", "xhigh", "max")),
        )
        assertEquals(listOf("low", "high"), thinkingLevelsFor(listOf("high", "low")))
        assertEquals(listOf("turbo"), thinkingLevelsFor(listOf("turbo")))
        assertEquals(listOf("off", "low", "turbo"), thinkingLevelsFor(listOf("turbo", "low", "off")))
        assertTrue(thinkingLevelsFor(emptyList()).contains("minimal"))
    }
}
