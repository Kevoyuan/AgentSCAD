const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningEffort = typeof levels[number]

export function isEffort(value: unknown): value is ReasoningEffort {
  return levels.some(level => level === value)
}

export function effortMetadata(baseUrl: string, entry: Record<string, unknown>) {
  const host = new URL(baseUrl).hostname
  if (host === 'api.anthropic.com') return {}
  const options = Array.isArray(entry.reasoning_options) ? entry.reasoning_options : []
  const values = entry.supported_reasoning_efforts ?? options.find(option => option?.type === 'effort')?.values
  if (!Array.isArray(values)) return {}
  const available = new Set(values.filter(isEffort))
  if (host === 'api.deepseek.com' && options.some(option => option?.type === 'toggle')) available.add('none')
  if (host === 'openrouter.ai' || host === 'generativelanguage.googleapis.com') available.delete('max')
  const efforts = levels.filter(level => available.has(level))
  return efforts.length ? { efforts } : {}
}
