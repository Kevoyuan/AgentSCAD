'use client'

import { useI18n } from '@/components/i18n-provider'
import type { StoredAssemblyEvidence } from '@/lib/assembly/evidence-snapshot-record'

type Revision = NonNullable<StoredAssemblyEvidence['report']['revision']>
export type AssemblyRevisionEvidence = Pick<StoredAssemblyEvidence, 'report' | 'checkerVersion' | 'checkedAt' | 'requirementFingerprint'>

export function canCompareAssemblyRevisions(earlier: AssemblyRevisionEvidence, current: AssemblyRevisionEvidence) {
  return Date.parse(earlier.checkedAt) < Date.parse(current.checkedAt) &&
    earlier.report.sourceSha256 !== current.report.sourceSha256 &&
    earlier.checkerVersion === current.checkerVersion &&
    earlier.report.evidenceMode === current.report.evidenceMode &&
    earlier.report.specificationSha256 === current.report.specificationSha256 &&
    earlier.requirementFingerprint === current.requirementFingerprint
}

const mm = (value: number | null | undefined) => value == null ? '—' : `${value.toFixed(3)} mm`
const range = (value: { min: number; max: number } | null | undefined) =>
  value ? `${value.min.toFixed(3)}–${value.max.toFixed(3)} mm` : '—'

export function AssemblyRevisionComparison({ earlier, current, review = false }: {
  earlier: AssemblyRevisionEvidence
  current: AssemblyRevisionEvidence
  review?: boolean
}) {
  const { t } = useI18n()
  const before = earlier.report
  const after = current.report
  const rows = [
    { key: 'assembly', label: t('Assembly evidence'), before: before.evidence.assembly.status, after: after.evidence.assembly.status },
    { key: 'disassembly', label: t('Disassembly standing'), before: before.evidence.disassembly.status, after: after.evidence.disassembly.status },
  ]
  const beforeRemovals = new Map(before.disassembly.operations.map(operation => [operation.operationId, operation.measuredStatus]))
  for (const operation of after.disassembly.operations) {
    const previous = beforeRemovals.get(operation.operationId)
    if (previous !== operation.measuredStatus) rows.push({
      key: 'operation:' + operation.operationId, label: t('Measured removal {0}', { 0: operation.operationId }),
      before: previous ?? '—', after: operation.measuredStatus,
    })
  }
  const beforeFits = new Map((before.fits ?? []).map(fit => [fit.connectionId, fit]))
  for (const fit of after.fits ?? []) {
    const previous = beforeFits.get(fit.connectionId)
    rows.push(
      { key: fit.connectionId + ':fit', label: `${fit.connectionId} · ${t('Measured fit result')}`, before: previous?.measuredStatus ?? '—', after: fit.measuredStatus },
      { key: fit.connectionId + ':identity', label: `${fit.connectionId} · ${t('Bore identity')}`, before: previous?.boreIdentity?.status ?? '—', after: fit.boreIdentity?.status ?? '—' },
      { key: fit.connectionId + ':bore', label: t('Bore diameter at {0}', { 0: fit.boreInstanceId ?? fit.connectionId }), before: range(previous?.boreDiameterMm), after: range(fit.boreDiameterMm) },
      { key: fit.connectionId + ':shaft', label: t('Shaft diameter at {0}', { 0: fit.shaftInstanceId ?? fit.connectionId }), before: range(previous?.shaftDiameterMm), after: range(fit.shaftDiameterMm) },
      { key: fit.connectionId + ':clearance', label: `${fit.connectionId} · ${t('Candidate diametral clearance')}`, before: range(previous?.diametralClearanceMm), after: range(fit.diametralClearanceMm) },
    )
  }
  const beforeDimensions = before.mechanismDimensions
  const afterDimensions = after.mechanismDimensions
  if ([beforeDimensions, afterDimensions].some(item => item && item.status !== 'NOT_RUN')) {
    rows.push(
      { key: 'measured-dimensions', label: t('Mechanism dimension measurements'), before: beforeDimensions?.status ?? '—', after: afterDimensions?.status ?? '—' },
      { key: 'radius', label: t('Crank radius'), before: mm(beforeDimensions?.crankRadiusMm), after: mm(afterDimensions?.crankRadiusMm) },
      { key: 'rod', label: t('Rod length'), before: mm(beforeDimensions?.rodLengthMm), after: mm(afterDimensions?.rodLengthMm) },
    )
  }
  if (before.revision && after.revision) {
    const oldParameters = new Map(before.revision.parameters.map(parameter => [parameter.key, parameter]))
    const newParameters = new Map(after.revision.parameters.map(parameter => [parameter.key, parameter]))
    const keys = new Map([...oldParameters, ...newParameters])
    const value = (parameter: Revision['parameters'][number] | undefined) => {
      if (!parameter) return '—'
      if (typeof parameter.value === 'boolean') return t(parameter.value ? 'Enabled' : 'Disabled')
      return [parameter.value, parameter.unit].filter(item => item !== '').join(' ')
    }
    for (const [key, parameter] of keys) {
      const previous = value(oldParameters.get(key))
      const next = value(newParameters.get(key))
      if (previous !== next) rows.push({ key: 'param:' + key, label: t('Source parameter {0}', { 0: parameter.label }), before: previous, after: next })
    }
    rows.push({ key: 'part-count', label: t('Part designs'), before: String(before.revision.partCount), after: String(after.revision.partCount) })
    const oldParts = new Map(before.revision.parts.map(part => [part.id, part]))
    const meshes = (part: Revision['parts'][number] | undefined) =>
      part ? `${part.quantity} × ${part.source === 'purchased' ? t('Purchased part') : part.artifactSha256?.slice(0, 12) ?? '—'}` : '—'
    for (const part of after.revision.parts) {
      rows.push({ key: 'part:' + part.id, label: t('Quantity and mesh hash for {0}', { 0: part.name }), before: meshes(oldParts.get(part.id)), after: meshes(part) })
    }
  }
  return <details className="mt-2">
    <summary className="cursor-pointer">{t(review ? 'Compare with review measurement' : 'Compare with current evidence')}</summary>
    <div className="mt-1 overflow-x-auto">
      <table className="w-full text-left text-xs" aria-label={t('Assembly revision comparison')}>
        <thead><tr>
          <th scope="col" className="py-1 pr-3">{t('Check')}</th>
          <th scope="col" className="py-1 pr-3">{t('Earlier source')} <code>{before.sourceSha256.slice(0, 12)}</code></th>
          <th scope="col" className="py-1">{t(review ? 'Source in review' : 'Current source')} <code>{after.sourceSha256.slice(0, 12)}</code></th>
        </tr></thead>
        <tbody>{rows.map(row => <tr key={row.key} className="border-t border-[color:var(--shell-hairline)]">
          <th scope="row" className="py-1 pr-3 font-medium">{row.label}</th>
          <td className="py-1 pr-3">{row.before}</td>
          <td className="py-1">{row.after}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </details>
}
