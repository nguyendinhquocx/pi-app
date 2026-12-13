import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultSessionDirFor } from './session-list-incremental'

const mocks = vi.hoisted(() => ({
  metaCwd: 'D:\\some\\repo',
}))

vi.mock('./config-store', () => ({
  configStore: {
    get: (key: string) => {
      if (key === 'currentProject') return 'D:\\'
      if (key === 'recentProjects') return ['D:\\']
      return undefined
    },
  },
}))

vi.mock('./worker-manager', () => ({
  workerManager: { cwd: 'D:\\' },
}))

vi.mock('./session-file-meta', () => ({
  readSessionMetaFromFile: vi.fn(async () => ({ cwd: mocks.metaCwd })),
}))

vi.mock('./wsl/runtime-config', () => ({
  getAgentRuntimeConfig: () => ({}),
}))

vi.mock('./sandbox-workspaces', () => ({
  bindSandboxSession: vi.fn(),
  isSandboxWorkspacePath: vi.fn(() => false),
  renameSandboxWorkspace: vi.fn(),
}))

import { authorizeTrustedSessionFile } from './trusted-workspace'

describe('authorizeTrustedSessionFile dir ownership', () => {
  beforeEach(() => {
    mocks.metaCwd = 'D:\\some\\repo'
  })

  it('authorizes a foreign-header session filed in the workspace slug dir (EP/subagent child)', async () => {
    const sessionFile = join(defaultSessionDirFor('D:\\'), 'subagent-tab-implement-x.jsonl')
    const r = await authorizeTrustedSessionFile('D:\\', sessionFile)
    expect(r.ok).toBe(true)
  })

  it('still rejects a foreign-header session filed in another workspace slug dir', async () => {
    const sessionFile = join(defaultSessionDirFor('D:\\other'), 'subagent-tab-implement-x.jsonl')
    const r = await authorizeTrustedSessionFile('D:\\', sessionFile)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('session_workspace_mismatch')
  })

  it('authorizes a matching header cwd as before', async () => {
    mocks.metaCwd = 'D:\\'
    const sessionFile = join(defaultSessionDirFor('D:\\'), 'normal.jsonl')
    const r = await authorizeTrustedSessionFile('D:\\', sessionFile)
    expect(r.ok).toBe(true)
  })
})
