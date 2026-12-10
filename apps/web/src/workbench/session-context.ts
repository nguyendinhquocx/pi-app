/**
 * Landing context merge helpers (SPEC-2026-12-06-li-worker-turn-start-perf T5).
 *
 * `refreshSessionContext` applies the four landing RPC results per-section with a
 * stillSelected guard. The model section needs a functional-updater guard (Gemini P2-5):
 * a late model.list must not stomp a model the user just picked — the explicit pick wins
 * over the host's reported current value; only the thinking-level catalog refreshes.
 */

export type HostModelListShape = {
  models: Array<{ id: string; name?: string | null; provider?: string; group?: string }>
  current?: string | null
  thinking?: string | null
  availableThinking: string[]
}

export type ModelUserOverride = { modelId: string; thinking?: string | null }

/**
 * Merge one model.list result into the session meta state (generic: works with the
 * Workbench's sessionMeta shape, preserving context/usage untouched).
 * - No explicit user pick: host current/thinking win (falling back to what is shown).
 * - Explicit user pick: model is re-applied from the pick (surviving intermediate state
 *   resets); only thinkingLevels (the catalog) refresh from the host.
 */
export function mergeModelList<T extends { model: string | null; thinking: string | null; thinkingLevels: string[] }>(
  state: T,
  result: HostModelListShape,
  override: ModelUserOverride | null,
): T {
  if (override) {
    // The pick wins even if intermediate state resets (session switch, landing re-open):
    // re-apply the picked model explicitly, keep its thinking, refresh the level catalog.
    return { ...state, model: override.modelId, thinkingLevels: result.availableThinking }
  }
  return {
    ...state,
    model: result.current ?? state.model,
    thinking: result.thinking ?? state.thinking,
    thinkingLevels: result.availableThinking,
  }
}

/**
 * Latest model/thinking recorded on any timeline turn, scanning newest-first.
 * The host projector stamps meta only on the LAST turn of a history snapshot
 * (projector.ts); live turns appended by watcher deltas carry no meta. Reading
 * only `turns.at(-1)` therefore loses the model name as soon as a live turn
 * lands — the flaky "Model" placeholder on TUI-owned (external) sessions,
 * whose model.list `current` is also empty (no bound worker to report it).
 */
export function latestTurnMeta(
  turns: readonly { meta?: { model?: string; thinking?: string } }[],
): { model?: string; thinking?: string } {
  // Model and thinking scan independently: a newer turn carrying only thinking must
  // not hide the model recorded on an older turn (and vice versa).
  let model: string | undefined
  let thinking: string | undefined
  for (let i = turns.length - 1; i >= 0 && (model === undefined || thinking === undefined); i--) {
    const meta = turns[i]?.meta
    if (model === undefined && meta?.model) model = meta.model
    if (thinking === undefined && meta?.thinking) thinking = meta.thinking
  }
  return { model, thinking }
}
