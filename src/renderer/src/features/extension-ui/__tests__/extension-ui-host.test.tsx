import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import i18n from '@renderer/lib/i18n'
import { useExtensionUIStore } from '@renderer/stores/extension-ui-store'
import { ExtensionUIHost } from '../extension-ui-host'
import { loadDrafts } from '../questionnaire-model'

const invoke = vi.fn(async (..._args: unknown[]) => ({}))
vi.mock('@renderer/lib/ipc-client', () => ({ ipcClient: { invoke: (...args: unknown[]) => invoke(...args) } }))

beforeAll(async () => {
  await i18n.changeLanguage('en')
})
afterEach(() => {
  act(() => useExtensionUIStore.setState({ activePending: null, suspended: null, tuiSuspended: {}, tuiSubmissions: {} }))
  invoke.mockReset()
  invoke.mockResolvedValue({})
})

const responses = () => invoke.mock.calls.filter((call) => call[0] === 'extension.respondUI').map((call) => call[1])

describe('ExtensionUIHost', () => {
  it('starts every input request empty, focused, and submits on Enter', () => {
    render(<ExtensionUIHost />)
    act(() => useExtensionUIStore.setState({ activePending: { id: 'a', method: 'input', title: 'Name?' } }))
    const first = screen.getByRole('textbox')
    expect(first).toHaveFocus()
    fireEvent.change(first, { target: { value: 'draft' } })

    act(() => useExtensionUIStore.setState({ activePending: { id: 'b', method: 'input', title: 'Branch?' } }))
    const second = screen.getByRole('textbox')
    expect(second).toHaveValue('')
    fireEvent.change(second, { target: { value: 'main' } })
    fireEvent.submit(second.closest('form')!)
    expect(responses()).toEqual([{ id: 'b', value: 'main' }])
  })

  it('picks a select option with its number key', () => {
    render(<ExtensionUIHost />)
    act(() => useExtensionUIStore.setState({ activePending: { id: 's', method: 'select', title: 'Mode', options: ['fast', 'safe', 'off'] } }))
    expect(screen.getByRole('option', { name: /fast/ })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('listbox'), { key: '2' })
    expect(responses()).toEqual([{ id: 's', value: 'safe' }])
  })

  it('keeps a TUI-owned form mounted while submit is pending and closes only on accepted ack', async () => {
    let resolveInvoke: ((value: { ok: boolean; accepted: boolean; status: string }) => void) | undefined
    invoke.mockImplementation(() => new Promise((resolve) => { resolveInvoke = resolve }))
    const sessionKey = '/sessions/tui.jsonl'
    act(() => useExtensionUIStore.setState({
      activePending: {
        id: 'tui-submit', method: 'ask_user_question', source: 'tui-owner', schemaVersion: 1,
        sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
      },
    }))
    render(<ExtensionUIHost />)
    fireEvent.click(screen.getByRole('radio', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'true')
    expect(useExtensionUIStore.getState().activePending?.id).toBe('tui-submit')
    expect(invoke).toHaveBeenCalledWith('extension.respondUI', expect.objectContaining({
      id: 'tui-submit', sessionKey, source: 'tui-owner',
      result: { cancelled: false, answers: [{ questionIndex: 0, kind: 'option', value: 'SQLite' }] },
    }))

    await act(async () => { resolveInvoke?.({ ok: true, accepted: true, status: 'accepted' }) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useExtensionUIStore.getState().activePending).toBeNull()
  })

  it('returns a rejected TUI submission to OPEN and retains the answer draft', async () => {
    invoke.mockResolvedValue({ ok: true, accepted: false, status: 'invalid_result' })
    const sessionKey = '/sessions/tui-reject.jsonl'
    act(() => useExtensionUIStore.setState({
      activePending: {
        id: 'tui-reject', method: 'ask_user_question', source: 'tui-owner', schemaVersion: 1,
        sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
      },
    }))
    render(<ExtensionUIHost />)
    fireEvent.click(screen.getByRole('radio', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(useExtensionUIStore.getState().getTuiSubmission(sessionKey, 'tui-reject')?.phase).toBe('OPEN'))
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(screen.getByRole('radio', { name: 'SQLite' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'SQLite' })).toBeEnabled()
    const first = useExtensionUIStore.getState().getTuiSubmission(sessionKey, 'tui-reject')

    fireEvent.click(screen.getByRole('radio', { name: /Other/ }))
    fireEvent.change(screen.getByPlaceholderText('Type your answer'), { target: { value: 'Postgres' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(invoke.mock.calls.filter(([method]) => method === 'extension.respondUI')).toHaveLength(2))
    const edited = useExtensionUIStore.getState().getTuiSubmission(sessionKey, 'tui-reject')
    expect(edited?.submissionId).not.toBe(first?.submissionId)
    expect(edited?.result).toMatchObject({ answers: [{ questionIndex: 0, kind: 'custom', text: 'Postgres' }] })
  })

  it('keeps rate-limited TUI forms open and honors retryAfterMs', async () => {
    invoke.mockResolvedValue({ ok: true, accepted: false, status: 'rate_limited', retryAfterMs: 5000 })
    const sessionKey = '/sessions/tui-rate-limit.jsonl'
    act(() => useExtensionUIStore.setState({
      activePending: {
        id: 'tui-rate-limit', method: 'ask_user_question', source: 'tui-owner', schemaVersion: 1,
        sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
      },
    }))
    render(<ExtensionUIHost />)
    fireEvent.click(screen.getByRole('radio', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(useExtensionUIStore.getState().getTuiSubmission(sessionKey, 'tui-rate-limit')?.phase).toBe('OPEN'))
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' })
    expect(invoke.mock.calls.filter(([method]) => method === 'extension.respondUI')).toHaveLength(1)
    expect(invoke).toHaveBeenCalledWith('extension.respondUI', expect.objectContaining({
      id: 'tui-rate-limit', submissionId: expect.any(String),
    }))
  })

  it('freezes an UNKNOWN TUI submission and keeps the exact submission id for retry', async () => {
    invoke.mockRejectedValue(new Error('IPC disconnected'))
    const sessionKey = '/sessions/tui-unknown.jsonl'
    act(() => useExtensionUIStore.setState({
      activePending: {
        id: 'tui-unknown', method: 'ask_user_question', source: 'tui-owner', schemaVersion: 1,
        sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
      },
    }))
    render(<ExtensionUIHost />)
    fireEvent.click(screen.getByRole('radio', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(useExtensionUIStore.getState().getTuiSubmission(sessionKey, 'tui-unknown')?.phase).toBe('UNKNOWN'))
    const first = useExtensionUIStore.getState().getTuiSubmission(sessionKey, 'tui-unknown')
    expect(screen.getByRole('radio', { name: 'SQLite' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(invoke.mock.calls.filter(([method]) => method === 'extension.respondUI')).toHaveLength(2))
    const retry = useExtensionUIStore.getState().getTuiSubmission(sessionKey, 'tui-unknown')
    expect(retry?.submissionId).toBe(first?.submissionId)
    expect(retry?.result).toEqual(first?.result)
  })

  it('treats not_owner as terminal and retains the local draft', async () => {
    invoke.mockResolvedValue({ ok: true, accepted: false, status: 'not_owner' })
    const sessionKey = '/sessions/tui-not-owner.jsonl'
    act(() => useExtensionUIStore.setState({
      activePending: {
        id: 'tui-not-owner', method: 'ask_user_question', source: 'tui-owner', schemaVersion: 1,
        sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
      },
    }))
    render(<ExtensionUIHost />)
    fireEvent.click(screen.getByRole('radio', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(useExtensionUIStore.getState().activePending).toBeNull())
    expect(loadDrafts('tui-not-owner', 1)[0].selected).toEqual(['SQLite'])
  })

  it('cancels a dirty TUI form only after confirming and retains state until accepted', async () => {
    invoke.mockResolvedValue({ ok: true, accepted: true, status: 'accepted' })
    const sessionKey = '/sessions/tui-cancel.jsonl'
    act(() => useExtensionUIStore.setState({
      activePending: {
        id: 'tui-cancel', method: 'ask_user_question', source: 'tui-owner', schemaVersion: 1,
        sessionKey, sessionFile: sessionKey, questions: [{ question: 'Database?', options: [{ label: 'SQLite' }] }],
      },
    }))
    render(<ExtensionUIHost />)
    fireEvent.click(screen.getByRole('radio', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel (notify extension)' }))
    expect(screen.getByRole('alertdialog')).toBeVisible()
    fireEvent.click(screen.getByRole('alertdialog').querySelector('button:last-child')!)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('extension.cancelUI', expect.objectContaining({
      id: 'tui-cancel', sessionKey, source: 'tui-owner', submissionId: expect.any(String),
    })))
    await waitFor(() => expect(useExtensionUIStore.getState().activePending).toBeNull())
  })

  it('focuses Yes in a confirm dialog and keeps the message readable', () => {
    render(<ExtensionUIHost />)
    act(() => useExtensionUIStore.setState({ activePending: { id: 'c', method: 'confirm', title: 'Delete?', message: 'Remove 3 files' } }))
    expect(screen.getByRole('button', { name: 'Yes' })).toHaveFocus()
    expect(screen.getByRole('dialog', { name: 'Delete?' })).toHaveTextContent('Remove 3 files')
    fireEvent.click(screen.getByRole('button', { name: 'No' }))
    expect(responses()).toEqual([{ id: 'c', confirmed: false }])
  })
})
