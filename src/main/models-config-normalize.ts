import type { PiModelDefinition, PiModelsConfig, PiProviderConfig } from './pi-models-json'
import { uiText } from './ui-language'

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  return null
}

function cloneRecord<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function normalizeModel(raw: unknown, warnings: string[], context: string): PiModelDefinition | null {
  const model = asRecord(raw)
  if (!model) {
    warnings.push(`${context}: ${uiText({ vi: 'mục model không phải đối tượng', en: 'model entry is not an object', zh: '模型项不是对象' })}`)
    return cloneRecord(raw) as PiModelDefinition
  }
  if (typeof model.id !== 'string' || !model.id.trim()) {
    warnings.push(`${context}: ${uiText({ vi: 'thiếu id', en: 'missing id', zh: '缺少 id' })}`)
  }
  return cloneRecord(model) as PiModelDefinition
}

function normalizeProvider(raw: unknown, warnings: string[], key: string): PiProviderConfig | null {
  const provider = asRecord(raw)
  if (!provider) {
    warnings.push(`${uiText({ vi: `Nhà cung cấp “${key}” không phải đối tượng`, en: `Provider "${key}" is not an object`, zh: `供应商「${key}」不是对象` })}`)
    return cloneRecord(raw) as PiProviderConfig
  }
  if (provider.models !== undefined && !Array.isArray(provider.models)) {
    warnings.push(`${uiText({ vi: `Nhà cung cấp “${key}”: models phải là mảng`, en: `Provider "${key}": models should be an array`, zh: `供应商「${key}」: models 应为数组` })}`)
    return cloneRecord(provider) as PiProviderConfig
  }

  const normalized = cloneRecord(provider) as PiProviderConfig
  if (Array.isArray(provider.models)) {
    normalized.models = provider.models
      .map((model, index) => normalizeModel(model, warnings, `providers.${key}.models[${index}]`))
      .filter((model): model is PiModelDefinition => model !== null)
  }
  return normalized
}

/** Keep upstream values verbatim; structural warnings are UI-only, validity is the active SDK's call. */
export function normalizeModelsConfig(raw: unknown): { config: PiModelsConfig; warnings: string[] } {
  const warnings: string[] = []
  const root = asRecord(raw)
  if (!root) {
    return { config: { providers: {} }, warnings: [uiText({ vi: 'Đối tượng gốc không hợp lệ', en: 'Invalid root object', zh: '根对象无效' })] }
  }
  const providersSource = asRecord(root.providers)
  if (!providersSource) {
    return {
      config: { ...cloneRecord(root), providers: {} } as PiModelsConfig,
      warnings: [root.providers === undefined
        ? uiText({ vi: 'Thiếu providers', en: 'Missing providers', zh: '缺少 providers' })
        : uiText({ vi: 'providers không phải đối tượng', en: 'providers is not an object', zh: 'providers 不是对象' })],
    }
  }

  const providers: Record<string, PiProviderConfig> = {}
  for (const [key, value] of Object.entries(providersSource)) {
    const provider = normalizeProvider(value, warnings, key)
    if (provider) providers[key] = provider
  }
  return { config: { ...cloneRecord(root), providers } as PiModelsConfig, warnings }
}
