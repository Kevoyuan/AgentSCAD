import { jobAccessFilter, type JobAccessScope } from '@/lib/job-session'

export function caseFilter(access: JobAccessScope, params: URLSearchParams) {
  const partFamily = params.get('partFamily')
  const scope = {
    ...jobAccessFilter(access),
    state: 'DELIVERED',
    ...(partFamily ? { partFamily } : {}),
  }
  if (params.get('recent') === '1') return scope
  const keywords = (params.get('q') ?? '').trim().toLowerCase().split(/\s+/)
    .filter(word => word.length >= 2).slice(0, 12)
  if (!keywords.length) return null
  return {
    ...scope,
    OR: keywords.map(keyword => ({ inputRequest: { contains: keyword } })),
  }
}
