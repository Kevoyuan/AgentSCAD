'use client'

import * as React from 'react'
import { useI18n } from '@/components/i18n-provider'
import type { AssemblySpec } from '@/lib/assembly/assembly-spec'
import type { SourcePoseReport } from '@/lib/assembly/source-pose-observer'
import { SOURCE_POSE_CHECKER_VERSION } from '@/lib/assembly/source-pose-version'
import { CollisionReplayAction } from './CollisionReplayAction'
import { AssemblySceneAction } from './AssemblySceneAction'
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
type Request = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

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
      }),
    })
    if (response.status === 409) return { error: 'The job or assembly changed during the source-pose check. Refresh before retrying.' }
    if (!response.ok) {
      const issue = await response.json().catch(() => ({})) as { error?: string }
      return { error: typeof issue.error === 'string' ? issue.error : 'Slider-crank source-pose inspection failed.' }
    }
    const data = await response.json() as SliderCrankSourcePoseJobView
    if (data?.schemaVersion !== 2 || data.mode !== 'slider-crank' ||
      data.checkerVersion !== SOURCE_POSE_CHECKER_VERSION ||
      !['native', 'wasm'].includes(data.rendererBackend) ||
      data.sourceSha256 !== input.sourceSha256 || data.specSha256 !== input.specSha256 ||
      data.report?.sourceSha256 !== input.sourceSha256 ||
      !/^[a-f0-9]{64}$/.test(data.report?.protocolSha256 ?? '') ||
      !Array.isArray(data.report?.results) || data.report.results.length !== 9 ||
      data.binding?.sampleCount !== 9 || !Array.isArray(data.binding?.anglesDeg) || data.binding.anglesDeg.length !== 9 ||
      !Array.isArray(data.binding?.poses) || data.binding.poses.length !== 9 ||
      data.binding.poses.some((pose, index) =>
        pose.id !== data.report.results[index]?.id ||
        pose.angleDeg !== data.binding.anglesDeg[index] ||
        !pose.transforms || Object.keys(pose.transforms).length !== 4 ||
        Object.values(pose.transforms).some(matrix =>
          !Array.isArray(matrix) || matrix.length !== 16 || matrix.some(value => !Number.isFinite(value))
        )
      ) ||
      data.binding.userConfirmed !== true || data.binding.independentParameterSemanticsVerified !== false ||
      data.productMotionApproval !== 'NOT_RUN' || data.physicalFunctionApproval !== 'NOT_RUN') {
      return { error: 'Slider-crank source-pose results are not bound to this source, specification and nine-pose protocol.' }
    }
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
  const kinematics = automaticSliderCrankKinematics(spec)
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
  const key = [jobId, sourceSha256, specSha256, 'slider-crank'].join(':')
  const displayed = saved?.key === key ? saved.data : null

  const run = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!kinematics || !sourceParameter || !range || range.unit !== 'deg' || !confirmed || loading) return
    setLoading(true)
    setError('')
    setSaved(null)
    const result = await fetchSliderCrankSourcePoseCheck({ jobId, sourceSha256, specSha256 })
    if (result.data) setSaved({ key, data: result.data })
    else setError(result.error ?? 'Slider-crank source-pose inspection failed.')
    setLoading(false)
  }

  if (!kinematics || !sourceParameter || !range || range.unit !== 'deg') return null
  return <section className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2 text-[var(--shell-text-label)]"
    aria-label={t('Nine-pose slider-crank inspection')}>
    <p className="font-medium text-[var(--shell-text-primary)]">{t('Nine-pose slider-crank inspection')}</p>
    <p className="mt-1">{t('The server derives frame, crank, rod and slider poses from the declared four-instance assembly and analytic closed loop. No client transform is accepted.')}</p>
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
      <button type="submit" disabled={loading || !confirmed}
        className="self-start rounded border border-[color:var(--shell-hairline)] px-2 py-1">
        {loading ? t('Rendering nine slider-crank poses…') : t('Run nine-pose slider-crank check')}
      </button>
    </form>
    {error && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(error)}</p>}
    {displayed && <div className="mt-2">
      <p className="font-medium">{t('Nine-pose source comparison')}: {displayed.report.status}</p>
      <p>{t('Protocol SHA-256')}: <code className="break-all">{displayed.report.protocolSha256}</code></p>
      <p>{t('Binding SHA-256')}: <code className="break-all">{displayed.bindingSha256}</code></p>
      <p>{t('Checker version')}: {displayed.checkerVersion}; {t('OpenSCAD renderer')}: {displayed.rendererBackend}</p>
      <p>{t('Crank radius')}: {displayed.binding.crankRadiusMm.toFixed(3)} mm · {t('Rod length')}: {displayed.binding.rodLengthMm.toFixed(3)} mm</p>
      <ol className="mt-1 space-y-2">{displayed.report.results.map((result, index) => <li key={result.id}>
        <strong>{result.id}: {result.status}</strong>
        <p>{t('Input angle')}: {displayed.binding.anglesDeg[index]?.toFixed(3)}°</p>
        <p>{result.reason}</p>
      </li>)}</ol>
      <AssemblySceneAction
        jobId={jobId}
        sourceSha256={sourceSha256}
        specSha256={specSha256}
        poseSequence={{
          label: 'Nine-pose slider-crank sample viewer',
          protocolSha256: displayed.report.protocolSha256,
          bindingSha256: displayed.bindingSha256,
          cases: displayed.binding.poses,
        }}
      />
      <p>{t('Approved motion')}: {displayed.productMotionApproval}; {t('Physical function')}: {displayed.physicalFunctionApproval}</p>
      <p>{displayed.limitations}</p>
    </div>}
  </section>
}

/**
 * Explicit user-initiated source reference. Hinge mode samples one grounded
 * revolute; a recognized four-instance slider-crank uses nine server-derived
 * inputs. There is no timer, polling, export button or verdict promotion.
 */
export function SourcePoseCheck({ jobId, sourceSha256, specSha256, spec }: {
  jobId: string
  sourceSha256: string
  specSha256: string
  spec: AssemblySpec
}) {
  return automaticSliderCrankKinematics(spec)
    ? <SliderCrankSourcePoseCheck jobId={jobId} sourceSha256={sourceSha256} specSha256={specSha256} spec={spec} />
    : <HingeSourcePoseCheck jobId={jobId} sourceSha256={sourceSha256} specSha256={specSha256} spec={spec} />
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
