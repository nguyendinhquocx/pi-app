// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { LAST_SESSIONS_KEY, forgetLastSession, loadLastSessions, rememberLastSession } from './workbench-store'

/**
 * Owner UAT 2026-12-10: the last session per host is remembered device-locally so a
 * reload reopens it (mirrors the li-web-last-host memory).
 */

beforeEach(() => {
  localStorage.clear()
})

describe('last-session memory', () => {
  it('remembers the latest session per host without clobbering other hosts', () => {
    rememberLastSession('h1', 'p1/a.jsonl')
    rememberLastSession('h2', 'p2/b.jsonl')
    rememberLastSession('h1', 'p1/c.jsonl')
    expect(loadLastSessions()).toEqual({ h1: 'p1/c.jsonl', h2: 'p2/b.jsonl' })
  })

  it('forget removes only the matching host entry', () => {
    rememberLastSession('h1', 'p1/a.jsonl')
    rememberLastSession('h2', 'p2/b.jsonl')
    forgetLastSession('h1', 'p1/other.jsonl')
    expect(loadLastSessions()).toEqual({ h1: 'p1/a.jsonl', h2: 'p2/b.jsonl' })
    forgetLastSession('h1', 'p1/a.jsonl')
    expect(loadLastSessions()).toEqual({ h2: 'p2/b.jsonl' })
    forgetLastSession('h2')
    expect(loadLastSessions()).toEqual({})
  })

  it('corrupt storage reads as empty instead of throwing', () => {
    localStorage.setItem(LAST_SESSIONS_KEY, '{nope')
    expect(loadLastSessions()).toEqual({})
    localStorage.setItem(LAST_SESSIONS_KEY, JSON.stringify({ h1: 42, h2: 'p2/b.jsonl' }))
    expect(loadLastSessions()).toEqual({ h2: 'p2/b.jsonl' })
  })
})
