// Thinking level picker (/thinking and the composer chip): flat list of pi levels incl.
// `max` (web picker pattern), levels the current model cannot use are disabled, selected
// level bold, and the level can be bound to the model (pi `modelThinkingLevels`, applied
// whenever the session switches to that model).

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useUIStore } from '@renderer/stores/ui-store'
import { cn } from '@renderer/lib/utils'
import { Switch } from '@renderer/components/ui/switch'
import { ComposerPopover } from './composer-popover'
import { formatThinkingChip, normalizeThinkingLevel } from '@renderer/lib/format-run-display'
import {
  boundThinkingLevelFor,
  loadModelThinkingBindings,
  setModelThinkingBinding,
  subscribeModelThinkingBindings,
} from '@renderer/lib/model-thinking-bindings'

import { THINKING_LEVELS, applyThinkingLevel } from './thinking-level-actions'
import { stepUsableStop } from './thinking-slider-math'

export { THINKING_LEVELS }

export function ThinkingPicker() {
  const { t } = useTranslation()
  const open = useUIStore((s) => s.thinkingPickerOpen)
  const setOpen = useUIStore((s) => s.setThinkingPickerOpen)
  const current = normalizeThinkingLevel(useUIStore((s) => s.runState.thinkingLevel)) ?? 'medium'
  const available = useUIStore((s) => s.runState.availableThinkingLevels)
  const model = useUIStore((s) => s.runState.model) || ''
  const [bound, setBound] = useState(() => boundThinkingLevelFor(model))
  const [bindBusy, setBindBusy] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    setBound(boundThinkingLevelFor(model))
    setActiveIndex(Math.max(0, THINKING_LEVELS.indexOf(current as (typeof THINKING_LEVELS)[number])))
    void loadModelThinkingBindings(true).then(() => setBound(boundThinkingLevelFor(model)))
    return subscribeModelThinkingBindings(() => setBound(boundThinkingLevelFor(model)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, model])

  useEffect(() => {
    if (!open) return
    // Keyboard lands on the list: ↑/↓ move between usable levels, Enter picks.
    const frame = requestAnimationFrame(() => listRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  if (!open) return null

  const supported = (level: string) => !available || available.length === 0 || available.includes(level)
  const usable = THINKING_LEVELS.map((level) => supported(level))
  const active = Math.min(Math.max(activeIndex, 0), THINKING_LEVELS.length - 1)
  const activeLevel = THINKING_LEVELS[active]

  const pick = (level: string) => {
    if (!supported(level)) return
    setOpen(false)
    if (level !== current) void applyThinkingLevel(level)
  }

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = stepUsableStop(active, e.key === 'ArrowDown' ? 1 : -1, usable)
      if (next >= 0) setActiveIndex(next)
    } else if (e.key === 'Home') {
      e.preventDefault()
      const next = usable.indexOf(true)
      if (next >= 0) setActiveIndex(next)
    } else if (e.key === 'End') {
      e.preventDefault()
      const next = usable.lastIndexOf(true)
      if (next >= 0) setActiveIndex(next)
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      pick(activeLevel)
    }
  }

  const toggleBinding = async (next: boolean) => {
    if (!model || bindBusy) return
    setBindBusy(true)
    try {
      await setModelThinkingBinding(model, next ? current : null)
      setBound(next ? current : undefined)
      toast.success(
        next
          ? t('composer:thinkingPicker.boundToast', { model, level: formatThinkingChip(current) })
          : t('composer:thinkingPicker.unboundToast', { model }),
      )
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBindBusy(false)
    }
  }

  return (
    <ComposerPopover
      anchorSelector="[data-composer-thinking-chip]"
      width={232}
      label={t('composer:thinkingPicker.title')}
      onClose={() => setOpen(false)}
      className="thinking-picker"
    >
      <div className="px-3 pt-2.5">
        <div className="flex items-baseline justify-between">
          <span className="text-[11px] text-muted-foreground/70">{t('composer:thinkingPicker.title')}</span>
          <span className="text-[12px] text-foreground">
            {formatThinkingChip(current)}
            {bound === current ? <span className="ml-1.5 text-[10px] text-primary">{t('composer:thinkingPicker.bound')}</span> : null}
          </span>
        </div>
      </div>

      <div
        ref={listRef}
        tabIndex={-1}
        aria-label={t('composer:thinkingPicker.title')}
        onKeyDown={onListKeyDown}
        className="min-h-0 flex-1 overflow-y-auto py-1 outline-none"
      >
        {THINKING_LEVELS.map((level, i) => {
          const selected = level === current
          const focused = i === active
          return (
            <button
              key={level}
              type="button"
              disabled={!supported(level)}
              aria-current={selected || undefined}
              data-nav-active={focused || undefined}
              onClick={() => pick(level)}
              onMouseMove={() => setActiveIndex(i)}
              onFocus={() => setActiveIndex(i)}
              className={cn(
                'picker-row flex w-full items-center px-3 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-40',
                focused && 'bg-[var(--bg-hover)]',
              )}
            >
              <span className={cn('min-w-0 flex-1 truncate text-[12.5px]', selected ? 'font-medium text-foreground' : 'text-foreground/85')}>
                {formatThinkingChip(level)}
              </span>
            </button>
          )
        })}
      </div>

      <div className="px-3 pb-1.5 pt-1 text-[11px] text-muted-foreground/75">
        {supported(activeLevel) ? t(`composer:thinkingPicker.desc.${activeLevel}`) : t('composer:thinkingPicker.unsupported')}
      </div>

      <div
        className="flex items-center gap-2 border-t border-border/50 px-3 py-1"
        title={model ? t('composer:thinkingPicker.bindHint', { model }) : t('composer:thinkingPicker.bindNoModel')}
      >
        <div className="min-w-0 flex-1 truncate text-[11px] text-foreground-secondary">{t('composer:thinkingPicker.bindLabel')}</div>
        <Switch
          checked={!!bound}
          disabled={!model || bindBusy}
          aria-label={t('composer:thinkingPicker.bindLabel')}
          onCheckedChange={(next) => void toggleBinding(next)}
          className="origin-right scale-75"
        />
      </div>
    </ComposerPopover>
  )
}
