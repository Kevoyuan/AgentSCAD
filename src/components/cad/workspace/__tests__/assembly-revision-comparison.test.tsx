import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nContext } from '@/components/i18n-provider'
import { createTranslator } from '@/lib/i18n'
import type { StoredAssemblyEvidence } from '@/lib/assembly/evidence-snapshot-record'
import { AssemblyRevisionComparison, canCompareAssemblyRevisions } from '../AssemblyRevisionComparison'

function snapshot(day: number, sourceSha256: string): StoredAssemblyEvidence {
  const after = day > 1
  return {
    checkedAt: `2026-12-0${day}T08:00:00.000Z`,
    checkerVersion: 'assembly-evidence/v17-sampled',
    requirementFingerprint: 'r'.repeat(64),
    report: {
      sourceSha256, specificationSha256: 'a'.repeat(64), evidenceMode: 'sampled',
      evidence: { assembly: { status: after ? 'NOT_RUN' : 'PASS' }, disassembly: { status: 'NOT_RUN' } },
      disassembly: { operations: [] },
      fits: [{
        connectionId: 'hinge', measuredStatus: 'PASS', boreInstanceId: 'body', shaftInstanceId: 'pin',
        boreIdentity: { status: after ? 'AMBIGUOUS' : 'BOUND' },
        boreDiameterMm: { min: 8.29, max: 8.30 },
      }],
      mechanismDimensions: { status: 'MEASURED', crankRadiusMm: 8, rodLengthMm: after ? 27 : 28 },
      revision: {
        parameters: [{ key: 'decoy', label: 'Identity Decoy', unit: '', value: after }],
        parts: [{ id: 'body', name: 'Body', source: 'generated', quantity: 1, artifactSha256: (after ? 'b' : 'c').repeat(64) }],
        partCount: 1,
      },
    },
  } as unknown as StoredAssemblyEvidence
}

test('only matches earlier evidence measured against the same specification, requirements and checker', () => {
  const earlier = snapshot(1, '1'.repeat(64))
  const current = snapshot(2, '2'.repeat(64))
  expect(canCompareAssemblyRevisions(earlier, current)).toBe(true)
  expect(canCompareAssemblyRevisions(current, earlier)).toBe(false)
  expect(canCompareAssemblyRevisions(earlier, { ...current, requirementFingerprint: 'f'.repeat(64) })).toBe(false)
  expect(canCompareAssemblyRevisions(earlier, { ...current, checkerVersion: 'assembly-evidence/v16-sampled' })).toBe(false)
  expect(canCompareAssemblyRevisions(earlier, { ...current, report: { ...current.report, evidenceMode: 'continuous-translation' } })).toBe(false)
  expect(canCompareAssemblyRevisions(earlier, { ...current, report: { ...current.report, specificationSha256: 'd'.repeat(64) } })).toBe(false)
})

test('keeps the recorded bore result distinct from raw fit and displays the parameter and mesh revisions', () => {
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <AssemblyRevisionComparison earlier={snapshot(1, '1'.repeat(64))} current={snapshot(2, '2'.repeat(64))} />
    </I18nContext.Provider>,
  )
  for (const label of ['Earlier source', 'Current source', 'BOUND', 'AMBIGUOUS', 'Identity Decoy', 'Enabled', 'Disabled', '8.290–8.300 mm', 'cccccccccccc', 'bbbbbbbbbbbb', '28.000 mm', '27.000 mm']) {
    expect(html).toContain(label)
  }
})
