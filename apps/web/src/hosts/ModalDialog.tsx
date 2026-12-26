import { useEffect, useRef } from 'react'

const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Accessible modal (spec T1): Escape/backdrop/close-button dismissal, focus containment and return. */
export function ModalDialog({ open, onClose, label, children }: {
  open: boolean
  onClose(): void
  label: string
  children: React.ReactNode
}) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    const panel = panelRef.current
    const trigger = document.activeElement as HTMLElement | null
    const first = panel?.querySelector<HTMLElement>(FOCUSABLE)
    if (document.activeElement === document.body || !panel?.contains(document.activeElement)) (first ?? panel)?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
        return
      }
      if (e.key !== 'Tab' || !panel) return
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
      if (focusables.length === 0) return
      const firstEl = focusables[0]
      const lastEl = focusables[focusables.length - 1]
      if (e.shiftKey && (document.activeElement === firstEl || document.activeElement === panel)) {
        e.preventDefault()
        lastEl.focus()
      } else if (!e.shiftKey && document.activeElement === lastEl) {
        e.preventDefault()
        firstEl.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      trigger?.focus?.()
    }
  }, [open, onClose])

  if (!open) return null
  return (
    <div
      className="dialog-backdrop"
      data-testid="host-dialog-backdrop"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div ref={panelRef} className="host-dialog" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        <button className="dialog-close" aria-label="Đóng" onClick={onClose}>×</button>
        {children}
      </div>
    </div>
  )
}
