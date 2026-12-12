import { NextResponse } from 'next/server'
import { PROVIDER_PRESETS } from '@/lib/provider-catalog'
import { directoryAllowsText } from '@/lib/provider-model-discovery'

const aliases: Record<string, string> = {
  mimo: 'xiaomi-token-plan-cn', zhipu: 'zhipuai', 'z-ai': 'zai',
  moonshot: 'moonshotai-cn', 'minimax-global': 'minimax',
  bailian: 'alibaba-cn', together: 'togetherai',
}

interface Entry {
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
  const catalog: Record<string, { id: string; name: string }[]> = {}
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
      .map(({ id, name }) => ({ id, name: typeof name === 'string' ? name : id }))
  }
  if (!Object.values(catalog).some(entries => entries.length)) throw new Error('Empty catalog')
  return { catalog, syncedAt: new Date().toISOString() }
}

let cached: Awaited<ReturnType<typeof publicDirectory>> | undefined
let pending: ReturnType<typeof publicDirectory> | undefined
let attempted = 0
let failed = false

export async function GET(request: Request) {
  const manual = new URL(request.url).searchParams.has('refresh')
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
  if (!cached) return NextResponse.json({ error: 'Unavailable' }, { status: 503 })
  return NextResponse.json({ ...cached, failed }, { headers: { 'Cache-Control': 'no-store' } })
}
