#!/usr/bin/env node
// Turn-start perf analyzer (SPEC-2026-12-06-li-worker-turn-start-perf T1/T6).
//
// Parses `[perf]` JSON evidence lines from LiX main.log (electron-log sink) and prints
// baseline statistics per protocol: cold (fork→init-done), warm send stage timings,
// landing cluster wall times (complete windows only), and SDK import phase for the
// T4 paired gate.
//
// Usage:
//   node scripts/analyze-turn-start-perf.mjs [--log <main.log>] [--since "ISO|ms ago"]
//                                            [--out <report.md>] [--json]
//
// Read-only: never mutates the log or the app.

import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

function argValue(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const jsonOut = process.argv.includes('--json')
const outPath = argValue('--out', null)
const sinceArg = argValue('--since', null)
const defaultLog = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'PI-Desktop', 'logs', 'main.log')
const logPath = argValue('--log', defaultLog)

if (!existsSync(logPath)) {
  console.error(`[perf-analyze] log not found: ${logPath}`)
  process.exit(1)
}

const sinceMs = sinceArg
  ? /^\d+$/.test(sinceArg) ? Date.now() - Number(sinceArg) : Date.parse(sinceArg)
  : 0

const raw = readFileSync(logPath, 'utf8')
const events = []
for (const line of raw.split('\n')) {
  const marker = line.indexOf('[perf] ')
  if (marker < 0) continue
  const payload = line.slice(marker + '[perf] '.length).trim()
  if (!payload.startsWith('{')) continue
  try {
    const obj = JSON.parse(payload)
    if (!obj || typeof obj !== 'object') continue
    // Strip the electron-log timestamp prefix shape ("worker" tag already removed by JSON start).
    if (typeof obj.t === 'number' && obj.t >= sinceMs) events.push(obj)
  } catch {
    /* non-JSON perf line — ignore */
  }
}

const median = (arr) => {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : Math.round(((s[mid - 1] + s[mid]) / 2) * 100) / 100
}
const max = (arr) => (arr.length ? Math.max(...arr) : null)
const p90 = (arr) => {
  if (arr.length < 10) return null // spec: p90 only where n >= 10
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)]
}
const round1 = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)

// ── worker-init (SDK import phase + cold init) ───────────────────────────────
const workerInit = events.filter((e) => e.stage === 'worker-init')
const sdkImport = workerInit.map((e) => e.t_sdk_loaded_ms).filter((v) => typeof v === 'number')
const initDone = workerInit.map((e) => e.t_init_done_ms).filter((v) => typeof v === 'number')

// ── host cold path ───────────────────────────────────────────────────────────
const coldInit = events.filter((e) => e.stage === 'cold-init').map((e) => e.t_fork_to_init_done_ms).filter((v) => typeof v === 'number')
const coldLoad = events.filter((e) => e.stage === 'cold-load-session').map((e) => e.t_load_session_ms).filter((v) => typeof v === 'number')

// ── warm send stages (t_set_capabilities / t_send_prompt durations) ──────────
const sendEvents = events.filter((e) => e.stage === 't_send_prompt')
const capsEvents = events.filter((e) => e.stage === 't_set_capabilities')
const loadEvents = events.filter((e) => e.stage === 't_load_session')

// ── warm send: turn.send accepted → first run-started for the session ────────
// Correlate by sessionFile within a 30s window (same host process).
const warmSendGaps = []
const runStarted = events.filter((e) => e.stage === 'run-started')
for (const send of sendEvents) {
  if (!send.sessionFile) continue
  const hit = runStarted
    .filter((r) => r.sessionFile === send.sessionFile && r.t >= send.t && r.t - send.t <= 30_000)
    .sort((a, b) => a.t - b.t)[0]
  if (hit) warmSendGaps.push(hit.t - send.t)
}

// ── landing clusters (complete windows only for wall stats) ──────────────────
const clusters = events.filter((e) => e.stage === 'landing-cluster')
const landingComplete = clusters.filter((c) => c.complete === true).map((c) => c.wallMs).filter((v) => typeof v === 'number')
const landingIncomplete = clusters.filter((c) => c.complete !== true).length

const stats = {
  log: logPath,
  since: sinceMs || null,
  totalPerfEvents: events.length,
  workerInit: {
    n: workerInit.length,
    sdkImportMedianMs: round1(median(sdkImport)),
    sdkImportMaxMs: round1(max(sdkImport)),
    initDoneMedianMs: round1(median(initDone)),
    initDoneMaxMs: round1(max(initDone)),
    // T4 paired gate baseline source: the last N init samples are the paired baseline.
  },
  cold: {
    n: coldInit.length,
    forkToInitDoneMedianMs: round1(median(coldInit)),
    forkToInitDoneMaxMs: round1(max(coldInit)),
    loadSessionMedianMs: round1(median(coldLoad)),
  },
  warmSend: {
    n: sendEvents.length,
    loadSessionMedianMs: round1(median(loadEvents.map((e) => e.durationMs))),
    setCapabilitiesMedianMs: round1(median(capsEvents.map((e) => e.durationMs))),
    sendPromptMedianMs: round1(median(sendEvents.map((e) => e.durationMs))),
    acceptedToRunStartedMedianMs: round1(median(warmSendGaps)),
    acceptedToRunStartedMaxMs: round1(max(warmSendGaps)),
    acceptedToRunStartedP90Ms: round1(p90(warmSendGaps)),
  },
  landing: {
    clusters: clusters.length,
    complete: landingComplete.length,
    incomplete: landingIncomplete,
    wallMedianMs: round1(median(landingComplete)),
    wallMaxMs: round1(max(landingComplete)),
    wallP90Ms: round1(p90(landingComplete)),
  },
}

if (jsonOut) {
  console.log(JSON.stringify(stats, null, 2))
} else {
  console.log(`log: ${stats.log}`)
  console.log(`perf events: ${events.length}`)
  console.log('')
  console.log('worker-init (cold fork boot):')
  console.log(`  samples: ${stats.workerInit.n}`)
  console.log(`  SDK import: median ${stats.workerInit.sdkImportMedianMs}ms / max ${stats.workerInit.sdkImportMaxMs}ms`)
  console.log(`  init done:  median ${stats.workerInit.initDoneMedianMs}ms / max ${stats.workerInit.initDoneMaxMs}ms`)
  console.log('host cold path:')
  console.log(`  fork→init-done: median ${stats.cold.forkToInitDoneMedianMs}ms / max ${stats.cold.forkToInitDoneMaxMs}ms (n=${stats.cold.n})`)
  console.log(`  loadSession:    median ${stats.cold.loadSessionMedianMs}ms`)
  console.log('warm send:')
  console.log(`  samples: ${stats.warmSend.n}`)
  console.log(`  setCapabilities: median ${stats.warmSend.setCapabilitiesMedianMs}ms`)
  console.log(`  sendPrompt:      median ${stats.warmSend.sendPromptMedianMs}ms`)
  console.log(`  accepted→run started: median ${stats.warmSend.acceptedToRunStartedMedianMs}ms / max ${stats.warmSend.acceptedToRunStartedMaxMs}ms / p90 ${stats.warmSend.acceptedToRunStartedP90Ms ?? 'n/a (n<10)'}`)
  console.log('landing:')
  console.log(`  clusters complete ${stats.landing.complete} / incomplete ${stats.landing.incomplete}`)
  console.log(`  wall: median ${stats.landing.wallMedianMs}ms / max ${stats.landing.wallMaxMs}ms / p90 ${stats.landing.wallP90Ms ?? 'n/a (n<10)'}`)
}

if (outPath) {
  const md = [
    '# Turn-start perf — analyzer output',
    '',
    `- Log: \`${logPath}\``,
    `- Perf events: ${events.length}`,
    '',
    '```',
    JSON.stringify(stats, null, 2),
    '```',
    '',
  ].join('\n')
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, md, 'utf8')
  console.log(`\nwritten: ${outPath}`)
}
