'use client'

import { useEffect, useState } from 'react'
import { useI18n } from '@/components/i18n-provider'
import { PartFamilyIcon } from './part-family-icon'
import { CaseSkillPanel } from './case-skill-panel'
import { timeAgo } from './types'

interface SimilarJob {
  id: string
  inputRequest: string
  partFamily: string | null
  parameterValues: string | null
  createdAt: string
  hasPreview: boolean
}

function parameterSummary(raw: string | null) {
  if (!raw) return ''
  try {
    const values = JSON.parse(raw)
    if (!values || Array.isArray(values) || typeof values !== 'object') return ''
    return Object.entries(values)
      .filter(([, value]) => typeof value === 'number' || typeof value === 'boolean')
      .slice(0, 3).map(([name, value]) => [name, value].join('=')).join(' · ')
  } catch {
    return ''
  }
}

export function CaseMemory({ searchQuery, disabled, onUse }: {
  searchQuery: string
  disabled: boolean
  onUse: (description: string) => void
}) {
  const { t } = useI18n()
  const [panel, setPanel] = useState<string | null>()
  const [recent, setRecent] = useState(false)
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{ url: string; jobs: SimilarJob[] | null }>()
  const query = searchQuery.trim().slice(0, 256)
  const searchable = query.split(/\s+/).some(word => word.length >= 2)
  const matching = searchable && !recent
  const url = '/api/jobs/similar?' + (matching ? new URLSearchParams({ q: query }).toString() : 'recent=1')

  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: 'no-store' })
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (!Array.isArray(data.similar)) throw new Error()
        if (!controller.signal.aborted) setResult({ url, jobs: data.similar })
      } catch {
        if (!controller.signal.aborted) setResult({ url, jobs: null })
      }
    }, matching ? 300 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [url, retry, matching])

  const jobs = result?.url === url ? result.jobs : undefined
  return (
    <section id="case-memory" aria-label={t("Cases")} className="pb-1 text-[11px] text-[var(--shell-text-label)]">
      <div className="flex items-center justify-between gap-2 px-1 min-h-9">
        {panel !== undefined && <CaseSkillPanel source={panel} close={() => setPanel(undefined)} apply={text => { setPanel(undefined); onUse(text) }} />}
        <button className="linear-focus-ring text-[var(--shell-signal-soft)]" disabled={disabled} onClick={() => setPanel(null)}>{t("My skills")}</button>
        <strong>{matching ? t("Matching cases") : t("Recent cases")}</strong>
        {searchable && <button type="button" className="linear-focus-ring hover:underline" onClick={() => setRecent(!recent)}>
          {matching ? t("Recent cases") : t("Matching cases")}
        </button>}
      </div>
      <div className="stable-scrollbar max-h-[min(32dvh,260px)] overflow-y-auto overscroll-contain">
        {jobs === undefined ? <p role="status">{t("Searching previous parts…")}</p>
          : jobs === null ? <div role="alert">{t("Could not load cases")} <button type="button" className="linear-focus-ring min-h-11 underline"
              onClick={() => { setResult(undefined); setRetry(n => n + 1) }}>{t("Retry")}</button></div>
          : !jobs.length ? <p role="status">{matching ? t("No similar previous parts") : t("No completed cases yet")}</p>
          : jobs.map(job => (
            <div key={job.id} className="flex items-center gap-1 border-t border-[var(--shell-hairline)]">
            <button type="button" disabled={disabled}
              onClick={() => onUse(job.inputRequest)}
              className="linear-focus-ring flex min-h-14 min-w-0 flex-1 items-center gap-2 px-1 py-2 text-left hover:bg-[var(--shell-hover)] disabled:opacity-50">
              <span className="relative grid size-9 shrink-0 place-items-center overflow-hidden rounded">
                <PartFamilyIcon family={job.partFamily || 'unknown'} size={16} animate={false} />
                {job.hasPreview && (
                  <img alt="" loading="lazy" src={'/api/jobs/' + encodeURIComponent(job.id) + '/artifacts/png'}
                    className="absolute inset-0 size-full bg-[var(--shell-well)] object-contain" onError={e => { e.currentTarget.hidden = true }} />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 break-words text-[12px] text-[var(--shell-text)]">{job.inputRequest}</span>
                <span className="block truncate text-[10px]">{[timeAgo(job.createdAt), parameterSummary(job.parameterValues)].filter(Boolean).join(' · ')}</span>
              </span>
              <span className="max-w-20 text-[var(--shell-signal-soft)]">{t("Use description")}</span>
            </button>
            <button className="linear-focus-ring max-w-16 min-h-11 rounded px-1 hover:bg-[var(--shell-hover)]" disabled={disabled} onClick={() => setPanel(job.id)}>{t("Case to skill")}</button>
            </div>
          ))}
      </div>
      {!!jobs?.length && <p className="px-1 pt-1">{t("Only the description is copied.")}</p>}
    </section>
  )
}
