import { describe, expect, it } from 'vitest'
import { createServeRouteRefresher } from '../serve-route-refresher'

/**
 * Probe policy for the Serve route (SPEC-2026-12-01): null → re-probe after the null backoff (the
 * route may have just been enabled), non-null → stable for the TTL, detector errors keep the last
 * known value and re-probe after the null backoff, overlapping callers share one in-flight probe.
 * The clock and detector are injected so every boundary is asserted deterministically.
 */

function makeClock() {
  let t = 0
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms
    },
  }
}

describe('serve route refresher policy', () => {
  it('first call always probes, then null results repeat after the null backoff — not the TTL', async () => {
    const clock = makeClock()
    let calls = 0
    const refresher = createServeRouteRefresher({
      detect: async () => {
        calls += 1
        return null
      },
      now: clock.now,
      nullBackoffMs: 5_000,
      ttlMs: 60_000,
    })
    expect(await refresher.refresh()).toBeNull()
    expect(calls).toBe(1)
    expect(await refresher.refresh()).toBeNull()
    expect(calls).toBe(1) // inside the backoff window → cached
    clock.advance(4_999)
    expect(await refresher.refresh()).toBeNull()
    expect(calls).toBe(1)
    clock.advance(1)
    expect(await refresher.refresh()).toBeNull()
    expect(calls).toBe(2) // exactly past the null backoff → probe again
  })

  it('non-null results are cached for the TTL', async () => {
    const clock = makeClock()
    let calls = 0
    const refresher = createServeRouteRefresher({
      detect: async () => {
        calls += 1
        return `h${calls}.tail1234.ts.net`
      },
      now: clock.now,
      nullBackoffMs: 5_000,
      ttlMs: 60_000,
    })
    expect(await refresher.refresh()).toBe('h1.tail1234.ts.net')
    clock.advance(59_999)
    expect(await refresher.refresh()).toBe('h1.tail1234.ts.net')
    expect(calls).toBe(1)
    clock.advance(1)
    expect(await refresher.refresh()).toBe('h2.tail1234.ts.net')
    expect(calls).toBe(2)
  })

  it('detector errors keep the last known value and re-probe after the null backoff', async () => {
    const clock = makeClock()
    let fail = false
    let calls = 0
    const refresher = createServeRouteRefresher({
      detect: async () => {
        calls += 1
        if (fail) throw new Error('tailscale down')
        return 'h.tail1234.ts.net'
      },
      now: clock.now,
      nullBackoffMs: 5_000,
      ttlMs: 60_000,
    })
    expect(await refresher.refresh()).toBe('h.tail1234.ts.net')
    expect(calls).toBe(1)
    clock.advance(10_000) // inside the TTL → cached without probing
    expect(await refresher.refresh()).toBe('h.tail1234.ts.net')
    expect(calls).toBe(1)
    clock.advance(50_001) // past the TTL → probe fails
    fail = true
    expect(await refresher.refresh()).toBe('h.tail1234.ts.net') // fail-soft: keep the route
    expect(calls).toBe(2)
    clock.advance(4_999)
    expect(await refresher.refresh()).toBe('h.tail1234.ts.net')
    expect(calls).toBe(2) // error backoff is the null backoff, not the TTL
    clock.advance(1)
    expect(await refresher.refresh()).toBe('h.tail1234.ts.net') // detector healed
    expect(calls).toBe(3)
  })

  it('overlapping callers share a single in-flight probe', async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const refresher = createServeRouteRefresher({
      detect: () => {
        calls += 1
        return gate.then(() => 'h.tail1234.ts.net')
      },
      now: () => 0,
      nullBackoffMs: 5_000,
      ttlMs: 60_000,
    })
    const p1 = refresher.refresh()
    const p2 = refresher.refresh()
    const p3 = refresher.refresh()
    expect(calls).toBe(1) // one detector invocation for three concurrent callers
    release()
    expect(await p1).toBe('h.tail1234.ts.net')
    expect(await p2).toBe('h.tail1234.ts.net')
    expect(await p3).toBe('h.tail1234.ts.net')
    expect(await refresher.refresh()).toBe('h.tail1234.ts.net')
    expect(calls).toBe(1) // the settled probe counts as fresh: backoff window starts at settle time
  })

  it('a rejected detector resolves to null instead of throwing', async () => {
    const refresher = createServeRouteRefresher({
      detect: () => Promise.reject(new Error('no tailscale')),
      now: () => 0,
    })
    await expect(refresher.refresh()).resolves.toBeNull()
  })
})
