import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The bootstrap module runs enableCompileCache() at import time; status depends on the
// Node runtime + env, so we assert contract shapes rather than one fixed value.
vi.mock('./desktop-widget-host', () => ({
  createDesktopWidgetHost: () => ({ dispose: vi.fn(), reconstructFromBranch: vi.fn() }),
}))

beforeEach(() => {
  delete process.env.LIX_DISABLE_COMPILE_CACHE
})
afterEach(() => {
  delete process.env.LIX_DISABLE_COMPILE_CACHE
  vi.resetModules()
})

describe('worker compile-cache bootstrap (SPEC T4)', () => {
  it('reports a known status without NODE_COMPILE_CACHE (Node builtin enable)', async () => {
    vi.resetModules()
    const mod = await import('../worker-compile-cache.js')
    expect(['on', 'already-on', 'off', 'failed']).toContain(mod.compileCacheStatus())
    if (mod.compileCacheStatus() === 'failed') expect(mod.compileCacheDirectory()).toBeNull()
  })

  it('kill-switch keeps the status off', async () => {
    process.env.LIX_DISABLE_COMPILE_CACHE = '1'
    vi.resetModules()
    const mod = await import('../worker-compile-cache.js')
    expect(mod.compileCacheStatus()).toBe('off')
    expect(mod.compileCacheDirectory()).toBeNull()
  })
})
