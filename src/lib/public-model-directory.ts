import { effortMetadata, type ReasoningEffort } from './reasoning-effort'
import { directoryAllowsText, discoverProviderModels } from './provider-model-discovery'
import type { ProviderConfig } from './provider-settings'
import { PROVIDER_PRESETS } from '@/lib/provider-catalog'

const aliases: Record<string, string> = {
  mimo: 'xiaomi-token-plan-cn', zhipu: 'zhipuai', 'z-ai': 'zai',
  moonshot: 'moonshotai-cn', 'minimax-global': 'minimax',
  bailian: 'alibaba-cn', together: 'togetherai',
}

interface Entry extends Record<string, unknown> {
  id: string
  name: string
  release_date?: string
  status?: string
  modalities?: { input?: string[]; output?: string[] }
}

async function publicDirectory() {
  const response = await fetch('https://models.dev/api.json', {
    cache: 'no-store', signal: AbortSignal.timeout(10000), redirect: 'error',
  })
  if (!response.ok) throw new Error('Public catalog unavailable')
  const data: Record<string, { models: Record<string, Entry> }> = await response.json()
  const catalog: Record<string, { id: string; name: string; efforts?: ReasoningEffort[] }[]> = {}
  for (const preset of PROVIDER_PRESETS) {
    if (!preset.apiKeyEnv || preset.category === 'local') continue
    const entries = Object.values(data[aliases[preset.id] ?? preset.id]?.models ?? {})
    catalog[preset.id] = entries.filter(entry =>
      typeof entry?.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9./:_-]{0,255}$/.test(entry.id)
      && entry.status !== 'deprecated' && entry.status !== 'retired'
      && entry.modalities?.input?.includes('text') && entry.modalities?.output?.includes('text')
      && directoryAllowsText(preset.baseUrl, {}, entry.id)
    ).sort((a, b) => {
      const byDate = (b.release_date ?? '').localeCompare(a.release_date ?? '')
      return byDate || a.id.length - b.id.length || a.id.localeCompare(b.id)
    })
      .map(entry => ({
        id: entry.id, name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : entry.id,
        ...(['openai', 'google', 'deepseek', 'openrouter'].includes(preset.id)
          ? effortMetadata(preset.baseUrl, entry) : {}),
      }))
  }
  if (!Object.values(catalog).some(entries => entries.length)) throw new Error('Empty catalog')
  return { catalog, syncedAt: new Date().toISOString() }
}

let cached: Awaited<ReturnType<typeof publicDirectory>> | undefined
let pending: ReturnType<typeof publicDirectory> | undefined
let attempted = 0
let failed = false

export async function getPublicDirectory(manual = false) {
  const interval = manual ? 30_000 : failed ? 300_000 : 3_600_000
  if (!pending && Date.now() - attempted >= interval) {
    attempted = Date.now()
    pending = publicDirectory().finally(() => { pending = undefined })
  }
  try {
    if (pending) {
      cached = await pending
      failed = false
    }
  } catch {
    failed = true
  }
  return cached && { ...cached, failed }
}

export async function connectionDirectory(provider: ProviderConfig, refresh = false) {
  const preset = PROVIDER_PRESETS.find(item => item.apiKeyEnv && item.baseUrl === provider.baseUrl.replace(/\/+$/, ''))
  const [result, directory] = await Promise.all([
    discoverProviderModels(provider, refresh),
    preset ? getPublicDirectory(refresh) : undefined,
  ])
  const entries = preset && directory?.catalog[preset.id]
  if (!entries) return result
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  return { ...result, models: result.models.map(model => {
    const entry = byId.get(model.id)
    if (!entry) return model
    return { ...model, name: model.name === model.id ? entry.name : model.name,
      efforts: model.efforts ?? entry.efforts }
  }) }
}
