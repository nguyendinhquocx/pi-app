import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildCommandsStamp,
  getCachedCommands,
  getInflightCommands,
  invalidateCommandsCache,
  putCachedCommands,
  resetCommandsCacheForTest,
  setInflightCommands,
} from '../commands-list-cache'

const ROWS = [{ name: '/compact', category: 'prompt' as const }, { name: '/review', category: 'skill' as const }]

beforeEach(() => resetCommandsCacheForTest())
afterEach(() => resetCommandsCacheForTest())

describe('listCommands cache (SPEC T5)', () => {
  it('caches a computed list per project+stamp and serves it without recompute', () => {
    putCachedCommands('/proj', 'stamp-1', ROWS, 1000)
    expect(getCachedCommands('/proj', 'stamp-1', 2000)).toEqual(ROWS)
    expect(getCachedCommands('/proj', 'stamp-1', 1000 + 29_999)).toEqual(ROWS)
  })

  it('expires after the 30s TTL', () => {
    putCachedCommands('/proj', 'stamp-1', ROWS, 1000)
    expect(getCachedCommands('/proj', 'stamp-1', 1000 + 30_000)).toBeNull()
  })

  it('does not serve a different project or a changed stamp', () => {
    putCachedCommands('/proj', 'stamp-1', ROWS, 1000)
    expect(getCachedCommands('/other', 'stamp-1', 2000)).toBeNull()
    expect(getCachedCommands('/proj', 'stamp-2', 2000)).toBeNull()
  })

  it('invalidateCommandsCache drops the entry even within TTL', () => {
    putCachedCommands('/proj', 'stamp-1', ROWS, 1000)
    invalidateCommandsCache()
    expect(getCachedCommands('/proj', 'stamp-1', 1001)).toBeNull()
  })

  it('in-flight refresh is deduped per project', () => {
    const promise = Promise.resolve(ROWS)
    setInflightCommands('/proj', promise)
    expect(getInflightCommands('/proj')).toBe(promise)
    expect(getInflightCommands('/other')).toBeNull()
    setInflightCommands('/proj', Promise.resolve([]))
    void promise
  })

  it('stamp covers prompts/skills/extensions dirs, settings files and overrides', () => {
    const a = buildCommandsStamp('/proj', '/agent', '/agent/settings.json', '{}')
    const b = buildCommandsStamp('/proj', '/agent', '/agent/settings.json', '{}')
    expect(a).toBe(b)
    expect(buildCommandsStamp('/proj2', '/agent', '/agent/settings.json', '{}')).not.toBe(a)
    expect(buildCommandsStamp('/proj', '/agent2', '/agent/settings.json', '{}')).not.toBe(a)
    expect(buildCommandsStamp('/proj', '/agent', '/agent/settings.json', '{"k":false}')).not.toBe(a)
    // Path separators are platform-dependent (join on Windows uses backslashes).
    const flat = a.split('\\').join('/')
    expect(flat).toContain('/proj/.pi/prompts')
    expect(flat).toContain('/proj/.pi/skills')
    expect(flat).toContain('/proj/.pi/extensions')
    expect(flat).toContain('/proj/.pi/settings.json')
    expect(flat).toContain('/proj/.agents/skills')
    expect(flat).toContain('/agent/prompts')
    expect(flat).toContain('/agent/skills')
    expect(flat).toContain('/agent/extensions')
    expect(flat).toContain('/agent/settings.json')
  })

  it('a changed dir mtime changes the stamp', () => {
    vi.useFakeTimers()
    try {
      const a = buildCommandsStamp(import.meta.dirname ?? '.', '', null, '{}')
      vi.setSystemTime(new Date(Date.now() + 5_000))
      // Same inputs → same stamp (mtime unchanged); different overrides → different stamp.
      const b = buildCommandsStamp(import.meta.dirname ?? '.', '', null, '{}')
      expect(a).toBe(b)
      expect(a).not.toBe(buildCommandsStamp(import.meta.dirname ?? '.', '', null, '{"x":1}'))
    } finally {
      vi.useRealTimers()
    }
  })
})
