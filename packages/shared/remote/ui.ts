import { z } from 'zod'

/**
 * Extension UI requests forwarded to remote clients. Mirrors `ExtensionUIRequest`
 * (src/worker/desktop-ui-bridge.ts) plus the routing key; answers use the same
 * response shape the desktop sends to `extension.respondUI`.
 */

const base = { id: z.string(), sessionKey: z.string(), timeout: z.number().positive().optional() }

export const UiQuestionSchema = z
  .object({
    question: z.string(),
    header: z.string().optional(),
    multiSelect: z.boolean().optional(),
    options: z.array(
      z
        .object({
          label: z.string(),
          description: z.string().optional(),
          hasPreview: z.boolean().optional(),
          preview: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict()
export type UiQuestion = z.infer<typeof UiQuestionSchema>

export const UiRequestSchema = z.union([
  z.object({ ...base, method: z.literal('select'), title: z.string(), options: z.array(z.string()) }).strict(),
  z.object({ ...base, method: z.literal('confirm'), title: z.string(), message: z.string() }).strict(),
  z.object({ ...base, method: z.literal('input'), title: z.string(), placeholder: z.string().optional() }).strict(),
  z.object({ ...base, method: z.literal('editor'), title: z.string(), prefill: z.string().optional() }).strict(),
  z
    .object({ ...base, method: z.literal('notify'), message: z.string(), notifyType: z.enum(['info', 'warning', 'error']).optional() })
    .strict(),
  z
    .object({
      ...base,
      method: z.literal('custom'),
      kind: z.literal('ask_user_question'),
      /** Present only for typed TUI-owner requests; legacy worker requests omit it. */
      schemaVersion: z.literal(1).optional(),
      source: z.literal('tui-owner').optional(),
      questions: z.array(UiQuestionSchema),
      toolCallId: z.string().optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      method: z.literal('custom'),
      kind: z.literal('image_review'),
      image: z.string(),
      title: z.string(),
      question: z.string(),
      context: z.string().optional(),
      options: z.array(z.string()),
      allowFeedback: z.boolean(),
    })
    .strict(),
])
export type UiRequest = z.infer<typeof UiRequestSchema>

/** Same fields as the desktop `extension.respondUI` payload, minus routing. */
export const UiResponseSchema = z
  .object({
    id: z.string(),
    /** Required by the TUI-owner route; legacy worker clients may omit it. */
    sessionKey: z.string().optional(),
    /** Immutable id for one complete-form submission. Required for TUI-owner requests. */
    submissionId: z.string().optional(),
    value: z.string().optional(),
    confirmed: z.boolean().optional(),
    cancelled: z.boolean().optional(),
    result: z.unknown().optional(),
  })
  .strict()
export type UiResponse = z.infer<typeof UiResponseSchema>

/** Shared TS canonicalization used by host and clients before SHA-256 receipt matching. */
export function canonicalUiResultJson(value: unknown): string {
  if (value === null || value === undefined) throw new Error('null_or_missing')
  if (typeof value === 'string') {
    let out = '"'
    for (let index = 0; index < value.length; index++) {
      const unit = value.charCodeAt(index)
      if (unit === 0x22) out += '\\"'
      else if (unit === 0x5c) out += '\\\\'
      else if (unit <= 0x1f) out += `\\u${unit.toString(16).padStart(4, '0')}`
      else if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(index + 1)
        if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error('invalid_unicode_scalar')
        out += value[index] + value[index + 1]
        index++
      } else if (unit >= 0xdc00 && unit <= 0xdfff) throw new Error('invalid_unicode_scalar')
      else out += value[index]
    }
    return out + '"'
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) throw new Error('non_integer_number')
    return String(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalUiResultJson).join(',')}]`
  if (typeof value !== 'object') throw new Error('non_json_value')
  const record = value as Record<string, unknown>
  const compareCodePoints = (a: string, b: string): number => {
    const aa = Array.from(a, (c) => c.codePointAt(0)!)
    const bb = Array.from(b, (c) => c.codePointAt(0)!)
    for (let i = 0; i < Math.min(aa.length, bb.length); i++) if (aa[i] !== bb[i]) return (aa[i] as number) - (bb[i] as number)
    return aa.length - bb.length
  }
  const keys = Object.keys(record).sort(compareCodePoints)
  return `{${keys.map((key) => `${canonicalUiResultJson(key)}:${canonicalUiResultJson(record[key])}`).join(',')}}`
}

export const UiDismissSchema = z
  .object({
    id: z.string(),
    sessionKey: z.string(),
    by: z.enum(['desktop', 'remote', 'system']),
    source: z.enum(['worker', 'tui-owner']).optional(),
    outcome: z.enum(['accepted', 'cancelled', 'answered_elsewhere', 'expired', 'generation_stale', 'not_owner', 'owner_closed']).optional(),
    submissionId: z.string().optional(),
    fingerprint: z.string().optional(),
  })
  .strict()
export type UiDismiss = z.infer<typeof UiDismissSchema>
