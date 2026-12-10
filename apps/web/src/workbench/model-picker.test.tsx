// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer, type ModelOption } from './Composer'

/**
 * Flat model picker (owner UAT 2026-12-10): no search, no groups, no recents — one row
 * per curated model the host reports, labelled `short-id [provider]`, the current model
 * marked by aria-selected (bold via CSS). A current model outside the curated set still
 * gets its own row so the selection is never invisible.
 */

afterEach(cleanup)
const sessionKey = 'proj/s1.jsonl'

const MODELS: ModelOption[] = [
  { id: 'openai-codex/gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai-codex', group: 'custom' },
  { id: 'zai/glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'zai', group: 'apiKey' },
  { id: 'deepseek/deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', group: 'apiKey' },
  { id: 'antigravity/gemini-4-argon', name: 'Gemini 4 Argon', provider: 'antigravity', group: 'login' },
]

const baseActions = {
  onSend: vi.fn(async () => undefined),
  onAbort: vi.fn(async () => ({ aborted: true })),
  onDequeue: vi.fn(async () => []),
  onFileSearch: vi.fn(async () => []),
  onAttach: vi.fn(async () => ({ path: 'a', name: 'a', size: 1 })),
}

function renderComposer(models: ModelOption[], onSetModel: (id: string) => Promise<void>, current: string | null = MODELS[0].id) {
  render(
    <Composer
      sessionKey={sessionKey}
      running={false}
      queue={{ steering: [], followUp: [] }}
      commands={[]}
      context={null}
      usage={null}
      model={current}
      thinking={null}
      thinkingLevels={[]}
      models={models}
      onSetModel={onSetModel}
      onSetThinking={vi.fn()}
      actions={baseActions}
    />,
  )
}

function openPicker(): void {
  fireEvent.click(screen.getByRole('button', { name: /^Model:/ }))
}

describe('Model picker (flat curated rows)', () => {
  it('shows only the curated models the host reports, labelled short-id [provider], current selected', () => {
    renderComposer(MODELS, vi.fn(async () => undefined))
    openPicker()
    expect(screen.queryByLabelText('Tìm model')).toBeNull()
    const listbox = screen.getByRole('listbox', { name: 'Models' })
    const options = within(listbox).getAllByRole('option')
    expect(options.map((o) => o.getAttribute('data-model-id'))).toEqual([
      'openai-codex/gpt-6-luna',
      'zai/glm-5.3-flash',
      'deepseek/deepseek-flash',
    ])
    expect(options[0].textContent).toContain('gpt-6-luna [openai-codex]')
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    expect(options[1].textContent).toContain('glm-5.3-flash [zai]')
    expect(listbox.textContent).not.toContain('Gần đây')
    expect(screen.getByRole('group', { name: 'Chọn model' })).toBeTruthy()
  })

  it('a current model outside the curated set gets its own selected row on top', () => {
    renderComposer(MODELS, vi.fn(async () => undefined), 'antigravity/gemini-4-argon')
    openPicker()
    const options = within(screen.getByRole('listbox', { name: 'Models' })).getAllByRole('option')
    expect(options[0].getAttribute('data-model-id')).toBe('antigravity/gemini-4-argon')
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    expect(options[0].textContent).toContain('gemini-4-argon [antigravity]')
  })

  it('selection is optimistic: the trigger reflects the pick immediately, before the RPC resolves', async () => {
    let resolveSet: () => void = () => {}
    const onSetModel = vi.fn((id: string) => new Promise<void>((resolve) => { resolveSet = resolve }))
    renderComposer(MODELS, onSetModel)
    openPicker()
    fireEvent.click(screen.getByRole('option', { name: /glm-5\.3-flash \[zai\]/ }))

    expect(screen.queryByRole('listbox', { name: 'Models' })).toBeNull()
    const trigger = screen.getByRole('button', { name: /^Model:/ })
    expect(trigger.textContent).toContain('GLM 5.3 Flash')
    expect(trigger.getAttribute('aria-busy')).toBe('true')
    await waitFor(() => expect(onSetModel).toHaveBeenCalledWith('zai/glm-5.3-flash'))

    resolveSet()
    await waitFor(() => expect(trigger.getAttribute('aria-busy')).toBe('false'))
    expect(trigger.textContent).toContain('GLM 5.3 Flash')
  })

  it('Escape closes the popover and returns focus to the trigger', () => {
    renderComposer(MODELS, vi.fn(async () => undefined))
    openPicker()
    const popover = screen.getByRole('group', { name: 'Chọn model' })
    popover.focus()
    fireEvent.keyDown(popover, { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Models' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Model:/ }))
  })

  it('keyboard: ArrowDown moves the active row, Enter picks it', async () => {
    const onSetModel = vi.fn(async () => undefined)
    renderComposer(MODELS, onSetModel)
    openPicker()
    const listbox = screen.getByRole('listbox', { name: 'Models' })
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    expect(listbox.getAttribute('aria-activedescendant')).toBe('model-opt-1')
    fireEvent.keyDown(listbox, { key: 'Enter' })
    await waitFor(() => expect(onSetModel).toHaveBeenCalledWith('zai/glm-5.3-flash'))
  })

  it('Enter on a focused option picks that option, not the stale active row', async () => {
    const onSetModel = vi.fn(async () => undefined)
    renderComposer(MODELS, onSetModel)
    openPicker()
    const option = screen.getByRole('option', { name: /deepseek-flash \[deepseek\]/ })
    fireEvent.focus(option)
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Models' }), { key: 'Enter' })
    await waitFor(() => expect(onSetModel).toHaveBeenCalledWith('deepseek/deepseek-flash'))
  })

  it('a second pick is ignored while the first model.set is in flight', async () => {
    let resolveSet: () => void = () => {}
    const onSetModel = vi.fn((id: string) => new Promise<void>((resolve) => { resolveSet = resolve }))
    renderComposer(MODELS, onSetModel)
    openPicker()
    fireEvent.click(screen.getByRole('option', { name: /glm-5\.3-flash/ }))
    openPicker()
    fireEvent.click(screen.getByRole('option', { name: /deepseek-flash/ }))
    expect(onSetModel).toHaveBeenCalledTimes(1)
    expect(onSetModel).toHaveBeenCalledWith('zai/glm-5.3-flash')
    resolveSet()
  })

  it('a failed model.set rolls the optimistic pick back and surfaces the error', async () => {
    const onSetModel = vi.fn(async () => { throw new Error('host từ chối') })
    renderComposer(MODELS, onSetModel)
    openPicker()
    fireEvent.click(screen.getByRole('option', { name: /deepseek-flash \[deepseek\]/ }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('host từ chối'))
    expect(screen.getByRole('button', { name: /^Model:/ }).textContent).toContain('GPT-6 Luna')
  })
})
