import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowUp, ChevronDown, Paperclip } from 'lucide-react'
import type { CommandInfo } from '@shared/remote'
import type { ContextStats, SessionUsage } from '@shared/remote'
import { curatedModelRows, fullModelId } from '@shared/remote/model-curation'
import { extractTransferFiles, prepareAttachment, AttachmentTooLargeError, type PreparedAttachment } from '../features/upload'
import {
  countTextOccurrences,
  dispositionOf,
  scheduledReplyArrived,
  sendErrorNotice,
  shouldWarnAwaitingUnverified,
  shouldWarnFollowUpUnverified,
  DISPOSITION_NOTICE,
  FOLLOWUP_UNVERIFIED_NOTICE,
  TUI_STOP_SENT_NOTICE,
  AWAITING_AFTER_MS,
  AWAITING_NOTICE,
  AWAITING_UNVERIFIED_NOTICE,
  FOLLOWUP_WARN_MS,
  type TuiDisposition,
  type TuiSendOutcome,
} from './tui-send'

/**
 * Composer (spec T4): send/steer/followUp modes behind a compact menu (mode menu only
 * while a turn runs), flat curated model popover (`short-id [provider]`, selected = bold),
 * optimistic current model after `model.set`, @file mention search, prompt-only attachment
 * ≤10 MiB via picker/paste/drop, and a single context cue that only appears near the
 * window limit — cost/token noise lives in Inspector → Context.
 */

export type ModelOption = { id: string; name: string; provider?: string; group?: string }

export type ComposerActions = {
  /** Resolves with the turn.send ack when the host routed it (TUI-inject); undefined = legacy accept. */
  onSend(text: string, mode: 'prompt' | 'steer' | 'followUp', clientMessageId: string): Promise<TuiSendOutcome | void>
  onAbort(): Promise<{ aborted: boolean; wasRunning?: boolean; stopped?: boolean; restored?: string[]; tuiAbortAccepted?: boolean; tuiOwned?: boolean }>
  onDequeue(): Promise<string[]>
  onFileSearch(query: string): Promise<{ path: string }[]>
  onAttach(att: PreparedAttachment): Promise<{ path: string; name: string; size: number }>
}

function messageId(): string {
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

const MODE_LABEL: Record<'prompt' | 'steer' | 'followUp', string> = { prompt: 'Gửi', steer: 'Steer', followUp: 'Follow-up' }

// Curated rows come from the shared source (@shared/remote/model-curation), also used by
// the desktop picker; Android mirrors the same list in Sheets.kt (parity-tested).

function ModelPicker({ models, current, sessionKey, onSetModel, onError }: {
  models: ModelOption[]
  current: string | null
  sessionKey: string
  onSetModel(modelId: string): Promise<void>
  onError(message: string): void
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  // Optimistic selection: reflect the picked model immediately, never let the last
  // turn's meta.model overwrite it before the next turn arrives.
  const [pending, setPending] = useState<string | null>(null)
  const [modelChangeInFlight, setModelChangeInFlight] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLUListElement | null>(null)

  useEffect(() => {
    // Session switch resets the optimistic override; the host truth takes over again.
    setPending(null)
    setModelChangeInFlight(false)
    setOpen(false)
  }, [sessionKey])
  useEffect(() => {
    if (pending && current === pending) setPending(null)
  }, [current, pending])
  useEffect(() => {
    if (!open) return
    popoverRef.current?.focus()
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.model-picker')) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  const effective = pending ?? current
  const rows = useMemo(
    () => curatedModelRows(models, effective).map((r) => ({ id: r.fullId, name: r.model.name ?? r.fullId, provider: r.model.provider, label: r.label })),
    [models, effective],
  )
  // Match by full provider/model id: catalog rows may carry a bare id + separate provider,
  // while the effective selection is the full id — a raw-id lookup misses and shows the
  // bare full id instead of the catalog name.
  const currentName = models.find((m) => m.id === effective || fullModelId(m) === effective)?.name ?? effective

  const close = (): void => {
    setOpen(false)
    triggerRef.current?.focus()
  }

  const pick = async (id: string): Promise<void> => {
    // Serialize picks: a second pick while model.set is in flight could resolve out of
    // order and roll back the newer optimistic selection.
    if (modelChangeInFlight) return
    setOpen(false)
    setPending(id)
    setModelChangeInFlight(true)
    triggerRef.current?.focus()
    try {
      await onSetModel(id)
      setModelChangeInFlight(false)
    } catch (e) {
      setPending(null)
      setModelChangeInFlight(false)
      onError(e instanceof Error ? e.message : String(e))
    }
  }

  const move = (delta: number): void => {
    if (rows.length === 0) return
    setActive((i) => (i + delta + rows.length) % rows.length)
  }

  return (
    <div className="model-picker">
      <button
        ref={triggerRef}
        className="model-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Model: ${currentName ?? 'chưa chọn'}`}
        aria-busy={modelChangeInFlight}
        onClick={() => {
          if (open) { close(); return }
          setOpen(true)
          setActive(Math.max(0, rows.findIndex((m) => m.id === effective)))
        }}
      >
        <span className="model-trigger-label">{currentName ?? 'Model'}</span>
        {modelChangeInFlight && (
          <>
            <span className="pulse-dot" aria-hidden="true" />
            <span className="sr-only">đang áp dụng</span>
          </>
        )}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div
          className="model-popover"
          role="group"
          aria-label="Chọn model"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); move(1) }
            else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1) }
            else if (e.key === 'Home') { e.preventDefault(); setActive(0) }
            else if (e.key === 'End') { e.preventDefault(); setActive(rows.length - 1) }
            else if (e.key === 'Enter') {
              e.preventDefault()
              const target = rows[active]
              if (target) void pick(target.id)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              close()
            }
          }}
        >
          {rows.length === 0 ? (
            <p className="picker-empty" role="status">Chưa có model nào khả dụng.</p>
          ) : (
            <ul id="model-option-list" ref={popoverRef} tabIndex={-1} role="listbox" aria-label="Models" className="model-list" aria-activedescendant={rows[active] ? `model-opt-${active}` : undefined}>
              {rows.map((m, index) => {
                const selected = m.id === effective
                return (
                  <li key={m.id}>
                    <button
                      id={`model-opt-${index}`}
                      role="option"
                      aria-selected={selected}
                      data-model-id={m.id}
                      tabIndex={-1}
                      className="model-option"
                      onMouseEnter={() => setActive(index)}
                      onFocus={() => setActive(index)}
                      onClick={() => void pick(m.id)}
                    >
                      <span className="model-option-name">{m.label}</span>
                      {selected && <span className="sr-only">đang dùng</span>}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

/** Compact send-mode menu (spec T4): default Send stays visible, advanced modes stay reachable. */
function ModeMenu({ mode, running, onMode }: { mode: 'prompt' | 'steer' | 'followUp'; running: boolean; onMode(m: 'prompt' | 'steer' | 'followUp'): void }) {
  const [open, setOpen] = useState(false)
  const effectiveMode = running && mode === 'prompt' ? 'steer' : mode
  const options: readonly ('prompt' | 'steer' | 'followUp')[] = running ? ['steer', 'followUp'] : ['prompt', 'steer', 'followUp']
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const close = (): void => { setOpen(false); triggerRef.current?.focus() }

  useEffect(() => {
    if (!open) return
    const selected = menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
    ;(selected ?? menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus()
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && !triggerRef.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
    if (items.length === 0) return
    const current = Math.max(0, items.indexOf(document.activeElement as HTMLButtonElement))
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
      items[next].focus()
    }
  }

  return (
    <div className="mode-menu">
      <button type="button" ref={triggerRef} aria-label={`Chế độ gửi: ${MODE_LABEL[effectiveMode]}`} aria-haspopup="menu" aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>
        <span>{MODE_LABEL[effectiveMode]}</span> <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div ref={menuRef} className="mode-popover" role="menu" aria-label="Chế độ gửi" onKeyDown={onMenuKeyDown}>
          {options.map((m) => (
            <button
              key={m}
              role="menuitemradio"
              aria-checked={effectiveMode === m}
              onClick={() => { onMode(m); close() }}
            >
              {MODE_LABEL[m]}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function ThinkingPicker({ level, levels, onSet, onError }: {
  level: string | null
  levels: string[]
  onSet(value: string): Promise<void>
  onError(message: string): void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const options = levels.length > 0 ? levels : ['off', 'minimal', 'low', 'medium', 'high']

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && !triggerRef.current?.contains(event.target)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    const selected = menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
    ;(selected ?? menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus()
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
    const current = Math.max(0, items.indexOf(document.activeElement as HTMLButtonElement))
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
      items[next]?.focus()
    }
  }

  const pick = async (value: string): Promise<void> => {
    setOpen(false)
    triggerRef.current?.focus()
    try {
      await onSet(value)
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div className="thinking-picker">
      <button ref={triggerRef} type="button" className="thinking-trigger" aria-label={`Thinking: ${level ?? 'mặc định'}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span>{level ?? 'Thinking'}</span><ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div ref={menuRef} className="thinking-popover" role="menu" aria-label="Mức thinking" onKeyDown={onMenuKeyDown}>
          {options.map((option) => (
            <button key={option} type="button" role="menuitemradio" aria-checked={level === option} onClick={() => void pick(option)}>
              {option}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function Composer({
  sessionKey,
  draftIdentity,
  running,
  lastAnsweredAnchor = null,
  userTexts = [],
  queue,
  commands,
  context,
  model,
  thinking,
  thinkingLevels,
  models,
  onSetModel,
  onSetThinking,
  actions,
}: {
  sessionKey: string
  /**
   * Draft isolation identity (host + draft generation), draft lane only. The parent
   * keys this component by it, so a new draft normally gets a fresh instance; the
   * identity guard below covers the residual same-instance path (a stale send
   * completion must never restore text/error into a newer draft).
   */
  draftIdentity?: string
  running: boolean
  /** Anchor of the newest answered turn; identity (not count) anchors scheduled settle. */
  lastAnsweredAnchor?: string | null
  /** Recent user-turn texts (last page); exact-text growth proves followUp consumption. */
  userTexts?: string[]
  queue: { steering: string[]; followUp: string[] }
  commands: CommandInfo[]
  context: ContextStats | null
  usage: SessionUsage | null
  model: string | null
  thinking: string | null
  thinkingLevels: string[]
  models: ModelOption[]
  onSetModel(modelId: string): Promise<void>
  onSetThinking(level: string): Promise<void>
  actions: ComposerActions
}) {
  const [text, setText] = useState('')
  const [mode, setMode] = useState<'prompt' | 'steer' | 'followUp'>('prompt')
  const [error, setError] = useState<string | null>(null)
  // Per-attempt TUI send tracking (spec §D): every send gets its own attempt keyed by
  // clientMessageId so a later send never overwrites an earlier notice/timer. The editor
  // clears at send start (UAT2); attempts only carry the status line under the composer.
  // Component memory only — a tab restart loses both (documented Phase-1 limitation).
  // The parent remounts this composer per host+session (key), so attempts never leak.
  type Attempt = { id: string; kind: string; text: string; sentAt: number; lastAnsweredAtSend: string | null; userTextCountAtSend: number; warned: boolean; settled: boolean; visible: boolean }
  const [attempts, setAttempts] = useState<Attempt[]>([])
  // Synchronous submit lock: Enter/click while a send is in flight must not mint a second
  // clientMessageId (host dedupe cannot merge two different ids).
  const sendingRef = useRef(false)
  // Ambiguous-outcome resend guard: after unknown_state/timeout/disconnect the next manual
  // send of the SAME text reuses the same clientMessageId so host dedupe replays the
  // original ack instead of delivering twice (spec §D). Changed text = fresh id.
  const ambiguousResend = useRef<{ text: string; id: string } | null>(null)
  const lastAnsweredRef = useRef(lastAnsweredAnchor)
  lastAnsweredRef.current = lastAnsweredAnchor
  const userTextsRef = useRef(userTexts)
  userTextsRef.current = userTexts
  const textRef = useRef(text)
  textRef.current = text
  // Latest draft identity (render-assigned like the refs above): stale async
  // completions compare their submit-time identity against this before writing.
  const draftIdentityRef = useRef(draftIdentity)
  draftIdentityRef.current = draftIdentity
  const isCurrentDraft = (identity: string | undefined): boolean => draftIdentityRef.current === identity
  const [attaching, setAttaching] = useState(false)
  const [mention, setMention] = useState<{ query: string; results: { path: string }[] } | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const queuedMessages = [...queue.steering, ...queue.followUp]
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const slashListboxId = useId()
  const slashOptionRefs = useRef(new Map<number, HTMLButtonElement>())
  // Same-instance identity switch (keying lag/reuse): reset every piece of draft-
  // local state so nothing from the abandoned draft survives into the new one.
  const prevDraftIdentityRef = useRef(draftIdentity)
  useEffect(() => {
    if (prevDraftIdentityRef.current === draftIdentity) return
    prevDraftIdentityRef.current = draftIdentity
    setText('')
    setError(null)
    setAttempts([])
    setMode('prompt')
    setMention(null)
    setSlashIndex(0)
    setSlashDismissed(false)
    setAttaching(false)
    sendingRef.current = false
    ambiguousResend.current = null
  }, [draftIdentity])

  const send = async (): Promise<void> => {
    if (sendingRef.current) return
    const rawText = text
    const trimmed = rawText.trim()
    if (!trimmed) return
    sendingRef.current = true
    const effectiveMode = running && mode === 'prompt' ? 'steer' : mode
    const remembered = ambiguousResend.current
    const clientMessageId = remembered && remembered.text === trimmed ? remembered.id : messageId()
    // Baselines are captured BEFORE the await: a reply landing before the ack must still
    // settle `scheduled`, and followUp consumption compares against send-time state.
    const lastAnsweredAtSend = lastAnsweredRef.current
    const userTextCountAtSend = countTextOccurrences(userTextsRef.current, trimmed)
    const sentAt = Date.now()
    // Draft identity at submit: if the identity moves on while this send is in
    // flight (fresh draft), the completion below must not write restore/error/
    // attempt/mode state into the new draft.
    const sendDraftIdentity = draftIdentity
    const stillCurrentDraft = (): boolean => isCurrentDraft(sendDraftIdentity)
    let settled = false
    const upsertAttempt = (a: Attempt) =>
      setAttempts((cur) => {
        const rest = cur.filter((x) => x.id !== a.id)
        return [...rest, a]
      })
    // UAT2: the editor clears IMMEDIATELY when send starts (every lane) — the send must
    // feel gone, not hover as a draft until the ack. The draft is restored only on a
    // definite pre-admission failure (below), and only when the editor is still empty
    // (or still holds exactly what was sent — the clear may not have committed yet).
    setText('')
    const editorUntouched = (): boolean => {
      const cur = textRef.current.trim()
      return cur === '' || cur === trimmed
    }
    // Spec §D transport row: still no ack after 5s → this attempt shows the waiting notice
    // below the composer; the attempts effect escalates it at 60s. Replaced on ack below.
    const awaitingTimer = window.setTimeout(() => {
      if (!settled && stillCurrentDraft()) upsertAttempt({ id: clientMessageId, kind: 'awaiting', text: trimmed, sentAt, lastAnsweredAtSend, userTextCountAtSend, warned: false, settled: false, visible: true })
    }, AWAITING_AFTER_MS)
    try {
      const outcome = await actions.onSend(trimmed, effectiveMode, clientMessageId)
      settled = true
      window.clearTimeout(awaitingTimer)
      if (!stillCurrentDraft()) return
      ambiguousResend.current = null
      const disposition = dispositionOf(outcome)
      if (disposition) {
        upsertAttempt({ id: clientMessageId, kind: disposition, text: trimmed, sentAt: Date.now(), lastAnsweredAtSend, userTextCountAtSend, warned: false, settled: false, visible: true })
        // aborted_before_start provably never entered the transcript: give the draft back
        // (unless the user already typed the next message into the cleared editor).
        if (disposition === 'aborted_before_start' && editorUntouched()) setText(rawText)
      } else {
        setAttempts((cur) => cur.filter((a) => a.id !== clientMessageId))
      }
      // Only clear the error on success — wiping it before the attempt makes the banner flash
      // and the layout jump every time the user re-presses Enter on a failing send.
      setError(null)
      setMode(running ? 'followUp' : 'prompt')
    } catch (e) {
      settled = true
      window.clearTimeout(awaitingTimer)
      if (!stillCurrentDraft()) return
      const mapped = sendErrorNotice(e)
      setError(mapped.message)
      // Definite pre-admission failure: restore the draft (into a still-empty editor, never
      // clobbering newer typing). Ambiguous outcomes keep the editor cleared — the text may
      // already be admitted; a manual resend of the same text reuses the clientMessageId so
      // host dedupe replays instead of double-sending.
      ambiguousResend.current = mapped.ambiguous ? { text: trimmed, id: clientMessageId } : null
      if (!mapped.ambiguous && editorUntouched()) setText(rawText)
      setAttempts((cur) => cur.filter((a) => a.id !== clientMessageId))
    } finally {
      // Only the current draft releases the lock — a stale completion must not
      // unlock a newer draft's in-flight send on the same instance.
      if (stillCurrentDraft()) sendingRef.current = false
    }
  }

  // One sticky-header dismiss for the whole status band (UAT2 P2): scheduled
  // attempts drop out entirely, every other visible attempt settles hidden, and
  // the error line clears — same per-kind semantics as the old per-notice buttons.
  const dismissStatus = () => {
    setError(null)
    setAttempts((cur) =>
      cur.filter((a) => a.kind !== 'scheduled').map((a) => (a.visible ? { ...a, visible: false, settled: true } : a)),
    )
  }

  // Per-attempt transitions (spec §D): scheduled settles when a NEW answered turn identity
  // appears (settling its notice); followUp/awaiting escalate at 60s;
  // steered/followUp delivery (consumption) marks settled so no warning fires afterwards.
  useEffect(() => {
    if (!attempts.length) return
    let changed = false
    const next = attempts.map((a) => {
      if (a.settled) return a
      if (a.kind === 'scheduled' && scheduledReplyArrived({ kind: a.kind, lastAnsweredNow: lastAnsweredAnchor, lastAnsweredAtSend: a.lastAnsweredAtSend })) {
        // UAT2: nothing to clear — the editor emptied at send start; settle removes the notice.
        changed = true
        return null
      }
      const consumed = countTextOccurrences(userTexts, a.text) > a.userTextCountAtSend
      if ((a.kind === 'steered' || a.kind === 'followUp-queued') && consumed) {
        changed = true
        return { ...a, settled: true }
      }
      return a
    }).filter((a): a is Attempt => a != null)
    if (changed) setAttempts(next)
    const pendingWarn = next.filter((a) => !a.settled && !a.warned && (a.kind === 'followUp-queued' || a.kind === 'awaiting'))
    if (!pendingWarn.length) return
    const timers = pendingWarn.map((a) => {
      const remaining = a.sentAt + FOLLOWUP_WARN_MS - Date.now()
      return window.setTimeout(() => {
        setAttempts((cur) => cur.map((x) => {
          if (x.id !== a.id || x.settled || x.warned) return x
          const nowConsumed = countTextOccurrences(userTextsRef.current, x.text) > x.userTextCountAtSend
          const warn = x.kind === 'awaiting'
            ? shouldWarnAwaitingUnverified({ kind: x.kind, sentAt: x.sentAt, warned: x.warned, now: Date.now() })
            : shouldWarnFollowUpUnverified({ kind: x.kind, sentAt: x.sentAt, warned: x.warned, consumed: nowConsumed, now: Date.now() })
          return warn ? { ...x, warned: true } : x
        }))
      }, Math.max(0, remaining))
    })
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [attempts, lastAnsweredAnchor, userTexts])

  const onTextChange = useCallback((value: string): void => {
    setText(value)
    // Typing always re-arms the slash picker (new token, selection reset).
    setSlashIndex(0)
    setSlashDismissed(false)
    // @mention: last unclosed @token triggers a file search (debounced by the caller's RPC).
    const atMatch = /(?:^|\s)@([\w\-./]*)$/.exec(value)
    if (atMatch) {
      const q = atMatch[1]
      setMention({ query: q, results: [] })
      void actions.onFileSearch(q).then((results) => {
        setMention((cur) => (cur && cur.query === q ? { ...cur, results } : cur))
      }).catch(() => setMention(null))
    } else {
      setMention(null)
    }
    // Slash: first token completion from the local command list (no server resolve in v1).
  }, [actions.onFileSearch])

  // Telegram-style quick typing: the keydown has already been dispatched by the time focus()
  // runs, so focusing alone loses the first character. Add that exact character to controlled
  // state here, then keep the cursor at the end so every subsequent key continues naturally.
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return

      const active = document.activeElement as HTMLElement | null
      if (active) {
        const tag = active.tagName.toLowerCase()
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || active.isContentEditable) return
        if (active.closest('.terminal-pane, .xterm, [role="dialog"], .dialog-overlay, .host-dialog')) return
        if (active.classList.contains('xterm-helper-textarea')) return
        if ((tag === 'button' || active.getAttribute('role') === 'button') && e.key === ' ') return
      }
      if (document.querySelector('[role="dialog"], .dialog-overlay, .host-dialog')) return

      const el = inputRef.current
      if (!el || document.activeElement === el) return
      e.preventDefault()
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
      onTextChange(`${text}${e.key}`)
    }

    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [text, onTextChange])

  // The picker only lives while the draft is a single `/<token>` — once args are typed the
  // token is complete, so the popover closes and Enter sends instead of re-selecting.
  const slashToken = text.startsWith('/') && !/\s/.test(text) ? text.slice(1) : null
  const slashMatches = slashToken !== null && !slashDismissed
    ? commands.filter((c) => c.name.startsWith(slashToken)).slice(0, 8)
    : []
  const slashAutocompleteActive = !running && slashToken !== null
  const slashPickerOpen = slashAutocompleteActive && slashMatches.length > 0
  const activeSlashIndex = Math.min(slashIndex, Math.max(0, slashMatches.length - 1))
  const activeSlashName = slashMatches[activeSlashIndex]?.name
  const activeSlashOptionId = `${slashListboxId}-option-${activeSlashIndex}`
  const pickSlash = (index: number): void => {
    const match = slashMatches[Math.max(0, Math.min(index, slashMatches.length - 1))]
    if (!match) return
    // The composer owns the single displayed slash; command names arrive slashless.
    setText(`/${match.name} `)
    inputRef.current?.focus()
  }

  useEffect(() => {
    if (!slashPickerOpen) return
    // Keep the aria-activedescendant visible when keyboard navigation reaches an
    // option outside the popup's scroll viewport. The optional call keeps jsdom tests safe.
    slashOptionRefs.current.get(activeSlashIndex)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeSlashIndex, activeSlashName, slashPickerOpen])

  /** Upload one file and append its @file reference to the prompt text (never starts a turn). */
  const attachFile = useCallback(async (file: File): Promise<void> => {
    const att = await prepareAttachment(file)
    const uploaded = await actions.onAttach(att)
    // The host saves the bytes locally and returns the host-local path.
    const normalized = uploaded.path.replace(/\\/g, '/')
    const escaped = normalized.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const reference = /\s/.test(normalized) ? `@"${escaped}"` : `@${escaped}`
    setText((current) => `${current}${current && !/\s$/.test(current) ? ' ' : ''}${reference} `)
  }, [actions])

  /** Attach several files sequentially (paste/drop): one failure reports but does not stop the rest. */
  const attachFiles = useCallback(async (files: File[]): Promise<void> => {
    if (files.length === 0) return
    setAttaching(true)
    setError(null)
    try {
      for (const file of files) {
        try {
          await attachFile(file)
        } catch (e) {
          setError(e instanceof AttachmentTooLargeError ? 'Tệp vượt 10 MiB — giới hạn prompt-only' : e instanceof Error ? e.message : String(e))
        }
      }
      inputRef.current?.focus()
    } finally {
      setAttaching(false)
    }
  }, [attachFile])

  const pickAttachment = async (): Promise<void> => {
    setAttaching(true)
    setError(null)
    try {
      const input = document.createElement('input')
      input.type = 'file'
      input.onchange = () => {
        const file = input.files?.[0]
        if (!file) {
          setAttaching(false)
          return
        }
        void attachFiles([file])
      }
      // Cancelling the native picker fires only 'cancel' (no change event) — without this
      // reset the attach button stays disabled for the rest of the session (owner UAT R3).
      input.oncancel = () => setAttaching(false)
      input.click()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setAttaching(false)
    }
  }

  const handlePasteFiles = (e: React.ClipboardEvent): void => {
    const files = extractTransferFiles(e.clipboardData)
    if (files.length === 0) return
    e.preventDefault()
    void attachFiles(files)
  }

  const handleDropFiles = (e: React.DragEvent): void => {
    const files = extractTransferFiles(e.dataTransfer)
    if (files.length === 0) return
    e.preventDefault()
    void attachFiles(files)
  }

  // Paste without focus: typing already routes into the composer (global keydown
  // above), but Ctrl+V while nothing is focused used to vanish. Capture pastes at
  // document level — editable surfaces (our textarea, terminal, dialogs, inputs)
  // keep their native behavior; anywhere else, files attach and text lands in the
  // composer at the end.
  useEffect(() => {
    const onGlobalPaste = (e: ClipboardEvent): void => {
      const active = document.activeElement as HTMLElement | null
      if (active) {
        const tag = active.tagName.toLowerCase()
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || active.isContentEditable) return
        if (active.closest('.terminal-pane, .xterm, [role="dialog"], .dialog-overlay, .host-dialog')) return
        if (active.classList.contains('xterm-helper-textarea')) return
      }
      if (document.querySelector('[role="dialog"], .dialog-overlay, .host-dialog')) return
      const el = inputRef.current
      if (!el) return
      const files = extractTransferFiles(e.clipboardData)
      if (files.length > 0) {
        e.preventDefault()
        void attachFiles(files)
        return
      }
      const pasted = e.clipboardData?.getData('text') ?? ''
      if (!pasted) return
      e.preventDefault()
      el.focus()
      const next = el.value + pasted
      onTextChange(next)
      requestAnimationFrame(() => el.setSelectionRange(next.length, next.length))
    }
    document.addEventListener('paste', onGlobalPaste)
    return () => document.removeEventListener('paste', onGlobalPaste)
  }, [attachFiles, onTextChange])

  const tokens = context?.tokens ?? 0
  const windowTokens = context?.window ?? 0
  const pct = windowTokens > 0 ? Math.round((tokens / windowTokens) * 100) : 0
  const nearWindowLimit = pct >= 80

  return (
    <section className="composer" aria-label="Composer" onDrop={handleDropFiles} onDragOver={(e) => { if (extractTransferFiles(e.dataTransfer).length > 0) e.preventDefault() }}>
      {slashMatches.length > 0 && (
        <div id={slashListboxId} className="slash-popover" role="listbox" aria-label="Slash commands">
          {slashMatches.map((c, i) => (
            <button
              key={`${c.category}:${c.name}`}
              id={`${slashListboxId}-option-${i}`}
              type="button"
              role="option"
              aria-selected={i === activeSlashIndex}
              tabIndex={running ? 0 : -1}
              ref={(element) => {
                if (element) slashOptionRefs.current.set(i, element)
                else slashOptionRefs.current.delete(i)
              }}
              onMouseEnter={() => setSlashIndex(i)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pickSlash(i)}
            >
              <code>/{c.name}</code> <span className="muted">{c.category}</span> {c.description}
            </button>
          ))}
        </div>
      )}
      {mention && (
        <ul className="mention-popover" role="listbox" aria-label="File mention">
          {mention.results.slice(0, 8).map((f) => (
            <li key={f.path}>
              <button onClick={() => { setText(text.replace(/@[\w\-./]*$/, `@${f.path} `)); setMention(null); inputRef.current?.focus() }}>
                {f.path}
              </button>
            </li>
          ))}
          {mention.results.length === 0 && <li className="empty">Không thấy file khớp.</li>}
        </ul>
      )}
      <div className="composer-stack">
      <div className="composer-shell">
        <textarea
          ref={inputRef}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          onPaste={handlePasteFiles}
          onKeyDown={(e) => {
            if (slashPickerOpen) {
              if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIndex((i) => (i + 1) % slashMatches.length); return }
              if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length); return }
              if (e.key === 'Escape') { e.preventDefault(); setSlashDismissed(true); return }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              // Only idle autocomplete turns Enter into selection. A running session
              // keeps its existing Enter-to-steer behavior.
              if (slashPickerOpen) { pickSlash(activeSlashIndex); return }
              void send()
            }
          }}
          placeholder={running ? 'Đang chạy — gửi steer/follow-up…' : 'Gõ tin nhắn, / lệnh, @file…'}
          aria-label="Tin nhắn"
          role={slashAutocompleteActive ? 'combobox' : undefined}
          aria-autocomplete={slashAutocompleteActive ? 'list' : undefined}
          aria-haspopup={slashAutocompleteActive ? 'listbox' : undefined}
          aria-expanded={slashAutocompleteActive ? slashPickerOpen : undefined}
          aria-controls={slashPickerOpen ? slashListboxId : undefined}
          aria-activedescendant={slashPickerOpen ? activeSlashOptionId : undefined}
        />
        <div className="composer-footer">
          <div className="composer-controls">
            <ModelPicker models={models} current={model} sessionKey={sessionKey} onSetModel={onSetModel} onError={setError} />
            <ThinkingPicker level={thinking} levels={thinkingLevels} onSet={onSetThinking} onError={setError} />
            {running && <ModeMenu mode={mode} running={running} onMode={setMode} />}
            <button className="attach-btn" type="button" onClick={() => void pickAttachment()} disabled={attaching} aria-busy={attaching} aria-label="Đính kèm tệp (prompt-only, tối đa 10 MiB)">
              <Paperclip size={16} aria-hidden="true" />{attaching && <span>…</span>}
            </button>
          </div>
          <div className="composer-actions">
            {queuedMessages.length > 0 && (
              <details className="composer-queue">
                <summary>Hàng đợi ({queuedMessages.length})</summary>
                <ul>{queuedMessages.map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}</ul>
                <button onClick={() => { const id = draftIdentityRef.current; void actions.onDequeue().then((restored) => { if (isCurrentDraft(id)) setText(restored.join('\n')) }).catch((e) => { if (isCurrentDraft(id)) setError(sendErrorNotice(e).message) }) }} title="Lấy nội dung khỏi hàng đợi">Lấy lại</button>
              </details>
            )}
            {nearWindowLimit && (
              <span className="composer-context-cue" role="status" title="Context sắp đầy — cân nhắc /compact">
                Context {pct}%
              </span>
            )}
            {running ? (
              <button className="danger" onClick={() => { const id = draftIdentityRef.current; void actions.onAbort().then((result) => {
                if (!isCurrentDraft(id)) return
                if (result.tuiAbortAccepted) setError(TUI_STOP_SENT_NOTICE)
                else if (result.wasRunning && !result.stopped) setError('Host chưa xác nhận đã dừng — lượt vẫn có thể đang chạy.')
              }).catch((e) => { if (isCurrentDraft(id)) setError(sendErrorNotice(e).message) }) }}>Abort</button>
            ) : (
              <button className="primary send-btn" onClick={() => void send()} disabled={!text.trim()} aria-label="Gửi" title="Gửi"><ArrowUp size={17} aria-hidden="true" /></button>
            )}
          </div>
        </div>
      </div>
      {(error || attempts.some((a) => a.visible)) && (
        <div className="composer-status">
          {/* Sticky header (UAT2 P2): the dismiss control stays pinned at the top of
              the capped, internally-scrolling status band — a long multi-line error
              can never push/clip it out of view. */}
          <div className="composer-status-head">
            <button type="button" className="notice-dismiss" onClick={dismissStatus}>Đóng</button>
          </div>
          <div className="composer-status-body">
            {attempts.filter((a) => a.visible).map((a) => (
              <p key={a.id} className="notice" role="status">
                {a.kind === 'awaiting'
                  ? a.warned ? AWAITING_UNVERIFIED_NOTICE : AWAITING_NOTICE
                  : a.warned ? FOLLOWUP_UNVERIFIED_NOTICE : DISPOSITION_NOTICE[a.kind as TuiDisposition]}
                {a.kind !== 'handled' && a.kind !== 'aborted_before_start' && a.kind !== 'awaiting' && a.text && <> — “{a.text}”</>}
              </p>
            ))}
            {error && (
              <p className="notice error" role="alert">
                {error}
              </p>
            )}
          </div>
        </div>
      )}
      </div>
    </section>
  )
}
