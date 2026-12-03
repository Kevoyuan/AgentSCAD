'use client'

import * as React from 'react'
import type { StoredToolAccessEvidence } from '@/lib/assembly/tool-access-evidence'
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
  evidenceSha256?: string
  savedAt?: string
}

type HistoryEntry = {
  id: string
  savedAt: string
  integrity: 'PASS' | 'ERROR'
  bindingCurrent: boolean
  reasons: string[]
  evidence: StoredToolAccessEvidence | null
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
  const [history, setHistory] = React.useState<{ key: string; entries: HistoryEntry[] } | null>(null)
  const [historyLoading, setHistoryLoading] = React.useState(false)
  const [historyError, setHistoryError] = React.useState(false)
  const key = [jobId, sourceSha256, specSha256].join(':')
  const displayed = saved?.key === key ? saved.data : null
  const entries = history?.key === key ? history.entries : null
  const samples = declaration.samples ?? 12
  const tolerance = declaration.contactToleranceMm ?? 0.5

  const run = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!confirmed || loading || historyLoading) return
    setLoading(true)
    setError('')
    setSaved(null)
    const result = await fetchToolAccessCheck({ jobId, sourceSha256, specSha256 })
    if (result.data) {
      setSaved({ key, data: result.data })
      setHistory(null)
    }
    else setError(result.error ?? 'Sampled tool-access inspection failed.')
    setLoading(false)
  }

  const loadHistory = async () => {
    setHistoryLoading(true)
    setHistoryError(false)
    setHistory(null)
    try {
      const response = await fetch('/api/jobs/' + encodeURIComponent(jobId) + '/assembly/tool-access', {
        credentials: 'include',
        cache: 'no-store',
      })
      if (!response.ok) throw new Error()
      const data = await response.json() as { entries: HistoryEntry[] }
      if (!Array.isArray(data.entries)) throw new Error()
      setHistory({ key, entries: data.entries })
    } catch {
      setHistoryError(true)
    } finally {
      setHistoryLoading(false)
    }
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
      <button type="submit" disabled={!confirmed || loading || historyLoading}
        className="mt-2 rounded border border-[color:var(--shell-hairline)] px-2 py-1">
        {loading ? t('Running tool-access samples…') : t('Run sampled tool-access check')}
      </button>
      <p className="mt-1 text-[var(--shell-text-label)]">{t('Running the check saves its evidence to this job.')}</p>
    </form>
    {error && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(error)}</p>}
    {displayed && <div className="mt-2 rounded border border-[color:var(--shell-hairline)] p-2">
      <p className="font-medium">{t('Tool access')}: {displayed.status}</p>
      <p className="text-[var(--shell-text-label)]">{displayed.reason}</p>
      {displayed.evidenceSha256 && displayed.savedAt &&
        <p className="break-all">{t('Saved tool-access evidence')} · <time dateTime={displayed.savedAt}>{displayed.savedAt}</time>{' '}
          · <code>{displayed.evidenceSha256}</code></p>}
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
    <button type="button" disabled={loading || historyLoading} onClick={() => void loadHistory()}
      className="mt-2 rounded border border-[color:var(--shell-hairline)] px-2 py-1">
      {historyLoading ? t('Loading tool-access history…') : t('Load saved tool-access evidence')}
    </button>
    {historyError && <p role="alert">{t('Tool-access history could not be read.')}</p>}
    {entries?.length === 0 && <p>{t('No saved tool-access evidence.')}</p>}
    {entries && entries.length > 0 && <ul className="mt-2 space-y-2">
      {entries.map(entry => <li key={entry.id} className="rounded border border-[color:var(--shell-hairline)] p-2">
        <p><time dateTime={entry.savedAt}>{entry.savedAt}</time>{' '}·{' '}
          {entry.integrity === 'ERROR' ? t('Evidence integrity error') :
            entry.bindingCurrent ? t('Current version') : t('Historical evidence')}
        </p>
        {entry.reasons.map(reason => <p key={reason}>{t(reason)}</p>)}
        {entry.evidence && <p className="break-all">
          {t('Sampled result')}: {entry.evidence.report.status} · <code>{entry.evidence.evidenceSha256}</code>
        </p>}
      </li>)}
    </ul>}
  </section>
}
