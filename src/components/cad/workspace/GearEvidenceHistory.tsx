'use client'

import * as React from 'react'
import { useI18n } from '@/components/i18n-provider'
import type { summarizeGearEvidence } from '@/lib/assembly/gear-evidence-record'

type GearHistoryEntry = {
  id: string
  savedAt: string
  bindingCurrent: boolean
  reasons: string[]
  evidence: ReturnType<typeof summarizeGearEvidence> | null
}

export function gearEvidenceEndpoint(jobId: string) {
  return '/api/jobs/' + encodeURIComponent(jobId) + '/assembly/source-poses'
}

/** History stays available even when the current declaration cannot be measured. */
export function GearEvidenceHistory({ jobId, disabled = false }: { jobId: string; disabled?: boolean }) {
  const { t } = useI18n()
  const [history, setHistory] = React.useState<GearHistoryEntry[] | null>(null)
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState(false)
  const pending = React.useRef<AbortController | null>(null)
  React.useEffect(() => () => pending.current?.abort(), [])

  const load = async (cursor?: string) => {
    const controller = new AbortController()
    pending.current?.abort()
    pending.current = controller
    setLoading(true)
    setError(false)
    try {
      const endpoint = gearEvidenceEndpoint(jobId)
      const url = cursor ? endpoint + '?cursor=' + encodeURIComponent(cursor) : endpoint
      const response = await fetch(url, { credentials: 'include', cache: 'no-store', signal: controller.signal })
      const data = await response.json()
      if (!response.ok || !Array.isArray(data.entries)) throw new Error('Unavailable gear history')
      if (controller.signal.aborted) return
      setHistory(previous => cursor ? [...(previous ?? []), ...data.entries] : data.entries)
      setNextCursor(typeof data.nextCursor === 'string' ? data.nextCursor : null)
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }
  const button = 'mt-2 rounded border border-[color:var(--shell-hairline)] px-2 py-1'
  return <>
    <button type="button" disabled={disabled || loading} onClick={() => void load()} className={button}>
      {loading ? t('Loading gear history…') : t('Load gear evidence history')}
    </button>
    {error && <p role="alert">{t('Gear history could not be read.')}</p>}
    {history && <div aria-label={t('Saved gear evidence')} role="region" className="mt-2">
      {history.length === 0 ? <p>{t('No saved gear evidence.')}</p> : <ul className="space-y-2">
        {history.map(entry => <li key={entry.id}>
          <p>{entry.evidence?.status ?? 'ERROR'} · {t(entry.bindingCurrent ? 'Current' : 'Historical')} · <time dateTime={entry.savedAt}>{entry.savedAt}</time></p>
          {entry.reasons.length > 0 && <p>{entry.reasons.map(reason => t(reason)).join(' · ')}</p>}
          {entry.evidence && <GearHistoryDetails evidence={entry.evidence} />}
        </li>)}
      </ul>}
      {nextCursor && <button type="button" disabled={disabled || loading}
        onClick={() => void load(nextCursor)} className={button}>{t('Load older evidence')}</button>}
    </div>}
  </>
}

function GearHistoryDetails({ evidence }: { evidence: NonNullable<GearHistoryEntry['evidence']> }) {
  const { t } = useI18n()
  const planetary = evidence.mode === 'fixed-ring-planetary'
  return <details className="mt-1">
    <summary className="cursor-pointer">{t('Saved measurement details')}</summary>
    <p>{t(planetary ? 'Fixed-ring planetary inspection' : 'External gear-pair inspection')}</p>
    <p>{t('Sampled input angles')} · {evidence.anglesDeg.map(angle => angle.toFixed(1)).join(', ')}°</p>
    <p>{evidence.meshRetention === 'COMPLETE'
      ? t('{0} measured gear meshes retained', { 0: evidence.meshCount })
      : t('Gear mesh bytes exceeded the retention limit.')}</p>
    {evidence.ratios.length > 0 && <ul className="my-1 space-y-1">
      {evidence.ratios.map(ratio => <li key={ratio.instanceId}>
        <p>{ratio.instanceId}{planetary && ' · ' + ratio.status}</p>
        {ratio.assemblyRatio !== null && <p>
          {t(planetary ? 'Planet turns per sun turn (assembly frame)' : 'Measured ratio')} · {ratio.assemblyRatio.toFixed(4)}
        </p>}
        {ratio.carrierFrameRatio !== null && <p>
          {t('Planet turns per sun turn (carrier frame)')} · {ratio.carrierFrameRatio.toFixed(4)}
        </p>}
      </li>)}
    </ul>}
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2">
      {([
        ['Checker version', evidence.checkerVersion], ['Source SHA-256', evidence.sourceSha256],
        ['Specification SHA-256', evidence.specSha256], ['Requirement contract SHA-256', evidence.contractSha256],
        ['Evidence SHA-256', evidence.evidenceSha256],
      ] as const).map(([label, value]) => <React.Fragment key={label}>
        <dt>{t(label)}</dt><dd className="break-all font-mono">{value}</dd>
      </React.Fragment>)}
    </dl>
  </details>
}
