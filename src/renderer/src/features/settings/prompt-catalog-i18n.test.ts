import { describe, expect, it } from 'vitest'
import { resolvePromptRowDisplay, type PromptRowLike } from './prompt-catalog-i18n'

type T = Parameters<typeof resolvePromptRowDisplay>[1]
const echoKey = ((key: string) => key) as unknown as T

const globalRow = (description: string): PromptRowLike => ({
  id: 'builtin:system:global',
  category: 'pi_builtin',
  name: 'SYSTEM.md',
  description,
  path: null,
  command: '',
})

describe('resolvePromptRowDisplay: system-global create detection per locale', () => {
  it.each([
    ['en new', 'Not created yet; saving writes ~/.pi/agent/SYSTEM.md and replaces the built-in default'],
    ['en legacy', 'Saving will write ~/.pi/agent/SYSTEM.md'],
    ['vi', 'Chưa được tạo; lưu sẽ ghi vào ~/.pi/agent/SYSTEM.md và thay văn bản mặc định tích hợp sẵn'],
    ['zh', '尚未创建；保存后将写入 ~/.pi/agent/SYSTEM.md，并替换内置默认文案'],
  ])('%s description resolves to the create variant', (_label, description) => {
    const display = resolvePromptRowDisplay(globalRow(description), echoKey)
    expect(display.name).toBe('settings:prompts.items.systemGlobal.nameCreate')
    expect(display.description).toBe('settings:prompts.items.systemGlobal.descriptionCreate')
  })

  it('existing-file descriptions resolve to the exists variant', () => {
    for (const description of [
      'Replaces the default harness system prompt',
      'Thay thế system prompt harness mặc định',
      '替换默认 harness 系统提示词',
    ]) {
      const display = resolvePromptRowDisplay(globalRow(description), echoKey)
      expect(display.name).toBe('settings:prompts.items.systemGlobal.nameExists')
      expect(display.description).toBe('settings:prompts.items.systemGlobal.descriptionExists')
    }
  })
})
