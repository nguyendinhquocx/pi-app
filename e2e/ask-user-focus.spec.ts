import { expect, test } from '@playwright/test'
import type { Server } from 'node:http'
import { listen, launchAgentApp, startScriptedModel, type AgentApp } from './helpers/scripted-agent'

let modelServer: Server
let modelPort = 0
let agent: AgentApp

const sessionKey = 'C:/sessions/e2e-tui-ask.jsonl'
const requestId = 'e2e-tui-ask-1'
const questions = [
  { question: 'Database?', header: 'Storage', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
  { question: 'Features?', header: 'Scope', multiSelect: true, options: [{ label: 'Auth' }, { label: 'Search' }] },
]

type E2EBridge = {
  useUIStore: {
    setState: (patch: { historySessionFile: string; currentSessionId: string }) => void
  }
  useExtensionUIStore: {
    getState: () => {
      setActivePending: (pending: {
        id: string
        method: 'ask_user_question'
        source: 'tui-owner'
        schemaVersion: 1
        sessionKey: string
        sessionFile: string
        questions: typeof questions
      }) => void
      suspendTuiActive: () => void
      getTuiSubmission: (sessionKey: string, requestId: string) => { submissionId?: string } | undefined
    }
  }
  ipcClient: { invoke: (method: string, request?: unknown) => Promise<unknown> }
}

async function seedTuiAsk(deferred: boolean, askQuestions = questions): Promise<void> {
  await agent.win.evaluate(({ sessionKey, requestId, questions, deferred }) => {
    const e2e = (window as unknown as { __piE2E: E2EBridge }).__piE2E
    e2e.useUIStore.setState({ historySessionFile: sessionKey, currentSessionId: 'e2e-session' })
    const store = e2e.useExtensionUIStore.getState()
    store.setActivePending({
      id: requestId,
      method: 'ask_user_question',
      source: 'tui-owner',
      schemaVersion: 1,
      sessionKey,
      sessionFile: sessionKey,
      questions,
    })
    if (deferred) store.suspendTuiActive()
  }, { sessionKey, requestId, questions: askQuestions, deferred })
}

test.describe('TUI-owned ask_user desktop focus and lifecycle', () => {
  test.beforeAll(async () => {
    modelServer = startScriptedModel(() => ({ text: 'ready' }), [])
    modelPort = await listen(modelServer)
  })

  test.beforeEach(async () => {
    agent = await launchAgentApp(modelPort, { language: 'en' })
  })

  test.afterEach(async () => {
    await agent?.close()
  })

  test.afterAll(async () => {
    await new Promise<void>((resolve) => modelServer?.close(() => resolve()))
  })

  test('reopens a deferred dirty draft, restores Escape focus and preserves outside-click target focus', async () => {
    await seedTuiAsk(true)
    const reopen = agent.win.getByRole('button', { name: 'Continue' })
    await reopen.click()
    const dialog = agent.win.getByRole('dialog', { name: 'Database?' })
    await expect(dialog).toBeVisible()
    await expect(agent.win.getByRole('radio', { name: 'SQLite' })).toBeFocused()

    await agent.win.keyboard.press('Tab')
    await expect(agent.win.getByRole('radio', { name: 'Postgres' })).toBeFocused()
    await agent.win.getByRole('radio', { name: 'SQLite' }).click()
    await expect(agent.win.getByRole('heading', { name: 'Features?' })).toBeVisible()
    await agent.win.getByRole('checkbox', { name: 'Auth' }).click()
    const note = agent.win.getByRole('textbox', { name: 'Scope Feedback (optional)' })
    await note.fill('Keep the auth scope')

    await agent.win.keyboard.press('Escape')
    await expect(agent.win.getByRole('dialog')).toHaveCount(0)
    await expect(reopen).toBeFocused()

    await reopen.click()
    await expect(agent.win.getByRole('radio', { name: 'SQLite' })).toHaveAttribute('aria-checked', 'true')
    await agent.win.getByRole('button', { name: 'Next' }).click()
    await expect(agent.win.getByRole('textbox', { name: 'Scope Feedback (optional)' })).toHaveValue('Keep the auth scope')

    await agent.win.evaluate(() => {
      const target = document.createElement('button')
      target.type = 'button'
      target.textContent = 'Outside focus target'
      target.dataset.testid = 'outside-focus-target'
      target.style.position = 'fixed'
      target.style.left = '8px'
      target.style.top = '8px'
      target.style.zIndex = '99'
      document.body.appendChild(target)
    })
    const clickTargetIsBehindDialog = await agent.win.evaluate(() =>
      document.elementsFromPoint(24, 24).some((element) => element.closest('[data-testid="outside-focus-target"]')),
    )
    expect(clickTargetIsBehindDialog).toBe(true)
    await agent.win.mouse.click(24, 24)
    await expect(agent.win.getByRole('dialog')).toHaveCount(0)
    await expect(agent.win.getByRole('button', { name: 'Outside focus target' })).toBeFocused()
  })

  test('does not dismiss or edit a submitting/unknown payload; Retry keeps its submission ID', async () => {
    await seedTuiAsk(true, [questions[0]])
    await agent.win.getByRole('button', { name: 'Continue' }).click()
    await agent.win.evaluate(() => {
      const e2e = (window as unknown as { __piE2E: E2EBridge }).__piE2E
      const w = window as unknown as { __resolveAskSubmit?: (value: unknown) => void }
      e2e.ipcClient.invoke = (method: string) => {
        if (method === 'extension.respondUI') return new Promise((resolve) => { w.__resolveAskSubmit = resolve })
        return Promise.resolve({ ok: true, accepted: true })
      }
    })
    await expect(agent.win.getByRole('dialog', { name: 'Database?' })).toBeVisible()
    const choice = agent.win.getByRole('radio', { name: 'SQLite' })
    await expect(choice).toBeFocused()
    await agent.win.keyboard.press('Enter')
    const submit = agent.win.getByRole('button', { name: 'Submit' })
    await expect(submit).toBeFocused()
    await agent.win.keyboard.press('Enter')
    const dialog = agent.win.getByRole('dialog', { name: 'Database?' })
    await expect(dialog).toHaveAttribute('aria-busy', 'true')
    await expect(agent.win.getByRole('radio', { name: 'SQLite' })).toBeDisabled()
    await agent.win.keyboard.press('Escape')
    await expect(dialog).toBeVisible()

    await agent.win.evaluate(() => {
      const w = window as unknown as { __resolveAskSubmit?: (value: unknown) => void }
      w.__resolveAskSubmit?.({ ok: false })
    })
    const retry = agent.win.getByRole('button', { name: 'Retry' })
    await expect(retry).toBeEnabled()
    await expect(dialog).toBeVisible()
    await expect(agent.win.getByRole('radio', { name: 'SQLite' })).toBeDisabled()
    const firstSubmissionId = await agent.win.evaluate(({ sessionKey, requestId }) => {
      const e2e = (window as unknown as { __piE2E: E2EBridge }).__piE2E
      return e2e.useExtensionUIStore.getState().getTuiSubmission(sessionKey, requestId)?.submissionId
    }, { sessionKey, requestId })

    await retry.click()
    await expect(agent.win.getByRole('button', { name: 'Saving…' })).toBeVisible()
    const retrySubmissionId = await agent.win.evaluate(({ sessionKey, requestId }) => {
      const e2e = (window as unknown as { __piE2E: E2EBridge }).__piE2E
      return e2e.useExtensionUIStore.getState().getTuiSubmission(sessionKey, requestId)?.submissionId
    }, { sessionKey, requestId })
    expect(retrySubmissionId).toBe(firstSubmissionId)
    await expect(dialog).toBeVisible()
  })
})
