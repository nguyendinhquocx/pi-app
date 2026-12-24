import { readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { normalizeSessionFileKey } from '@shared/session-file-key'

/**
 * App-level poller for pi session files written OUTSIDE the app (e.g. the `li` TUI in a
 * terminal). Slot workers report through AppEvents; this service is the missing half: it
 * stat-polls the files the SessionHub knows about (plus the session the renderer is showing)
 * and hands each observed stamp change to the hub for reconcile-publish. It intentionally
 * shares no lifecycle with the Remote Gateway: remote sync can be off and external sessions
 * must still live-update the desktop renderer.
 */

/** What a reconcile produced for the renderer: the file changed and its heuristic run state. */
export type SessionFileChangeSignal = {
  sessionFile: string
  running: boolean
}

/**
 * Distinguishes a successful read (commit stamp), a failed/torn read (retry after the gate), and
 * arbitration defer (no read happened; re-check each poll tick without consuming the 5s gate).
 */
export type ExternalChangeResult =
  | { status: 'processed'; signal?: SessionFileChangeSignal }
  | { status: 'retry' }
  | { status: 'deferred' }

/** The hub side of the contract: what to watch and what to do when a stamp changes. */
export interface ExternalChangeTarget {
  /** Raw session file paths to stat-poll (hub entries ∪ list rows ∪ visible session). */
  observedSessionFiles(): string[]
  /** The observed stamp changed: reconcile from disk. */
  onExternalChange(sessionFile: string): Promise<ExternalChangeResult>
  /** Every poll tick, even without stamp changes: re-evaluate running heuristics. */
  onWatchTick(stamps: ReadonlyMap<string, string>): Promise<SessionFileChangeSignal[]>
  /**
   * Owner-bridge discovery dir changed since the previous tick (spec C/T5): pathHashes whose
   * `<pathHash>.json` appeared or vanished. Optional — targets that track writer ownership
   * (the hub) implement it; the first tick only seeds the baseline and never fires.
   */
  onBridgeDiscoveryChange?(appeared: string[], vanished: string[]): void
  /** Every complete 3-second full tick, report the live set even when it did not change. */
  onBridgeDiscoverySweep?(livePathHashes: string[]): void
  /**
   * Fast-path eligibility (spec C/T6): session files the watcher should re-read/re-resolve at
   * the 1s fast cadence instead of the 5s gate. Optional — absent or empty means baseline
   * behavior. The TARGET owns policy (feature flag, visibility, writer ownership); the
   * watcher owns only cadence + bounds. Called once per fast tick; implementations may
   * resolve ownership fresh here (shared per-tick snapshot) — that resolution is what
   * makes an ownership flip land inside the fast cadence. The full tick reuses the
   * latest fast-tick result for its gate decision instead of re-resolving.
   */
  fastPathSessionFiles?(): string[]
  /**
   * Fresh per-file re-check consulted right before the watcher applies the 1s fast gate
   * (spec C/T6 flip-away race guard): an ownership flip/close landing during the tick's
   * stat await must demote the file to the 5s baseline gate immediately. Optional — absent
   * means the watcher trusts the tick's collected eligible set. Any throw fails closed to
   * the baseline gate.
   */
  fastPathStillEligible?(sessionFile: string): boolean
}

const POLL_MS = 3000
/** At most one full re-read + parse per file per 5s, even under continuous writes. */
const REREAD_GATE_MS = 5000
/** Fast-path poll cadence (spec C/T6): eligible sessions are statted/re-resolved every 1s. */
export const FAST_POLL_MS = 1000
/** Fast-path re-read gate: eligible sessions re-read at 1s spacing instead of the 5s gate. */
export const FAST_REREAD_GATE_MS = 1000
/** Fast reconciles per fast tick: bounds fast-path work so a crowd of eligible sessions
 *  degrades by round-robin instead of starving the normal reconcile budget/tick loop. */
export const MAX_FAST_PER_TICK = 4
/** Wall-clock budget for one fast tick: new stats/reconciles stop starting past this
 *  deadline (one already-running reconcile may still finish within its own timeout —
 *  the same bound the baseline full tick already lives with). Deferred files keep their
 *  uncommitted stamp and retry next fast tick. Bounds how long a fast tick can hold the
 *  shared polling guard in front of a queued full tick. */
export const FAST_TICK_BUDGET_MS = 2000
/** Reconciles (full reads) per tick: bounds a large rows seed to a drain over several ticks,
 *  newest sessions first, so a startup flood cannot starve live sessions. */
const MAX_RECONCILES_PER_TICK = 12
/** Slug dirs scanned per full tick for session files nobody has observed yet (UAT batch 4A).
 *  A session file created AFTER host start (new EP/sub/TUI session) never enters any target's
 *  observed set — rows refresh is the only other path in, and it lags/never lists relay-spawned
 *  files — so the full tick readdir's the slug dir of every already-watched file and adopts
 *  `.jsonl` files it finds. Bounded: at most this many dirs per tick (first-seen order). */
export const MAX_DISCOVERY_DIRS_PER_TICK = 128
/** Newly discovered files adopted per tick, newest-named first (pi session filenames are
 *  timestamp-prefixed, so lexical-descending ≈ newest first): a burst of fresh EP files lands
 *  in the same tick while the reconcile budget (12/tick, newest-mtime first) drains the rest
 *  over following ticks — undiscovered-yet files are simply re-found next tick. */
export const MAX_DISCOVERY_FILES_PER_TICK = 128
/** Wall-clock budget for one tick's discovery scan (review batch 4A): readdir work stops at
 *  this deadline (the dir in flight keeps its own per-dir timeout clamped to the remainder);
 *  unscanned dirs are picked up by later ticks via the rotating dir cursor. */
export const DISCOVERY_TICK_BUDGET_MS = 2_000
/** A hung stat/WSL path must not stall the whole watcher loop. */
const STAT_TIMEOUT_MS = 10_000
const RECONCILE_TIMEOUT_MS = 30_000

/**
 * UAT diagnostics (PI_EXT_WATCH_TRACE=1): main wires this to electron-log; a no-op by default so
 * the watcher/hub stay electron-free. Repeated identical keys log once, then every 10th occurrence,
 * so a stuck defer/retry loop is visible without flooding the log.
 */
const noopTrace = () => {}
let traceSink: (line: string) => void = noopTrace
let traceActive = false
const traceCounts = new Map<string, number>()

export function setExternalWatchTrace(fn: (line: string) => void): void {
  traceSink = fn
  traceActive = fn !== noopTrace
  traceCounts.clear()
}

export function externalWatchTrace(key: string, line: string): void {
  if (!traceActive) return // don't even count when tracing is off
  const n = (traceCounts.get(key) ?? 0) + 1
  traceCounts.set(key, n)
  if (n === 1 || n % 10 === 0) traceSink(`[${key} #${n}] ${line}`)
}

/** Never let one slow/hung I/O path stall the whole poll loop: race against a timeout. */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback()), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(fallback())
      },
    )
  })
}

/**
 * SessionHub (and any future source) registers itself here at construction. The registry is
 * module-level so a hub created before the watcher starts (lazy gateway) is still picked up.
 */
const targets = new Set<ExternalChangeTarget>()

export function registerExternalChangeTarget(target: ExternalChangeTarget): () => void {
  targets.add(target)
  return () => {
    targets.delete(target)
  }
}

/** Test/inspection seam: how many live targets the watcher would poll. */
export function registeredExternalChangeTargetCount(): number {
  return targets.size
}

type FileWatchState = {
  /** Stamp the file was last re-read with; also the "anything new?" reference. */
  lastRereadStamp?: string
  /** When the re-read gate was last consumed (only when a DIFFERENT stamp was read); null = never. */
  lastRereadAt: number | null
}

type ChangedFile = { key: string; stamp: string; file: string; target: ExternalChangeTarget; mtimeMs: number }

export class SessionFileWatcher {
  private timer: ReturnType<typeof setInterval> | null = null
  private fastTimer: ReturnType<typeof setInterval> | null = null
  private readonly states = new Map<string, FileWatchState>()
  private polling = false
  /** Which tick kind currently holds the polling guard (null when idle). */
  private pollingKind: 'full' | 'fast' | null = null
  /** A full tick attempted during a fast tick: runs immediately after it (never dropped). */
  private pendingFullTick = false
  /** Eligible keys from the most recent collectFastPathFiles() (fast tick refreshes it every
   *  ~1s; the full tick reuses it instead of re-resolving/re-scanning in the same cycle). */
  private fastEligibleKeys = new Set<string>()
  /** Round-robin cursor into the fast-path file list (see selectFastFiles). */
  private fastCursor = 0
  /** Bridge discovery basenames (`<pathHash>.json`) seen last tick; null until the first tick seeds it. */
  private bridgeSeen: Set<string> | null = null
  /** Round-robin cursor into the watched-dir list for discovery (review batch 4A): with more
   *  slug dirs than MAX_DISCOVERY_DIRS_PER_TICK, every dir is scanned within a few ticks
   *  instead of the tail being starved forever behind a stable first-come order. */
  private discoveryDirCursor = 0

  constructor(
    private readonly emit: (signal: SessionFileChangeSignal) => void = () => {},
    private readonly now: () => number = Date.now,
    /**
     * Owner-bridge discovery directory provider (spec C/T5 dir-signal). Null/absent disables
     * discovery polling entirely — file watching is unchanged. Resolved per tick so a lazily
     * created bridge dir is picked up without a watcher restart.
     */
    private readonly bridgeDir: (() => string | null) | null = null,
    /**
     * Fast-path enable predicate (spec C/T6 feature flag). Absent = enabled (targets decide
     * eligibility per tick). When provided and false at start(), the fast timer is never
     * armed and tickFastPath() is a no-op — flag-off lifecycle stays baseline-identical
     * (no 1s wakeups). A throwing predicate fails closed to baseline.
     */
    private readonly fastEnabled: (() => boolean) | null = null,
  ) {}

  private fastPathEnabled(): boolean {
    if (!this.fastEnabled) return true
    try {
      return this.fastEnabled()
    } catch {
      return false
    }
  }

  start(): void {
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), POLL_MS)
      // Never keep the process alive just for polling (matters for CLI-ish embedders).
      this.timer.unref?.()
    }
    // Sync the fast timer with the CURRENT predicate on every start(): arm when enabled,
    // disarm when disabled/thrown — a re-start after a flag flip must not resurrect (or
    // keep) 1s wakeups the baseline lifecycle would not have.
    if (this.fastPathEnabled()) {
      if (!this.fastTimer) {
        this.fastTimer = setInterval(() => void this.tickFastPath(), FAST_POLL_MS)
        this.fastTimer.unref?.()
      }
    } else if (this.fastTimer) {
      clearInterval(this.fastTimer)
      this.fastTimer = null
    }
    externalWatchTrace('lifecycle', `watcher started (poll=${POLL_MS}ms fast=${FAST_POLL_MS}ms)`)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.fastTimer) clearInterval(this.fastTimer)
    this.timer = null
    this.fastTimer = null
    this.pendingFullTick = false
    this.fastEligibleKeys.clear()
    this.fastCursor = 0
    this.discoveryDirCursor = 0
    this.states.clear()
    this.bridgeSeen = null
  }

  dispose(): void {
    this.stop()
  }

  /** One poll cycle; public so tests drive it without waiting for the interval. */
  async tick(): Promise<void> {
    if (this.polling) {
      // A full tick landing during a FAST tick is queued, not dropped: dropping it would
      // delay non-fast sessions by a whole 3s poll period behind fast-path work.
      if (this.pollingKind === 'fast') this.pendingFullTick = true
      return
    }
    this.polling = true
    this.pollingKind = 'full'
    try {
      await this.pollOnce()
    } finally {
      this.polling = false
      this.pollingKind = null
    }
  }

  /**
   * Fast-path poll cycle (spec C/T6): stat + re-read ONLY the currently eligible sessions
   * at the 1s cadence (the target's fastPathSessionFiles() already re-resolved their
   * writer ownership for this tick, so lease/discovery flips land here too). No-op when
   * nothing is eligible — baseline behavior is then byte-identical. Never runs concurrently
   * with a full tick (shared `polling` guard): a fast attempt during a full tick is dropped
   * and retried at the next 1s boundary. Work is bounded by MAX_FAST_PER_TICK reconciles
   * with round-robin across a larger eligible set, so fast-path sessions cannot starve the
   * normal budget; non-eligible sessions are not even statted here.
   */
  async tickFastPath(): Promise<void> {
    if (this.polling) return
    if (!this.fastPathEnabled()) {
      this.fastEligibleKeys.clear()
      return
    }
    // Budget first, guard before the eligibility scan: the scan resolves ownership with
    // synchronous fs reads, so it must run INSIDE the tick budget + polling guard — a slow
    // scan then defers fast work (and queues a full tick) instead of blocking unguarded
    // in front of the full-tick timer. The scan itself stays sync (hub resolution is sync
    // by design, lease registry already capped); the deadline bounds what happens after it.
    const deadlineAt = this.now() + FAST_TICK_BUDGET_MS
    this.polling = true
    this.pollingKind = 'fast'
    try {
      const eligible = this.collectFastPathFiles()
      if (!eligible.length) return
      if (this.now() > deadlineAt) {
        externalWatchTrace('fastpath', 'eligibility scan exhausted the tick budget; fast work deferred to next tick')
        return
      }
      await this.pollFastOnce(eligible, deadlineAt)
    } finally {
      this.polling = false
      this.pollingKind = null
      if (this.pendingFullTick) {
        this.pendingFullTick = false
        await this.tick()
      }
    }
  }

  /** Eligible (file, target) pairs, deduped by normalized key (first target wins). One call per tick. */
  private collectFastPathFiles(): Array<{ key: string; file: string; target: ExternalChangeTarget }> {
    const out: Array<{ key: string; file: string; target: ExternalChangeTarget }> = []
    const seen = new Set<string>()
    for (const target of targets) {
      let files: string[] | undefined
      try {
        files = target.fastPathSessionFiles?.()
      } catch (error) {
        externalWatchTrace('fastpath', `fastPathSessionFiles threw: ${String(error).slice(0, 120)}`)
        continue
      }
      for (const file of files ?? []) {
        const key = normalizeSessionFileKey(file)
        if (!key || seen.has(key)) continue
        seen.add(key)
        out.push({ key, file, target })
      }
    }
    this.fastEligibleKeys = new Set(out.map((f) => f.key))
    return out
  }

  /** Fresh per-file eligibility re-check (flip-away race guard): targets with a
   *  `fastPathStillEligible` resolve ownership again; others fall back to the tick's
   *  collected set. Any throw fails closed to the baseline gate. */
  private fastEligibleNow(target: ExternalChangeTarget, file: string, key: string): boolean {
    try {
      return target.fastPathStillEligible ? target.fastPathStillEligible(file) : this.fastEligibleKeys.has(key)
    } catch {
      return false
    }
  }

  /** At most MAX_FAST_PER_TICK files per fast tick; a larger eligible set rotates round-robin.
   *  Also returns the rotation start so a deadline-deferred file can become next tick's head. */
  private selectFastFiles<T>(files: T[]): { picked: T[]; start: number } {
    if (!files.length) return { picked: [], start: 0 }
    const start = this.fastCursor % files.length
    const picked = [...files.slice(start), ...files.slice(0, start)].slice(0, MAX_FAST_PER_TICK)
    this.fastCursor = (start + picked.length) % files.length
    if (files.length > MAX_FAST_PER_TICK) {
      externalWatchTrace('fastpath', `${files.length} eligible; fast tick polls ${picked.length}, round-robin cursor=${this.fastCursor}`)
    }
    return { picked, start }
  }

  private async pollFastOnce(eligible: Array<{ key: string; file: string; target: ExternalChangeTarget }>, deadlineAt: number): Promise<void> {
    const { picked, start } = this.selectFastFiles(eligible)
    const signals: SessionFileChangeSignal[] = []
    // Interleaved stat -> reconcile per file (not stat-all then reconcile-all): with slow
    // stats, a two-phase tick could burn the whole budget statting and reconcile nothing,
    // every tick, forever. Interleaving guarantees early files progress within the budget;
    // the file where the budget runs out becomes next tick's head via fastCursor, so every
    // eligible file eventually gets first slot instead of starving behind slow stats.
    let deferredAt: number | null = null
    for (let j = 0; j < picked.length; j++) {
      const { key, file, target } = picked[j] as { key: string; file: string; target: ExternalChangeTarget }
      if (this.now() > deadlineAt) {
        deferredAt = j
        break
      }
      const remainingMs = Math.max(1, deadlineAt - this.now())
      const stamp = await withTimeout(this.stampOf(file), Math.min(STAT_TIMEOUT_MS, remainingMs), () => null)
      if (!stamp) {
        externalWatchTrace('stat:' + key, 'stat failed or timed out')
        continue
      }
      const state = this.stateFor(key)
      if (state.lastRereadStamp === stamp) continue
      // Revalidate right before applying the fast gate: an ownership flip/close/flag-off
      // landing during the stat await must fall back to the 5s baseline gate on this tick.
      const gateMs = this.fastPathEnabled() && this.fastEligibleNow(target, file, key) ? FAST_REREAD_GATE_MS : REREAD_GATE_MS
      if (state.lastRereadAt !== null && this.now() - state.lastRereadAt < gateMs) continue
      if (this.now() > deadlineAt) {
        deferredAt = j
        break
      }
      const mtimeMs = Number(stamp.slice(0, stamp.indexOf(':'))) || 0
      await this.reconcileChanges([{ key, stamp, file, target, mtimeMs }], signals, deadlineAt)
    }
    if (deferredAt !== null && eligible.length) {
      this.fastCursor = (start + deferredAt) % eligible.length
      externalWatchTrace('fastpath', `tick budget ${FAST_TICK_BUDGET_MS}ms exhausted at file ${deferredAt}; it heads the next fast tick`)
    }
    externalWatchTrace('fasttick', `eligible=${eligible.length} polled=${picked.length}`)
    // Discovery flips still surface to every target here, but bounded by the budget left:
    // a hung readdir must not hold the guard past the deadline in front of a queued full
    // tick. Exhausted budget skips discovery this tick (baseline diffing makes the next
    // poll, fast or full, see the accumulated appear/vanish correctly).
    const remainingAfter = deadlineAt - this.now()
    if (remainingAfter > 0) {
      await this.pollBridgeDiscovery(remainingAfter, false)
    } else {
      externalWatchTrace('fastpath', `tick budget exhausted; discovery poll deferred to next tick`)
    }
    for (const signal of signals) this.emit(signal)
  }

  /** Reconcile the given changed files in order, committing gate/stamp state per outcome.
   *  With a deadline (fast tick only), no NEW reconcile starts past it — unstarted files
   *  keep their uncommitted stamp/gate and retry next tick, so a queued full tick waits
   *  at most one in-flight reconcile beyond the fast budget. */
  private async reconcileChanges(changes: ChangedFile[], signals: SessionFileChangeSignal[], deadlineAt?: number): Promise<void> {
    for (let idx = 0; idx < changes.length; idx++) {
      const { key, stamp, file, target } = changes[idx] as ChangedFile
      if (deadlineAt !== undefined && this.now() > deadlineAt) {
        externalWatchTrace('fastpath', `tick budget ${FAST_TICK_BUDGET_MS}ms exhausted; deferring ${changes.length - idx} reconciles to next fast tick`)
        break
      }
      const state = this.stateFor(key)
      externalWatchTrace('change:' + key, `stamp changed -> ${stamp}`)
      let result: ExternalChangeResult
      try {
        result = await withTimeout(target.onExternalChange(file), RECONCILE_TIMEOUT_MS, () => ({ status: 'deferred' }))
      } catch (error) {
        // A throwing target must not kill the poll loop (other sessions still need live sync).
        externalWatchTrace('ext:' + key, `onExternalChange threw: ${String(error).slice(0, 120)}`)
        continue
      }
      if (result.status === 'deferred') continue // slot arbitration/timeout: no file read, so do not spend/commit the gate
      // Stat after the read: if the file moved underneath us, drop the signal — the next
      // cycle re-reads the newer stamp after the gate. Torn-tail failures also consume a gate
      // interval but deliberately do NOT commit the stamp, so they get retried.
      const after = await withTimeout(this.stampOf(file), STAT_TIMEOUT_MS, () => null)
      state.lastRereadAt = this.now()
      if (after !== stamp) {
        externalWatchTrace('gate:' + key, 'stamp moved during read; drop signal, retry next tick')
        continue
      }
      if (result.status === 'processed') {
        state.lastRereadStamp = stamp
        if (result.signal) signals.push(result.signal)
      }
      externalWatchTrace('ext:' + key, `onExternalChange -> ${result.status}${result.status === 'processed' && result.signal ? ` running=${result.signal.running}` : ''}`)
    }
  }

  private async pollOnce(): Promise<void> {
    const stamps = new Map<string, string>()
    const rawPaths = new Map<string, string>()
    // Stat is deduped by key, but reconcile fans out to EVERY target that observed the file
    // (review batch 4A: first-target-wins silently starved a second hub/target sharing a file).
    const targetsByKey = new Map<string, ExternalChangeTarget[]>()
    const dirTarget = new Map<string, ExternalChangeTarget>()
    const noteTarget = (key: string, target: ExternalChangeTarget) => {
      const list = targetsByKey.get(key)
      if (list) { if (!list.includes(target)) list.push(target) }
      else targetsByKey.set(key, [target])
    }
    for (const target of targets) {
      for (const file of target.observedSessionFiles()) {
        const key = normalizeSessionFileKey(file)
        if (!key) continue
        noteTarget(key, target)
        if (rawPaths.has(key)) continue // stat once per key; targets still fan out below
        rawPaths.set(key, file)
        const dir = dirname(file)
        if (!dirTarget.has(dir)) dirTarget.set(dir, target)
        const stamp = await withTimeout(this.stampOf(file), STAT_TIMEOUT_MS, () => null)
        if (stamp) stamps.set(key, stamp)
        else externalWatchTrace('stat:' + key, 'stat failed or timed out')
      }
    }
    // Discovery (UAT batch 4A): adopt `.jsonl` files sitting in the slug dirs of watched
    // files that no target observes yet — a session created after host start (EP/sub/TUI)
    // must enter the watch set NOW, not whenever rows happen to refresh. Adopted files join
    // `stamps` this very tick, so the reconcile budget below reads/publishes them at once;
    // the adopting target creates its hub entry there and observes the file itself from the
    // next tick on. Bounded per tick (dirs + adopted files, newest names first).
    const discovered = await this.discoverSessionFiles(dirTarget, rawPaths)
    for (const [key, found] of discovered) {
      rawPaths.set(key, found.file)
      targetsByKey.set(key, [found.target])
      const stamp = await withTimeout(this.stampOf(found.file), STAT_TIMEOUT_MS, () => null)
      if (stamp) stamps.set(key, stamp)
      else externalWatchTrace('stat:' + key, 'stat failed or timed out (discovered)')
    }
    if (discovered.size) externalWatchTrace('discovery', `adopted ${discovered.size} new session file(s) from ${dirTarget.size} watched dir(s)`)
    // States for files no longer observed would otherwise linger forever (gate + pending stamps).
    for (const k of [...this.states.keys()]) if (!stamps.has(k)) this.states.delete(k)
    externalWatchTrace('tick', `targets=${targets.size} observed=${stamps.size}`)

    // Bridge discovery flip detection runs BEFORE the reconcile budget below: a burst of
    // file changes (12 reconciles × slow reads) must not starve ownership-flip detection.
    await this.pollBridgeDiscovery()

    const signals: SessionFileChangeSignal[] = []

    // Collect changed stamps first, then reconcile NEWEST-first with a per-tick budget: the first
    // observation of a large rows set would otherwise full-read every file in ONE tick (startup
    // flood). Budgeting spreads the seed drain over ticks while active sessions keep priority.
    // Fast-path sessions use the 1s gate here too (the dedicated fast tick normally serves them
    // every 1s; this keeps a full tick from imposing the 5s gate on an eligible session). The
    // eligible set is refreshed by the fast tick every ~1s; when it is non-empty we REVALIDATE
    // it here (one collect) so a flip-away/flag-off/close since the last fast tick reverts to
    // the 5s gate on THIS tick instead of riding a stale fast gate. When empty there is
    // nothing to revalidate and no resolution cost is paid.
    if (this.fastEligibleKeys.size) {
      if (this.fastPathEnabled()) this.collectFastPathFiles()
      else this.fastEligibleKeys.clear() // predicate flipped/threw since the last fast tick: baseline gate now
    }
    const fastKeys = this.fastEligibleKeys
    const changes: ChangedFile[] = []
    for (const [key, stamp] of stamps) {
      const observing = targetsByKey.get(key)
      if (!observing?.length) continue
      const state = this.stateFor(key)
      if (state.lastRereadStamp === stamp) continue // nothing new on disk
      for (const target of observing) {
        const gateMs = fastKeys.has(key) && this.fastEligibleNow(target, rawPaths.get(key) as string, key) ? FAST_REREAD_GATE_MS : REREAD_GATE_MS
        if (state.lastRereadAt !== null && this.now() - state.lastRereadAt < gateMs) continue // gate closed; retry next tick
        changes.push({ key, stamp, file: rawPaths.get(key) as string, target, mtimeMs: Number(stamp.slice(0, stamp.indexOf(':'))) || 0 })
      }
    }
    changes.sort((a, b) => b.mtimeMs - a.mtimeMs)
    if (changes.length > MAX_RECONCILES_PER_TICK) {
      externalWatchTrace('budget', `${changes.length} changed; reconciling up to ${MAX_RECONCILES_PER_TICK} this tick, deferring ${changes.length - MAX_RECONCILES_PER_TICK}`)
    }
    // Fast sessions get at most MAX_FAST_PER_TICK slots of the full-tick budget (they are
    // already served every 1s by fast ticks); the remaining slots are reserved for normal
    // sessions so a crowd of continuously-written fast files cannot starve a slow pending
    // session out of every full tick. Normal sessions reconcile FIRST (baseline priority);
    // with no fast changes this is exactly the baseline newest-first slice.
    const fastChanges = changes.filter((c) => fastKeys.has(c.key))
    const slowChanges = changes.filter((c) => !fastKeys.has(c.key))
    const fastSlots = Math.min(fastChanges.length, MAX_FAST_PER_TICK)
    const slowSlots = Math.max(0, MAX_RECONCILES_PER_TICK - fastSlots)
    if (fastChanges.length > fastSlots) {
      externalWatchTrace('budget', `${fastChanges.length} fast changed; full tick takes ${fastSlots}, rest defer to fast ticks`)
    }
    await this.reconcileChanges(slowChanges.slice(0, slowSlots), signals)
    await this.reconcileChanges(fastChanges.slice(0, fastSlots), signals)

    // Running re-evaluation runs every tick regardless of stamp changes (idle backstop).
    for (const target of targets) {
      try {
        signals.push(...(await withTimeout(target.onWatchTick(stamps), RECONCILE_TIMEOUT_MS, () => [])))
      } catch (error) {
        externalWatchTrace('watchtick', `onWatchTick threw: ${String(error).slice(0, 120)}`)
      }
    }
    for (const signal of signals) this.emit(signal)
  }

  /**
   * Adopt session files that exist in a watched slug dir but are in NO target's observed
   * set (created after host start — new EP/sub/TUI sessions). One bounded `readdir` per
   * watched dir (timeout/error ⇒ that dir is skipped this tick, retried next tick); files
   * already observed are excluded by key. Candidates are adopted newest-named first up to
   * MAX_DISCOVERY_FILES_PER_TICK. Never throws into the poll loop.
   *
   * Bounds (review batch 4A): at most MAX_DISCOVERY_DIRS_PER_TICK dirs AND
   * DISCOVERY_TICK_BUDGET_MS wall-clock per tick, visited round-robin from a rotating
   * cursor so dirs past the cap are reached within a few ticks instead of starving
   * forever. The candidate list is trimmed back to the adoption cap after every dir, so
   * a huge slug dir cannot grow it unboundedly within the tick (one dir listing is still
   * materialized at a time by readdir itself — unavoidable without streaming opendir).
   */
  private async discoverSessionFiles(
    dirTarget: ReadonlyMap<string, ExternalChangeTarget>,
    observedKeys: ReadonlyMap<string, string>,
  ): Promise<Map<string, { file: string; target: ExternalChangeTarget }>> {
    const out = new Map<string, { file: string; target: ExternalChangeTarget }>()
    if (!dirTarget.size) return out
    type Candidate = { file: string; name: string; target: ExternalChangeTarget }
    const byNewestName = (a: Candidate, b: Candidate) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)
    const candidates: Candidate[] = []
    const entries = [...dirTarget.entries()]
    const start = this.discoveryDirCursor % entries.length
    const rotated = [...entries.slice(start), ...entries.slice(0, start)]
    const deadlineAt = this.now() + DISCOVERY_TICK_BUDGET_MS
    let dirsScanned = 0
    for (const [dir, target] of rotated) {
      if (dirsScanned >= MAX_DISCOVERY_DIRS_PER_TICK) break
      // Always scan at least one dir per tick; the wall budget bounds the rest.
      if (dirsScanned > 0 && this.now() > deadlineAt) {
        externalWatchTrace('discovery', `tick budget ${DISCOVERY_TICK_BUDGET_MS}ms exhausted after ${dirsScanned} dir(s); rest deferred to next tick`)
        break
      }
      dirsScanned++
      type DirRead = { state: 'ok'; entries: string[] } | { state: 'error' } | { state: 'timeout' }
      const read = await withTimeout<DirRead>(
        readdir(dir).then((entries): DirRead => ({ state: 'ok', entries })).catch((): DirRead => ({ state: 'error' })),
        Math.min(STAT_TIMEOUT_MS, Math.max(1, deadlineAt - this.now())),
        () => ({ state: 'timeout' }),
      )
      if (read.state !== 'ok') {
        externalWatchTrace('discovery', `readdir ${dir} ${read.state}; skipping this tick`)
        continue
      }
      for (const name of read.entries) {
        if (!name.endsWith('.jsonl')) continue
        const file = join(dir, name)
        const key = normalizeSessionFileKey(file)
        if (!key || observedKeys.has(key) || out.has(key)) continue
        candidates.push({ file, name, target })
      }
      if (candidates.length > MAX_DISCOVERY_FILES_PER_TICK) {
        candidates.sort(byNewestName)
        candidates.length = MAX_DISCOVERY_FILES_PER_TICK
      }
    }
    this.discoveryDirCursor = (start + dirsScanned) % entries.length
    // Newest-named first (timestamp-prefixed pi filenames): fresh EP/sub files win the
    // per-tick adoption budget; older leftovers are re-found next tick (or via rows).
    candidates.sort(byNewestName)
    for (const c of candidates.slice(0, MAX_DISCOVERY_FILES_PER_TICK)) {
      const key = normalizeSessionFileKey(c.file)
      if (key) out.set(key, { file: c.file, target: c.target })
    }
    return out
  }

  /**
   * One `readdir` of the (tiny) bridge discovery dir per tick, diffed against the previous
   * tick — appear/vanish is the dir-level ownership signal of spec C. The first tick only
   * seeds the baseline (no flood of "appeared" for every already-running TUI). A missing/
   * unreadable dir reads as empty: every previously seen bridge vanished (TUI closed while
   * the dir was removed, or the dir never existed). Never throws into the poll loop.
   */
  private async pollBridgeDiscovery(timeoutMs: number = STAT_TIMEOUT_MS, emitFullSweep = true): Promise<void> {
    if (!this.bridgeDir) return
    let dir: string | null
    try {
      dir = this.bridgeDir()
    } catch {
      return
    }
    let now: Set<string>
    if (!dir) {
      now = new Set()
    } else {
      try {
      type DirRead = { state: 'ok'; entries: string[] } | { state: 'error' } | { state: 'timeout' }
      const read = await withTimeout<DirRead>(
        readdir(dir).then((entries): DirRead => ({ state: 'ok', entries })).catch((): DirRead => ({ state: 'error' })),
        Math.min(STAT_TIMEOUT_MS, Math.max(1, timeoutMs)),
        () => ({ state: 'timeout' }),
      )
      if (read.state === 'timeout') {
        // Timeout ≠ empty dir: keep the previous baseline and emit no diff this tick
        // (treating it as empty would false-report every bridge as vanished, then
        // appeared again next tick — owner churn and spurious epoch bumps).
        externalWatchTrace('bridge', 'discovery poll timed out; keeping previous baseline, no diff emitted')
        return
      }
      now = read.state === 'ok' ? new Set(read.entries.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length))) : new Set()
      } catch {
        now = new Set()
      }
    }
    const prev = this.bridgeSeen
    this.bridgeSeen = now
    if (emitFullSweep) {
      for (const target of targets) {
        try {
          target.onBridgeDiscoverySweep?.([...now])
        } catch (error) {
          externalWatchTrace('bridge', `onBridgeDiscoverySweep threw: ${String(error).slice(0, 120)}`)
        }
      }
    }
    if (!prev) return
    const appeared: string[] = []
    const vanished: string[] = []
    for (const h of now) if (!prev.has(h)) appeared.push(h)
    for (const h of prev) if (!now.has(h)) vanished.push(h)
    if (!appeared.length && !vanished.length) return
    externalWatchTrace('bridge', `appeared=${appeared.length} vanished=${vanished.length}`)
    for (const target of targets) {
      try {
        target.onBridgeDiscoveryChange?.(appeared, vanished)
      } catch (error) {
        externalWatchTrace('bridge', `onBridgeDiscoveryChange threw: ${String(error).slice(0, 120)}`)
      }
    }
  }

  private stateFor(key: string): FileWatchState {
    let s = this.states.get(key)
    if (!s) {
      s = { lastRereadAt: null }
      this.states.set(key, s)
    }
    return s
  }

  private async stampOf(file: string): Promise<string | null> {
    try {
      const s = await stat(file)
      return `${s.mtimeMs}:${s.size}`
    } catch {
      return null
    }
  }
}

let shared: SessionFileWatcher | null = null

/** App lifetime: start the shared watcher once (main index.ts). */
export function startSessionFileWatcher(
  emit?: (signal: SessionFileChangeSignal) => void,
  bridgeDir?: (() => string | null) | null,
  fastEnabled?: (() => boolean) | null,
): SessionFileWatcher {
  if (!shared) shared = new SessionFileWatcher(emit, Date.now, bridgeDir ?? null, fastEnabled ?? null)
  shared.start()
  return shared
}

export function stopSessionFileWatcher(): void {
  shared?.stop()
  shared = null
}
