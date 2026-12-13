import { describe, expect, it } from 'vitest'
import { CURATED_MODEL_IDS, curatedModelRows, fullModelId, modelRowLabel, splitModelId } from '../model-curation'

describe('model curation (shared picker source)', () => {
  it('curates exactly the six owner models, in picker order', () => {
    expect(CURATED_MODEL_IDS).toEqual([
      'openai-codex/gpt-6-luna',
      'openai-codex/gpt-6.1-terra',
      'openai-codex/gpt-6.2-sol',
      'zai/glm-5.3-flash',
      'meta/muse-ember-1.1',
      'deepseek/deepseek-flash',
    ])
  })

  it('intersects the catalog in curated order (web full-id shape)', () => {
    const rows = curatedModelRows(
      [{ id: 'other/x' }, { id: 'deepseek/deepseek-flash' }, { id: 'openai-codex/gpt-6-luna' }],
      'openai-codex/gpt-6-luna',
    )
    expect(rows.map((r) => r.fullId)).toEqual(['openai-codex/gpt-6-luna', 'deepseek/deepseek-flash'])
    expect(rows.map((r) => r.label)).toEqual(['gpt-6-luna [openai-codex]', 'deepseek-flash [deepseek]'])
  })

  it('accepts the desktop bare-id + provider shape', () => {
    const rows = curatedModelRows(
      [
        { id: 'gpt-6.2-sol', provider: 'openai-codex' },
        { id: 'something', provider: 'other' },
      ],
      'openai-codex/gpt-6.2-sol',
    )
    expect(rows.map((r) => r.fullId)).toEqual(['openai-codex/gpt-6.2-sol'])
    expect(rows[0].label).toBe('gpt-6.2-sol [openai-codex]')
  })

  it('falls back to the full flat catalog when nothing curated is reported', () => {
    const rows = curatedModelRows([{ id: 'a/one' }, { id: 'b/two' }], 'a/one')
    expect(rows.map((r) => r.fullId)).toEqual(['a/one', 'b/two'])
  })

  it('pins an effective current model outside the list (synthetic when not in catalog)', () => {
    const rows = curatedModelRows([{ id: 'openai-codex/gpt-6-luna' }], 'foo/bar')
    expect(rows.map((r) => r.fullId)).toEqual(['foo/bar', 'openai-codex/gpt-6-luna'])
    expect(rows[0].label).toBe('bar [foo]')
  })

  it('fullModelId / splitModelId / modelRowLabel agree across shapes', () => {
    expect(fullModelId({ id: 'gpt-6-luna', provider: 'openai-codex' })).toBe('openai-codex/gpt-6-luna')
    expect(fullModelId({ id: 'openai-codex/gpt-6-luna' })).toBe('openai-codex/gpt-6-luna')
    expect(fullModelId({ id: 'openai-codex/gpt-6-luna', provider: 'openai-codex' })).toBe('openai-codex/gpt-6-luna')
    // Desktop bare ids may contain slashes; with a provider they are still bare.
    expect(fullModelId({ id: 'gpt/new', provider: 'openai' })).toBe('openai/gpt/new')
    expect(modelRowLabel({ id: 'gpt/new', provider: 'openai' })).toBe('gpt/new [openai]')
    expect(fullModelId({ id: 'bare' })).toBe('bare')
    expect(splitModelId('openai-codex/gpt-6-luna')).toEqual({ provider: 'openai-codex', modelId: 'gpt-6-luna' })
    expect(splitModelId('bare')).toEqual({ provider: '', modelId: 'bare' })
    expect(modelRowLabel({ id: 'bare' })).toBe('bare')
  })
})
