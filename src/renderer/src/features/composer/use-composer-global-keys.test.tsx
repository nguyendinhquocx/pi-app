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

  it('a stale selection anchor in the blurred composer does not block re-typing (batch 4D review)', () => {
    editor.textContent = 'hi'
    editor.focus()
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    editor.blur() // focus moved on; some browsers keep the anchor inside the editor
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(document.body, { key: 'a' })
    // The key landed in the composer (caret position after blur+refocus is browser-defined).
    expect(editor.textContent).toHaveLength(3)
    expect(editor.textContent).toContain('a')
    expect(document.activeElement).toBe(editor)
  })

  it('Space on a focused button still activates the button; letters on a button type into the composer', () => {
    const btn = document.createElement('button')
    btn.textContent = 'Go'
    document.body.appendChild(btn)
    btn.focus()
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(btn, { key: ' ' })
    expect(editor.textContent).toBe('')
    fireEvent.keyDown(btn, { key: 'a' })
    expect(editor.textContent).toBe('a')
  })

  it('does not steal keys while a menu/listbox overlay is open', () => {
    renderHook(() => useComposerGlobalKeys(true))
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.appendChild(menu)
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(editor.textContent).toBe('')
    menu.remove()
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(editor.textContent).toBe('a')
  })

  it('respects an earlier handler that already claimed the key (defaultPrevented)', () => {
    const claim = (e: KeyboardEvent) => { if (e.key === 'q') e.preventDefault() }
    window.addEventListener('keydown', claim)
    try {
      renderHook(() => useComposerGlobalKeys(true))
      fireEvent.keyDown(document.body, { key: 'q' })
      expect(editor.textContent).toBe('')
      fireEvent.keyDown(document.body, { key: 'w' })
      expect(editor.textContent).toBe('w')
    } finally {
      window.removeEventListener('keydown', claim)
    }
  })

  it('accepts astral-plane printable keys (one code point, two UTF-16 units)', () => {
    renderHook(() => useComposerGlobalKeys(true))
    fireEvent.keyDown(document.body, { key: '😀' })
    expect(editor.textContent).toBe('😀')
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
