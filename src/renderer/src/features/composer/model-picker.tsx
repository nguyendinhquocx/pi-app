// Model picker panel: flat curated rows (shared list with web, see
// @shared/remote/model-curation), selected row bold, no groups/search/counts.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { ipcClient, onAppEvent } from '@renderer/lib/ipc-client'
import { useUIStore } from '@renderer/stores/ui-store'
import { cn } from '@renderer/lib/utils'
import { Loader2 } from '@renderer/components/icons'
import { toast } from 'sonner'
import { userActionToast } from '@renderer/lib/startup-toast-guard'
import { ComposerPopover } from './composer-popover'
import {
  isAvailableModelsPending,
  peekAvailableModels,
  refreshAvailableModels,
  subscribeAvailableModels,
} from '@renderer/lib/available-models-cache'
import { sessionFilesEqual } from '@renderer/lib/session-file-key'
import { commitSessionDisplayMeta } from '@renderer/lib/session-display-meta'
import { boundThinkingLevelFor, loadModelThinkingBindings } from '@renderer/lib/model-thinking-bindings'
import { curatedModelRows, splitModelId } from '@shared/remote/model-curation'

type ModelRow = { id: string; provider: string; name?: string; available?: boolean }

// Model-switch state that must survive the picker unmounting (App unmounts it on close):
// a late-settling request could otherwise overwrite a newer pick or a session the user has
// since switched to. Module-level pending record + monotonic token: stale results (newer
// pick / different session) are ignored.
//
// Batch 4C (UAT): picking closes the picker IMMEDIATELY and the composer chip shows the
// pending model + switching state until the runtime acks. The ack may be slow or never
// come (unbound worker hung behind a spinner in the old flow), so the pick races a timeout:
// on timeout/error the pending record clears and the chip falls back to the still-current
// store model (revert) with an error toast. The store model is never optimistically
// overwritten, so revert needs no rollback write.
export type PendingModelSwitch = {
  token: number
  sessionFile: string
  requestedModel: string
}
let modelSwitchToken = 0
let pendingModelSwitch: PendingModelSwitch | null = null
const pendingSwitchListeners = new Set<() => void>()

/** How long a pick may wait for the runtime ack before reverting the chip + erroring. */
export const MODEL_SWITCH_TIMEOUT_MS = 15_000

function setPendingSwitchRecord(next: PendingModelSwitch | null): void {
  pendingModelSwitch = next
  for (const listener of pendingSwitchListeners) listener()
}

function clearPendingSwitchIfToken(token: number): void {
  if (pendingModelSwitch?.token === token) setPendingSwitchRecord(null)
}

/** Subscribe to pending-switch changes (composer chip + reopened picker rows). */
export function subscribePendingModelSwitch(listener: () => void): () => void {
  pendingSwitchListeners.add(listener)
  return () => {
    pendingSwitchListeners.delete(listener)
  }
}

/** Current pending switch snapshot (stable identity until it changes). */
export function peekPendingModelSwitch(): PendingModelSwitch | null {
  return pendingModelSwitch
}

export function ModelPicker() {
  const { t } = useTranslation()
  const open = useUIStore((s) => s.modelPickerOpen)
  const setOpen = useUIStore((s) => s.setModelPickerOpen)
  const currentModel = useUIStore((s) => s.runState.model)
  const sessionFile = useUIStore((s) => s.historySessionFile)
  const [models, setModels] = useState<ModelRow[]>(() => peekAvailableModels())
  const pendingSwitch = useSyncExternalStore(subscribePendingModelSwitch, peekPendingModelSwitch)
  const pendingModel =
    pendingSwitch && sessionFile && sessionFilesEqual(pendingSwitch.sessionFile, sessionFile)
      ? pendingSwitch.requestedModel
      : null
  const [activeIndex, setActiveIndex] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  const [loading, setLoading] = useState(() => isAvailableModelsPending())

  const reload = () => {
    const request = refreshAvailableModels().catch(() => peekAvailableModels())
    setLoading(isAvailableModelsPending())
    return request
  }

  useEffect(
    () =>
      subscribeAvailableModels((next) => {
        setModels(next)
        setLoading(isAvailableModelsPending())
      }),
    [],
  )

  const rows = useMemo(
    () => curatedModelRows(models, currentModel).map((r) => ({ fullId: r.fullId, label: r.label })),
    [models, currentModel],
  )
  const active = rows.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), rows.length - 1)

  useEffect(() => {
    if (!open) return
    setModels(peekAvailableModels())
    setActiveIndex(0)
    void loadModelThinkingBindings()
    void reload()
    const frame = requestAnimationFrame(() => listRef.current?.focus())
    const unsub = onAppEvent((event) => {
      // Worker bound a session and pushed its runtime model state → the picker's
      // earlier SDK fallback may have been empty (worker not ready yet). Reload.
      if (event?.type !== 'run') return
      if (event.phase !== 'state' && event.phase !== 'started') return
      void reload()
    })
    return () => {
      cancelAnimationFrame(frame)
      unsub()
    }
  }, [open])

  useEffect(() => {
    if (!open || !rows.length) return
    const selected = rows.findIndex((r) => r.fullId === currentModel)
    if (selected >= 0) setActiveIndex(selected)
    // Only on open / catalog change: re-seating the cursor on every currentModel change
    // could fight keyboard navigation while a pick is confirming.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, models])

  useEffect(() => {
    listRef.current?.querySelector('[data-nav-active]')?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  if (!open) return null

  const pick = async (fullId: string) => {
    const requestedModel = fullId
    if (!sessionFile) {
      // Draft session: preview the model's bound thinking level (applied for real on creation).
      const bound = boundThinkingLevelFor(requestedModel)
      useUIStore.getState().setRunState({ model: requestedModel, ...(bound ? { thinkingLevel: bound } : {}) })
      setOpen(false)
      return
    }
    const targetFile = sessionFile
    // Close the picker NOW (batch 4C): the composer chip carries the pending/switching
    // state from here until the runtime acks. The request may settle after the session
    // switched or a newer pick landed: token + session guards ignore stale results.
    const token = ++modelSwitchToken
    setPendingSwitchRecord({ token, sessionFile: targetFile, requestedModel })
    setOpen(false)
    const { provider, modelId } = splitModelId(requestedModel)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const response = await Promise.race([
        ipcClient.invoke('model.set', {
          sessionId: '',
          sessionFile: targetFile,
          provider,
          modelId,
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(t('composer:switchModelTimeout', { key: requestedModel }))),
            MODEL_SWITCH_TIMEOUT_MS,
          )
        }),
      ])
      if (token !== modelSwitchToken) return
      const actualModel = response.modelId || requestedModel
      // The confirmed model belongs to the session it was set on, even if the view moved on.
      useUIStore.getState().setSessionRunState(targetFile, { model: actualModel })
      commitSessionDisplayMeta(targetFile, { model: actualModel })
      clearPendingSwitchIfToken(token)
      const now = useUIStore.getState()
      if (!sessionFilesEqual(now.historySessionFile, targetFile)) return
      // Boot guard silences toast.success for the first 22s after launch; a
      // user-initiated model switch must still confirm visibly.
      userActionToast.success(t('composer:switchedModel', { key: actualModel }))
    } catch (e) {
      if (token !== modelSwitchToken) return
      // Revert: clearing the pending record drops the chip back to the store model,
      // which was never overwritten optimistically.
      clearPendingSwitchIfToken(token)
      const now = useUIStore.getState()
      if (!sessionFilesEqual(now.historySessionFile, targetFile)) return
      console.error('model.set failed:', e)
      toast.error(e instanceof Error ? e.message : t('composer:switchFailed'))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
    } else if (e.key === 'Home') {
      e.preventDefault()
      setActiveIndex(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      setActiveIndex(rows.length - 1)
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      const row = rows[active]
      if (row && row.fullId !== pendingModel) void pick(row.fullId)
    }
  }

  return (
    <ComposerPopover
      anchorSelector="[data-composer-model-chip]"
      width={360}
      label={t('composer:selectModelTitle')}
      onClose={() => setOpen(false)}
    >
      <div
        ref={listRef}
        tabIndex={-1}
        aria-label={t('composer:selectModelTitle')}
        onKeyDown={onListKeyDown}
        className="min-h-0 flex-1 overflow-y-auto py-1 outline-none"
      >
        {rows.length === 0 ? (
          <div className="flex items-center justify-center gap-1.5 px-4 py-6 text-center text-[12px] text-muted-foreground/50">
            {loading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                {t('composer:loadingModels')}
              </>
            ) : (
              t('composer:noModels')
            )}
          </div>
        ) : (
          rows.map((row, i) => {
            const selected = row.fullId === currentModel
            const pending = pendingModel === row.fullId
            const focused = i === active
            return (
              <button
                key={row.fullId}
                type="button"
                aria-current={selected || undefined}
                data-nav-active={focused || undefined}
                onClick={() => void pick(row.fullId)}
                onMouseMove={() => setActiveIndex(i)}
                onFocus={() => setActiveIndex(i)}
                disabled={pending}
                aria-busy={pending}
                className={cn(
                  'picker-row flex w-full items-center gap-2 py-1.5 pl-3 pr-3 text-left disabled:cursor-wait disabled:opacity-70',
                  focused && 'bg-[var(--bg-hover)]',
                )}
              >
                <span className={cn('min-w-0 flex-1 truncate text-[12.5px]', selected ? 'font-medium text-foreground' : 'text-foreground/85')}>
                  {row.label}
                </span>
                {pending && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />}
              </button>
            )
          })
        )}
      </div>
    </ComposerPopover>
  )
}
