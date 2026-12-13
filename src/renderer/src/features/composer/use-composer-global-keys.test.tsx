import { cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useComposerGlobalKeys } from './use-composer-global-keys'

let editor: HTMLElement

function mountEditor(contentEditable = 'true'): void {
  document.body.innerHTML = `<div data-composer-root><div class="rich-input" contenteditable="${contentEditable}"></div></div>`
  editor = document.querySelector('.rich-input') as HTMLElement
}

beforeEach(() => {
  mountEditor()
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('useComposerGlobalKeys (batch 4D)', () => {
  it('types a printable key pressed on the page body into the composer and focuses it', () => {
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(editor.textContent).toBe('a')
    expect(document.activeElement).toBe(editor)
  })

  it("types '/' globally so the slash menu can open through the normal input path", () => {
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(document.body, { key: '/' })
    expect(editor.textContent).toBe('/')
    // insertTextAtCursor dispatches a bubbling input event; the rich-input syncs draft
    // (and slash detection) from it — the same signal native typing produces.
  })

  it('ignores modifier chords and non-printable keys', () => {
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true })
    fireEvent.keyDown(document.body, { key: 'a', metaKey: true })
    fireEvent.keyDown(document.body, { key: 'a', altKey: true })
    fireEvent.keyDown(document.body, { key: 'Enter' })
    fireEvent.keyDown(document.body, { key: 'Backspace' })
    fireEvent.keyDown(document.body, { key: 'ArrowDown' })
    expect(editor.textContent).toBe('')
  })

  it('does not steal keys while another input is focused', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(input, { key: 'x' })
    expect(editor.textContent).toBe('')
  })

  it('does not steal keys while the composer itself is focused (native path, no double insert)', () => {
    editor.focus()
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(editor, { key: 'y' })
    // jsdom performs no native editing on synthetic keydown; the assertion here is
    // that the global handler did NOT insert (in a real browser the native path types once).
    expect(editor.textContent).toBe('')
  })

  it('does not steal keys while an editable (contentEditable) surface is focused', () => {
    const other = document.createElement('div')
    other.setAttribute('contenteditable', 'true')
    other.tabIndex = 0
    document.body.appendChild(other)
    other.focus()
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(other, { key: 'z' })
    expect(other.textContent).toBe('')
    expect(editor.textContent).toBe('')
  })

  it('does not steal keys while a dialog is open', () => {
    renderHook(() => useComposerGlobalKeys(true))
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(editor.textContent).toBe('')
    dialog.remove()
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(editor.textContent).toBe('a')
  })

  it('stays inert when disabled, and never types into a disabled (contentEditable=false) composer', () => {
    const off = renderHook(() => useComposerGlobalKeys(false))
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(editor.textContent).toBe('')
    off.unmount()

    mountEditor('false')
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(editor.textContent).toBe('')
  })
})
