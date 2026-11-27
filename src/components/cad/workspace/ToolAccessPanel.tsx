'use client'

import * as React from 'react'
import { useI18n } from '@/components/i18n-provider'
import {
  TOOL_ACCESS_CHECKER_VERSION,
  type ToolAccessDeclaration,
  type ToolAccessReport,
} from '@/lib/assembly/tool-access'

type ToolAccessResponse = ToolAccessReport & {
  sourceSha256: string
  specSha256: string
  contractSha256: string
  confirmedRequirementCurrent: boolean
  productMotionApproval: 'NOT_RUN'
  physicalFunctionApproval: 'NOT_RUN'
  limitations: string
}

type Request = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export async function fetchToolAccessCheck(input: {
  jobId: string
  sourceSha256: string
  specSha256: string
}, request: Request = fetch): Promise<{ data?: ToolAccessResponse; error?: string }> {
  try {
    const response = await request(
      '/api/jobs/' + encodeURIComponent(input.jobId) + '/assembly/tool-access',
      {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceSha256: input.sourceSha256,
          specSha256: input.specSha256,
          confirmedDeclaration: true,
        }),
      },
    )
    if (response.status === 409) {
      return { error: 'The job or assembly changed during the tool-access check. Refresh before retrying.' }
    }
    if (response.status === 503) {
      return { error: 'The sampled tool-access check exceeded its execution budget. No result was approved.' }
    }
    if (!response.ok) {
      const issue = await response.json().catch(() => ({})) as { error?: string }
      return { error: typeof issue.error === 'string' ? issue.error : 'Sampled tool-access inspection failed.' }
    }
    const data = await response.json() as ToolAccessResponse
    if (data.schemaVersion !== 1 ||
        data.checkerVersion !== TOOL_ACCESS_CHECKER_VERSION ||
        data.sourceSha256 !== input.sourceSha256 ||
        data.specSha256 !== input.specSha256 ||
        !['PASS', 'FAIL', 'NOT_RUN', 'ERROR'].includes(data.status) ||
        !Array.isArray(data.approaches) ||
        data.approaches.some(item =>
          typeof item.id !== 'string' ||
          typeof item.instanceId !== 'string' ||
          !['PASS', 'FAIL', 'NOT_RUN'].includes(item.status) ||
          !Number.isSafeInteger(item.sampled) ||
          !Number.isSafeInteger(item.testedPairs) ||
          !Number.isFinite(item.gapMm)
        ) ||
        data.productMotionApproval !== 'NOT_RUN' ||
        data.physicalFunctionApproval !== 'NOT_RUN') {
      return { error: 'Tool-access results are not bound to this source and specification.' }
    }
    return { data }
  } catch {
    return { error: 'Sampled tool-access inspection failed.' }
  }
}

export function ToolAccessPanel({
  jobId,
  sourceSha256,
  specSha256,
  declaration,
}: {
  jobId: string
  sourceSha256: string
  specSha256: string
  declaration: ToolAccessDeclaration
}) {
  const { t } = useI18n()
  const [confirmed, setConfirmed] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState<{
    key: string
    data: ToolAccessResponse
  } | null>(null)
  const key = [jobId, sourceSha256, specSha256].join(':')
  const displayed = saved?.key === key ? saved.data : null
  const samples = declaration.samples ?? 12
  const tolerance = declaration.contactToleranceMm ?? 0.5

  const run = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!confirmed || loading) return
    setLoading(true)
    setError('')
    setSaved(null)
    const result = await fetchToolAccessCheck({ jobId, sourceSha256, specSha256 })
    if (result.data) setSaved({ key, data: result.data })
    else setError(result.error ?? 'Sampled tool-access inspection failed.')
    setLoading(false)
  }

  return <section className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2 text-xs"
    aria-label={t('Sampled tool access')}>
    <p className="font-medium">{t('Sampled tool access')}</p>
    <p className="mt-1 text-[var(--shell-text-label)]">
      {t('Declared cylindrical tool')}: {t('radius')} {declaration.toolRadiusMm.toFixed(3)} mm ·
      {' '}{t('length')} {declaration.toolLengthMm.toFixed(3)} mm
    </p>
    <p className="mt-1 text-[var(--shell-text-label)]">
      {t('Start {0} mm outside the target face, finish at {1} mm, tolerance {2} mm, {3} samples per approach.', {
        0: declaration.fromMm.toFixed(3),
        1: declaration.contactMm.toFixed(3),
        2: tolerance.toFixed(3),
        3: samples,
      })}
    </p>
    <ul className="mt-1 space-y-1 text-[var(--shell-text-label)]">
      {declaration.approaches.map(approach => <li key={approach.id}>
        {approach.id}: {approach.instanceId} · {t('from direction')} [{approach.direction.map(value => value.toFixed(3)).join(', ')}]
      </li>)}
    </ul>
    <form onSubmit={event => void run(event)} className="mt-2">
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        <span>{t('I confirm these tool and approach bounds. The result will cover finite samples only, not continuous reachability, tool force or physical function.')}</span>
      </label>
      <button type="submit" disabled={!confirmed || loading}
        className="mt-2 rounded border border-[color:var(--shell-hairline)] px-2 py-1">
        {loading ? t('Running tool-access samples…') : t('Run sampled tool-access check')}
      </button>
    </form>
    {error && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(error)}</p>}
    {displayed && <div className="mt-2 rounded border border-[color:var(--shell-hairline)] p-2">
      <p className="font-medium">{t('Tool access')}: {displayed.status}</p>
      <p className="text-[var(--shell-text-label)]">{displayed.reason}</p>
      <p className="mt-1 text-[var(--shell-text-label)]">
        {t('Samples')}: {displayed.sampled} · {t('Triangle pairs')}: {displayed.testedPairs}/{displayed.pairBudget}
      </p>
      <ol className="mt-1 space-y-1">{displayed.approaches.map(approach => <li key={approach.id}>
        <strong>{approach.id}: {approach.status}</strong>
        <p>{approach.instanceId} · {t('samples')} {approach.sampled} · {t('pair tests')} {approach.testedPairs} · {t('gap')} {approach.gapMm.toFixed(3)} mm</p>
        {approach.firstFailure && <p className="text-[var(--shell-fail)]">{approach.firstFailure}</p>}
      </li>)}</ol>
      <p className="mt-1 text-[var(--shell-text-label)]">{displayed.coverage}</p>
      <p className="text-[var(--shell-text-label)]">{displayed.limitations}</p>
    </div>}
  </section>
}
