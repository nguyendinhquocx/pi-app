import { useEffect } from 'react'
import { insertTextAtCursor } from './composer-editor-caret'

/**
 * Telegram-style global typing (batch 4D UAT): a printable key pressed ANYWHERE — no
 * input/textarea/contentEditable/select focused, no modal/popover open, no Ctrl/Meta/Alt
 * held — lands in the composer and focuses it, first character included (so a leading
 * '/' opens the slash menu through the normal rich-input input-event path).
 *
 * Guards, in order: IME composition, modifier chords, non-printable keys, any open
 * dialog (`role=dialog/alertdialog` or native `<dialog open>` — composer popovers and
 * app modals all mount conditionally with those roles), then editable targets: the
 * event target, the active element, and the text-selection anchor. The composer itself
 * is contentEditable, so typing while it is focused hits the editable guard and keeps
 * the native path — no double insert.
 */
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

function elementOf(node: unknown): Element | null {
  if (node instanceof Element) return node
  if (node instanceof Node && node.parentElement) return node.parentElement
  return null
}

function isEditable(node: unknown): boolean {
  const el = elementOf(node)
  return el !== null && el.closest(EDITABLE_SELECTOR) !== null
}

function hasOpenDialog(): boolean {
  const open = document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')
  for (const el of open) {
    if (!el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true') return true
  }
  return false
}

export function useComposerGlobalKeys(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      if (typeof e.key !== 'string' || e.key.length !== 1) return
      if (hasOpenDialog()) return
      if (isEditable(e.target) || isEditable(document.activeElement)) return
      const anchorNode = window.getSelection()?.anchorNode
      if (anchorNode && isEditable(anchorNode)) return
      const editor = document.querySelector('[data-composer-root] .rich-input')
      // A disabled composer renders contentEditable=false: never type into it.
      if (!editor || editor.getAttribute('contenteditable') === 'false') return
      e.preventDefault()
      insertTextAtCursor(editor as HTMLElement, e.key)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled])
}
