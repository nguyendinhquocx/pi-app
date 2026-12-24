package dev.pi.remote.protocol

import java.math.BigInteger
import java.security.MessageDigest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Canonical JSON used by LiX clients to match TUI-owner submission receipts. */
fun canonicalUiResultJson(value: JsonElement): String = when (value) {
    JsonNull -> error("null_or_missing")
    is JsonPrimitive -> canonicalPrimitive(value)
    is JsonArray -> value.joinToString(prefix = "[", postfix = "]", separator = ",") { canonicalUiResultJson(it) }
    is JsonObject -> value.keys.sortedWith(::compareCodePoints).joinToString(prefix = "{", postfix = "}", separator = ",") { key ->
        "${canonicalString(key)}:${canonicalUiResultJson(value.getValue(key))}"
    }
}

/** SHA-256 hex of the canonical validated questionnaire result, matching the TS host. */
fun uiSubmissionFingerprint(value: JsonElement): String = MessageDigest.getInstance("SHA-256")
    .digest(canonicalUiResultJson(value).toByteArray(Charsets.UTF_8))
    .joinToString("") { "%02x".format(it) }

private fun canonicalPrimitive(value: JsonPrimitive): String {
    if (value.isString) return canonicalString(value.content)
    return when (value.content) {
        "true", "false" -> value.content
        else -> {
            val number = value.content
            require(number.matches(Regex("-?(0|[1-9][0-9]*)"))) { "non_integer_number" }
            BigInteger(number).toString()
        }
    }
}

private fun canonicalString(value: String): String = buildString {
    append('"')
    var index = 0
    while (index < value.length) {
        val ch = value[index]
        when {
            ch == '"' -> append("\\\"")
            ch == '\\' -> append("\\\\")
            ch.code <= 0x1f -> append("\\u").append(ch.code.toString(16).padStart(4, '0'))
            ch.isHighSurrogate() -> {
                require(index + 1 < value.length && value[index + 1].isLowSurrogate()) { "invalid_unicode_scalar" }
                append(ch).append(value[index + 1])
                index++
            }
            ch.isLowSurrogate() -> error("invalid_unicode_scalar")
            else -> append(ch)
        }
        index++
    }
    append('"')
}

/** Kotlin String order is UTF-16; the wire contract sorts Unicode code points. */
private fun compareCodePoints(left: String, right: String): Int {
    var li = 0
    var ri = 0
    while (li < left.length && ri < right.length) {
        val lc = left.codePointAt(li)
        val rc = right.codePointAt(ri)
        if (lc != rc) return lc.compareTo(rc)
        li += Character.charCount(lc)
        ri += Character.charCount(rc)
    }
    return (left.length - li).compareTo(right.length - ri)
}

private fun String.codePointAt(index: Int): Int {
    val first = this[index]
    if (first.isHighSurrogate() && index + 1 < length && this[index + 1].isLowSurrogate()) {
        return Character.toCodePoint(first, this[index + 1])
    }
    return first.code
}
