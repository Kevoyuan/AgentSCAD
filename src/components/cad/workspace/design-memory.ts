import { renderSkill, type CaseSkill } from '../case-skill'
import type { Job } from '../types'

const historyKey = 'agentscad.rebuild-memory.v1'
export type DesignReference = { name: string; example: string }

function tokens(text: string) {
  const latin = text.toLowerCase().match(/[a-z]{3,}/g) ?? []
  const chinese = Array.from(text.matchAll(/(?=([\u3400-\u9fff]{2}))/g), match => match[1])
  return new Set([...latin, ...chinese].filter(word => !['the','make','with','create','一个','设计','生成','创建','毫米','需要'].includes(word)))
}

function history(): DesignReference[] {
  try {
    const data = JSON.parse(localStorage.getItem(historyKey) ?? '[]')
    return Array.isArray(data) ? data.filter(row => typeof row?.name === 'string' && typeof row.example === 'string') : []
  } catch { return [] }
}

export function rememberRebuild(job: Job, values: Record<string, unknown>) {
  if (job.state !== 'DELIVERED') return
  const name = job.inputRequest.slice(0, 100)
  const example = JSON.stringify(values)
  try {
    const entries = history().filter(row => row.name !== name)
    localStorage.setItem(historyKey, JSON.stringify([{ name, example }, ...entries].slice(0, 30)))
  } catch { /* Local storage may be unavailable in private browsing. */ }
}

export function forgetRebuilds() {
  localStorage.removeItem(historyKey)
}

export function matchReference(request: string) {
  const words = tokens(request)
  if (!words.size) return
  const candidates: DesignReference[] = []
  try {
    const skills: CaseSkill[] = JSON.parse(localStorage.getItem('agentscad.case-skills.v1') ?? '[]')
    for (const skill of skills) {
      const result = renderSkill(skill, {})
      if (result.valid) candidates.push({ name: skill.name.slice(0, 100), example: result.text })
    }
  } catch { /* Ignore damaged local entries. */ }
  let best: DesignReference | undefined
  let highest = 0
  for (const item of [...candidates, ...history()]) {
    const terms = tokens(item.name)
    const common = [...terms].filter(term => words.has(term)).length
    const score = common / Math.max(terms.size, words.size)
    if (common && score >= 0.5 && score > highest && item.example.length <= 5000) {
      highest = score
      best = item
    }
  }
  return best
}
