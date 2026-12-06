import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The bootstrap module runs enableCompileCache() at import time; status depends on the
// Node runtime + env, so we assert contract shapes rather than one fixed value.
vi.mock('./desktop-widget-host', () => ({
  createDesktopWidgetHost: () => ({ dispose: vi.fn(), reconstructFromBranch: vi.fn() }),
}))

let cacheDir: string

beforeEach(() => {
  delete process.env.LIX_DISABLE_COMPILE_CACHE
  delete process.env.NODE_COMPILE_CACHE
  cacheDir = mkdtempSync(join(tmpdir(), 'lix-compile-cache-node-'))
})
afterEach(() => {
  delete process.env.LIX_DISABLE_COMPILE_CACHE
  delete process.env.NODE_COMPILE_CACHE
  try {
    rmSync(cacheDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  vi.resetModules()
})

describe('worker compile-cache bootstrap (SPEC T4)', () => {
  it('with NODE_COMPILE_CACHE set, the module reports a known enabled/failed status', async () => {
    process.env.NODE_COMPILE_CACHE = cacheDir
    vi.resetModules()
    const mod = await import('../worker-compile-cache.js')
    expect(['on', 'failed']).toContain(mod.compileCacheStatus())
    if (mod.compileCacheStatus() === 'failed') expect(mod.compileCacheDirectory()).toBeNull()
    else expect(typeof mod.compileCacheDirectory()).toBe('string')
    // Directory may be the env dir OR a sticky default from an earlier enableCompileCache
    // call in the same process (Node keeps the first enable per process) — both are 'on'.
  })

  it('without NODE_COMPILE_CACHE the status is honestly off (no FAILED false alarm)', async () => {
    vi.resetModules()
    const mod = await import('../worker-compile-cache.js')
    expect(mod.compileCacheStatus()).toBe('off')
    expect(mod.compileCacheDirectory()).toBeNull()
  })

  it('kill-switch keeps the status off even with a cache dir present', async () => {
    process.env.NODE_COMPILE_CACHE = cacheDir
    process.env.LIX_DISABLE_COMPILE_CACHE = '1'
    vi.resetModules()
    const mod = await import('../worker-compile-cache.js')
    expect(mod.compileCacheStatus()).toBe('off')
    expect(mod.compileCacheDirectory()).toBeNull()
  })

  it('maps Node compileCacheStatus constants correctly (review P2: 0 is FAILED, not enabled)', async () => {
    vi.resetModules()
    const mod = await import('../worker-compile-cache.js')
    expect(mod.mapCompileCacheStatus(1)).toBe('on')
    expect(mod.mapCompileCacheStatus(2)).toBe('off')
    expect(mod.mapCompileCacheStatus(0)).toBe('failed')
    expect(mod.mapCompileCacheStatus(undefined)).toBe('failed')
  })

  it('the module never touches a named static import of enableCompileCache (node <22.8 safe)', async () => {
    // Regression guard (self-review P2): the module must resolve the API via createRequire
    // optional lookup, NOT a static named import that crashes the ESM link on old nodes.
    vi.resetModules()
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const { dirname, join } = await import('node:path')
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'worker-compile-cache.ts'), 'utf8')
    expect(source).not.toMatch(/import\s*\{[^}]*enableCompileCache[^}]*\}\s*from\s*['"]node:module['"]/)
    expect(source).toContain('createRequire')
  })
})
