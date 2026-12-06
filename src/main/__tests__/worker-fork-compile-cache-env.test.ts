import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const fork = vi.fn(() => ({
    pid: 4242,
    postMessage: vi.fn(),
    on: vi.fn(),
    stdout: null,
    stderr: null,
    kill: vi.fn(),
  }))
  return { fork, userData: '' }
})

vi.mock('electron', () => ({
  utilityProcess: { fork: mocks.fork },
  app: { getPath: () => mocks.userData },
}))
vi.mock('electron-log', () => ({ default: { info: vi.fn() } }))
vi.mock('../sdk-loader', () => ({
  resolveActiveSdk: () => ({ kind: 'builtin', entryPath: null }),
}))
vi.mock('../wsl/runtime-config', () => ({
  getAgentRuntimeConfig: () => ({ mode: 'host', distro: null }),
  isWslRuntimeActive: () => false,
}))
vi.mock('../utility-entry-path', () => ({
  resolveUtilityEntry: () => join(mocks.userData, 'worker.mjs'),
}))

async function importPool() {
  return import('../worker-manager-pool')
}

beforeEach(() => {
  mocks.fork.mockClear()
  delete process.env.LIX_DISABLE_COMPILE_CACHE
  if (!mocks.userData) mocks.userData = mkdtempSync(join(tmpdir(), 'lix-compile-cache-'))
})
afterEach(() => {
  delete process.env.LIX_DISABLE_COMPILE_CACHE
  if (mocks.userData) {
    try {
      rmSync(mocks.userData, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    mocks.userData = ''
  }
})

describe('SPEC T4 worker fork env carries NODE_COMPILE_CACHE', () => {
  it('fork env includes NODE_COMPILE_CACHE under userData without mutating process.env', async () => {
    const pool = await importPool()
    const { slot, init } = await pool.forkWorkerForCwd('/workspace', { poolKey: 'ws:/workspace', sessionFile: null })
    expect(mocks.fork).toHaveBeenCalledTimes(1)
    const [, , options] = mocks.fork.mock.calls[0] as unknown as [string, unknown[], { env?: Record<string, string> }]
    expect(options.env?.NODE_COMPILE_CACHE).toBe(join(mocks.userData, 'v8-compile-cache'))
    expect(existsSync(join(mocks.userData, 'v8-compile-cache'))).toBe(true)
    // The main process env is never mutated.
    expect(process.env.NODE_COMPILE_CACHE).toBeUndefined()
    expect(slot).toBeTruthy()
    void init
  })

  it('kill-switch LIX_DISABLE_COMPILE_CACHE=1 forks without the cache env', async () => {
    process.env.LIX_DISABLE_COMPILE_CACHE = '1'
    vi.resetModules()
    const pool = await importPool()
    await pool.forkWorkerForCwd('/workspace', { poolKey: 'ws:/workspace', sessionFile: null })
    const [, , options] = mocks.fork.mock.calls[0] as unknown as [string, unknown[], { env?: Record<string, string> }]
    expect(options.env).toBeUndefined()
    vi.resetModules()
  })
})
