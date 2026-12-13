import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ThinkingPicker } from './thinking-picker'
import { useUIStore } from '@renderer/stores/ui-store'

vi.mock('@renderer/lib/ipc-client', () => ({
  ipcClient: { invoke: vi.fn(async () => ({})) },
}))

beforeEach(() => {
  useUIStore.setState({
    thinkingPickerOpen: true,
    historySessionFile: 'C:/sessions/one.jsonl',
    viewSessionKey: 'C:/sessions/one.jsonl',
    runState: {
      ...useUIStore.getState().runState,
      model: 'openai/gpt-new',
      thinkingLevel: 'medium',
      availableThinkingLevels: undefined,
    },
  })
})

describe('ThinkingPicker (flat level list)', () => {
  it('Tab focus syncs the active level so Enter applies the focused level', async () => {
    render(<ThinkingPicker />)

    // Rows are the only plain buttons (the binding control is a switch):
    // off, minimal, low, medium, high, xhigh, max.
    const rows = await screen.findAllByRole('button')
    expect(rows).toHaveLength(7)
    fireEvent.focus(rows[4]) // high
    fireEvent.keyDown(rows[4], { key: 'Enter' })

    expect(useUIStore.getState().thinkingPickerOpen).toBe(false)
    expect(useUIStore.getState().runState.thinkingLevel).toBe('high')
  })
})
