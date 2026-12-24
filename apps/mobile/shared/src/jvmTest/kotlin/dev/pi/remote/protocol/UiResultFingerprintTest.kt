package dev.pi.remote.protocol

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class UiResultFingerprintTest {
    @Test
    fun matchesTypeScriptGoldenVectors() {
        val input = javaClass.getResourceAsStream("/remote/fingerprint-vectors.json")
            ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
            ?: error("fingerprint-vectors.json missing from jvmTest resources")
        val root = Json.parseToJsonElement(input).jsonObject
        val vectors = root.getValue("vectors").jsonArray
        assertEquals(5, vectors.size)
        for (vector in vectors) {
            val row = vector.jsonObject
            val name = row.getValue("name").jsonPrimitive.content
            val result = row.getValue("result")
            assertEquals(row.getValue("canonical").jsonPrimitive.content, canonicalUiResultJson(result), "$name canonical JSON")
            assertEquals(row.getValue("fingerprint").jsonPrimitive.content, uiSubmissionFingerprint(result), "$name fingerprint")
        }
    }

    @Test
    fun rejectsNullAndFractionalNumbers() {
        assertFailsWith<IllegalStateException> { canonicalUiResultJson(JsonNull) }
        assertFailsWith<IllegalArgumentException> { canonicalUiResultJson(Json.parseToJsonElement("{\"answer\":1.5}")) }
    }
}
