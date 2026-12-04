'use client'

import * as React from 'react'
import { GearEvidenceHistory, gearEvidenceEndpoint } from './GearEvidenceHistory'
import { useI18n } from '@/components/i18n-provider'
import { validateRigidTransform, type AssemblySpec } from '@/lib/assembly/assembly-spec'
import type { SourcePoseReport } from '@/lib/assembly/source-pose-observer'
import { SOURCE_POSE_CHECKER_VERSION } from '@/lib/assembly/source-pose-version'
import { CollisionReplayAction } from './CollisionReplayAction'
import { AssemblySceneAction } from './AssemblySceneAction'
import { bindExternalGearPair, GEAR_PAIR_CHECKER_VERSION } from '@/lib/assembly/gear-pair-binding'
import type { observeExternalGearPair } from '@/lib/assembly/gear-pair-observation'
import { bindFixedRingPlanetary, PLANETARY_GEAR_CHECKER_VERSION } from '@/lib/assembly/planetary-gear-binding'
import type { observeFixedRingPlanetary } from '@/lib/assembly/planetary-gear-observation'
import { automaticSliderCrankKinematics } from '@/lib/assembly/automatic-slider-crank'

type SourcePoseJobView = {
  schemaVersion: 1
  checkerVersion: typeof SOURCE_POSE_CHECKER_VERSION
  rendererBackend: 'wasm' | 'native'
  sourceSha256: string
  specSha256: string
  contractSha256: string
  confirmedRequirementCurrent: boolean
  bindingSha256: string
  binding: {
    connectionId: string
    sourceParameter: string
    movingInstanceId: string
    groundedInstanceId: string
    rotationDeg: number
    sampleCount?: number
    maximumSampleAngleGapDeg?: number
    axis: { origin: number[]; direction: number[] }
    userConfirmed: boolean
    independentParameterSemanticsVerified: false
  }
  report: SourcePoseReport
  productMotionApproval: 'NOT_RUN'
  physicalFunctionApproval: 'NOT_RUN'
  limitations: string
}
type SliderCrankSourcePoseJobView = {
  schemaVersion: 2
  mode: 'slider-crank'
  checkerVersion: typeof SOURCE_POSE_CHECKER_VERSION
  rendererBackend: 'wasm' | 'native'
  sourceSha256: string
  specSha256: string
  contractSha256: string
  confirmedRequirementCurrent: boolean
  bindingSha256: string
  declarationSha256?: string
  evidenceSha256?: string
  /** Present only for a freshly measured run; it names the server-held draft. */
  pendingId?: string
  replayArchive?: { sha256: string; base64: string } | null
  binding: {
    connectionId: string
    sourceParameter: string
    sampleCount: 9
    anglesDeg: number[]
    motionRange: { min: number; max: number; unit: 'deg' }
    roles: { frame: string; crank: string; rod: string; slider: string }
    crankRadiusMm: number
    rodLengthMm: number
    poses: Array<{
      id: string
      angleDeg: number
      status: string
      reason: string
      transforms: Record<string, number[]>
    }>
    userConfirmed: true
    independentParameterSemanticsVerified: false
  }
  report: {
    sourceSha256: string
    status: string
    protocolSha256: string
    method: string
    results: Array<{ id: string; status: string; reason: string }>
  }
  productMotionApproval: 'NOT_RUN'
  physicalFunctionApproval: 'NOT_RUN'
  limitations: string
}
type SavedSliderCrankSummary = {
  status: string
  checkedAt: string
  protocolSha256: string
  bindingSha256: string
  evidenceSha256: string
  checkerVersion: string
  rendererBackend: string
  sourceSha256: string
  specSha256: string
  contractSha256: string
  anglesDeg: number[]
  replayAvailable: boolean
}
type SavedSliderCrankEntry = {
  id: string
  savedAt: string
  integrity: 'PASS' | 'ERROR'
  bindingCurrent: boolean
  reasons: string[]
  summary: SavedSliderCrankSummary | null
}
type Request = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const sliderCrankEndpoint = (jobId: string) =>
  '/api/jobs/' + encodeURIComponent(jobId) + '/assembly/source-poses'
/** Mirrors the server-side identifier shapes; the browser never invents one. */
const PENDING_ID = /^slider-crank-pending:[a-f0-9-]{36}$/
const EVIDENCE_ID = /^slider-crank-evidence:[a-f0-9-]{36}$/
const NOT_BOUND = 'Slider-crank source-pose results are not bound to this source, specification and nine-pose protocol.'

/**
 * One acceptance gate for a freshly measured run and for a reopened saved
 * result: nine declared poses, the current hashes, and no motion promotion.
 */
function sliderCrankViewProblem(data: SliderCrankSourcePoseJobView | undefined, input: {
  sourceSha256: string
  specSha256: string
  instanceIds?: readonly string[]
}): string | null {
  const expectedIds = input.instanceIds ?? Object.values(data?.binding?.roles ?? {})
  if (expectedIds.length < 4 || expectedIds.length > 8 || new Set(expectedIds).size !== expectedIds.length ||
    data?.schemaVersion !== 2 || data.mode !== 'slider-crank' ||
    data.checkerVersion !== SOURCE_POSE_CHECKER_VERSION ||
    !['native', 'wasm'].includes(data.rendererBackend) ||
    data.sourceSha256 !== input.sourceSha256 || data.specSha256 !== input.specSha256 ||
    data.report?.sourceSha256 !== input.sourceSha256 ||
    !/^[a-f0-9]{64}$/.test(data.report?.protocolSha256 ?? '') ||
    !Array.isArray(data.report?.results) || data.report.results.length > 9 ||
    data.binding?.sampleCount !== 9 || !Array.isArray(data.binding?.anglesDeg) || data.binding.anglesDeg.length !== 9 ||
    !Array.isArray(data.binding?.poses) || data.binding.poses.length !== 9 ||
    data.report.results.some((result, index) =>
      !['PASS', 'FAIL', 'NOT_RUN', 'ERROR'].includes(result.status) ||
      typeof result.reason !== 'string' ||
      (result.id === 'execution'
        ? index !== data.report.results.length - 1 || result.status === 'PASS'
        : result.id !== data.binding.poses[index]?.id)
    ) ||
    data.binding.poses.some((pose, index) => {
      const result = data.report.results[index]
      const measuredStatus = result?.id === pose.id ? result.status : 'NOT_RUN'
      return pose.id !== `angle-${index}` || pose.status !== measuredStatus || typeof pose.reason !== 'string' ||
        !Number.isFinite(pose.angleDeg) || pose.angleDeg !== data.binding.anglesDeg[index] ||
        !pose.transforms || Object.keys(pose.transforms).length !== expectedIds.length ||
        expectedIds.some(id => !Object.hasOwn(pose.transforms, id) || !validateRigidTransform(pose.transforms[id]).success)
    }) ||
    !['PASS', 'FAIL', 'NOT_RUN', 'ERROR'].includes(data.report.status) ||
    (data.report.status === 'PASS' && data.binding.poses.some(pose => pose.status !== 'PASS')) ||
    data.binding.userConfirmed !== true || data.binding.independentParameterSemanticsVerified !== false ||
    data.productMotionApproval !== 'NOT_RUN' || data.physicalFunctionApproval !== 'NOT_RUN' ||
    (data.pendingId !== undefined && !PENDING_ID.test(data.pendingId))) {
    return NOT_BOUND
  }
  return null
}

function isSavedSummary(value: unknown): value is SavedSliderCrankSummary {
  const summary = value as SavedSliderCrankSummary | null
  return Boolean(summary) && typeof summary?.status === 'string' &&
    typeof summary.checkedAt === 'string' && /^[a-f0-9]{64}$/.test(summary.protocolSha256 ?? '') &&
    /^[a-f0-9]{64}$/.test(summary.bindingSha256 ?? '') && /^[a-f0-9]{64}$/.test(summary.evidenceSha256 ?? '') &&
    typeof summary.checkerVersion === 'string' && ['native', 'wasm'].includes(summary.rendererBackend) &&
    /^[a-f0-9]{64}$/.test(summary.sourceSha256 ?? '') && /^[a-f0-9]{64}$/.test(summary.specSha256 ?? '') &&
    /^[a-f0-9]{64}$/.test(summary.contractSha256 ?? '') &&
    Array.isArray(summary.anglesDeg) && summary.anglesDeg.length === 9 &&
    summary.anglesDeg.every(angle => Number.isFinite(angle)) && typeof summary.replayAvailable === 'boolean'
}

export async function fetchSourcePoseCheck(input: {
  jobId: string
  sourceSha256: string
  specSha256: string
  connectionId: string
  sourceParameter: string
  rotationDeg: number
  sampleCount?: 3 | 5 | 7 | 9
}, request: Request = fetch): Promise<{ data?: SourcePoseJobView; error?: string }> {
  try {
    const response = await request('/api/jobs/' + encodeURIComponent(input.jobId) + '/assembly/source-poses', {
      method: 'POST',
      credentials: 'include', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceSha256: input.sourceSha256, specSha256: input.specSha256,
        connectionId: input.connectionId, sourceParameter: input.sourceParameter,
        rotationDeg: input.rotationDeg, confirmedBinding: true,
        ...(input.sampleCount && input.sampleCount !== 3 ? { sampleCount: input.sampleCount } : {}),
      }),
    })
    if (response.status === 409) return { error: 'The job or assembly changed during the source-pose check. Refresh before retrying.' }
    if (!response.ok) {
      const issue = await response.json().catch(() => ({})) as { error?: string }
      return { error: typeof issue.error === 'string' ? issue.error : 'Source-pose inspection failed.' }
    }
    const data = await response.json() as SourcePoseJobView
    if (data?.schemaVersion !== 1 || data.checkerVersion !== SOURCE_POSE_CHECKER_VERSION ||
      !['native','wasm'].includes(data.rendererBackend) ||
      data.sourceSha256 !== input.sourceSha256 ||
      data.specSha256 !== input.specSha256 || data.report?.sourceSha256 !== input.sourceSha256 ||
      data.report?.status === undefined || data.report.samples?.length !== (input.sampleCount ?? 3) ||
      data.productMotionApproval !== 'NOT_RUN' || data.physicalFunctionApproval !== 'NOT_RUN' ||
      data.binding.connectionId !== input.connectionId ||
      data.binding.sourceParameter !== input.sourceParameter ||
      data.binding.rotationDeg !== input.rotationDeg ||
      (data.binding.sampleCount !== undefined && data.binding.sampleCount !== (input.sampleCount ?? 3)) ||
      data.binding.independentParameterSemanticsVerified !== false) {
      return { error: 'Source-pose results are not bound to this version and declared parameter.' }
    }
    return { data }
  } catch { return { error: 'Source-pose inspection failed.' } }
}

export async function fetchSliderCrankSourcePoseCheck(input: {
  jobId: string
  sourceSha256: string
  specSha256: string
  instanceIds?: readonly string[]
  retainForSave?: true
}, request: Request = fetch): Promise<{ data?: SliderCrankSourcePoseJobView; error?: string }> {
  try {
    const response = await request('/api/jobs/' + encodeURIComponent(input.jobId) + '/assembly/source-poses', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'slider-crank',
        sourceSha256: input.sourceSha256,
        specSha256: input.specSha256,
        sampleCount: 9,
        confirmedBinding: true,
        retainForSave: input.retainForSave,
      }),
    })
    if (response.status === 409) return { error: 'The job or assembly changed during the source-pose check. Refresh before retrying.' }
    if (!response.ok) {
      const issue = await response.json().catch(() => ({})) as { error?: string }
      return { error: typeof issue.error === 'string' ? issue.error : 'Slider-crank source-pose inspection failed.' }
    }
    const data = await response.json() as SliderCrankSourcePoseJobView
    const problem = sliderCrankViewProblem(data, input)
    if (problem) return { error: problem }
    return { data }
  } catch {
    return { error: 'Slider-crank source-pose inspection failed.' }
  }
}

function SliderCrankSourcePoseCheck({ jobId, sourceSha256, specSha256, spec }: {
  jobId: string
  sourceSha256: string
  specSha256: string
  spec: AssemblySpec
}) {
  const { t } = useI18n()
  const kinematics = automaticSliderCrankKinematics(spec, true)
  const motion = kinematics
    ? spec.motions.find(item => item.inputConnectionId === kinematics.crankAxisConnectionId)
    : undefined
  const sourceParameter = motion?.sourceInput?.parameter ?? ''
  const range = motion?.range
  const angles = range?.unit === 'deg'
    ? Array.from({ length: 9 }, (_, index) => range.min + (range.max - range.min) * index / 9)
    : []
  const [confirmed, setConfirmed] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState<{ key: string; data: SliderCrankSourcePoseJobView } | null>(null)
  const [history, setHistory] = React.useState<SavedSliderCrankEntry[] | null>(null)
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [historyBusy, setHistoryBusy] = React.useState(false)
  const [savedEvidenceSha256, setSavedEvidenceSha256] = React.useState<string | null>(null)
  const key = [jobId, sourceSha256, specSha256, 'slider-crank'].join(':')
  const displayed = saved?.key === key ? saved.data : null
  const sampledCases = displayed?.binding.poses.slice(
    0, displayed.report.results.filter(result => result.id !== 'execution').length,
  ) ?? []

  const run = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!kinematics || !sourceParameter || !range || range.unit !== 'deg' || !confirmed || loading) return
    setLoading(true)
    setError('')
    setSaved(null)
    setSavedEvidenceSha256(null)
    const result = await fetchSliderCrankSourcePoseCheck({ jobId, sourceSha256, specSha256, retainForSave: true, instanceIds: spec.instances.map(instance => instance.id) })
    if (result.data) setSaved({ key, data: result.data })
    else setError(result.error ?? 'Slider-crank source-pose inspection failed.')
    setLoading(false)
  }

  const historyUrl = sliderCrankEndpoint(jobId) + '?mode=slider-crank'

  const loadHistory = async (cursor?: string) => {
    const response = await fetch(historyUrl + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), { cache: 'no-store' })
    if (!response.ok) throw new Error('Saved nine-pose results could not be loaded.')
    const page = await response.json() as { entries: SavedSliderCrankEntry[]; nextCursor: string | null }
    if (!Array.isArray(page.entries) || page.entries.some(entry => !entry || !EVIDENCE_ID.test(entry.id) ||
      !['PASS', 'ERROR'].includes(entry.integrity) || typeof entry.bindingCurrent !== 'boolean' ||
      !Array.isArray(entry.reasons) || entry.reasons.some(reason => typeof reason !== 'string') ||
      (entry.integrity === 'PASS' && !isSavedSummary(entry.summary))) ||
      (page.nextCursor !== null && !EVIDENCE_ID.test(page.nextCursor))) {
      throw new Error('Saved nine-pose results could not be loaded.')
    }
    setHistory(previous => cursor ? [...(previous ?? []), ...page.entries] : page.entries)
    setNextCursor(page.nextCursor)
  }

  const withHistory = async (action: () => Promise<void>) => {
    setHistoryBusy(true)
    setError('')
    try {
      await action()
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : 'Saved nine-pose results could not be loaded.')
    } finally {
      setHistoryBusy(false)
    }
  }

  const saveResult = (result: SliderCrankSourcePoseJobView) => withHistory(async () => {
    const response = await fetch(sliderCrankEndpoint(jobId), {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'slider-crank', action: 'save', sourceSha256, specSha256, pendingId: result.pendingId }),
    })
    const payload = await response.json()
    if (!response.ok || !EVIDENCE_ID.test(payload.saved?.id ?? '') ||
      payload.saved?.evidenceSha256 !== result.evidenceSha256 ||
      payload.saved?.bindingSha256 !== result.bindingSha256) {
      throw new Error(typeof payload.error === 'string' ? payload.error : 'The nine-pose result could not be saved.')
    }
    setSavedEvidenceSha256(result.evidenceSha256 ?? null)
    setSaved({ key, data: { ...result, pendingId: undefined } })
    await loadHistory()
  })

  const openResult = (entry: SavedSliderCrankEntry) => withHistory(async () => {
    const response = await fetch(historyUrl + '&entry=' + encodeURIComponent(entry.id), { cache: 'no-store' })
    if (!response.ok) throw new Error('Saved nine-pose result could not be opened.')
    const detail = await response.json()
    const result = detail.result as SliderCrankSourcePoseJobView | undefined
    if (detail.id !== entry.id || detail.integrity !== 'PASS' || detail.bindingCurrent !== true ||
      !result || result.pendingId !== undefined || result.evidenceSha256 !== entry.summary?.evidenceSha256 ||
      result.bindingSha256 !== entry.summary?.bindingSha256 ||
      sliderCrankViewProblem(result, { sourceSha256, specSha256, instanceIds: spec.instances.map(instance => instance.id) })) {
      throw new Error('The saved nine-pose result no longer matches this job.')
    }
    setSaved({ key, data: result })
    setSavedEvidenceSha256(result.evidenceSha256 ?? null)
  })

  if (!kinematics || !sourceParameter || !range || range.unit !== 'deg') return null
  return <section className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2 text-[var(--shell-text-label)]"
    aria-label={t('Nine-pose slider-crank inspection')}>
    <p className="font-medium text-[var(--shell-text-primary)]">{t('Nine-pose slider-crank inspection')}</p>
    <p className="mt-1">{t('The server derives working poses from the declared slider-crank loop and its attached instances.')}</p>
    <p className="mt-1">
      {t('Declared source parameter')}: <code>{sourceParameter}</code>
    </p>
    <p className="mt-1">
      {t('Declared motion range')}: {range.min.toFixed(1)}°–{range.max.toFixed(1)}° · {t('nine discrete inputs')}: {angles.map(angle => angle.toFixed(1)).join(', ')}°
    </p>
    <form onSubmit={event => void run(event)} className="mt-2 flex flex-col gap-2">
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        <span>{t('I confirm using the embedded slider-crank source parameter and nine-pose protocol. Continuous source behavior and physical function remain unverified.')}</span>
      </label>
      <button type="submit" disabled={loading || historyBusy || !confirmed}
        className="self-start rounded border border-[color:var(--shell-hairline)] px-2 py-1">
        {loading ? t('Rendering nine slider-crank poses…') : t('Run nine-pose slider-crank check')}
      </button>
    </form>
    <div className="mt-2 flex flex-wrap gap-2">
      {displayed?.pendingId && <button type="button" disabled={loading || historyBusy}
        className="rounded border border-[color:var(--shell-hairline)] px-2 py-1"
        onClick={() => void saveResult(displayed)}>{t('Save nine-pose result')}</button>}
      <button type="button" disabled={loading || historyBusy} onClick={() => void withHistory(() => loadHistory())}
        className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">{t('Show nine-pose history')}</button>
    </div>
    {savedEvidenceSha256 && <p role="status">{t('Saved nine-pose evidence')} · <code>{savedEvidenceSha256.slice(0, 12)}</code></p>}
    {history && <ul aria-label={t('Nine-pose history')} className="mt-2 space-y-1">
      {history.length === 0 && <li>{t('No saved nine-pose results')}</li>}
      {history.map(entry => <li key={entry.id}>
        {entry.summary?.status ?? entry.integrity} · <code>{entry.summary?.evidenceSha256.slice(0, 12)}</code>
        {entry.bindingCurrent && entry.integrity === 'PASS' ? <button type="button" disabled={loading || historyBusy}
          className="ml-2 rounded border border-[color:var(--shell-hairline)] px-2 py-1"
          onClick={() => void openResult(entry)}>{t('Open saved nine-pose result')}</button>
          : <p>{t('Historical evidence')} · {entry.reasons.map(reason => t(reason)).join(' · ')}</p>}
      </li>)}
      {nextCursor && <li><button type="button" disabled={loading || historyBusy}
        className="rounded border border-[color:var(--shell-hairline)] px-2 py-1"
        onClick={() => void withHistory(() => loadHistory(nextCursor))}>{t('Load more')}</button></li>}
    </ul>}
    {error && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(error)}</p>}
    {displayed && <div className="mt-2">
      <p className="font-medium">{t('Nine-pose source comparison')}: {displayed.report.status}</p>
      <p>{t('Protocol SHA-256')}: <code className="break-all">{displayed.report.protocolSha256}</code></p>
      <p>{t('Binding SHA-256')}: <code className="break-all">{displayed.bindingSha256}</code></p>
      <p>{t('Checker version')}: {displayed.checkerVersion}; {t('OpenSCAD renderer')}: {displayed.rendererBackend}</p>
      <p>{t('Crank radius')}: {displayed.binding.crankRadiusMm.toFixed(3)} mm · {t('Rod length')}: {displayed.binding.rodLengthMm.toFixed(3)} mm</p>
      {displayed.report.results.filter(result => result.id === 'execution').map(result =>
        <p key={result.id} role="status">{t('Source-pose execution')}: {result.status}. {result.reason}</p>
      )}
      <ol className="mt-1 space-y-2">{displayed.binding.poses.map(pose => <li key={pose.id}>
        <strong>{t('Input angle')}: {pose.angleDeg.toFixed(3)}° · {pose.status}</strong>
        <p>{t(pose.reason)}</p>
      </li>)}</ol>
      {displayed.replayArchive && sampledCases.length >= 2 && <AssemblySceneAction
        jobId={jobId}
        sourceSha256={sourceSha256}
        specSha256={specSha256}
        measuredArchive={displayed.replayArchive}
        poseSequence={{
          label: 'Nine-pose slider-crank sample viewer',
          protocolSha256: displayed.report.protocolSha256,
          bindingSha256: displayed.bindingSha256,
          cases: sampledCases,
        }}
      />}
      {!displayed.replayArchive && <p>{t('Original measured meshes are unavailable for this inspection.')}</p>}
      <p>{t('Approved motion')}: {displayed.productMotionApproval}; {t('Physical function')}: {displayed.physicalFunctionApproval}</p>
      <p>{displayed.limitations}</p>
    </div>}
  </section>
}

/**
 * Explicit user-initiated source reference. Hinge mode samples one grounded
 * revolute; a recognized slider-crank uses nine server-derived
 * inputs. There is no timer, polling, export button or verdict promotion.
 */
export function SourcePoseCheck({ jobId, sourceSha256, specSha256, spec }: {
  jobId: string
  sourceSha256: string
  specSha256: string
  spec: AssemblySpec
}) {
  const gear = bindExternalGearPair(spec)
  if (gear) return <GearCheck jobId={jobId} sourceSha256={sourceSha256} specSha256={specSha256} gear={gear} />
  const planetary = bindFixedRingPlanetary(spec)
  if (planetary) return <GearCheck jobId={jobId} sourceSha256={sourceSha256} specSha256={specSha256} gear={planetary} />
  return automaticSliderCrankKinematics(spec, true)
    ? <SliderCrankSourcePoseCheck jobId={jobId} sourceSha256={sourceSha256} specSha256={specSha256} spec={spec} />
    : <HingeSourcePoseCheck jobId={jobId} sourceSha256={sourceSha256} specSha256={specSha256} spec={spec} />
}

function GearCheck({ jobId, sourceSha256, specSha256, gear }: {
  jobId: string
  sourceSha256: string
  specSha256: string
  gear: NonNullable<ReturnType<typeof bindExternalGearPair> | ReturnType<typeof bindFixedRingPlanetary>>
}) {
  const { t } = useI18n()
  const planetary = 'markerBands' in gear
  const title = planetary ? 'Fixed-ring planetary inspection' : 'External gear-pair inspection'
  const mode = planetary ? 'fixed-ring-planetary' : 'external-gear-pair'
  const checkerVersion = planetary ? PLANETARY_GEAR_CHECKER_VERSION : GEAR_PAIR_CHECKER_VERSION
  const unavailable = planetary ? 'Planetary evidence is unavailable or the assembly changed.' :
    'External gear-pair evidence is unavailable or the assembly changed.'
  const [confirmed, setConfirmed] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [report, setReport] = React.useState<Awaited<ReturnType<typeof observeExternalGearPair> |
    ReturnType<typeof observeFixedRingPlanetary>> | null>(null)
  const [savedEvidenceSha256, setSavedEvidenceSha256] = React.useState<string | null>(null)
  const endpoint = gearEvidenceEndpoint(jobId)
  const run = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!confirmed || loading) return
    setLoading(true)
    setError('')
    setReport(null)
    setSavedEvidenceSha256(null)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'include', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: mode, sourceSha256, specSha256, confirmedBinding: true }),
      })
      const data = await response.json()
      if (!response.ok || data.mode !== mode || data.schemaVersion !== 1 ||
          data.checkerVersion !== checkerVersion || data.sourceSha256 !== sourceSha256 ||
          data.specSha256 !== specSha256 || data.physicalFunctionApproval !== 'NOT_RUN' ||
          data.productMotionApproval !== 'NOT_RUN' || !Array.isArray(data.report?.samples) ||
          data.report.samples.length !== gear.anglesDeg.length ||
          !gear.anglesDeg.every((angle, index) => data.report.samples[index]?.inputDeg === angle) ||
          ('planets' in gear && (!Array.isArray(data.report.planets) ||
            data.report.planets.length !== gear.planets.length ||
            !gear.planets.every((planet, index) => data.report.planets[index]?.instanceId === planet.partId &&
              data.report.samples.every((sample: { planets?: { instanceId: string }[] }) =>
                sample.planets?.[index]?.instanceId === planet.partId))))) {
        throw new Error(unavailable)
      }
      setReport(data.report)
      if (typeof data.savedEvidence?.evidenceSha256 === 'string') setSavedEvidenceSha256(data.savedEvidence.evidenceSha256)
    } catch {
      setError(unavailable)
    } finally {
      setLoading(false)
    }
  }
  const coupling = report?.coupling
  const planets = report && 'planets' in report && report.planets.length > 1 ? report.planets : []
  const carrierRatio = coupling && 'carrierRatioMeasured' in coupling ? coupling.carrierRatioMeasured :
    planets.map(planet => planet.coupling).find(result => result && 'carrierRatioMeasured' in result)?.carrierRatioMeasured
  const sharedReason = report && planets.every(planet => planet.reason === report.reason) ? report.reason : null
  return <section className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2" aria-label={t(title)}>
    <p className="font-medium">{t(title)}</p>
    <p>{gear.sourceParameter} · {gear.anglesDeg.map(angle => angle.toFixed(1)).join(', ')}°</p>
    <form onSubmit={event => void run(event)} className="mt-2 flex flex-col gap-2">
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        <span>{t('Confirm the declared input and posed gear selectors.')}</span>
      </label>
      <button type="submit" disabled={loading || !confirmed}
        className="self-start rounded border border-[color:var(--shell-hairline)] px-2 py-1">
        {loading ? t('Measuring gear samples…') : t(planetary ? 'Run planetary check' : 'Run gear-pair check')}
      </button>
    </form>
    {error && <p role="alert">{t(error)}</p>}
    {report && <div className="mt-2">
      <p>{t('Sampled gear coupling')} · {report.status}</p>
      {coupling && 'measuredRatio' in coupling && coupling.measuredRatio != null &&
        <p>{t('Measured ratio')} · {coupling.measuredRatio.toFixed(4)}</p>}
      {carrierRatio != null && <p>{t('Carrier turns per sun turn')} · {carrierRatio.toFixed(4)}</p>}
      {coupling && 'planetRatioMeasured' in coupling && coupling.planetRatioMeasured != null &&
        <p>{t('Planet turns per sun turn (assembly frame)')} · {coupling.planetRatioMeasured.toFixed(4)}</p>}
      {coupling && 'planetCarrierFrameRatioMeasured' in coupling && coupling.planetCarrierFrameRatioMeasured != null &&
        <p>{t('Planet turns per sun turn (carrier frame)')} · {coupling.planetCarrierFrameRatioMeasured.toFixed(4)}</p>}
      {sharedReason && <p>{sharedReason}</p>}
      {planets.length > 0 && <ul className="my-2 space-y-2" aria-label={t('Planet measurements')}>
        {planets.map(planet => <li key={planet.instanceId}>
          <p className="font-medium">{planet.instanceId} · {planet.status}</p>
          {planet.coupling && 'planetRatioMeasured' in planet.coupling && planet.coupling.planetRatioMeasured != null &&
            <p>{t('Planet turns per sun turn (assembly frame)')} · {planet.coupling.planetRatioMeasured.toFixed(4)}</p>}
          {planet.coupling?.planetCarrierFrameRatioMeasured != null &&
            <p>{t('Planet turns per sun turn (carrier frame)')} · {planet.coupling.planetCarrierFrameRatioMeasured.toFixed(4)}</p>}
          {planet.status !== 'PASS' && planet.reason !== sharedReason && <p>{planet.reason}</p>}
        </li>)}
      </ul>}
      <p>{report.coverage}</p>
      {savedEvidenceSha256 && <p role="status">{t('Gear evidence saved')}</p>}
    </div>}
    <GearEvidenceHistory key={savedEvidenceSha256 ?? 'unsaved'} jobId={jobId} disabled={loading} />
  </section>
}

function HingeSourcePoseCheck({ jobId, sourceSha256, specSha256, spec }: {
  jobId: string
  sourceSha256: string
  specSha256: string
  spec: AssemblySpec
}) {
  const { t } = useI18n()
  const joints = spec.connections.filter(c =>
    c.type === 'revolute' && c.a === spec.groundedInstanceId &&
    c.frameA !== null && c.frameB !== null && c.range?.unit === 'deg' &&
    c.range.min < 0 && c.range.max > 0)
  const [connectionId, setConnectionId] = React.useState(joints[0]?.id ?? '')
  const [sourceParameter, setSourceParameter] = React.useState('')
  const [rotation, setRotation] = React.useState('15')
  const [sampleCount, setSampleCount] = React.useState<3 | 5 | 7 | 9>(3)
  const [confirmed, setConfirmed] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState<{ key: string; data: SourcePoseJobView } | null>(null)
  const selected = joints.find(j => j.id === connectionId)
  const maximum = selected?.range ? Math.min(90, -selected.range.min, selected.range.max) : 0
  const angle = Number(rotation)
  const validAngle = Number.isFinite(angle) && angle >= 1 && angle <= maximum
  const key = [jobId, sourceSha256, specSha256, connectionId, sourceParameter, rotation, sampleCount].join(':')
  const displayed = saved?.key === key ? saved.data : null
  const observedCollision = displayed?.report.analyticRigidSweep?.collisionAt ?? null
  const observedCollisionPoseIndex = observedCollision ? (displayed?.report.analyticRigidSweep?.evaluatedAnglesDeg.indexOf(observedCollision.angleDeg) ?? -1) : -1

  const run = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selected || !confirmed || !validAngle || !sourceParameter.trim() || loading) return
    setLoading(true)
    setError('')
    setSaved(null)
    const result = await fetchSourcePoseCheck({
      jobId, sourceSha256, specSha256, connectionId,
      sourceParameter: sourceParameter.trim(), rotationDeg: angle, sampleCount,
    })
    if (result.data) setSaved({ key, data: result.data })
    else setError(result.error ?? 'Source-pose inspection failed.')
    setLoading(false)
  }

  if (!joints.length) return null
  return <section className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2 text-[var(--shell-text-label)]"
    aria-label={t('Independent source-pose inspection')}>
    <p className="font-medium text-[var(--shell-text-primary)]">{t('Independent source-pose inspection')}</p>
    <p className="mt-1">{t('Select a grounded revolute joint and explicitly identify which OpenSCAD source parameter controls it. This does not infer parameter meaning or verify continuous motion.')}</p>
    <form onSubmit={event => void run(event)} className="mt-2 flex flex-col gap-2">
      <label className="flex flex-col gap-1">
        {t('Grounded revolute joint')}
        <select value={connectionId} onChange={event => { setConnectionId(event.target.value); setConfirmed(false) }}
          className="rounded border border-[color:var(--shell-hairline)] bg-transparent p-1">
          {joints.map(j => <option key={j.id} value={j.id}>{j.id}: {j.a} / {j.b}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        {t('Explicit source motion parameter')}
        <input value={sourceParameter} onChange={event => { setSourceParameter(event.target.value); setConfirmed(false) }}
          placeholder="e.g. hinge_angle" required maxLength={64} autoComplete="off"
          className="rounded border border-[color:var(--shell-hairline)] bg-transparent p-1" />
      </label>
      <label className="flex flex-col gap-1">
        {t('Symmetric angle (degrees)')} · 1–{maximum.toFixed(1)}°
        <input type="number" min="1" max={maximum} step="1" value={rotation}
          onChange={event => { setRotation(event.target.value); setConfirmed(false) }}
          className="rounded border border-[color:var(--shell-hairline)] bg-transparent p-1" />
      </label>
      <label className="flex flex-col gap-1">
        {t('Independent source pose samples')}
        <select value={sampleCount} onChange={event => {
          setSampleCount(Number(event.target.value) as 3 | 5 | 7 | 9)
          setConfirmed(false)
        }} className="rounded border border-[color:var(--shell-hairline)] bg-transparent p-1">
          {[3, 5, 7, 9].map(n => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <p>{t('Source pose angular step')}: {validAngle ? (2 * angle / (sampleCount-1)).toFixed(2) : '?'}°.
        {t('More source poses improve observation density, not continuous motion proof.')}
      </p>
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        <span>{t('I confirm this source parameter and joint binding; CAD source semantics and physical function are still unverified.')}</span>
      </label>
      <button type="submit" disabled={loading || !confirmed || !validAngle || !sourceParameter.trim()}
        className="self-start rounded border border-[color:var(--shell-hairline)] px-2 py-1">
        {loading ? t('Rendering source poses…') : t('Run source-pose comparisons')}
      </button>
    </form>
    {error && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(error)}</p>}
    {displayed && <div className="mt-2">
      <p className="font-medium">{t('Raw sampled surface comparison')}: {displayed.report.status}</p>
      <p>{t('Binding SHA-256')}: <code className="break-all">{displayed.bindingSha256}</code></p>
      <p>{t('Checker version')}: {displayed.checkerVersion}; {t('OpenSCAD renderer')}: {displayed.rendererBackend}</p>
      <p>{t('Approved motion')}: {displayed.productMotionApproval}; {t('Physical function')}: {displayed.physicalFunctionApproval}</p>
      <ol className="mt-1 space-y-2">{displayed.report.samples.map(sample => <li key={sample.id}>
        <strong>{sample.id}: {sample.status}</strong>
        <p>{sample.reason}</p>
        <p>{sample.comparisonMethod ?? '—'} · {t('Triangle pairs evaluated')}: {sample.testedPairs ?? 0}</p>
        {sample.maximumAreaMismatchMm2 !== undefined &&
          <p>{t('Maximum planar area mismatch')}: {sample.maximumAreaMismatchMm2.toFixed(6)} mm²</p>}
        <p className="break-all">{t('Reference STL SHA-256')}: {sample.referenceStlSha256}</p>
      </li>)}</ol>
      {displayed.report.analyticRigidSweep && <section className="mt-2 border-t border-[color:var(--shell-hairline)] pt-2">
        <p className="font-medium">{t('Analytic rigid sweep clearance')}: {displayed.report.analyticRigidSweep.status}</p>
        <p>{displayed.report.analyticRigidSweep.reason}</p>
        <p>{t('Additional collision samples checked')}: {displayed.report.analyticRigidSweep.evaluatedAnglesDeg.length};
          {' '}{t('Maximum unresolved interval')}: {displayed.report.analyticRigidSweep.maximumUnresolvedGapDeg.toFixed(3)}°
        </p>
        {displayed.report.analyticRigidSweep.collisionAt && <p className="text-[var(--shell-fail)]">
          {t('Observed intermediate collision at')}: {displayed.report.analyticRigidSweep.collisionAt.angleDeg.toFixed(3)}°;
          {' '}{displayed.report.analyticRigidSweep.collisionAt.obstacleInstanceId}
          {' '}({displayed.report.analyticRigidSweep.collisionAt.collision})
        </p>}
        {observedCollision && observedCollisionPoseIndex >= 0 &&
          (observedCollision.collision === 'INTERSECT' || observedCollision.collision === 'CONTAINED') &&
          <CollisionReplayAction
            jobId={jobId} sourceSha256={sourceSha256} specSha256={specSha256}
            evidenceArchiveSha256={displayed.report.samples[Math.floor(displayed.report.samples.length / 2)].archiveSha256}
            target={{
              movingInstanceId:displayed.binding.movingInstanceId,
              obstacleInstanceId:observedCollision.obstacleInstanceId,
              collision:observedCollision.collision,
              poseIndex:observedCollisionPoseIndex,
              frame:{
                frame:'right-handed-mm-row-major-4x4/v1',
                movingWorldFromLocal:observedCollision.movingWorldFromLocal,
                obstacleWorldFromLocal:observedCollision.obstacleWorldFromLocal,
                movingMeshSha256:observedCollision.movingMeshSha256,
                obstacleMeshSha256:observedCollision.obstacleMeshSha256,
              },
              witnessCentroidPointMm:observedCollision.witnessCentroidPointMm,
            }}
          />}
        {displayed.report.analyticRigidSweep.unresolvedIntervals.length > 0 && <details className="mt-1">
          <summary>{t('Unresolved rigid motion angle intervals')} ({displayed.report.analyticRigidSweep.unresolvedIntervals.length})</summary>
          <ul className="mt-1">{displayed.report.analyticRigidSweep.unresolvedIntervals.map((interval, i) =>
            <li key={i}>{interval.fromDeg.toFixed(3)}°–{interval.toDeg.toFixed(3)}°: {interval.reason}</li>)}</ul>
        </details>}
        <p>{t('Rigid sweep status describes an assumed analytic rotation, not verified OpenSCAD behavior between reference frames or physical function.')}</p>
      </section>}
      <p className="mt-2">{t('These are explicitly sampled surface observations, not confirmed or continuous mechanical motion.')}</p>
      <p>{displayed.limitations}</p>
    </div>}
  </section>
}
