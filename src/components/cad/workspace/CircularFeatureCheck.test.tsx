import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nContext } from '@/components/i18n-provider'
import { createTranslator } from '@/lib/i18n'
import { CIRCULAR_FEATURE_CHECKER_VERSION, type CircularFeatureDatum } from '@/lib/geometry/circular-feature-protocol'
import { CircularFeatureCheck, fetchCircularFeature } from './CircularFeatureCheck'

const query = {
  jobId: 'current job', sourceSha256: 'a'.repeat(64), specSha256: 'b'.repeat(64),
  instanceId: 'left', partId: 'holder',
  datum: { origin: [-7, 0, 0], direction: [0, 0, 1], stationsMm: [2, 4], maxCenterOffsetMm: 0.25, role: 'bore' } satisfies CircularFeatureDatum,
}
const response = {
  schemaVersion: 1,
  bindingSha256: 'c'.repeat(64),
  binding: {
    ...query, selector: 'holder', meshSha256: 'd'.repeat(64), checkerVersion: CIRCULAR_FEATURE_CHECKER_VERSION,
    contractSha256: 'e'.repeat(64), confirmedContractSha256: 'e'.repeat(64),
    confirmedRequirementCurrent: true, contractRevision: 3, rendererBackend: 'native',
  },
  observation: {
    status: 'NOT_RUN', reason: 'Ambiguous', featureIdentityStatus: 'NOT_RUN', calibratedUncertaintyMm: null,
    diameterMm: null, maxObservedCenterOffsetMm: null,
    samples: [2, 4].map(stationMm => ({
      stationMm, association: 'AMBIGUOUS', sectionError: null,
      candidates: [-7, 7].map(x => ({
        center: [x, 0, stationMm], centerOffsetMm: Math.abs(x + 7), withinDatumWindow: true,
        diameterMm: { min: 6.29, max: 6.3 },
      })),
    })),
  },
}

test('measuring is explicit and unavailable before the user enters a datum', () => {
  const html = renderToStaticMarkup(<I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
    <CircularFeatureCheck jobId={query.jobId} sourceSha256={query.sourceSha256} specSha256={query.specSha256}
      targets={[{ instanceId: 'left', partId: 'holder', label: 'Holder (left)' }]} />
  </I18nContext.Provider>)
  expect(html).toContain('Measure a circular feature')
  expect(html).toContain('Holder (left)')
  expect(html).toContain('disabled=""')
  expect(html).not.toContain('Sampled feature measurement')
})

test('sends the exact selected datum and keeps candidate details for an unresolved result', async () => {
  const result = await fetchCircularFeature(query, async (url, init) => {
    const parsed = new URL(String(url), 'http://localhost')
    expect(parsed.pathname).toBe('/api/jobs/current%20job/assembly/feature-observation')
    expect(parsed.searchParams.get('instanceId')).toBe('left')
    expect(parsed.searchParams.get('sourceSha256')).toBe(query.sourceSha256)
    expect(parsed.searchParams.get('specSha256')).toBe(query.specSha256)
    expect(JSON.parse(parsed.searchParams.get('datum')!)).toEqual(query.datum)
    expect(init?.credentials).toBe('include')
    expect(init?.cache).toBe('no-store')
    return Response.json(response)
  })
  expect(result.data?.observation.status).toBe('NOT_RUN')
  expect(result.data?.observation.samples[0].candidates).toHaveLength(2)
})

test('rejects stale job, source and datum responses, including changed station order', async () => {
  for (const changes of [
    { jobId: 'old job' }, { sourceSha256: 'f'.repeat(64) }, { specSha256: 'e'.repeat(64) },
    { instanceId: 'right' }, { partId: 'pin' }, { checkerVersion: 'old' },
    { datum: { ...query.datum, maxCenterOffsetMm: 1 } },
  ]) {
    const result = await fetchCircularFeature(query, async () => Response.json({ ...response, binding: { ...response.binding, ...changes } }))
    expect(result.data).toBeUndefined()
  }
  const reordered = await fetchCircularFeature(query, async () => Response.json({
    ...response, observation: { ...response.observation, samples: [...response.observation.samples].reverse() },
  }))
  expect(reordered.data).toBeUndefined()
  const stale = await fetchCircularFeature(query, async () => new Response('', { status: 409 }))
  expect(stale.error).toContain('Refresh')
})
