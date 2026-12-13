import { useEffect } from 'react'
import { insertTextAtCursor } from './composer-editor-caret'

/**
 * Telegram-style global typing (batch 4D UAT): a printable key pressed ANYWHERE — no
 * input/textarea/contentEditable/select focused, no modal/popover open, no Ctrl/Meta/Alt
 * held — lands in the composer and focuses it, first character included (so a leading
 * '/' opens the slash menu through the normal rich-input input-event path).
 *
 * Guards, in order: an earlier handler already claimed the key (`defaultPrevented`),
 * IME composition, modifier chords, non-printable keys (by code point — astral
 * characters are one key), Space on a focused button-like control (native activation
 * wins), any open overlay (`role=dialog/alertdialog/menu/listbox` or native
 * `<dialog open>`, skipping `hidden`/`aria-hidden`/CSS-hidden mounts), then editable
 * targets (event target + active element). The composer itself is contentEditable, so
 * typing while it is focused hits the editable guard and keeps the native path — no
 * double insert. The text-selection anchor is deliberately NOT a guard: browsers keep
 * a stale anchor inside a blurred contentEditable, which would block re-typing after
 * focus moved on (review batch 4D).
 */
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
const BUTTON_SELECTOR = 'button, a[href], summary, [role="button"], [role="menuitem"], [role="option"]'
const OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], dialog[open]'

function isEditable(node: unknown): boolean {
  return node instanceof Element && node.closest(EDITABLE_SELECTOR) !== null
}

function isButtonLike(node: unknown): boolean {
  return node instanceof Element && node.closest(BUTTON_SELECTOR) !== null
}

function hasOpenOverlay(): boolean {
  for (const el of document.querySelectorAll(OVERLAY_SELECTOR)) {
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') continue
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') continue
    return true
  }
  return false
}

export function useComposerGlobalKeys(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      // Code points, not UTF-16 units: astral printable keys (emoji etc.) count as one.
      if (typeof e.key !== 'string' || [...e.key].length !== 1) return
      // Space activates a focused button natively — that interaction wins over typing.
      if (e.key === ' ' && (isButtonLike(e.target) || isButtonLike(document.activeElement))) return
      if (hasOpenOverlay()) return
      if (isEditable(e.target) || isEditable(document.activeElement)) return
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
