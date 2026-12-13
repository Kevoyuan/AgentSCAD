'use client'

import { CadSelect } from './CadSelect'

import * as React from 'react'
import { useI18n } from '@/components/i18n-provider'
import { CircularFeatureDatum, CircularFeatureResponse, CIRCULAR_FEATURE_CHECKER_VERSION } from '@/lib/geometry/circular-feature-protocol'

type Version = { jobId: string; sourceSha256: string; specSha256: string }
type Target = { instanceId: string; partId: string; label: string }
type Query = Version & Pick<Target, 'instanceId' | 'partId'> & { datum: CircularFeatureDatum }

type Request = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export async function fetchCircularFeature(input: Query, request: Request = fetch, signal?: AbortSignal) {
  const query = new URLSearchParams({
    sourceSha256: input.sourceSha256,
    specSha256: input.specSha256,
    instanceId: input.instanceId,
    datum: JSON.stringify(input.datum),
  })
  try {
    const response = await request(`/api/jobs/${encodeURIComponent(input.jobId)}/assembly/feature-observation?${query}`, {
      credentials: 'include', cache: 'no-store', signal,
    })
    if (response.status === 409) return { error: 'The job changed during feature measurement. Refresh before retrying.' }
    if (!response.ok) return { error: 'Feature measurement failed.' }
    const parsed = CircularFeatureResponse.safeParse(await response.json())
    if (!parsed.success) return { error: 'Feature results do not match this part and measurement.' }
    const { binding, observation } = parsed.data
    const { datum } = input
    const sameNumbers = (a: number[], b: number[]) => a.length === b.length && a.every((value, index) => value === b[index])
    if (binding.jobId !== input.jobId || binding.sourceSha256 !== input.sourceSha256 ||
        binding.specSha256 !== input.specSha256 || binding.instanceId !== input.instanceId ||
        binding.partId !== input.partId || binding.datum.role !== datum.role ||
        binding.datum.maxCenterOffsetMm !== datum.maxCenterOffsetMm ||
        !sameNumbers(binding.datum.origin, datum.origin) || !sameNumbers(binding.datum.direction, datum.direction) ||
        !sameNumbers(binding.datum.stationsMm, datum.stationsMm) ||
        (observation.samples.length > 0 && !sameNumbers(observation.samples.map(sample => sample.stationMm), datum.stationsMm))) {
      return { error: 'Feature results do not match this part and measurement.' }
    }
    if (binding.checkerVersion !== CIRCULAR_FEATURE_CHECKER_VERSION) {
      return { error: 'Feature results do not match this part and measurement.' }
    }
    return { data: parsed.data }
  } catch {
    return { error: 'Feature measurement failed.' }
  }
}

const lengths = (value: string) => value.split(',').map(entry => entry.trim() === '' ? NaN : Number(entry))
const inputClass = 'min-w-0 rounded border border-[color:var(--shell-hairline)] bg-transparent p-1'

export function CircularFeatureCheck({ targets, ...version }: Version & { targets: Target[] }) {
  const { t, locale } = useI18n()
  const [form, setForm] = React.useState({
    instanceId: targets[0]?.instanceId ?? '', role: 'bore', origin: '', direction: '0, 0, 1', stations: '', offset: '',
  })
  const [result, setResult] = React.useState<CircularFeatureResponse | null>(null)
  const [error, setError] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  const activeRequest = React.useRef<AbortController | null>(null)
  React.useEffect(() => () => activeRequest.current?.abort(), [])

  const target = targets.find(item => item.instanceId === form.instanceId)
  const datum = CircularFeatureDatum.safeParse({
    origin: lengths(form.origin), direction: lengths(form.direction),
    stationsMm: lengths(form.stations), maxCenterOffsetMm: Number(form.offset), role: form.role,
  })
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 })
  const interval = (range: { min: number; max: number }) => `${format.format(range.min)}–${format.format(range.max)} mm`
  const edit = (key: keyof typeof form, value: string) => {
    setForm(current => ({ ...current, [key]: value }))
    setResult(null)
    setError('')
  }
  async function measure(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!target || !datum.success || activeRequest.current) return
    const controller = new AbortController()
    activeRequest.current = controller
    setLoading(true)
    setResult(null)
    setError('')
    const reply = await fetchCircularFeature({
      ...version, instanceId: target.instanceId, partId: target.partId, datum: datum.data,
    }, fetch, controller.signal)
    if (controller.signal.aborted) return
    activeRequest.current = null
    setLoading(false)
    if (reply.data) setResult(reply.data)
    else setError(reply.error)
  }

  if (targets.length === 0) return null
  return <details className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2">
    <summary className="cursor-pointer font-medium">{t('Measure a circular feature')}</summary>
    <p className="mt-1 text-[var(--shell-text-label)]">{t('Enter the datum in the selected part’s local coordinates. Separate values with commas and use a decimal point.')}</p>
    <form onSubmit={event => void measure(event)} className="mt-2">
      <fieldset disabled={loading} className="grid min-w-0 gap-2">
        <div className="flex flex-col gap-1">{t('Generated part instance')}
          <CadSelect label={t('Generated part instance')} value={form.instanceId} disabled={loading}
            onChange={value => edit('instanceId', value)}
            options={targets.map(item => ({ value: item.instanceId, label: item.label }))} />
        </div>
        <div className="flex flex-col gap-1">{t('Expected section role')}
          <CadSelect label={t('Expected section role')} value={form.role} disabled={loading}
            onChange={value => edit('role', value)}
            options={[{ value: 'bore', label: t('Bore') }, { value: 'shaft', label: t('Shaft') }]} />
        </div>
        <label className="flex flex-col gap-1">{t('Datum origin x, y, z (mm)')}
          <input className={inputClass} value={form.origin} maxLength={96} placeholder="0, 0, 0" required onChange={event => edit('origin', event.target.value)} />
        </label>
        <label className="flex flex-col gap-1">{t('Datum direction x, y, z')}
          <input className={inputClass} value={form.direction} maxLength={96} required onChange={event => edit('direction', event.target.value)} />
        </label>
        <label className="flex flex-col gap-1">{t('Offsets along datum (mm)')}
          <input className={inputClass} value={form.stations} maxLength={192} placeholder="2, 4" required onChange={event => edit('stations', event.target.value)} />
        </label>
        <label className="flex flex-col gap-1">{t('Maximum lateral candidate distance (mm)')}
          <input className={inputClass} type="number" min="0.001" step="any" max="10000" value={form.offset} placeholder="0.25" required onChange={event => edit('offset', event.target.value)} />
        </label>
        <button type="submit" disabled={!datum.success || !target} className="justify-self-start rounded border border-[color:var(--shell-hairline)] px-2 py-1 disabled:opacity-50">
          {loading ? t('Measuring feature…') : t('Measure feature')}
        </button>
      </fieldset>
      {!datum.success && form.origin && form.stations && form.offset &&
        <p className="mt-1 text-[var(--shell-text-label)]">{t('Provide an origin, a nonzero direction, 2–8 increasing offsets and a positive candidate distance.')}</p>}
    </form>
    {error && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(error)}</p>}
    {result && <div className="mt-2 space-y-1" aria-live="polite">
      <p className="font-medium">{t('Sampled feature measurement')} · {result.observation.status}</p>
      <p>{t(result.observation.reason)}</p>
      <p>{t('Feature identity')} · {result.observation.featureIdentityStatus}. {t('Calibrated uncertainty is unavailable.')}</p>
      {result.observation.diameterMm && <p>{t('Measured diameter interval')} · {interval(result.observation.diameterMm)}</p>}
      {result.observation.maxObservedCenterOffsetMm !== null &&
        <p>{t('Largest center offset')} · {format.format(result.observation.maxObservedCenterOffsetMm)} mm</p>}
      {result.observation.samples.map(sample => <details key={sample.stationMm}>
        <summary className="cursor-pointer">{format.format(sample.stationMm)} mm · {t(sample.association)} · {sample.candidates.length} {t('candidates')}</summary>
        {sample.sectionError && <p>{sample.sectionError}</p>}
        <ul className="pl-2">{sample.candidates.map((candidate, i) => <li key={i}>
          ({candidate.center.map(value => format.format(value)).join(', ')}) mm · {interval(candidate.diameterMm)} ·{' '}
          {format.format(candidate.centerOffsetMm)} mm {t('offset')} · {candidate.withinDatumWindow ? t('Inside the datum window') : t('Outside the datum window')}
        </li>)}</ul>
      </details>)}
      <details><summary className="cursor-pointer">{t('Measurement provenance')}</summary>
        <p className="break-all">{t('STL SHA-256')} · {result.binding.meshSha256}</p>
        <p className="break-all">{t('Binding SHA-256')} · {result.bindingSha256}</p>
        <p className="break-all">{t('Requirement contract SHA-256')} · {result.binding.contractSha256}</p>
        <p>{t('Requirement contract current')} · {result.binding.confirmedRequirementCurrent ? t('Confirmed') : t('Unconfirmed or stale')}</p>
        <p>{t('Renderer backend')} · {result.binding.rendererBackend}</p>
      </details>
    </div>}
  </details>
}
