package dev.pi.remote.protocol

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.encodeToString

/**
 * T5 additive wire (spec B2/C): capped clients read `tuiOwned`/`disposition`/
 * `tuiAbortAccepted`, declare `clientCaps`, and poll `session.writerOwners`.
 * Older hosts/bundles omit the fields; every new field is optional so both
 * directions decode. `RemoteJson.ignoreUnknownKeys` carries tolerance for
 * fields newer than this build.
 */
class WriterOwnersTest {
    @Test
    fun sendResultNewFieldsParse() {
        val r = RemoteJson.decodeFromString<SendResult>(
            """{"accepted":true,"tuiOwned":true,"disposition":"steered"}""",
        )
        assertEquals(true, r.accepted)
        assertEquals(true, r.tuiOwned)
        assertEquals("steered", r.disposition)
    }

    @Test
    fun sendResultLegacyShapeParsesWithNulls() {
        val r = RemoteJson.decodeFromString<SendResult>("""{"accepted":true,"duplicate":true}""")
        assertEquals(true, r.duplicate)
        assertNull(r.tuiOwned)
        assertNull(r.disposition)
    }

    @Test
    fun abortResultTuiFieldsParseAndLegacyParses() {
        val capped = RemoteJson.decodeFromString<AbortResult>(
            """{"aborted":false,"restored":[],"tuiAbortAccepted":true,"tuiOwned":true}""",
        )
        assertEquals(true, capped.tuiAbortAccepted)
        assertEquals(true, capped.tuiOwned)
        assertEquals(false, capped.aborted)

        val legacy = RemoteJson.decodeFromString<AbortResult>(
            """{"aborted":true,"restored":["x"],"wasRunning":true,"stopped":true}""",
        )
        assertNull(legacy.tuiAbortAccepted)
        assertNull(legacy.tuiOwned)
        assertEquals(true, legacy.stopped)
    }

    @Test
    fun writerOwnerInfoParses() {
        val info = RemoteJson.decodeFromString<WriterOwnerInfo>(
            """{"kind":"tui","pid":24812,"ownerEpoch":3,"bridgeState":"verified-owner","generation":7,"protocolVersion":2,"epoch":11}""",
        )
        assertEquals("tui", info.kind)
        assertEquals(24812L, info.pid)
        assertEquals(3L, info.ownerEpoch)
        assertEquals("verified-owner", info.bridgeState)
        assertEquals(7L, info.generation)
        assertEquals(11L, info.epoch)

        val none = RemoteJson.decodeFromString<WriterOwnerInfo>(
            """{"kind":"none","bridgeState":"absent","epoch":0}""",
        )
        assertNull(none.pid)
        assertNull(none.ownerEpoch)
    }

    @Test
    fun unknownFutureFieldsAreIgnored() {
        val r = RemoteJson.decodeFromString<SendResult>(
            """{"accepted":true,"tuiOwned":true,"disposition":"scheduled","futureField":{"x":1}}""",
        )
        assertEquals("scheduled", r.disposition)
    }

    @Test
    fun capsOmittedWhenUndeclaredAndPresentWhenDeclared() {
        val legacy = RemoteJson.encodeToString(SendParams.serializer(), SendParams("k", "hi", "prompt", "m_12345678"))
        assertTrue("clientCaps" !in legacy, legacy)
        val capped = RemoteJson.encodeToString(
            AbortParams.serializer(),
            AbortParams("k", listOf("tuiInject")),
        )
        assertTrue(""""clientCaps":["tuiInject"]""" in capped, capped)
    }
}
