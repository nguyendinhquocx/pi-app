import { describe, expect, it } from 'vitest'
import { latestTurnMeta, mergeModelList } from './session-context'

const base = {
  model: null as string | null,
  thinking: null as string | null,
  thinkingLevels: ['off'] as string[],
  context: null,
  usage: null,
}

describe('mergeModelList (SPEC T5 P2-5 guard)', () => {
  it('without a user pick, the host current/thinking win', () => {
    const next = mergeModelList(base, {
      models: [{ id: 'zai/glm', name: 'GLM', group: 'login' }],
      current: 'zai/glm',
      thinking: 'medium',
      availableThinking: ['off', 'medium', 'high'],
    }, null)
    expect(next.model).toBe('zai/glm')
    expect(next.thinking).toBe('medium')
    expect(next.thinkingLevels).toEqual(['off', 'medium', 'high'])
  })

  it('without a user pick, an absent host current keeps the shown model', () => {
    const next = mergeModelList({ ...base, model: 'zai/glm', thinking: 'low' }, {
      models: [],
      availableThinking: ['off'],
    }, null)
    expect(next.model).toBe('zai/glm')
    expect(next.thinking).toBe('low')
  })

  it('an explicit user pick survives a late model.list — re-applied even over a state reset', () => {
    const next = mergeModelList(base, {
      models: [{ id: 'host/late', name: 'Host Late', group: 'login' }],
      current: 'host/late',
      thinking: 'high',
      availableThinking: ['off', 'high'],
    }, { modelId: 'user/picked' })
    expect(next.model).toBe('user/picked')
    expect(next.thinking).toBeNull()
    expect(next.thinkingLevels).toEqual(['off', 'high'])
  })

  it('merge preserves unknown extra fields (context/usage) untouched', () => {
    const withContext = { ...base, context: { tokens: 5 }, usage: { turns: 2 } }
    const next = mergeModelList(withContext, { models: [], current: 'x/y', availableThinking: ['off'] }, null)
    expect(next.context).toEqual({ tokens: 5 })
    expect(next.usage).toEqual({ turns: 2 })
  })

  it('merge never mutates the input state', () => {
    const input = { ...base, model: 'a/b' }
    mergeModelList(input, { models: [], current: 'x/y', availableThinking: [] }, null)
    expect(input.model).toBe('a/b')
  })
})

describe('latestTurnMeta', () => {
  it('reads meta from the last turn when present', () => {
    expect(latestTurnMeta([{ meta: { model: 'a/b' } }])).toEqual({ model: 'a/b', thinking: undefined })
  })

  it('scans past live turns without meta to the newest turn carrying it (external-session regression)', () => {
    const turns = [
      { meta: { model: 'meta/glm', thinking: 'max' } },
      {},
      {},
    ]
    expect(latestTurnMeta(turns)).toEqual({ model: 'meta/glm', thinking: 'max' })
  })

  it('prefers the newest meta over older ones', () => {
    const turns = [{ meta: { model: 'old/m' } }, { meta: { model: 'new/m' } }]
    expect(latestTurnMeta(turns).model).toBe('new/m')
  })

  it('model and thinking scan independently: a thinking-only newer turn does not hide the older model', () => {
    const turns = [
      { meta: { model: 'meta/glm' } },
      { meta: { thinking: 'max' } },
      {},
    ]
    expect(latestTurnMeta(turns)).toEqual({ model: 'meta/glm', thinking: 'max' })
  })

  it('returns empty when no turn carries meta', () => {
    expect(latestTurnMeta([])).toEqual({})
    expect(latestTurnMeta([{}, {}])).toEqual({})
  })
})
