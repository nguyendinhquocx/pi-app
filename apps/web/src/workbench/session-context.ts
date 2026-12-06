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
