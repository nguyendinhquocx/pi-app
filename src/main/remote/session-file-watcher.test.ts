import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'

// Controllable readdir hang for the discovery-timeout regression test (all other
// fs/promises functions stay real via importOriginal spread).
const readdirCtl = vi.hoisted(() => ({ hang: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: (...args: Parameters<typeof actual.readdir>) =>
      readdirCtl.hang ? new Promise<never>(() => {}) : actual.readdir(...args),
  }
})
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAST_POLL_MS, FAST_REREAD_GATE_MS, FAST_TICK_BUDGET_MS, MAX_FAST_PER_TICK, SessionFileWatcher, registerExternalChangeTarget, registeredExternalChangeTargetCount, type ExternalChangeTarget, type SessionFileChangeSignal } from './session-file-watcher'

/**
 * Poll-only path over REAL temp files: the gate math is driven by an injectable clock while
 * stamps come from the real filesystem (stat), exactly like production.
 */

let dir: string
let file: string
let clock = 0
const emitted: SessionFileChangeSignal[] = []
let reads = 0
const cleanups: Array<() => void> = []

function target(overrides: Partial<ExternalChangeTarget> = {}): ExternalChangeTarget & { signals: SessionFileChangeSignal[] } {
  const self: ExternalChangeTarget & { signals: SessionFileChangeSignal[] } = {
    signals: [],
    observedSessionFiles: () => [file],
    onExternalChange: async (f) => {
      reads++
      return { status: 'processed', signal: { sessionFile: f, running: false } }
    },
    onWatchTick: async () => [],
    ...overrides,
  }
  return self
}

function watcher(t: ExternalChangeTarget): SessionFileWatcher {
  cleanups.push(registerExternalChangeTarget(t))
  return new SessionFileWatcher(
    (signal) => {
      emitted.push(signal)
      ;(t as ExternalChangeTarget & { signals: SessionFileChangeSignal[] }).signals.push(signal)
    },
    () => clock,
  )
}

/** Distinct file content + explicit mtime so the stamp surely changes. */
async function touch(content: string, mtimeMs: number): Promise<void> {
  await writeFile(file, content, 'utf8')
  await utimes(file, new Date(mtimeMs), new Date(mtimeMs))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lix-watcher-'))
  file = join(dir, 'session.jsonl')
  await touch('a', 0)
  clock = 0
  reads = 0
  emitted.length = 0
})

afterEach(async () => {
  for (const un of cleanups.splice(0)) un()
  await rm(dir, { recursive: true, force: true })
})

describe('SessionFileWatcher', () => {
  it('poll detects a stamp change and emits the reconcile signal', async () => {
    const t = target()
    const w = watcher(t)
    await w.tick()
    expect(reads).toBe(1) // first sighting reads once
    await w.tick()
    expect(reads).toBe(1) // stamp unchanged: nothing new
    expect(emitted).toHaveLength(1)

    await touch('b', 3000)
    clock = 3000
    await w.tick() // stamp changed but the 5s gate from t=0 is still closed
    expect(reads).toBe(1)

    clock = 6000
    await w.tick()
    expect(reads).toBe(2)
    expect(emitted).toHaveLength(2)
    expect(emitted[1]).toEqual({ sessionFile: file, running: false })
  })

  it('discovers a .jsonl created after host start in a watched slug dir and reconciles it (batch 4A)', async () => {
    const seen: string[] = []
    const t = target({
      onExternalChange: async (f) => {
        seen.push(f)
        return { status: 'processed', signal: { sessionFile: f, running: true } }
      },
    })
    const w = watcher(t)
    await w.tick() // baseline: only the observed file exists
    expect(seen).toEqual([file])

    // A new EP/sub session file appears in the same slug dir, plus a non-session sibling.
    const fresh = join(dir, '2026-12-13T15-00-00-000Z_new-ep.jsonl')
    await writeFile(fresh, 'ep-bytes', 'utf8')
    await utimes(fresh, new Date(7000), new Date(7000))
    await writeFile(join(dir, 'notes.txt'), 'not a session', 'utf8')
    clock = 7000
    await w.tick()
    expect(seen).toEqual([file, fresh]) // adopted + reconciled in the discovery tick itself
    expect(emitted.at(-1)).toEqual({ sessionFile: fresh, running: true })

    await w.tick() // unchanged stamp: discovery must not re-read it
    expect(seen).toEqual([file, fresh])

    // The adopted file keeps being watched while it stays unobserved by the target:
    // a later append reconciles again (through discovery, still the same tick path).
    await writeFile(fresh, 'ep-bytes-more', 'utf8')
    await utimes(fresh, new Date(14000), new Date(14000))
    clock = 14000
    await w.tick()
    expect(seen).toEqual([file, fresh, fresh])
  })

  it('fans reconcile out to every target observing the same file (batch 4A review)', async () => {
    const seen1: string[] = []
    const seen2: string[] = []
    cleanups.push(registerExternalChangeTarget(target({
      onExternalChange: async (f) => { seen1.push(f); return { status: 'processed' } },
    })))
    cleanups.push(registerExternalChangeTarget(target({
      onExternalChange: async (f) => { seen2.push(f); return { status: 'processed' } },
    })))
    const w = new SessionFileWatcher(() => {}, () => clock)
    await w.tick()
    expect(seen1).toEqual([file])
    expect(seen2).toEqual([file])
  })

  it('discovery rotates past MAX_DISCOVERY_DIRS_PER_TICK dirs instead of starving the tail (batch 4A review)', async () => {
    const root = join(dir, 'many-slugs')
    const observed: string[] = []
    for (let i = 0; i < 130; i++) {
      const d = join(root, `slug${i}`)
      await mkdir(d, { recursive: true })
      const f = join(d, 'obs.jsonl')
      await writeFile(f, 'x', 'utf8')
      await utimes(f, new Date(0), new Date(0))
      observed.push(f)
    }
    const seen: string[] = []
    const t = target({
      observedSessionFiles: () => observed,
      onExternalChange: async (f) => { seen.push(f); return { status: 'processed', signal: { sessionFile: f, running: true } } },
    })
    const w = watcher(t)
    await w.tick() // scans dirs 0..127 (cap), cursor advances past them
    const fresh = join(root, 'slug129', '2026-12-13T15-00-00-000Z_fresh.jsonl')
    await writeFile(fresh, 'ep', 'utf8')
    await utimes(fresh, new Date(99999), new Date(99999))
    clock = 100_000
    await w.tick() // rotation starts at dir 128 -> slug129 scanned this tick
    expect(seen).toContain(fresh)
  })

  it('re-reads at most once per 5s per file, and unchanged stamps never reset the gate', async () => {
    const t = target()
    const w = watcher(t)
    await w.tick() // t=0: read #1 (stamp A)
    expect(reads).toBe(1)

    await touch('b', 1000)
    clock = 1000
    await w.tick() // gate closed (1s < 5s): pending, no read
    expect(reads).toBe(1)

    // Ticks with an unchanged stamp must NOT reset the gate: the read goes through at t=5000
    // (5s since t=0). A gate reset on every tick would postpone it to t≈9000.
    clock = 2000
    await w.tick()
    clock = 3000
    await w.tick()
    clock = 4000
    await w.tick()
    clock = 5000
    await w.tick()
    expect(reads).toBe(2)

    clock = 6000
    await w.tick()
    expect(reads).toBe(2)
  })

  it('drops the signal when the file moved during the read (stat before/after), then re-reads', async () => {
    const t = target({
      onExternalChange: async (f) => {
        reads++
        // A concurrent writer appends only under the FIRST read; later reads see a stable file.
        if (reads === 1) await touch('1', 1001)
        return { status: 'processed', signal: { sessionFile: f, running: false } }
      },
    })
    const w = watcher(t)
    await w.tick() // t=0: read #1 (stamp A, writer moved it to stamp B → dropped)
    expect(reads).toBe(1)
    expect(emitted).toHaveLength(0)

    clock = 1000
    await w.tick() // gate closed again
    expect(reads).toBe(1)

    clock = 5000
    await w.tick() // read the newer stamp; file stable now → signal goes through
    expect(reads).toBe(2)
    expect(emitted).toHaveLength(1)
  })

  it('poll-only path: a change reaches clients within the SLO budget measured from the stat sighting', async () => {
    const t = target()
    const w = watcher(t)
    await w.tick() // baseline read at t=0
    expect(t.signals).toHaveLength(1)

    await touch('b', 3000)
    clock = 3000 // poll sees the new stamp here (stat observation moment)
    await w.tick() // gate from t=0 still closed
    expect(t.signals).toHaveLength(1)

    clock = 6000 // next poll: gate open → reconcile + emit
    await w.tick()
    expect(t.signals).toHaveLength(2)
    // SLO (measured from the stat sighting at t=3000): 3000ms to the patch signal (≤5s phone),
    // +1.5s renderer debounce = 4500ms (≤7s desktop).
    expect(clock - 3000).toBeLessThanOrEqual(5000)
  })

  it('a torn/failed read consumes the 5s gate but does not commit its stamp; it retries later', async () => {
    const t = target({
      onExternalChange: async () => {
        reads++
        return reads === 1 ? { status: 'retry' } : { status: 'processed' }
      },
    })
    const w = watcher(t)
    await w.tick() // first attempt fails
    expect(reads).toBe(1)
    await w.tick() // same stamp, retry gate closed
    expect(reads).toBe(1)
    clock = 5000
    await w.tick() // retry after the backoff; stamp is still uncommitted
    expect(reads).toBe(2)
  })

  it('a deferred slot arbitration does not consume the read gate and retries every poll', async () => {
    const t = target({
      onExternalChange: async (f) => {
        reads++
        return reads === 1 ? { status: 'processed' } : reads === 2 ? { status: 'deferred' } : { status: 'processed', signal: { sessionFile: f, running: false } }
      },
    })
    const w = watcher(t)
    await w.tick() // seed stamp
    await touch('b', 6000)
    clock = 6000
    await w.tick() // deferred: no gate consumed
    expect(reads).toBe(2)
    clock = 6001
    await w.tick() // no 5s wait after defer; next poll immediately rechecks
    expect(reads).toBe(3)
  })

  it('start/stop does not leak either interval (full or fast)', async () => {
    vi.useFakeTimers()
    try {
      const t = target()
      const w = watcher(t)
      const spy = vi.spyOn(w, 'tick')
      const fastSpy = vi.spyOn(w, 'tickFastPath')
      w.start()
      await vi.advanceTimersByTimeAsync(3000)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(fastSpy.mock.calls.length).toBeGreaterThanOrEqual(3) // 1s cadence while started
      const ticksAtStop = spy.mock.calls.length
      const fastAtStop = fastSpy.mock.calls.length
      w.stop()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(spy).toHaveBeenCalledTimes(ticksAtStop) // no ticks after stop
      expect(fastSpy.mock.calls.length).toBe(fastAtStop) // fast interval cleared too
    } finally {
      vi.useRealTimers()
    }
  })

  it('target registration is ref-counted by the module registry', () => {
    expect(registeredExternalChangeTargetCount()).toBe(0)
    const un = registerExternalChangeTarget(target())
    expect(registeredExternalChangeTargetCount()).toBe(1)
    un()
    expect(registeredExternalChangeTargetCount()).toBe(0)
  })
})

/**
 * Fast-path (spec C/T6): eligible sessions re-read at the 1s gate/cadence instead of 5s,
 * eligibility is re-decided every tick (flip away => baseline gate), and fast work is
 * bounded per tick so it cannot starve normal sessions. Fake clock + real temp files,
 * same pattern as the baseline suite above.
 */
describe('SessionFileWatcher fast-path (T6)', () => {
  type World = {
    watcher: SessionFileWatcher
    files: string[]
    readsOf: (i: number) => number
    setNow: (ms: number) => void
    setFast: (files: string[]) => void
    /** Simulate slow reconciles: each read (after the seed) advances the fake clock by ms. */
    setReadAdvance: (ms: number) => void
    touchAt: (i: number, content: string, mtimeMs: number) => Promise<void>
    cleanup: () => void
  }

  async function makeWorld(nFiles: number, fastIdx: number[], opts: { fastEnabled?: () => boolean } = {}): Promise<World> {
    const d = await mkdtemp(join(tmpdir(), 'lix-watcher-fast-'))
    const files: string[] = []
    for (let i = 0; i < nFiles; i++) {
      const f = join(d, `s${i}.jsonl`)
      await writeFile(f, 'a', 'utf8')
      await utimes(f, new Date(0), new Date(0))
      files.push(f)
    }
    let nowMs = 0
    let readAdvanceMs = 0
    const readCounts = new Array<number>(nFiles).fill(0)
    let fast: string[] | null = fastIdx.map((i) => files[i] as string)
    const t: ExternalChangeTarget = {
      observedSessionFiles: () => files,
      onExternalChange: async (f) => {
        readCounts[files.indexOf(f)] = (readCounts[files.indexOf(f)] ?? 0) + 1
        nowMs += readAdvanceMs
        return { status: 'processed', signal: { sessionFile: f, running: false } }
      },
      onWatchTick: async () => [],
      ...(fastIdx.length >= 0 ? { fastPathSessionFiles: () => fast ?? [] } : {}),
    }
    if (fastIdx.length === 0) {
      // No fast-path support on the target at all (flag-off analogue at watcher level).
      delete (t as Partial<ExternalChangeTarget>).fastPathSessionFiles
    }
    const un = registerExternalChangeTarget(t)
    const watcher = new SessionFileWatcher(() => {}, () => nowMs, null, opts.fastEnabled ?? null)
    return {
      watcher,
      files,
      readsOf: (i) => readCounts[i] ?? 0,
      setNow: (ms) => {
        nowMs = ms
      },
      setFast: (next) => {
        fast = next
      },
      setReadAdvance: (ms) => {
        readAdvanceMs = ms
      },
      touchAt: async (i, content, mtimeMs) => {
        await writeFile(files[i] as string, content, 'utf8')
        await utimes(files[i] as string, new Date(mtimeMs), new Date(mtimeMs))
      },
      cleanup: () => {
        watcher.stop()
        un()
      },
    }
  }

  function percentileNearestRank(xs: number[], q: number): number {
    const s = [...xs].sort((a, b) => a - b)
    return s[Math.max(0, Math.ceil(q * s.length) - 1)] as number
  }

  it('fast gate is 1s: an eligible session re-reads 1s after the last read, not 5s', async () => {
    const w = await makeWorld(1, [0])
    try {
      expect(FAST_POLL_MS).toBe(1000)
      expect(FAST_REREAD_GATE_MS).toBe(1000)
      await w.watcher.tick() // seed read at t=0 (gate consumed)
      expect(w.readsOf(0)).toBe(1)
      await w.touchAt(0, 'b', 500)
      w.setNow(1000)
      await w.watcher.tickFastPath() // 1s gate open (baseline 5s gate would still be closed)
      expect(w.readsOf(0)).toBe(2)
      await w.touchAt(0, 'c', 1500)
      w.setNow(1900)
      await w.watcher.tickFastPath() // 900ms < 1s gate: no re-read, stamp stays pending
      expect(w.readsOf(0)).toBe(2)
      w.setNow(2000)
      await w.watcher.tickFastPath()
      expect(w.readsOf(0)).toBe(3)
    } finally {
      w.cleanup()
    }
  })

  it('losing eligibility reverts to the 5s baseline gate (fast tick becomes a no-op for it)', async () => {
    const w = await makeWorld(1, [0])
    try {
      await w.watcher.tick()
      expect(w.readsOf(0)).toBe(1)
      w.setFast([]) // ownership flipped away / no longer visible
      await w.touchAt(0, 'b', 500)
      w.setNow(1000)
      await w.watcher.tickFastPath()
      expect(w.readsOf(0)).toBe(1)
      w.setNow(3000)
      await w.watcher.tick() // full tick: no longer fast => 5s gate still closed at 3s
      expect(w.readsOf(0)).toBe(1)
      w.setNow(5000)
      await w.watcher.tick() // baseline gate opens
      expect(w.readsOf(0)).toBe(2)
    } finally {
      w.cleanup()
    }
  })

  it('a target without fastPathSessionFiles keeps the exact 5s baseline (fast tick never reads)', async () => {
    const w = await makeWorld(1, [])
    try {
      await w.watcher.tick()
      expect(w.readsOf(0)).toBe(1)
      await w.touchAt(0, 'b', 500)
      w.setNow(1000)
      await w.watcher.tickFastPath()
      w.setNow(4999)
      await w.watcher.tickFastPath()
      expect(w.readsOf(0)).toBe(1)
      w.setNow(5000)
      await w.watcher.tick()
      expect(w.readsOf(0)).toBe(2)
    } finally {
      w.cleanup()
    }
  })

  it('starvation guard: fast tick reconciles at most MAX_FAST_PER_TICK (round-robin) and never touches slow sessions', async () => {
    const w = await makeWorld(7, [0, 1, 2, 3, 4, 5]) // 6 fast + file 6 slow
    try {
      await w.watcher.tick() // seed: reads all 7 once
      for (let i = 0; i < 7; i++) expect(w.readsOf(i)).toBe(1)
      for (let i = 0; i < 6; i++) await w.touchAt(i, `f${i}`, 1000 + i)
      await w.touchAt(6, 'slow', 9000) // slow session has the newest stamp
      w.setNow(1000)
      await w.watcher.tickFastPath()
      const fastReads1 = [0, 1, 2, 3, 4, 5].reduce((n, i) => n + (w.readsOf(i) - 1), 0)
      expect(fastReads1).toBe(MAX_FAST_PER_TICK) // bounded per-tick fast work
      expect(w.readsOf(6)).toBe(1) // slow session untouched by the fast tick
      w.setNow(2000)
      await w.watcher.tickFastPath() // round-robin serves the remaining fast sessions
      const fastReads2 = [0, 1, 2, 3, 4, 5].reduce((n, i) => n + (w.readsOf(i) - 1), 0)
      expect(fastReads2).toBe(6)
      expect(w.readsOf(6)).toBe(1) // still untouched: fast ticks only stat fast files
      w.setNow(5000)
      await w.watcher.tick() // slow session reconciles on its normal 5s schedule
      expect(w.readsOf(6)).toBe(2)
    } finally {
      w.cleanup()
    }
  })

  it('queues a full tick attempted during a fast tick instead of dropping it (non-fast sessions not starved)', async () => {
    const d = await mkdtemp(join(tmpdir(), 'lix-watcher-queue-'))
    const fastFile = join(d, 'fast.jsonl')
    const slowFile = join(d, 'slow.jsonl')
    for (const f of [fastFile, slowFile]) {
      await writeFile(f, 'a', 'utf8')
      await utimes(f, new Date(0), new Date(0))
    }
    let nowMs = 0
    let watchTicks = 0
    let armed = false
    let releaseRead!: () => void
    let enteredRead!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    const entered = new Promise<void>((resolve) => {
      enteredRead = resolve
    })
    const t: ExternalChangeTarget = {
      observedSessionFiles: () => [fastFile, slowFile],
      onExternalChange: async (f) => {
        if (armed && f === fastFile) {
          enteredRead()
          await gate // fast tick blocks inside the read
        }
        return { status: 'processed', signal: { sessionFile: f, running: false } }
      },
      onWatchTick: async () => {
        watchTicks++
        return []
      },
      fastPathSessionFiles: () => [fastFile],
    }
    const un = registerExternalChangeTarget(t)
    const w = new SessionFileWatcher(() => {}, () => nowMs)
    try {
      await w.tick() // seed read of both files; full tick calls onWatchTick once
      expect(watchTicks).toBe(1)
      await writeFile(fastFile, 'b', 'utf8')
      await utimes(fastFile, new Date(500), new Date(500))
      nowMs = 1000
      armed = true
      const p = w.tickFastPath()
      await entered // fast tick is now blocked inside the reconcile read
      await w.tick() // full tick attempted during the fast tick: queued, not dropped
      expect(watchTicks).toBe(1) // has not run yet
      releaseRead()
      await p
      expect(watchTicks).toBe(2) // queued full tick ran immediately after the fast tick
    } finally {
      un()
      w.stop()
      await rm(d, { recursive: true, force: true })
    }
  })

  it('fast tick time budget: no new reconcile starts past FAST_TICK_BUDGET_MS; deferred files retry next fast tick', async () => {
    const w = await makeWorld(4, [0, 1, 2, 3])
    try {
      expect(FAST_TICK_BUDGET_MS).toBe(2000)
      await w.watcher.tick() // seed at t=0
      for (let i = 0; i < 4; i++) await w.touchAt(i, `b${i}`, 1000 + i)
      w.setReadAdvance(1500) // each reconcile takes 1.5s of fake time
      w.setNow(1000)
      await w.watcher.tickFastPath() // interleaved stat->reconcile in picked order, budget [1000,3000]: file0 (→2500), file1 (→4000), file2 deferred to next tick head
      expect(w.readsOf(0)).toBe(2)
      expect(w.readsOf(1)).toBe(2)
      expect(w.readsOf(2)).toBe(1) // deferred by the deadline, stamp uncommitted
      expect(w.readsOf(3)).toBe(1)
      w.setReadAdvance(0)
      w.setNow(4000)
      await w.watcher.tickFastPath() // deferred files head this tick and read
      expect(w.readsOf(2)).toBe(2)
      expect(w.readsOf(3)).toBe(2)
    } finally {
      w.cleanup()
    }
  })

  it('full tick reserves budget for non-fast sessions: fast files get at most MAX_FAST_PER_TICK slots', async () => {
    const FAST_N = 17
    const w = await makeWorld(FAST_N + 1, Array.from({ length: FAST_N }, (_, i) => i)) // file 17 = slow
    try {
      await w.watcher.tick()
      await w.watcher.tick() // seed drain (12 + 6 over two ticks)
      for (let i = 0; i <= FAST_N; i++) expect(w.readsOf(i)).toBe(1)
      for (let i = 0; i < FAST_N; i++) await w.touchAt(i, `f${i}`, 10000 + i) // all newer than slow
      await w.touchAt(FAST_N, 'slow', 9000)
      w.setNow(1000)
      await w.watcher.tickFastPath() // serves 4 fast, populates eligibility for the full tick below
      const fastBeforeFull = Array.from({ length: FAST_N }, (_, i) => w.readsOf(i)).reduce((a, b) => a + b, 0)
      w.setNow(6000)
      await w.watcher.tick()
      expect(w.readsOf(FAST_N)).toBe(2) // slow session served despite the oldest stamp and 13 pending fast files
      const fastAfterFull = Array.from({ length: FAST_N }, (_, i) => w.readsOf(i)).reduce((a, b) => a + b, 0)
      expect(fastAfterFull - fastBeforeFull).toBe(MAX_FAST_PER_TICK) // fast capped inside the full tick too
    } finally {
      w.cleanup()
    }
  })

  it('full tick revalidates eligibility: flip-away right before it reverts to the 5s gate on that same tick', async () => {
    const w = await makeWorld(1, [0])
    try {
      await w.watcher.tick() // seed at t=0
      await w.touchAt(0, 'b', 500)
      w.setNow(1000)
      await w.watcher.tickFastPath() // reads at 1s gate; eligibility cached
      expect(w.readsOf(0)).toBe(2)
      await w.touchAt(0, 'c', 1500)
      w.setFast([]) // ownership flipped away — NO fast tick runs before the full tick
      w.setNow(2000)
      await w.watcher.tick() // must revalidate (not ride the stale 1s gate) -> 5s gate closed
      expect(w.readsOf(0)).toBe(2)
      w.setNow(6000)
      await w.watcher.tick() // lastRereadAt=1000, 5s elapsed -> baseline read
      expect(w.readsOf(0)).toBe(3)
    } finally {
      w.cleanup()
    }
  })

  it('fastEnabled=false: fast timer is never armed and tickFastPath is a no-op (flag-off lifecycle = baseline)', async () => {
    vi.useFakeTimers()
    let w: SessionFileWatcher | null = null
    const un = registerExternalChangeTarget(target())
    try {
      w = new SessionFileWatcher(() => {}, () => clock, null, () => false)
      const tickSpy = vi.spyOn(w, 'tick')
      const fastSpy = vi.spyOn(w, 'tickFastPath')
      w.start()
      await vi.advanceTimersByTimeAsync(9000)
      expect(fastSpy).toHaveBeenCalledTimes(0) // no 1s wakeups at all when disabled
      expect(tickSpy.mock.calls.length).toBe(3) // full 3s poll unaffected
      const readsBefore = reads
      await w.tickFastPath()
      expect(reads).toBe(readsBefore) // manual call is a no-op when disabled
    } finally {
      w?.stop()
      un()
      vi.useRealTimers()
    }
  })

  it('deadline deferral rotates the head: every eligible file eventually reconciles under sustained budget pressure', async () => {
    const w = await makeWorld(4, [0, 1, 2, 3])
    try {
      await w.watcher.tick() // seed at t=0
      for (let i = 0; i < 4; i++) await w.touchAt(i, `b${i}`, 1000 + i)
      w.setReadAdvance(1500) // only ~1-2 reconciles fit per 2s budget window, forever
      w.setNow(1000)
      let ticksUsed = 0
      while ([0, 1, 2, 3].some((i) => w.readsOf(i) < 2) && ticksUsed < 8) {
        await w.watcher.tickFastPath()
        ticksUsed++
      }
      expect([0, 1, 2, 3].every((i) => w.readsOf(i) >= 2)).toBe(true)
      expect(ticksUsed).toBeLessThanOrEqual(3) // head rotation: no file waits behind slow predecessors
    } finally {
      w.cleanup()
    }
  })

  it('predicate throws after eligibility was cached: full tick fails closed to the 5s baseline gate', async () => {
    let throwing = false
    const w = await makeWorld(1, [0], {
      fastEnabled: () => {
        if (throwing) throw new Error('flag probe broke')
        return true
      },
    })
    try {
      await w.watcher.tick() // seed at t=0
      await w.touchAt(0, 'b', 500)
      w.setNow(1000)
      await w.watcher.tickFastPath() // reads at 1s gate; eligibility cached
      expect(w.readsOf(0)).toBe(2)
      await w.touchAt(0, 'c', 1500)
      throwing = true // predicate now throws: full tick must NOT revalidate into fast keys
      w.setNow(2000)
      await w.watcher.tick()
      expect(w.readsOf(0)).toBe(2) // 5s baseline gate
      w.setNow(6000)
      await w.watcher.tick()
      expect(w.readsOf(0)).toBe(3)
    } finally {
      w.cleanup()
    }
  })

  it('start() syncs the fast timer both ways as the predicate toggles (incl. throw fails closed)', async () => {
    vi.useFakeTimers()
    let enabled: boolean | 'throw' = true
    const w = await makeWorld(1, [0], {
      fastEnabled: () => {
        if (enabled === 'throw') throw new Error('flag probe broke')
        return enabled
      },
    })
    try {
      const fastSpy = vi.spyOn(w.watcher, 'tickFastPath')
      w.watcher.start()
      await vi.advanceTimersByTimeAsync(3000)
      const afterOn = fastSpy.mock.calls.length
      expect(afterOn).toBeGreaterThanOrEqual(3)
      enabled = false
      w.watcher.start() // re-start must DISARM the fast timer
      await vi.advanceTimersByTimeAsync(6000)
      expect(fastSpy.mock.calls.length).toBe(afterOn)
      enabled = 'throw'
      w.watcher.start() // still disarmed, no throw escapes start()
      await vi.advanceTimersByTimeAsync(3000)
      expect(fastSpy.mock.calls.length).toBe(afterOn)
      enabled = true
      w.watcher.start() // re-arm
      await vi.advanceTimersByTimeAsync(3000)
      expect(fastSpy.mock.calls.length).toBeGreaterThan(afterOn)
    } finally {
      w.cleanup()
      vi.useRealTimers()
    }
  })

  it('discovery flips still surface inside a fast tick when budget remains', async () => {
    const d = await mkdtemp(join(tmpdir(), 'lix-watcher-disc-'))
    const bridgeD = join(d, 'owner-bridge')
    const fastFile = join(d, 's.jsonl')
    await writeFile(fastFile, 'a', 'utf8')
    await utimes(fastFile, new Date(0), new Date(0))
    const seen: Array<{ appeared: string[]; vanished: string[] }> = []
    const un = registerExternalChangeTarget({
      observedSessionFiles: () => [fastFile],
      onExternalChange: async (f) => ({ status: 'processed', signal: { sessionFile: f, running: false } }),
      onWatchTick: async () => [],
      onBridgeDiscoveryChange: (appeared, vanished) => {
        seen.push({ appeared, vanished })
      },
      fastPathSessionFiles: () => [fastFile],
    })
    const nowMs = { v: 0 }
    const w = new SessionFileWatcher(() => {}, () => nowMs.v, () => bridgeD)
    try {
      await w.tickFastPath() // seeds discovery baseline (empty dir)
      const { mkdir } = await import('node:fs/promises')
      await mkdir(bridgeD, { recursive: true })
      await writeFile(join(bridgeD, 'abc123.json'), '{}', 'utf8')
      nowMs.v = 1000
      await w.tickFastPath()
      expect(seen).toEqual([{ appeared: ['abc123'], vanished: [] }])
    } finally {
      un()
      w.stop()
      await rm(d, { recursive: true, force: true })
    }
  })

  it('emits the live owner hash sweep every full 3s tick, including unchanged sets, but not fast ticks', async () => {
    const d = await mkdtemp(join(tmpdir(), 'lix-watcher-sweep-'))
    const bridgeD = join(d, 'owner-bridge')
    const sessionFile = join(d, 'session.jsonl')
    await mkdir(bridgeD, { recursive: true })
    await writeFile(sessionFile, 'a', 'utf8')
    const sweeps: string[][] = []
    const un = registerExternalChangeTarget({
      observedSessionFiles: () => [sessionFile],
      onExternalChange: async (file) => ({ status: 'processed', signal: { sessionFile: file, running: false } }),
      onWatchTick: async () => [],
      onBridgeDiscoverySweep: (live) => sweeps.push(live),
      fastPathSessionFiles: () => [sessionFile],
    })
    const w = new SessionFileWatcher(() => {}, () => 0, () => bridgeD)
    try {
      await w.tick()
      expect(sweeps).toEqual([[]])
      await writeFile(join(bridgeD, 'owner-a.json'), '{}', 'utf8')
      await w.tick()
      await w.tick()
      expect(sweeps).toEqual([[], ['owner-a'], ['owner-a']])
      await w.tickFastPath()
      expect(sweeps).toHaveLength(3)
    } finally {
      un()
      w.stop()
      await rm(d, { recursive: true, force: true })
    }
  })

  it('SLO harness: file-change -> reconcile latency, fast (1s cadence+gate) vs baseline (3s poll + 5s gate)', async () => {
    const offsets = [100, 900, 1500, 2100, 2900] // write phase after the t=0 seed tick
    async function measure(fast: boolean, writeAtMs: number): Promise<number> {
      const w = await makeWorld(1, fast ? [0] : [])
      try {
        w.setNow(0)
        await w.watcher.tick() // seed read consumes the gate at t=0
        expect(w.readsOf(0)).toBe(1)
        let written = false
        for (let t = 100; t <= 12000; t += 100) {
          w.setNow(t)
          if (!written && t >= writeAtMs) {
            await w.touchAt(0, 'b', writeAtMs)
            written = true
          }
          if (fast && t % FAST_POLL_MS === 0) await w.watcher.tickFastPath()
          if (t % 3000 === 0) await w.watcher.tick()
          if (w.readsOf(0) > 1) return t - writeAtMs
        }
        throw new Error('change never reconciled within the harness window')
      } finally {
        w.cleanup()
      }
    }
    const baseline: number[] = []
    const fastPath: number[] = []
    for (const off of offsets) baseline.push(await measure(false, off))
    for (const off of offsets) fastPath.push(await measure(true, off))
    const bP50 = percentileNearestRank(baseline, 0.5)
    const bP95 = percentileNearestRank(baseline, 0.95)
    const fP50 = percentileNearestRank(fastPath, 0.5)
    const fP95 = percentileNearestRank(fastPath, 0.95)
    // Deterministic fake-clock cadences: baseline change lands at the first 3s poll at/after
    // the 5s gate (t=6000); fast change lands at the next 1s fast tick.
    expect(baseline).toEqual([5900, 5100, 4500, 3900, 3100])
    expect(fastPath).toEqual([900, 100, 500, 900, 100])
    expect([bP50, bP95]).toEqual([4500, 5900])
    expect([fP50, fP95]).toEqual([500, 900])
    expect(fP95).toBeLessThan(bP95)
  })
})

describe('SessionFileWatcher parent-gate regressions (T6 reviews)', () => {
  it('eligibility scan blowing the tick budget defers fast work and still queues the full tick', async () => {
    const wRef: { current?: SessionFileWatcher } = {}
    let scans = 0
    const t = target({
      fastPathSessionFiles: () => {
        scans++
        if (scans === 1) {
          clock += FAST_TICK_BUDGET_MS + 1 // the scan itself burned the whole tick budget
          void wRef.current?.tick() // full tick lands mid-scan: must queue behind the guard, not deadlock/drop
        }
        return scans === 1 ? [file] : []
      },
    })
    const w = watcher(t)
    wRef.current = w
    await w.tick() // first sighting at t=0
    expect(reads).toBe(1)
    await touch('b', 1000)
    clock = 1000
    await w.tickFastPath() // scan jumps clock past the deadline: zero fast reconciles this tick
    expect(reads).toBe(1)
    clock = 6000
    await w.tick() // watcher un-wedged: full tick progresses normally afterwards
    expect(reads).toBe(2)
  })

  it('flip-away revalidation demotes to the 5s gate inside the fast tick', async () => {
    const t = target({
      fastPathSessionFiles: () => [file],
      fastPathStillEligible: () => false, // ownership flipped away after collect
    })
    const w = watcher(t)
    await w.tick() // sighting at t=0, gate committed at 0
    expect(reads).toBe(1)
    await touch('b', 2000)
    clock = 2000
    await w.tickFastPath() // 1s fast gate would open; demoted 5s baseline gate stays closed
    expect(reads).toBe(1)
    clock = 6000
    await w.tickFastPath() // baseline gate open now
    expect(reads).toBe(2)
  })

  it('discovery poll timeout keeps the baseline (no false vanish/appear churn)', async () => {
    const discoveryDir = join(dir, 'bridge')
    await mkdir(discoveryDir, { recursive: true })
    await writeFile(join(discoveryDir, 'abc.json'), '{}', 'utf8')
    const calls: Array<{ appeared: string[]; vanished: string[] }> = []
    const t = target({
      fastPathSessionFiles: () => [file],
      onExternalChange: async (f) => {
        reads++
        clock += 1999 // burn (deadline-1ms) of fast budget inside every reconcile
        return { status: 'processed', signal: { sessionFile: f, running: false } }
      },
      onBridgeDiscoveryChange: (appeared, vanished) => {
        calls.push({ appeared, vanished })
      },
    })
    cleanups.push(registerExternalChangeTarget(t))
    const w = new SessionFileWatcher(() => {}, () => clock, () => discoveryDir)
    await w.tick() // seeds discovery baseline {abc} silently; first sighting reconciles (gate commits at t=1999)
    expect(calls).toEqual([])
    expect(reads).toBe(1)
    await touch('b', 3000)
    clock = 3000
    readdirCtl.hang = true
    try {
      await w.tickFastPath() // fast gate open (3000-1999>=1000); reconcile burns to deadline-1ms; discovery readdir hangs -> 1ms timeout
    } finally {
      readdirCtl.hang = false
    }
    expect(reads).toBe(2)
    expect(calls).toEqual([]) // timeout must NOT report abc vanished
    await rm(join(discoveryDir, 'abc.json'))
    await w.tick() // baseline survived the timeout: the real removal now diffs exactly once
    expect(calls).toEqual([{ appeared: [], vanished: ['abc'] }])
  })
})
