/**
 * Curated model list shared by the web and desktop pickers (single source; Android keeps a
 * Kotlin mirror in Sheets.kt, guarded by a parity test that reads this file).
 *
 * Models the owner actually runs — the picker shows exactly these flat rows when the host
 * catalog reports any of them (add an id here when a new model joins the rotation). Hosts
 * without any curated model fall back to the full catalog, still flat.
 */
export const CURATED_MODEL_IDS = [
  'openai-codex/gpt-6-luna',
  'openai-codex/gpt-6.1-terra',
  'openai-codex/gpt-6.2-sol',
  'zai/glm-5.3-flash',
  'meta/muse-ember-1.1',
  'deepseek/deepseek-flash',
] as const

/** A catalog row in either client shape: web rows carry the full `provider/model` id,
 *  desktop rows carry a bare id plus a separate provider field. */
export interface CuratedModelLike {
  id: string
  provider?: string
}

/** Full `provider/model` id for a catalog row in either shape. With a provider, a bare id
 *  may itself contain slashes (`gpt/new` under provider `openai`) — only an id already
 *  prefixed with `${provider}/` counts as full. */
export function fullModelId(m: CuratedModelLike): string {
  if (!m.provider) return m.id
  return m.id.startsWith(`${m.provider}/`) ? m.id : `${m.provider}/${m.id}`
}

/** Split a full id at the first slash; a bare id yields an empty provider. */
export function splitModelId(fullId: string): { provider: string; modelId: string } {
  const slash = fullId.indexOf('/')
  return slash > 0
    ? { provider: fullId.slice(0, slash), modelId: fullId.slice(slash + 1) }
    : { provider: '', modelId: fullId }
}

/** `gpt-6.2-sol [openai-codex]` — short id plus provider, mirroring the Li TUI picker. */
export function modelRowLabel(m: CuratedModelLike): string {
  const full = fullModelId(m)
  const slash = full.indexOf('/')
  return slash > 0 ? `${full.slice(slash + 1)} [${full.slice(0, slash)}]` : full
}

export interface CuratedModelRow<T extends CuratedModelLike> {
  model: T
  fullId: string
  label: string
}

/**
 * Flat picker rows: curated ids intersected with the host catalog; an empty intersection
 * falls back to the full catalog, still flat. An effective current model outside the list
 * is pinned first (synthetic row when the catalog does not carry it).
 */
export function curatedModelRows<T extends CuratedModelLike>(
  models: readonly T[],
  effectiveFullId: string | null | undefined,
): CuratedModelRow<T>[] {
  const byFullId = new Map<string, T>()
  for (const m of models) {
    const fullId = fullModelId(m)
    if (!byFullId.has(fullId)) byFullId.set(fullId, m)
  }
  const curated = CURATED_MODEL_IDS.filter((id) => byFullId.has(id))
  const baseIds = curated.length > 0 ? [...curated] : [...byFullId.keys()]
  const rows: CuratedModelRow<T>[] = baseIds.map((fullId) => {
    const model = byFullId.get(fullId) as T
    return { model, fullId, label: modelRowLabel(model) }
  })
  const effective = effectiveFullId || null
  if (effective && !rows.some((r) => r.fullId === effective)) {
    const existing = byFullId.get(effective)
    const model = existing ?? ({ id: effective, provider: splitModelId(effective).provider || undefined } as T)
    rows.unshift({ model, fullId: effective, label: modelRowLabel(model) })
  }
  return rows
}
