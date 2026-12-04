'use client'

import * as React from 'react'
import { useI18n } from '@/components/i18n-provider'
import { validateAssemblySpec } from '@/lib/assembly/assembly-spec'
import type { AssemblyEvidenceInspection } from '@/lib/assembly/assembly-evidence-report'
import type { AssemblyEvidenceMode } from '@/lib/assembly/evidence-mode'
import { CollisionReplayAction } from './CollisionReplayAction'
import { SourcePoseCheck } from './SourcePoseCheck'
import { CircularFeatureCheck } from './CircularFeatureCheck'
import { GearEvidenceHistory } from './GearEvidenceHistory'
import { bindExternalGearPair } from '@/lib/assembly/gear-pair-binding'
import { bindFixedRingPlanetary } from '@/lib/assembly/planetary-gear-binding'
import { AssemblyRepairPanel, type ApplyRepairCandidate } from './AssemblyRepairPanel'
import { AssemblyRevisionComparison, canCompareAssemblyRevisions } from './AssemblyRevisionComparison'
import { automaticSliderCrankKinematics } from '@/lib/assembly/automatic-slider-crank'
import { AssemblySceneAction } from './AssemblySceneAction'
import { ToolAccessPanel } from './ToolAccessPanel'
import { selectCollisionWitness, type CollisionRepairSelection } from '@/lib/assembly/collision-repair-selection'
import type { StoredAssemblyEvidence } from '@/lib/assembly/evidence-snapshot-record'

type AssemblyResponse = { spec: unknown | null; stale: boolean; sourceSha256?: string | null; currentSourceSha256?: string | null; specSha256?: string | null; provenance?: 'generated' | 'user' | null; embeddedStatus?: 'valid' | 'invalid' | 'absent'; evidence?: Record<string, { status?: string }>; hasGearEvidence?: boolean }
type AssemblyRevisionView = { id: string; revision: number | null; savedAt: string; specSha256: string; sourceSha256?: string | null; stale: boolean; spec: unknown }

const emptyDraft = {
  schemaVersion: 1, units: 'mm', coordinateSystem: 'right-handed', parts: [], instances: [], subassemblies: [],
  connections: [], groundedInstanceId: null, motions: [], operations: [], manufacturing: null, assumptions: [], unknowns: [],
}

/** Check locally for useful feedback; the server checks again against the current source. */
export function parseAssemblyDraft(text: string) {
  let value: unknown
  try { value = JSON.parse(text) } catch { return { error: 'The description is not valid JSON.' as const } }
  const parsed = validateAssemblySpec(value)
  if (!parsed.success) return { error: 'The assembly description is incomplete or invalid.' as const, details: parsed.error.issues.slice(0, 5).map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`) }
  return { spec: parsed.data }
}

type Request = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
export async function saveAssemblyDraft(jobId: string, draft: string, sourceSha256: string, expectedSpecSha256: string | null | undefined, request: Request = fetch) {
  const parsed = parseAssemblyDraft(draft)
  if (!parsed.spec) return { error: parsed.error, details: parsed.details }
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) return { error: 'Generate or apply source before saving an assembly description.' as const }
  if (expectedSpecSha256 === undefined || (expectedSpecSha256 !== null && !/^[a-f0-9]{64}$/.test(expectedSpecSha256))) return { error: 'The part or source is unavailable. Refresh the assembly information.' as const }
  try {
    const response = await request(`/api/jobs/${encodeURIComponent(jobId)}/assembly`, {
      method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spec: parsed.spec, sourceSha256, expectedSpecSha256 }),
    })
    if (response.status === 409) return { error: 'The source or job changed. Refresh the assembly information and review your draft before saving again.' as const, conflict: true }
    if (!response.ok) return { error: 'The assembly description could not be saved.' as const }
    return { data: await response.json() as AssemblyResponse }
  } catch { return { error: 'The assembly description could not be saved.' as const } }
}

/** This obtains an STL; it does not verify that the selector represents the intended part. */
export async function fetchAssemblyPart(jobId: string, partId: string, sourceSha256: string, specSha256: string, request: Request = fetch) {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(partId) || !/^[a-f0-9]{64}$/.test(sourceSha256) || !/^[a-f0-9]{64}$/.test(specSha256)) return { error: 'The part or source is unavailable. Refresh the assembly information.' as const }
  try {
    const query = new URLSearchParams({ sourceSha256, specSha256, download: '1' })
    const response = await request(`/api/jobs/${encodeURIComponent(jobId)}/assembly/parts/${encodeURIComponent(partId)}?${query}`, { credentials: 'include' })
    if (response.status === 409) return { error: 'The source or assembly changed. Refresh the assembly information before downloading.' as const }
    if (!response.ok) return { error: 'The part could not be exported.' as const }
    const blob = await response.blob()
    if (!blob.size) return { error: 'The part could not be exported.' as const }
    return { blob }
  } catch { return { error: 'The part could not be exported.' as const } }
}

/** The archive is built only when every part renders and the selectors stay distinct. */
export async function fetchAssemblyBundle(jobId: string, sourceSha256: string, specSha256: string, request: Request = fetch) {
  if (!/^[a-f0-9]{64}$/.test(sourceSha256) || !/^[a-f0-9]{64}$/.test(specSha256)) return { error: 'The source is unavailable. Refresh the assembly information.' as const }
  try {
    const query = new URLSearchParams({ sourceSha256, specSha256, download: '1' })
    const response = await request(`/api/jobs/${encodeURIComponent(jobId)}/assembly/bundle?${query}`, { credentials: 'include' })
    if (response.status === 409) return { error: 'The source or assembly changed. Refresh the assembly information before downloading.' as const }
    if (response.status === 422) return { error: 'The source did not produce independently selectable parts, so no archive was created.' as const }
    if (!response.ok) return { error: 'The parts could not be exported.' as const }
    const blob = await response.blob()
    if (!blob.size) return { error: 'The parts could not be exported.' as const }
    return { blob }
  } catch { return { error: 'The parts could not be exported.' as const } }
}

/** Reconstructs only complete generated-part layouts; no CAD function is implied. */
export async function fetchAssemblyLayout(jobId: string, sourceSha256: string, specSha256: string, request: Request = fetch) {
  if (!/^[a-f0-9]{64}$/.test(sourceSha256) || !/^[a-f0-9]{64}$/.test(specSha256)) {
    return { error: 'The source is unavailable. Refresh the assembly information.' as const }
  }
  try {
    const query = new URLSearchParams({ sourceSha256, specSha256, download: '1' })
    const url = '/api/jobs/' + encodeURIComponent(jobId) + '/assembly/layout?' + query
    const response = await request(url, { credentials: 'include' })
    if (response.status === 409) return { error: 'The source or assembly changed. Refresh the assembly information before downloading.' as const }
    if (response.status === 422) return { error: 'The layout is unavailable because parts are missing or geometry cannot be reconstructed.' as const }
    if (!response.ok) return { error: 'The assembly layout could not be exported.' as const }
    const blob = await response.blob()
    if (!blob.size) return { error: 'The assembly layout could not be exported.' as const }
    return { blob }
  } catch { return { error: 'The assembly layout could not be exported.' as const } }
}

/** Runs a fresh, explicit measurement; never loads a stored or inferred PASS. */
export async function fetchAssemblyEvidence(
  jobId: string,
  sourceSha256: string,
  specSha256: string,
  request: Request = fetch,
  evidenceMode: AssemblyEvidenceMode = 'sampled',
) {
  if (!/^[a-f0-9]{64}$/.test(sourceSha256) || !/^[a-f0-9]{64}$/.test(specSha256)) {
    return { error: 'The source is unavailable. Refresh the assembly information.' as const }
  }
  try {
    const query = new URLSearchParams({ sourceSha256, specSha256 })
    if (evidenceMode === 'continuous-translation') query.set('evidenceMode', evidenceMode)
    const response = await request('/api/jobs/' + encodeURIComponent(jobId) + '/assembly/evidence?' + query, { credentials: 'include' })
    if (response.status === 409) return { error: 'The source or assembly changed. Refresh the assembly information before checking.' as const }
    if (response.status === 422) return { error: 'Assembly parts are not independently selectable or have no generated meshes.' as const }
    if (!response.ok) return { error: 'Assembly measurement could not be completed.' as const }
    const data = await response.json() as AssemblyEvidenceInspection
    if (data?.reportSchemaVersion !== 1 || data.sourceSha256 !== sourceSha256 || data.specificationSha256 !== specSha256 ||
      (data.evidenceMode ?? 'sampled') !== evidenceMode) {
      return { error: 'Assembly measurement does not match this source and specification.' as const }
    }
    return { report: data }
  } catch { return { error: 'Assembly measurement could not be completed.' as const } }
}

type EvidenceSnapshotView = {
  id: string
  savedAt: string
  integrity: 'PASS' | 'ERROR'
  bindingCurrent: boolean
  reasons: string[]
  snapshot: StoredAssemblyEvidence | null
}

export async function fetchAssemblyEvidenceHistory(jobId: string, request: Request = fetch, cursor?: string) {
  try {
    const base = '/api/jobs/' + encodeURIComponent(jobId) + '/assembly/evidence/snapshots'
    const response = await request(base + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { credentials: 'include' })
    if (!response.ok) return { error: 'Saved assembly evidence could not be loaded.' as const }
    const data = await response.json() as { snapshots?: EvidenceSnapshotView[]; nextCursor?: string | null }
    if (!Array.isArray(data.snapshots)) return { error: 'Saved assembly evidence could not be loaded.' as const }
    return { snapshots: data.snapshots, nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null }
  } catch { return { error: 'Saved assembly evidence could not be loaded.' as const } }
}

export async function recordAssemblyEvidenceSnapshot(
  jobId: string,
  sourceSha256: string,
  specSha256: string,
  request: Request = fetch,
  evidenceMode: AssemblyEvidenceMode = 'sampled',
) {
  if (!/^[a-f0-9]{64}$/.test(sourceSha256) || !/^[a-f0-9]{64}$/.test(specSha256)) {
    return { error: 'The source is unavailable. Refresh the assembly information.' as const }
  }
  try {
    const query = new URLSearchParams({ sourceSha256, specSha256 })
    if (evidenceMode === 'continuous-translation') query.set('evidenceMode', evidenceMode)
    const response = await request('/api/jobs/' + encodeURIComponent(jobId) + '/assembly/evidence/snapshots?' + query, {
      method: 'POST', credentials: 'include',
    })
    if (response.status === 409) return { error: 'The source or assembly changed. Refresh the assembly information before checking.' as const }
    if (response.status === 422) return { error: 'Assembly parts are not independently selectable or have no generated meshes.' as const }
    if (response.status !== 201) return { error: 'Assembly evidence snapshot could not be recorded.' as const }
    const data = await response.json() as { id?: string; snapshot?: EvidenceSnapshotView['snapshot'] }
    if (!data.snapshot || data.snapshot.schemaVersion !== 1 ||
      data.snapshot.report.sourceSha256 !== sourceSha256 ||
      data.snapshot.report.specificationSha256 !== specSha256 ||
      (data.snapshot.report.evidenceMode ?? 'sampled') !== evidenceMode ||
      !/^[a-f0-9]{64}$/.test(data.snapshot.snapshotSha256) || !data.id) {
      return { error: 'Saved evidence does not match the requested assembly.' as const }
    }
    return { id: data.id }
  } catch { return { error: 'Assembly evidence snapshot could not be recorded.' as const } }
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  try {
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
  } finally {
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

type CollisionReplayFrame = {
  frame: string
  movingWorldFromLocal: number[]
  obstacleWorldFromLocal: number[]
  movingMeshSha256: string
  obstacleMeshSha256: string
}

/** Original validated poses, not camera positions or guessed contact coordinates. */
export function CollisionReplayDetails({ replay }: { replay: CollisionReplayFrame }) {
  const { t } = useI18n()
  return <details className="mt-1 rounded border border-[color:var(--shell-hairline)] p-2 text-[var(--shell-text-label)]">
    <summary className="cursor-pointer">{t('Replay sampled collision pose')}</summary>
    <p className="mt-1">{t('These matrices describe the measured assembly scene, not the current single-STL viewport.')}</p>
    <p>{t('Coordinate convention')}: {replay.frame}</p>
    <p>{t('Moving mesh SHA-256')}: <code className="break-all">{replay.movingMeshSha256}</code></p>
    <p>{t('Obstacle mesh SHA-256')}: <code className="break-all">{replay.obstacleMeshSha256}</code></p>
    <p className="mt-1">{t('Moving mesh world transform')}</p>
    <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[10px]">{JSON.stringify(replay.movingWorldFromLocal, null, 2)}</pre>
    <p className="mt-1">{t('Obstacle mesh world transform')}</p>
    <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[10px]">{JSON.stringify(replay.obstacleWorldFromLocal, null, 2)}</pre>
    <p className="mt-1">{t('Replay requires the matching verified part STL artifacts and source/specification hashes. These sampled poses do not prove continuous motion.')}</p>
  </details>
}

/** An intent contract is not evidence that the geometry implements it. */
export function AssemblyDetails({ data, jobId, canExport = false, canInspectReview = false, onApplyCandidate, revision = '' }: {
  data: AssemblyResponse; jobId?: string; canExport?: boolean; canInspectReview?: boolean; onApplyCandidate?: ApplyRepairCandidate; revision?: string
}) {
  const { t } = useI18n()
  const [downloading, setDownloading] = React.useState<string | null>(null)
  const [bundling, setBundling] = React.useState(false)
  const [layingOut, setLayingOut] = React.useState(false)
  const [inspecting, setInspecting] = React.useState(false)
  const [continuousMode, setContinuousMode] = React.useState(false)
  const [inspection, setInspection] = React.useState<{ jobId: string; report: AssemblyEvidenceInspection } | null>(null)
  const [inspectionError, setInspectionError] = React.useState('')
  const [savingEvidence, setSavingEvidence] = React.useState(false)
  const [historyLoading, setHistoryLoading] = React.useState(false)
  const [historyError, setHistoryError] = React.useState('')
  const [historyMessage, setHistoryMessage] = React.useState('')
  const [savedHistory, setSavedHistory] = React.useState<{ jobId: string; context: string; snapshots: EvidenceSnapshotView[]; nextCursor: string | null } | null>(null)
  const [repairSelection, setRepairSelection] = React.useState<CollisionRepairSelection | null>(null)
  const repairSectionId = React.useId()
  const [downloadError, setDownloadError] = React.useState('')
  const gearHistory = jobId && data.hasGearEvidence === true
    ? <section className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2 text-xs" aria-label={t('Gear evidence history')}>
      <GearEvidenceHistory key={JSON.stringify([jobId, data.currentSourceSha256, data.specSha256, data.stale])} jobId={jobId} />
    </section> : null
  if (data.spec === null) return <>
    {data.embeddedStatus === 'invalid' && <p role="alert" className="py-2 text-xs text-[var(--shell-fail)]">{t('The generated assembly description could not be read. It is not verified.')}</p>}
    {gearHistory}
  </>
  const parsed = validateAssemblySpec(data.spec)
  if (!parsed.success) {
    return <><p role="status" className="py-2 text-xs text-[var(--shell-fail)]">{t('Assembly information could not be read.')}</p>{gearHistory}</>
  }
  const spec = parsed.data
  const hasDisassembly = spec.operations.some(operation => operation.action === 'disassemble')
  const instances = new Map(spec.instances.map(instance => [instance.id, instance]))
  const parts = new Map(spec.parts.map(part => [part.id, part]))
  const instanceLabel = (id: string) => {
    const instance = instances.get(id)
    const part = instance ? parts.get(instance.partId) : undefined
    return part ? `${part.name} (${id})` : id
  }
  const versionBound = Boolean(jobId && !data.stale && data.sourceSha256 && data.sourceSha256 === data.currentSourceSha256 && /^[a-f0-9]{64}$/.test(data.sourceSha256) && data.specSha256 && /^[a-f0-9]{64}$/.test(data.specSha256))
  const canDownload = canExport && versionBound
  const canMeasure = (canExport || canInspectReview) && versionBound
  const download = async (partId: string) => {
    if (!jobId || !canDownload || !data.sourceSha256 || !data.specSha256) return
    setDownloading(partId); setDownloadError('')
    const result = await fetchAssemblyPart(jobId, partId, data.sourceSha256, data.specSha256)
    if (result.error) { setDownloadError(result.error); setDownloading(null); return }
    if (result.blob) {
      try { saveBlob(result.blob, `agentscad-${partId.replace(/[^A-Za-z0-9_-]/g, '_')}.stl`) }
      catch { setDownloadError('The part could not be exported.') }
    }
    setDownloading(null)
  }
  const downloadBundle = async () => {
    if (!jobId || !canDownload || !data.sourceSha256 || !data.specSha256) return
    setBundling(true); setDownloadError('')
    const result = await fetchAssemblyBundle(jobId, data.sourceSha256, data.specSha256)
    if (result.error) { setDownloadError(result.error); setBundling(false); return }
    if (result.blob) {
      try { saveBlob(result.blob, `agentscad-assembly-${jobId.replace(/[^A-Za-z0-9_-]/g, '_')}.zip`) }
      catch { setDownloadError('The parts could not be exported.') }
    }
    setBundling(false)
  }
  const downloadLayout = async () => {
    if (!jobId || !canDownload || !data.sourceSha256 || !data.specSha256) return
    setLayingOut(true); setDownloadError('')
    const result = await fetchAssemblyLayout(jobId, data.sourceSha256, data.specSha256)
    if (result.error) { setDownloadError(result.error); setLayingOut(false); return }
    if (result.blob) {
      try { saveBlob(result.blob, 'agentscad-layout-' + jobId.replace(/[^A-Za-z0-9_-]/g, '_') + '.stl') }
      catch { setDownloadError('The assembly layout could not be exported.') }
    }
    setLayingOut(false)
  }
  const inspect = async () => {
    if (!jobId || !canMeasure || !data.sourceSha256 || !data.specSha256) return
    setInspecting(true)
    setInspection(null)
    setInspectionError('')
    const result = await fetchAssemblyEvidence(
      jobId,
      data.sourceSha256,
      data.specSha256,
      fetch,
      continuousMode && hasDisassembly ? 'continuous-translation' : 'sampled',
    )
    if (result.error) setInspectionError(result.error)
    else if (result.report) setInspection({ jobId, report: result.report })
    setInspecting(false)
  }
  const report = canMeasure && inspection !== null && inspection.jobId === jobId &&
    inspection.report.sourceSha256 === data.sourceSha256 &&
    inspection.report.specificationSha256 === data.specSha256
      ? inspection.report : null
  const reviewEvidence = canInspectReview && report?.observation ? { ...report.observation, report } : null
  const historyContext = JSON.stringify([data.currentSourceSha256, data.specSha256, canDownload])
  const loadHistory = async () => {
    if (!jobId) return
    setHistoryLoading(true)
    setHistoryError('')
    const result = await fetchAssemblyEvidenceHistory(jobId)
    if (result.error) setHistoryError(result.error)
    else if (result.snapshots) setSavedHistory({ jobId, context: historyContext, snapshots: result.snapshots, nextCursor: result.nextCursor ?? null })
    setHistoryLoading(false)
  }
  const saveEvidence = async () => {
    if (!jobId || !canDownload || !data.sourceSha256 || !data.specSha256) return
    setSavingEvidence(true)
    setHistoryError('')
    setHistoryMessage('')
    const result = await recordAssemblyEvidenceSnapshot(
      jobId,
      data.sourceSha256,
      data.specSha256,
      fetch,
      continuousMode && hasDisassembly ? 'continuous-translation' : 'sampled',
    )
    if (result.error) setHistoryError(result.error)
    else {
      setHistoryMessage('Evidence was re-measured and recorded in immutable history.')
      const saved = await fetchAssemblyEvidenceHistory(jobId)
      if (saved.snapshots) setSavedHistory({ jobId, context: historyContext, snapshots: saved.snapshots, nextCursor: saved.nextCursor ?? null })
      else if (saved.error) setHistoryError(saved.error)
    }
    setSavingEvidence(false)
  }
  const loadOlderHistory = async () => {
    if (!jobId || !savedHistory?.nextCursor || historyLoading || savedHistory.context !== historyContext) return
    setHistoryLoading(true)
    setHistoryError('')
    const result = await fetchAssemblyEvidenceHistory(jobId, fetch, savedHistory.nextCursor)
    if (result.error) setHistoryError(result.error)
    else if (result.snapshots) {
      setSavedHistory(previous => previous && previous.jobId === jobId && previous.context === historyContext
          ? { ...previous, snapshots: [...previous.snapshots, ...result.snapshots!], nextCursor: result.nextCursor ?? null }
          : previous)
    }
    setHistoryLoading(false)
  }
  const history = savedHistory !== null && savedHistory.jobId === jobId &&
    savedHistory.context === historyContext
      ? savedHistory.snapshots : null
  const generatedParts = spec.parts.filter(part => part.source === 'generated')
  const hasPurchasedInstances = spec.instances.some(instance => spec.parts.some(part => part.id === instance.partId && part.source === 'purchased'))
  const gearInspectionAvailable = canDownload && !hasPurchasedInstances &&
    (bindExternalGearPair(spec) !== null || bindFixedRingPlanetary(spec) !== null)
  const changeEvidenceMode = (enabled: boolean) => {
    setContinuousMode(enabled)
    setInspection(null)
    setInspectionError('')
    setSavedHistory(null)
    setHistoryError('')
    setHistoryMessage('')
  }
  const selectedSnapshot = history?.find(item => item.bindingCurrent && item.id === repairSelection?.snapshotId)?.snapshot
  const selectedWitness = repairSelection && selectedSnapshot
    ? selectCollisionWitness(selectedSnapshot, repairSelection.operationId, repairSelection.poseIndex)
    : null
  return (
    <section className="border-t border-[color:var(--shell-hairline)] py-[10px] text-xs" aria-label={t('Assembly')}>
      <h3 className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--shell-text-label)]">{t('Assembly')}</h3>
      {data.provenance && <p className="mt-2 text-[var(--shell-text-label)]">{data.provenance === 'generated' ? t('Generated description') : t('User-edited description')}</p>}
      {data.stale && <p role="status" className="mt-2 text-[var(--shell-fail)]">{t('This assembly description belongs to an earlier source version.')}</p>}
      <p className="mt-2 text-[var(--shell-text-label)]">{t('Assembly requirements are recorded. Part identity, fit, motion and physical function are not verified by this description.')}</p>
      <p className="mt-2 text-[var(--shell-text-label)]">{t('A part decision does not confirm acceptance of this assembly description.')}</p>
      {canDownload && <p className="mt-2 text-[var(--shell-text-label)]">{t('Part exports have not been checked for identity or fit.')}</p>}
      {downloadError && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(downloadError)}</p>}
      {canDownload && generatedParts.length > 0 && <div className="mt-2">
        <button type="button" disabled={bundling || layingOut || downloading !== null} onClick={() => void downloadBundle()} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">{bundling ? t('Preparing…') : t('Download all parts (ZIP)')}</button>
        <p className="mt-1 text-[var(--shell-text-label)]">{t('The archive holds one STL per generated part and a manifest with hashes. Identity, fit and motion are not verified.')}</p>
      </div>}
      {canDownload && generatedParts.length > 0 && <div className="mt-2">
        {!hasPurchasedInstances
          ? <button type="button" disabled={layingOut || bundling || downloading !== null} onClick={() => void downloadLayout()} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">{layingOut ? t('Preparing…') : t('Download assembly layout (STL)')}</button>
          : <p className="text-[var(--shell-text-label)]">{t('Layout STL unavailable: purchased instances have no geometry. Download the ZIP instead.')}</p>}
        <p className="mt-1 text-[var(--shell-text-label)]">{t('Layout STL positions part instances for viewing only. It is not a printable union or proof of fit, motion or physical function.')}</p>
      </div>}
      {canDownload && jobId && data.sourceSha256 && data.specSha256 && !hasPurchasedInstances &&
        <AssemblySceneAction
          jobId={jobId}
          sourceSha256={data.sourceSha256}
          specSha256={data.specSha256}
        />}
      {canDownload && hasPurchasedInstances &&
        <p className="mt-2 text-[var(--shell-text-label)]">{t('Full assembly scene unavailable: at least one placed instance has no modeled geometry.')}</p>}
      {canMeasure && generatedParts.length > 0 && <div className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2">
        {hasDisassembly && <div className="mb-2">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={continuousMode}
              onChange={event => changeEvidenceMode(event.target.checked)}
              className="mt-0.5"
            />
            <span>
              <span className="block font-medium">{t('Require continuous translation certificate')}</span>
              <span className="block text-[var(--shell-text-label)]">{t('Only unchanged-orientation translations can be certified. Rotating paths, swept-envelope overlap and budget exhaustion remain NOT_RUN.')}</span>
            </span>
          </label>
        </div>}
        <button type="button" disabled={inspecting || downloading !== null || bundling || layingOut} onClick={() => void inspect()} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">{inspecting ? t('Measuring assembly…') : t('Run assembly geometry checks')}</button>
        <p className="mt-1 text-[var(--shell-text-label)]">{t('This renders the current parts on demand. Results are a one-time snapshot, not saved validation or proof of physical function.')}</p>
        {inspectionError && <p role="alert" className="mt-1 text-[var(--shell-fail)]">{t(inspectionError)}</p>}
        {report && <section className="mt-2" aria-label={t('Measured assembly evidence')}>
          <p className="font-medium">{t(canInspectReview ? 'Review measurement' : 'Measurement snapshot')} · {report.archiveSha256.slice(0, 12)}</p>
          <p className="mt-1 text-[var(--shell-text-label)]">{t('Evidence mode')}: {report.evidenceMode === 'continuous-translation' ? t('Continuous translation') : t('Sampled poses')}</p>
          <p className="mt-1 text-[var(--shell-text-label)]">{t('Requirement contract')}: {report.contract.evidenceCurrent === true ? t('Confirmed') : t('Unconfirmed or stale')}</p>
          <p className="mt-1 text-[var(--shell-text-label)]">{t('Measured PASS does not count as approved PASS when the requirement contract is unconfirmed or stale.')}</p>
          <ul className="mt-2 space-y-1" aria-label={t('Measured evidence layers')}>
            {Object.entries(report.evidence).map(([key, item]) =>
              <li key={key}><span className="font-medium">{t(key)}: {item.status}</span><span className="block text-[var(--shell-text-label)]">{item.reason}</span></li>)}
          </ul>
          {report.mechanismDimensions && automaticSliderCrankKinematics(spec, true) && <details className="mt-2">
            <summary>{t('Mechanism dimension measurements')} · {report.mechanismDimensions.status}</summary>
            {report.mechanismDimensions.status === 'MEASURED' &&
              <p>{t('Crank radius')}: {report.mechanismDimensions.crankRadiusMm?.toFixed(3)} mm · {t('Rod length')}: {report.mechanismDimensions.rodLengthMm?.toFixed(3)} mm</p>}
            <p>{report.mechanismDimensions.reason}</p>
            {report.mechanismDimensions.coverage && <p>{report.mechanismDimensions.coverage}</p>}
          </details>}
          <details className="mt-2">
            <summary className="cursor-pointer">{t('Disassembly measurements')} · {report.disassembly.status} ({t('Raw measurement')}: {report.disassembly.measuredStatus})</summary>
            <p className="mt-1 text-[var(--shell-text-label)]">{report.disassembly.method}: {report.disassembly.coverage}</p>
            <p className="mt-1">{t('Operations evaluated')}: {report.disassembly.totalOperations}</p>
            {report.disassembly.omittedOperations > 0 && <p>{t('Additional operations omitted from this summary')}: {report.disassembly.omittedOperations}</p>}
            <ol className="mt-1 space-y-2">
              {report.disassembly.operations.map(op => <li key={op.operationId}>
                <strong>{op.operationId} ({op.instanceId}): {op.measuredStatus}</strong>
                <p>{op.reason}</p>
                {op.screwExpansion && <p className="text-[var(--shell-text-label)]">
                  {t('Screw samples from {0}° to {1}° · axial travel {2} mm', {
                    0: op.screwExpansion.startAngleDeg.toFixed(2),
                    1: op.screwExpansion.endAngleDeg.toFixed(2),
                    2: op.screwExpansion.axialTravelMm.toFixed(3),
                  })}
                </p>}
                {op.path && <p className="text-[var(--shell-text-label)]">{t('Sampled poses')}: {op.path.posesEvaluated}/{op.path.declaredPoseCount}; {t('Maximum translation step')}: {op.path.translationStepMm.toFixed(3)} mm; {t('Maximum rotation step')}: {op.path.rotationStepDeg.toFixed(2)}°</p>}
                {op.path && <p className="text-[var(--shell-text-label)]">{t('Triangle pairs evaluated')}: {op.path.testedTrianglePairs}</p>}
                {op.path?.continuousTranslation && <div className="text-[var(--shell-text-label)]">
                  <p>{t('Continuous translation certificate')}: {op.path.continuousTranslation.status}</p>
                  <p>{t('Certified intervals')}: {op.path.continuousTranslation.certifiedSegments}; {t('Tested intervals')}: {op.path.continuousTranslation.testedIntervals}</p>
                  {op.path.continuousTranslation.minimumClearanceMm !== null && <p>{t('Minimum certified AABB clearance')}: {op.path.continuousTranslation.minimumClearanceMm.toFixed(6)} mm</p>}
                  <p>{op.path.continuousTranslation.reason}</p>
                  {op.path.continuousTranslation.unresolvedIntervals.length > 0 && <details>
                    <summary className="cursor-pointer">{t('Unresolved translation intervals')} ({op.path.continuousTranslation.unresolvedIntervals.length}{op.path.continuousTranslation.omittedUnresolvedIntervals > 0 ? ` + ${op.path.continuousTranslation.omittedUnresolvedIntervals}` : ''})</summary>
                    <ul className="mt-1 space-y-1">
                      {op.path.continuousTranslation.unresolvedIntervals.map((interval, index) => <li key={index}>
                        {t('Poses')} {interval.fromPoseIndex} → {interval.toPoseIndex} · {t('Interval')} {interval.fromFraction.toFixed(3)}–{interval.toFraction.toFixed(3)} · {interval.obstacleId} · {interval.reason}
                      </li>)}
                    </ul>
                  </details>}
                </div>}
                {op.path?.blockedAt && <div className="text-[var(--shell-fail)]">
                  <p>{t('First blocked pose')}: {op.path.blockedAt.poseIndex}; {t('Blocking instance')}: {op.path.blockedAt.obstacleId} ({op.path.blockedAt.collision})</p>
                  <p>{t('Triangle pairs evaluated at blocking pose')}: {op.path.blockedAt.testedPairs}</p>
                  <p>{op.path.blockedAt.collisionReason}</p>
                  {op.path.blockedAt.trianglePair && <p>{t('Intersecting triangle IDs')}: {op.path.blockedAt.trianglePair.movingTriangleIndex} / {op.path.blockedAt.trianglePair.obstacleTriangleIndex}</p>}
                  {op.path.blockedAt.witnessCentroidPointMm && <p>{t('Approximate triangle-centroid witness (mm)')}: {op.path.blockedAt.witnessCentroidPointMm.map(x => x.toFixed(3)).join(', ')}</p>}
                  <p>{t('The witness is not an exact contact point or penetration measurement.')}</p>
                  {op.path.blockedAt.replayFrame && <CollisionReplayDetails replay={op.path.blockedAt.replayFrame} />}
                  {canDownload && jobId && op.path.blockedAt.replayFrame && <CollisionReplayAction
                    jobId={jobId} sourceSha256={report.sourceSha256} specSha256={report.specificationSha256}
                    evidenceArchiveSha256={report.archiveSha256}
                    target={{
                      movingInstanceId: op.instanceId,
                      obstacleInstanceId: op.path.blockedAt.obstacleId,
                      collision: op.path.blockedAt.collision as "INTERSECT" | "CONTAINED" | "UNKNOWN",
                      poseIndex: op.path.blockedAt.poseIndex,
                      frame: op.path.blockedAt.replayFrame,
                      witnessCentroidPointMm: op.path.blockedAt.witnessCentroidPointMm,
                    }}
                  />}
                </div>}
                {op.path?.undecidedAt && <div className="text-[var(--shell-fail)]">
                  <p>{t('Undecided pose')}: {op.path.undecidedAt.poseIndex}; {t('Blocking instance')}: {op.path.undecidedAt.obstacleId} ({op.path.undecidedAt.collision})</p>
                  <p>{t('Triangle pairs evaluated')}: {op.path.undecidedAt.testedPairs}; {t('Collision budget exhausted')}: {op.path.undecidedAt.budgetExhausted ? t('Yes') : t('No')}</p>
                  <p>{op.path.undecidedAt.reason}</p>
                  {op.path.undecidedAt.replayFrame && <CollisionReplayDetails replay={op.path.undecidedAt.replayFrame} />}
                  {canDownload && jobId && op.path.undecidedAt.replayFrame && <CollisionReplayAction
                    jobId={jobId} sourceSha256={report.sourceSha256} specSha256={report.specificationSha256}
                    evidenceArchiveSha256={report.archiveSha256}
                    target={{
                      movingInstanceId: op.instanceId,
                      obstacleInstanceId: op.path.undecidedAt.obstacleId,
                      collision: op.path.undecidedAt.collision,
                      poseIndex: op.path.undecidedAt.poseIndex,
                      frame: op.path.undecidedAt.replayFrame,
                      witnessCentroidPointMm: null,
                    }}
                  />}
                </div>}
              </li>)}
            </ol>
          </details>
          {report.fitBinding && <section className="mt-2" aria-label={t('Contract fit binding')}>
            <p className="font-medium">{t('Contract fit binding')}: {report.fitBinding.status} · {t('Feature identity')}: {report.fitBinding.featureIdentityStatus}</p>
            <p className="text-[var(--shell-text-label)]">{report.fitBinding.reason}</p>
            <p className="text-[var(--shell-text-label)]">{t('A declared bore/shaft role is not independently verified. Candidate dimensions are diagnostic only, never final fit approval.')}</p>
          </section>}
          {report.fits.length > 0 && <details className="mt-2">
            <summary>{t('Fit measurements')}</summary>
            <ul className="space-y-2">{report.fits.map(fit => <li key={fit.connectionId}>
              <strong>{fit.connectionId}: {fit.status} ({t('Raw measurement')}: {fit.measuredStatus})</strong>
              <p>{fit.reason}</p>
              {fit.boreInstanceId && fit.boreDiameterMm && <p>{t('Bore diameter at {0}', { 0: fit.boreInstanceId })} · {fit.boreDiameterMm.min.toFixed(3)}–{fit.boreDiameterMm.max.toFixed(3)} mm</p>}
              {fit.shaftInstanceId && fit.shaftDiameterMm && <p>{t('Shaft diameter at {0}', { 0: fit.shaftInstanceId })} · {fit.shaftDiameterMm.min.toFixed(3)}–{fit.shaftDiameterMm.max.toFixed(3)} mm</p>}
              {fit.stationFrame && fit.stationsMm?.length > 0 && <p>{t('Stations along the declared axis of {0}', { 0: fit.stationFrame.instanceId })} · {fit.stationsMm.map(station => station.toFixed(3)).join(', ')} mm</p>}
              {fit.diametralClearanceMm && <p className="text-[var(--shell-text-label)]">{t('Candidate diametral clearance')}: {fit.diametralClearanceMm.min.toFixed(3)}–{fit.diametralClearanceMm.max.toFixed(3)} mm</p>}
              {fit.axisOffsetMm !== null && <p className="text-[var(--shell-text-label)]">{t('Candidate axis offset')}: {fit.axisOffsetMm.toFixed(3)} mm</p>}
              <div className="text-[var(--shell-text-label)]">
                <p>{t('Bore identity')}: {fit.boreIdentity.status}</p>
                <p>{fit.boreIdentity.reason}</p>
                {fit.boreIdentity.targetToleranceMm !== null && <p>{t('Target tolerance')}: {fit.boreIdentity.targetToleranceMm.toFixed(3)} mm · {t('Candidates per sampled station')}: {fit.boreIdentity.candidateCounts.join(', ') || t('not measured')}</p>}
                {fit.boreIdentity.maximumCenterOffsetMm !== null && <p>{t('Maximum bound center offset')}: {fit.boreIdentity.maximumCenterOffsetMm.toFixed(6)} mm</p>}
                {fit.boreIdentity.nearestOutsideOffsetMm !== null && <p>{t('Nearest outside candidate')}: {fit.boreIdentity.nearestOutsideOffsetMm.toFixed(6)} mm · {t('Classification guard')}: {fit.boreIdentity.classificationGuardMm.toFixed(6)} mm · {t('Outside margin')}: {fit.boreIdentity.minimumOutsideMarginMm?.toFixed(6)} mm</p>}
                {fit.boreIdentity.candidateOffsetsMm.some(offsets => offsets.length > 1) && <details>
                  <summary className="cursor-pointer">{t('Candidate center offsets')}</summary>
                  <ul className="mt-1 space-y-1">{fit.boreIdentity.candidateOffsetsMm.map((offsets, index) =>
                    <li key={index}>{t('Sampled station')} {index + 1}: {offsets.map(offset => offset.toFixed(6)).join(', ')}{fit.boreIdentity.omittedCandidatesPerStation[index] ? ` +${fit.boreIdentity.omittedCandidatesPerStation[index]}` : ''} mm</li>,
                  )}</ul>
                </details>}
                <p>{t('Axial bore continuity')}: {fit.boreContinuity.status}</p>
                <p>{fit.boreContinuity.reason}</p>
                {fit.boreContinuity.maxGapMm !== null && <p>{t('Declared maximum continuity gap')}: {fit.boreContinuity.maxGapMm.toFixed(3)} mm · {t('Centre probes')}: {fit.boreContinuity.probeCount}/{fit.boreContinuity.maxProbes}{fit.boreContinuity.maximumProbeSpacingMm !== null ? ` · ${t('Actual maximum probe spacing')}: ${fit.boreContinuity.maximumProbeSpacingMm.toFixed(3)} mm` : ''}{fit.boreContinuity.radialSamples > 0 ? ` · ${t('Radial samples per ring')}: ${fit.boreContinuity.radialSamples} · ${t('Maximum sampled radius')}: ${fit.boreContinuity.maximumSampledRadiusMm?.toFixed(3)} mm` : ''}</p>}
                {fit.boreContinuity.interruptedAtMm && <p className="text-[var(--shell-fail)]">{t('Solid interruption')}: {fit.boreContinuity.interruptedAtMm.map(value => value.toFixed(3)).join(', ')} mm{fit.boreContinuity.interruptedRingRadiusMm !== null ? ` · ${t('Ring radius')}: ${fit.boreContinuity.interruptedRingRadiusMm.toFixed(3)} mm` : ''}</p>}
                <p>{t('Continuous cylindrical clearance')}: {fit.continuousBoreClearance.status}</p>
                <p>{fit.continuousBoreClearance.reason}</p>
                {fit.continuousBoreClearance.guardRadiusMm !== null && <p>{t('Certified channel radius')}: {fit.continuousBoreClearance.guardRadiusMm.toFixed(6)} mm · {t('Radius factor')}: {fit.continuousBoreClearance.radiusFactor?.toFixed(3)} · {t('Intervals certified')}: {fit.continuousBoreClearance.intervalsCertified}/{fit.continuousBoreClearance.intervalsRequested} · {t('Triangle slices')}: {fit.continuousBoreClearance.triangleSlicesTested}/{fit.continuousBoreClearance.triangleSliceBudget}</p>}
                {fit.continuousBoreClearance.intersection && <p className="text-[var(--shell-fail)]">{t('Cylinder boundary intersection')}: {fit.continuousBoreClearance.intersection.fromStationMm.toFixed(3)}–{fit.continuousBoreClearance.intersection.toStationMm.toFixed(3)} mm · {t('Triangle')} {fit.continuousBoreClearance.intersection.triangleIndex}</p>}
              </div>
              {fit.radialEnclosure && <div className="text-[var(--shell-text-label)]">
                <p>{t("Sampled radial clearance margin")}: {fit.radialEnclosure.status}
                  {fit.radialEnclosure.minimumMarginMm !== null ? " · " + fit.radialEnclosure.minimumMarginMm.toFixed(4) + " mm" : ""}
                </p>
                {fit.radialEnclosure.maximumCenterOffsetMm !== null && <p>{t("Maximum sampled center offset")}: {fit.radialEnclosure.maximumCenterOffsetMm.toFixed(4)} mm</p>}
                <p>{t("Numerical reserve (not calibrated uncertainty)")}: {fit.radialEnclosure.safetyReserveMm.toFixed(3)} mm</p>
                <p>{fit.radialEnclosure.reason}</p>
                <details className="mt-1">
                  <summary className="cursor-pointer">{t("Sampled radial margins")} ({fit.radialEnclosure.stations.length})</summary>
                  <ul>{fit.radialEnclosure.stations.map((station, index) => <li key={index}>
                    {t("Sampled station")} {station.stationMm.toFixed(3)} mm · {t("Center offset")}: {station.centerOffsetMm.toFixed(4)} mm · {t("Remaining margin")}: {station.conservativeMarginMm.toFixed(4)} mm
                  </li>)}</ul>
                </details>
                <p>{t("Local sampled clearance is not a continuous sweep, calibrated tolerance, or proof of physical assembly.")}</p>
              </div>}
              {fit.boreRoleCheck && <p className={fit.boreRoleCheck.status === 'OBSERVED' && fit.boreRoleCheck.observedRole !== 'bore' ? 'text-[var(--shell-fail)]' : 'text-[var(--shell-text-label)]'}>
                {t('Declared bore, observed section')}: {fit.boreRoleCheck.status === 'OBSERVED' ? t(fit.boreRoleCheck.observedRole ?? 'Unknown') : t('Not checked')} · {fit.boreRoleCheck.stationsChecked}/{fit.boreRoleCheck.stationsRequested} {t('stations')} · {fit.boreRoleCheck.reason}
              </p>}
              {fit.shaftRoleCheck && <p className={fit.shaftRoleCheck.status === 'OBSERVED' && fit.shaftRoleCheck.observedRole !== 'shaft' ? 'text-[var(--shell-fail)]' : 'text-[var(--shell-text-label)]'}>
                {t('Declared shaft, observed section')}: {fit.shaftRoleCheck.status === 'OBSERVED' ? t(fit.shaftRoleCheck.observedRole ?? 'Unknown') : t('Not checked')} · {fit.shaftRoleCheck.stationsChecked}/{fit.shaftRoleCheck.stationsRequested} {t('stations')} · {fit.shaftRoleCheck.reason}
              </p>}
              <p className="text-[var(--shell-text-label)]">{t('Observed solid or void at sampled sections is not proof of the intended feature or calibrated uncertainty.')}</p>
            </li>)}</ul>
          </details>}
          <p className="mt-2 text-[var(--shell-text-label)]">{t('Sampled poses do not prove continuous clearance, tool access, manufacturability or physical function.')}</p>
        </section>}
      </div>}
      {jobId && <div className="mt-3 border-t border-[color:var(--shell-hairline)] pt-2">
        <div className="flex flex-wrap gap-2">
          {canDownload && generatedParts.length > 0 && <button type="button" disabled={savingEvidence || inspecting || historyLoading || bundling || layingOut || downloading !== null} onClick={() => void saveEvidence()} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">{savingEvidence ? t('Recording measurement…') : t('Save new evidence snapshot')}</button>}
          <button type="button" disabled={savingEvidence || historyLoading} onClick={() => void loadHistory()} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">{historyLoading ? t('Loading history…') : t('View saved evidence')}</button>
        </div>
        {canDownload && generatedParts.length > 0 && <p className="mt-1 text-[var(--shell-text-label)]">{t('Saving re-runs the measurements on the server. A snapshot is historical when source, specification, requirement confirmation or checker version changes.')}</p>}
        {historyMessage && <p role="status" className="mt-1 text-[var(--shell-text-label)]">{t(historyMessage)}</p>}
        {historyError && <p role="alert" className="mt-1 text-[var(--shell-fail)]">{t(historyError)}</p>}
        {history && <section className="mt-2" aria-label={t('Saved evidence history')}>
          {history.length === 0 ? <p>{t('No evidence snapshots recorded yet.')}</p>
          : <ol className="space-y-2">{history.map(item => {
            const earlier = !item.bindingCurrent && item.integrity === 'PASS' ? item.snapshot : null
            const comparableReview = earlier && reviewEvidence && canCompareAssemblyRevisions(earlier, reviewEvidence) ? reviewEvidence : null
            const current = comparableReview ?? (earlier
              ? history.find(entry => entry.bindingCurrent && entry.integrity === 'PASS' && entry.snapshot &&
                  canCompareAssemblyRevisions(earlier, entry.snapshot))?.snapshot
              : null)
            return <li key={item.id} className="rounded border border-[color:var(--shell-hairline)] p-2">
              <p>{new Date(item.savedAt).toLocaleString()} · {item.integrity !== 'PASS' ? t('Corrupt evidence record') : item.bindingCurrent ? t('Matches current versions') : t('Historical only — NOT current')}</p>
              {item.reasons.length > 0 && <p className="text-[var(--shell-fail)]">{item.reasons.join('; ')}</p>}
              {item.snapshot && <>
                <p className="font-mono text-[var(--shell-text-label)]">{item.snapshot.snapshotSha256.slice(0, 16)}</p>
                <p>{t('Disassembly standing')}: {item.bindingCurrent ? item.snapshot.report.evidence.disassembly.status : 'NOT_RUN'} {item.bindingCurrent ? '' : '(' + t('Historical result; not current') + ')'}</p>
                <p>{t('Evidence mode')}: {item.snapshot.report.evidenceMode === 'continuous-translation' ? t('Continuous translation') : t('Sampled poses')}</p>
                <p>{t('Raw measurement')}: {item.snapshot.report.disassembly.measuredStatus} · {t('Requirement contract')}: {item.snapshot.report.contract.evidenceCurrent ? t('Confirmed') : t('Unconfirmed or stale')}</p>
                {earlier && current && <AssemblyRevisionComparison earlier={earlier} current={current} review={Boolean(comparableReview)} />}
                {Boolean(item.snapshot.report.fits?.length) && <details className="mt-1">
                  <summary>{t('Saved fit measurements')}</summary>
                  <ul className="space-y-1">{item.snapshot.report.fits.map(fit => <li key={fit.connectionId}>
                    <p>{fit.connectionId}{fit.boreInstanceId && fit.shaftInstanceId && <> · {fit.boreInstanceId} / {fit.shaftInstanceId}</>}</p>
                    <p>{t('Bore identity')}: {fit.boreIdentity?.status ?? 'NOT_RUN'}
                      {fit.diametralClearanceMm && <> · {t('Candidate diametral clearance')}: {fit.diametralClearanceMm.min.toFixed(3)}–{fit.diametralClearanceMm.max.toFixed(3)} mm</>}
                    </p>
                  </li>)}</ul>
                </details>}
                <button type="button" className="mt-1 rounded border border-[color:var(--shell-hairline)] px-2 py-1" onClick={() => saveBlob(new Blob([JSON.stringify(item, null, 2)], { type: 'application/json' }), 'agentscad-evidence-' + item.snapshot!.snapshotSha256.slice(0, 12) + '.json')}>{t('Download evidence JSON')}</button>
                {item.bindingCurrent && canDownload && jobId && data.embeddedStatus === 'valid' && !hasPurchasedInstances &&
                  item.snapshot.report.disassembly.operations.map(operation => {
                    const snapshot = item.snapshot!
                    const witness = selectCollisionWitness(snapshot, operation.operationId, operation.path?.blockedAt?.poseIndex)
                    if (!witness) return null
                    return <div key={operation.operationId} className="mt-2 space-y-1">
                      <p>{witness.operationId} · {witness.movingInstanceId} ↔ {witness.obstacleInstanceId} · {t('First blocked pose')} {witness.poseIndex}</p>
                      {snapshot.replayArchiveAvailable && <CollisionReplayAction jobId={jobId} snapshotId={item.id}
                        sourceSha256={snapshot.report.sourceSha256} specSha256={snapshot.report.specificationSha256}
                        evidenceArchiveSha256={witness.archiveSha256}
                        target={{movingInstanceId: witness.movingInstanceId, obstacleInstanceId: witness.obstacleInstanceId,
                          collision: witness.finding.collision, poseIndex: witness.poseIndex, frame: witness.frame,
                          witnessCentroidPointMm: witness.finding.witnessCentroidPointMm}} />}
                      {snapshot.replayArchiveAvailable && <AssemblySceneAction
                        jobId={jobId}
                        sourceSha256={snapshot.report.sourceSha256}
                        specSha256={snapshot.report.specificationSha256}
                        savedReplay={{ snapshotId: item.id, archiveSha256: witness.archiveSha256 }}
                        poseFocus={{
                          label: `${witness.operationId} · sampled collision pose #${witness.poseIndex}`,
                          collision: witness.finding.collision,
                          instanceIds: [witness.movingInstanceId, witness.obstacleInstanceId],
                          witnessCentroidPointMm: witness.finding.witnessCentroidPointMm
                            ? [witness.finding.witnessCentroidPointMm[0], witness.finding.witnessCentroidPointMm[1], witness.finding.witnessCentroidPointMm[2]]
                            : null,
                          overrides: [
                            {
                              instanceId: witness.movingInstanceId,
                              matrix: witness.frame.movingWorldFromLocal,
                              expectedMeshSha256: witness.frame.movingMeshSha256,
                            },
                            {
                              instanceId: witness.obstacleInstanceId,
                              matrix: witness.frame.obstacleWorldFromLocal,
                              expectedMeshSha256: witness.frame.obstacleMeshSha256,
                            },
                          ],
                        }}
                      />}
                      <a href={'#' + repairSectionId} onClick={() => setRepairSelection({
                        snapshotId: item.id, snapshotSha256: witness.snapshotSha256, operationId: witness.operationId, poseIndex: witness.poseIndex,
                      })} className="inline-block underline">{t('Use this pose in repair')}</a>
                    </div>
                  })}
              </>}
            </li>
          })}</ol>}
          {savedHistory?.nextCursor && <button type="button" disabled={historyLoading} onClick={() => void loadOlderHistory()} className="mt-2 rounded border border-[color:var(--shell-hairline)] px-2 py-1">{t('Load older evidence')}</button>}
          <p className="mt-2 text-[var(--shell-text-label)]">{t('Saved hashes detect changes but do not authenticate source or prove physical function. Refresh this history after edits.')}</p>
        </section>}
      </div>}
      <details className="mt-2">
        <summary className="cursor-pointer">{t('{0} part types · {1} instances · {2} connections', { 0: spec.parts.length, 1: spec.instances.length, 2: spec.connections.length })}</summary>
        <ul className="mt-2 space-y-1">
          {spec.parts.map(part => <li key={part.id} className="flex flex-wrap items-center gap-2"><span>{part.name} <span className="text-[var(--shell-text-label)]">({part.id}) · {t('{0} instances', { 0: spec.instances.filter(instance => instance.partId === part.id).length })}{part.source === 'purchased' ? ` · ${t('Purchased')}` : ''}</span></span>{canDownload && part.source === 'generated' && <button type="button" disabled={downloading !== null} onClick={() => void download(part.id)} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1" aria-label={t('Download unverified STL for {0}', { 0: part.name })}>{downloading === part.id ? t('Preparing…') : t('Download unverified STL')}</button>}</li>)}
        </ul>
        <h4 className="mt-3 font-medium">{t('Instances')}</h4><ul className="mt-1 space-y-1">{spec.instances.map(instance => <li key={instance.id}>{instanceLabel(instance.id)}</li>)}</ul>
        {spec.connections.length > 0 && <><h4 className="mt-3 font-medium">{t('Connections')}</h4><ul className="mt-1 space-y-1">{spec.connections.map(connection => <li key={connection.id}>{instanceLabel(connection.a)} ↔ {instanceLabel(connection.b)} <span className="text-[var(--shell-text-label)]">({t(connection.type)})</span></li>)}</ul></>}
        {spec.unknowns.length > 0 && <><h4 className="mt-3 font-medium">{t('Unknown conditions')}</h4><ul className="mt-1 space-y-1">{spec.unknowns.map((unknown, index) => <li key={index}>{unknown}</li>)}</ul></>}
      </details>
      {canMeasure && jobId && data.sourceSha256 && data.specSha256 &&
        <CircularFeatureCheck key={`feature:${jobId}:${data.sourceSha256}:${data.specSha256}:${revision}`}
          jobId={jobId} sourceSha256={data.sourceSha256} specSha256={data.specSha256}
          targets={spec.instances.filter(instance => parts.get(instance.partId)?.source === 'generated')
            .map(instance => ({ instanceId: instance.id, partId: instance.partId, label: instanceLabel(instance.id) }))} />}
      {canDownload && jobId && data.sourceSha256 && data.specSha256 && !hasPurchasedInstances &&
        <SourcePoseCheck key={jobId + ':' + data.sourceSha256 + ':' + data.specSha256}
          jobId={jobId} sourceSha256={data.sourceSha256}
          specSha256={data.specSha256} spec={spec} />}
      {!gearInspectionAvailable && gearHistory}
      {canDownload && jobId && data.sourceSha256 && data.specSha256 && !hasPurchasedInstances && spec.toolAccess &&
        <ToolAccessPanel
          key={jobId + ':' + data.sourceSha256 + ':' + data.specSha256 + ':' + JSON.stringify(spec.toolAccess)}
          jobId={jobId}
          sourceSha256={data.sourceSha256}
          specSha256={data.specSha256}
          declaration={spec.toolAccess}
        />}
      {canDownload && jobId && data.sourceSha256 && data.specSha256 &&
        data.embeddedStatus === 'valid' && !hasPurchasedInstances &&
        <div id={repairSectionId}>
          <AssemblyRepairPanel key={JSON.stringify([jobId, data.sourceSha256, data.specSha256, repairSelection])}
            jobId={jobId} sourceSha256={data.sourceSha256} specSha256={data.specSha256}
            onApplyCandidate={onApplyCandidate}
            collisionSelection={repairSelection ? {
              reference: repairSelection, witness: selectedWitness,
              requirementFingerprint: selectedSnapshot?.requirementFingerprint,
              onClear: () => setRepairSelection(null),
            } : undefined} />
        </div>}
    </section>
  )
}

/** History is read-only. Loading a version fills the editor; nothing is applied until it is saved. */
export function AssemblyRevisions({ revisions, currentSpecSha256, onLoad }: { revisions: AssemblyRevisionView[]; currentSpecSha256?: string | null; onLoad: (spec: unknown) => void }) {
  const { t } = useI18n()
  if (revisions.length === 0) return null
  return (
    <section className="mt-3 text-xs" aria-label={t('Saved versions')}>
      <h4 className="font-medium">{t('Saved versions')}</h4>
      <p className="mt-1 text-[var(--shell-text-label)]">{t('Saving adds a version. Loading one fills the editor; it is not applied until you save.')}</p>
      <ul className="mt-1 space-y-1">
        {revisions.map(revision => <li key={revision.id} className="flex flex-wrap items-center gap-2">
          <span>{revision.revision === null ? t('Saved version') : t('Version {0}', { 0: revision.revision })} · {new Date(revision.savedAt).toLocaleString()}</span>
          <span className="font-mono text-[var(--shell-text-label)]">{revision.specSha256.slice(0, 8)}</span>
          {revision.stale && <span className="text-[var(--shell-fail)]">{t('Earlier source')}</span>}
          {currentSpecSha256 === revision.specSha256 && <span className="text-[var(--shell-text-label)]">{t('Current')}</span>}
          <button type="button" className="rounded border border-[color:var(--shell-hairline)] px-2 py-1" onClick={() => onLoad(revision.spec)}>{t('Load into editor')}</button>
        </li>)}
      </ul>
    </section>
  )
}

export function JobAssemblyDetails({ jobId, revision, canExport, canInspectReview, onApplyCandidate }: {
  jobId: string; revision: string; canExport: boolean; canInspectReview?: boolean; onApplyCandidate?: ApplyRepairCandidate
}) {
  const { t } = useI18n()
  const [state, setState] = React.useState<{ data?: AssemblyResponse; error?: boolean }>({})
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [message, setMessage] = React.useState('')
  const [details, setDetails] = React.useState<string[]>([])
  const [saving, setSaving] = React.useState(false)
  const [revisions, setRevisions] = React.useState<AssemblyRevisionView[]>([])
  React.useEffect(() => {
    if (editing) return
    const controller = new AbortController()
    setState({})
    fetch(`/api/jobs/${encodeURIComponent(jobId)}/assembly`, { credentials: 'include', signal: controller.signal })
      .then(response => { if (!response.ok) throw new Error('Assembly request failed'); return response.json() })
      .then(data => { if (!controller.signal.aborted) setState({ data }) })
      .catch(() => { if (!controller.signal.aborted) setState({ error: true }) })
    return () => controller.abort()
  }, [jobId, revision, editing])
  if (state.error) return <p role="status" className="py-2 text-xs text-[var(--shell-text-label)]">{t('Assembly information is unavailable.')}</p>
  if (!state.data) return null
  const data = state.data
  const openEditor = async () => {
    setDraft(JSON.stringify(data.spec ?? emptyDraft, null, 2))
    setMessage(''); setDetails([]); setEditing(true)
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/assembly/revisions`, { credentials: 'include' })
      if (!response.ok) return
      const next = await response.json() as { revisions?: AssemblyRevisionView[] }
      setRevisions(Array.isArray(next.revisions) ? next.revisions : [])
    } catch { /* History is optional; the editor still works without it. */ }
  }
  const refresh = async () => {
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/assembly`, { credentials: 'include' })
      if (!response.ok) throw new Error('Refresh failed')
      const next = await response.json() as AssemblyResponse
      setState({ data: next })
      setMessage('Assembly information refreshed. Review your draft against the current source before saving.')
      setDetails([])
    } catch { setMessage('Assembly information is unavailable.') }
  }
  const save = async () => {
    setSaving(true)
    const result = await saveAssemblyDraft(jobId, draft, data.currentSourceSha256 ?? '', data.specSha256)
    setSaving(false)
    if (result.error) { setMessage(result.error); setDetails(result.details ?? []); return }
    if (result.data) { setState({ data: result.data }); setEditing(false); setMessage('') }
  }
  return <>
    <AssemblyDetails data={data} jobId={jobId} canExport={canExport && !editing} canInspectReview={canInspectReview && !editing} onApplyCandidate={onApplyCandidate} revision={revision} />

    {editing ? <section className="border-t border-[color:var(--shell-hairline)] py-3 text-xs" aria-label={t('Edit assembly description')}>
      <h3 className="font-medium">{t('Edit assembly description')}</h3>
      <p className="mt-2 text-[var(--shell-text-label)]">{t('Describe the parts and connections as JSON. Saving records your declaration; it does not verify the model.')}</p>
      {!data.spec && <p className="mt-2 text-[var(--shell-text-label)]">{t('Add at least one part and one instance to the empty template.')}</p>}
      {data.stale && <p className="mt-2 text-[var(--shell-fail)]">{t('Review this earlier description against the current source before saving.')}</p>}
      <label htmlFor="assembly-description" className="mt-2 block">{t('Assembly description (JSON)')}</label>
      <textarea id="assembly-description" value={draft} onChange={event => setDraft(event.target.value)} spellCheck={false} rows={12} className="mt-1 w-full rounded border border-[color:var(--shell-hairline)] bg-transparent p-2 font-mono text-xs" />
      <AssemblyRevisions revisions={revisions} currentSpecSha256={data.specSha256} onLoad={spec => setDraft(JSON.stringify(spec, null, 2))} />
      {message && <p role="alert" className="mt-2 text-[var(--shell-fail)]">{t(message)}</p>}
      {details.length > 0 && <ul className="mt-1 text-[var(--shell-text-label)]">{details.map((detail, i) => <li key={i}>{detail}</li>)}</ul>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="rounded border border-[color:var(--shell-hairline)] px-2 py-1" disabled={saving} onClick={() => void save()}>{saving ? t('Saving…') : t('Save assembly description')}</button>
        <button type="button" className="rounded border border-[color:var(--shell-hairline)] px-2 py-1" disabled={saving} onClick={() => void refresh()}>{t('Refresh source')}</button>
        <button type="button" className="rounded border border-[color:var(--shell-hairline)] px-2 py-1" disabled={saving} onClick={() => setEditing(false)}>{t('Cancel')}</button>
      </div>
    </section> : <button type="button" className="mb-3 rounded border border-[color:var(--shell-hairline)] px-2 py-1 text-xs" onClick={() => void openEditor()}>{data.spec ? t('Edit assembly description') : t('Create assembly description')}</button>}
  </>
}
