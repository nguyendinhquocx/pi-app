/** Normalize SDK / upstream raw errors into timeline-readable copy. */

import i18n from '@renderer/lib/i18n'

export function formatAgentErrorForTimeline(raw: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return i18n.t('common:errorBoundary.unknown')

  if (/^Request was aborted\.?$/i.test(trimmed)) {
    return i18n.t('timeline:agentErrorAborted')
  }

  const jsonStart = trimmed.indexOf('{')
  if (jsonStart >= 0) {
    const maybeJson = trimmed.slice(jsonStart)
    try {
      const parsed = JSON.parse(maybeJson) as {
        error?: { message?: string; type?: string }
        message?: string
        type?: string
      }
      const inner =
        parsed?.error?.message ||
        parsed?.message ||
        (typeof parsed?.error === 'string' ? parsed.error : '')
      if (inner && String(inner).trim()) {
        const prefix = trimmed.slice(0, jsonStart).replace(/\s*Error:\s*\d+\s*$/i, '').trim()
        const type = parsed?.error?.type || parsed?.type
        const head = prefix || (type ? String(type) : 'Error')
        return `${head}\n${String(inner).trim()}`
      }
    } catch (e) {
      /* keep raw */
    }
  }

  if (/Aborted after \d+ retry attempt/i.test(trimmed)) {
    return trimmed.replace(
      /Aborted after (\d+) retry attempt/i,
      (_m, count: string) => i18n.t('timeline:agentErrorRetry', { count: Number(count) }),
    )
  }

  if (/empty_stream|upstream stream closed/i.test(trimmed)) {
    return i18n.t('timeline:agentErrorEmptyStream', { message: trimmed })
  }

  return trimmed
}

export function agentErrorKind(
  raw: string,
): 'error' | 'aborted' | 'retry' {
  const t = (raw || '').toLowerCase()
  if (/aborted|request was aborted/.test(t)) return 'aborted'
  if (/retry attempt|auto.?retry/.test(t)) return 'retry'
  return 'error'
}