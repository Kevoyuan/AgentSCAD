import { expect, test } from 'bun:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nContext } from '@/components/i18n-provider'
import { createTranslator } from '@/lib/i18n'
import { extractEmbeddedAssemblySpec } from '@/lib/assembly/embedded-spec'
import { CollisionReplayAction } from '../CollisionReplayAction'
import { AssemblySceneAction } from '../AssemblySceneAction'
import { AssemblySceneViewer } from '../AssemblySceneViewer'
import { CollisionReplayDetails, AssemblyDetails, AssemblyRevisions, fetchAssemblyBundle, fetchAssemblyLayout, fetchAssemblyEvidence, fetchAssemblyEvidenceHistory, recordAssemblyEvidenceSnapshot, fetchAssemblyPart, parseAssemblyDraft, saveAssemblyDraft } from '../AssemblyDetails'

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
const spec = {
  schemaVersion: 1, units: 'mm', coordinateSystem: 'right-handed',
  parts: [{ id: 'base', name: 'Base', selector: 'base', source: 'generated', material: null }, { id: 'pin', name: 'Pin', selector: 'pin', source: 'purchased', material: null }],
  instances: [{ id: 'base1', partId: 'base', subassemblyId: null, transform: identity }, { id: 'pin1', partId: 'pin', subassemblyId: null, transform: identity }, { id: 'pin2', partId: 'pin', subassemblyId: null, transform: identity }],
  subassemblies: [], connections: [{ id: 'joint', type: 'revolute', a: 'base1', b: 'pin1', frameA: null, frameB: null, range: null, pitchMm: null, ratio: null, allowedContact: [] }],
  groundedInstanceId: 'base1', motions: [], operations: [], manufacturing: null, assumptions: [], unknowns: ['Material not specified'],
}
const evidence = Object.fromEntries(['identity', 'geometry', 'assembly', 'disassembly', 'motion', 'physical'].map(key => [key, { status: 'NOT_RUN' }]))
const render = (data: { spec: unknown; stale: boolean; evidence?: Record<string, { status: string }>; provenance?: 'generated' | 'user' | null; embeddedStatus?: 'valid' | 'invalid' | 'absent'; sourceSha256?: string; currentSourceSha256?: string; specSha256?: string; hasGearEvidence?: boolean }, locale: 'en' | 'zh-CN' = 'en', jobId?: string, canExport = true, canInspectReview = false) => renderToStaticMarkup(
  <I18nContext.Provider value={{ locale, setLocale() {}, t: createTranslator(locale) }}><AssemblyDetails data={data} jobId={jobId} canExport={canExport} canInspectReview={canInspectReview} /></I18nContext.Provider>,
)

test('saved gear history stays accessible when new measurement is unavailable', async () => {
  const gear = extractEmbeddedAssemblySpec(await Bun.file('benchmarks/assembly/gear_pair.scad').text())
  if (gear.status !== 'valid') throw new Error('Gear fixture has no assembly declaration')
  const data = { spec: gear.spec, stale: false, sourceSha256: 'a'.repeat(64), currentSourceSha256: 'a'.repeat(64), specSha256: 'b'.repeat(64), hasGearEvidence: true }
  const current = render(data, 'en', 'job')
  expect(current).toContain('Run gear-pair check')
  expect(current.match(/Load gear evidence history/g)).toHaveLength(1)
  for (const unavailable of [
    { ...data, stale: true, currentSourceSha256: 'c'.repeat(64) },
    { ...data, spec: null, embeddedStatus: 'absent' as const },
    { ...data, spec: null, embeddedStatus: 'invalid' as const },
    { ...data, spec },
  ]) {
    const html = render(unavailable, 'en', 'job')
    expect(html).toContain('Load gear evidence history')
    expect(html).not.toContain('Run gear-pair check')
  }
  expect(render({ spec: null, stale: false, hasGearEvidence: false }, 'en', 'job')).not.toContain('Load gear evidence history')
})

test('shows independent instances, connections and unexecuted evidence without implying a successful assembly', () => {
  const html = render({ spec, stale: false, evidence })
  expect(html).toContain('2 part types · 3 instances · 1 connections')
  expect(html).toContain('Pin (pin2)')
  expect(html).toContain('Base (base1)')
  expect(html).toContain('Material not specified')
  expect(html).toContain('A part decision does not confirm acceptance of this assembly description.')
  expect(html).not.toContain('Download')
})

test('current generated instances can be measured during review while stale versions cannot', () => {
  const sourceSha256 = 'a'.repeat(64)
  const data = { spec, stale: false, sourceSha256, currentSourceSha256: sourceSha256, specSha256: 'b'.repeat(64) }
  const reviewed = render(data, 'zh-CN', 'job', false, true)
  expect(reviewed).toContain('测量圆形特征')
  expect(reviewed).toMatch(/aria-label="生成零件实例"[^>]*><span[^>]*>Base \(base1\)<\/span>/)
  expect(reviewed).not.toMatch(/aria-label="生成零件实例"[^>]*><span[^>]*>Pin \(pin1\)<\/span>/)
  expect(render({ ...data, stale: true }, 'zh-CN', 'job', false, true)).not.toContain('测量圆形特征')
})

test('replay matrices show original measured coordinates, not fabricated viewer camera focus', () => {
  const witness = {
    frame: 'right-handed-mm-row-major-4x4/v1',
    movingWorldFromLocal: [1, 0, 0, 12, 0, 1, 0, 3, 0, 0, 1, -1, 0, 0, 0, 1],
    obstacleWorldFromLocal: identity,
    movingMeshSha256: 'a'.repeat(64),
    obstacleMeshSha256: 'b'.repeat(64),
  }
  const html = renderToStaticMarkup(<I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}><CollisionReplayDetails replay={witness} /></I18nContext.Provider>)
  expect(html).toContain('Replay sampled collision pose')
  expect(html).toContain('right-handed-mm-row-major-4x4/v1')
  expect(html).toContain('a'.repeat(64))
  expect(html).toContain('b'.repeat(64))
  expect(html).toContain('12')
  expect(html).toContain('3')
  expect(html).toContain('single-STL viewport')
  expect(html).not.toContain('Exact contact point')
})
test('a collision witness offers an explicit, lazy 3D replay without claiming continuous or physical clearance', () => {
  const target = {
    movingInstanceId: 'pin1', obstacleInstanceId: 'base1',
    collision: 'INTERSECT' as const, poseIndex: 7,
    frame: {
      frame: 'right-handed-mm-row-major-4x4/v1' as const,
      movingWorldFromLocal: identity, obstacleWorldFromLocal: identity,
      movingMeshSha256: 'a'.repeat(64), obstacleMeshSha256: 'b'.repeat(64),
    },
    witnessCentroidPointMm: [1, 2, 3],
  }
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <CollisionReplayAction jobId="job" sourceSha256={'a'.repeat(64)} specSha256={'b'.repeat(64)}
        evidenceArchiveSha256={'c'.repeat(64)} target={target} />
    </I18nContext.Provider>,
  )
  expect(html).toContain('View collision pair in 3D')
  expect(html).toContain('on demand')
  expect(html).not.toContain('<canvas')
  expect(html).not.toContain('Collision pair 3D replay —')
})

test('a saved collision offers an explicit full-scene focus without loading on render', () => {
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <AssemblySceneAction
        jobId="job"
        sourceSha256={'a'.repeat(64)}
        specSha256={'b'.repeat(64)}
        savedReplay={{ snapshotId: 'snapshot-1', archiveSha256: 'c'.repeat(64) }}
        poseFocus={{
          label: 'remove_pin · sampled collision pose #7',
          collision: 'INTERSECT',
          instanceIds: ['pin1', 'base1'],
          witnessCentroidPointMm: [1, 2, 3],
          overrides: [
            { instanceId: 'pin1', matrix: identity, expectedMeshSha256: 'd'.repeat(64) },
            { instanceId: 'base1', matrix: identity, expectedMeshSha256: 'e'.repeat(64) },
          ],
        }}
      />
    </I18nContext.Provider>,
  )
  expect(html).toContain('View collision in full assembly')
  expect(html).toContain('verifies both witness mesh hashes')
  expect(html).toContain('No export or model call')
  expect(html).not.toContain('<canvas')
})

test('server-bound sampled source poses expose a lazy full-scene selector', () => {
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <AssemblySceneAction
        jobId="job"
        sourceSha256={'a'.repeat(64)}
        specSha256={'b'.repeat(64)}
        measuredArchive={{ sha256: 'e'.repeat(64), base64: 'dGVzdA==' }}
        poseSequence={{
          label: 'Nine-pose slider-crank sample viewer',
          protocolSha256: 'c'.repeat(64),
          bindingSha256: 'd'.repeat(64),
          cases: [
            { id: 'angle-0', angleDeg: 0, status: 'PASS', reason: 'measured', transforms: { base1: identity } },
            { id: 'angle-40', angleDeg: 40, status: 'PASS', reason: 'measured', transforms: { base1: identity } },
          ],
        }}
      />
    </I18nContext.Provider>,
  )
  expect(html).toContain('View sampled poses in full assembly')
  expect(html).toContain('Shows the original part meshes from the sampled source-pose inspection.')
  expect(html).not.toContain('dGVzdA==')
  expect(html).not.toContain('<canvas')
})

test('stale evidence cannot appear current; Chinese labels are available', () => {
  const html = render({ spec, stale: true, evidence: { identity: { status: 'PASS' } } }, 'zh-CN')
  expect(html).toContain('此装配描述对应较早的源码版本')
  expect(html).not.toContain('零件身份: 通过')
})

test('old jobs remain unchanged and malformed contracts display an error', () => {
  expect(render({ spec: null, stale: false })).toBe('')
  expect(render({ spec: {}, stale: false })).toContain('Assembly information could not be read.')
  expect(render({ spec: null, stale: false, embeddedStatus: 'invalid' })).toContain('generated assembly description could not be read')
  expect(render({ spec, stale: false, provenance: 'generated' })).toContain('Generated description')
  expect(render({ spec, stale: false, provenance: 'user' })).toContain('User-edited description')
})

test('validates the editable declaration before sending it', async () => {
  expect(parseAssemblyDraft('{').error).toBe('The description is not valid JSON.')
  expect(parseAssemblyDraft('{}').error).toBe('The assembly description is incomplete or invalid.')
  let sent = 0
  const request = async () => { sent++; return new Response('{}') }
  expect((await saveAssemblyDraft('job', '{}', 'a'.repeat(64), null, request)).error).toContain('invalid')
  expect((await saveAssemblyDraft('job', JSON.stringify(spec), '', null, request)).error).toContain('source')
  expect((await saveAssemblyDraft('job', JSON.stringify(spec), 'a'.repeat(64), undefined, request)).error).toContain('unavailable')
  expect(sent).toBe(0)
})

test('saves the exact current source hash and preserves conflicts for the user to review', async () => {
  let payload: Record<string, unknown> = {}
  let url = ''
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    url = String(input)
    payload = JSON.parse(String(init?.body))
    return Response.json({ spec, stale: false })
  }
  const result = await saveAssemblyDraft('job id', JSON.stringify(spec), 'b'.repeat(64), 'c'.repeat(64), request)
  expect(url).toBe('/api/jobs/job%20id/assembly')
  expect(payload.sourceSha256).toBe('b'.repeat(64))
  expect(payload.expectedSpecSha256).toBe('c'.repeat(64))
  expect(payload.spec).toEqual(spec)
  expect(result.data?.stale).toBe(false)
  const conflict = async () => new Response('', { status: 409 })
  const denied = await saveAssemblyDraft('job', JSON.stringify(spec), 'b'.repeat(64), null, conflict)
  expect(denied.conflict).toBe(true)
  expect(denied.error).toContain('review your draft')
})

test('only current generated parts expose an unverified STL download', () => {
  const sha = 'a'.repeat(64)
  const data = { spec, stale: false, sourceSha256: sha, currentSourceSha256: sha, specSha256: 'c'.repeat(64), evidence }
  const html = render(data, 'en', 'job')
  expect(html).toContain('Part exports have not been checked for identity or fit.')
  expect(html).toContain('Download unverified STL for Base')
  expect(html).not.toContain('Download unverified STL for Pin')
  expect(render({ ...data, stale: true }, 'en', 'job')).not.toContain('Download unverified STL')
  expect(render({ ...data, currentSourceSha256: 'b'.repeat(64) }, 'en', 'job')).not.toContain('Download unverified STL')
  expect(render({ ...data, specSha256: undefined }, 'en', 'job')).not.toContain('Download unverified STL')
  expect(render(data, 'en', 'job', false)).not.toContain('Download unverified STL')
})

test('download uses the approved source and records an explicit export, with conflicts reported', async () => {
  let url = ''
  let credentials: RequestCredentials | undefined
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    url = String(input); credentials = init?.credentials
    return new Response('stl data')
  }
  const result = await fetchAssemblyPart('job id', 'base', 'b'.repeat(64), 'c'.repeat(64), request)
  expect(url).toBe(`/api/jobs/job%20id/assembly/parts/base?sourceSha256=${'b'.repeat(64)}&specSha256=${'c'.repeat(64)}&download=1`)
  expect(credentials).toBe('include')
  expect(result.blob?.size).toBe(8)
  const conflict = await fetchAssemblyPart('job', 'base', 'b'.repeat(64), 'c'.repeat(64), async () => new Response('', { status: 409 }))
  expect(conflict.error).toContain('changed')
  const invalid = await fetchAssemblyPart('job', '../bad', 'b'.repeat(64), 'c'.repeat(64), request)
  expect(invalid.error).toContain('unavailable')
  const invalidSpec = await fetchAssemblyPart('job', 'base', 'b'.repeat(64), '', request)
  expect(invalidSpec.error).toContain('unavailable')
})

test('the archive download appears only for a current source and refuses ignored selectors', async () => {
  const sha = 'a'.repeat(64)
  const data = { spec, stale: false, sourceSha256: sha, currentSourceSha256: sha, specSha256: 'c'.repeat(64), evidence }
  expect(render(data, 'en', 'job')).toContain('Download all parts (ZIP)')
  expect(render({ ...data, stale: true }, 'en', 'job')).not.toContain('Download all parts (ZIP)')
  expect(render(data, 'en', 'job', false)).not.toContain('Download all parts (ZIP)')
  const purchasedOnly = { ...data, spec: { ...spec, parts: spec.parts.filter(part => part.source === 'purchased') } }
  expect(render(purchasedOnly, 'en', 'job')).not.toContain('Download all parts (ZIP)')

  let url = ''
  const request = async (input: RequestInfo | URL) => { url = String(input); return new Response('zip data') }
  const result = await fetchAssemblyBundle('job id', 'b'.repeat(64), 'c'.repeat(64), request)
  expect(url).toBe(`/api/jobs/job%20id/assembly/bundle?sourceSha256=${'b'.repeat(64)}&specSha256=${'c'.repeat(64)}&download=1`)
  expect(result.blob?.size).toBe(8)
  const refused = await fetchAssemblyBundle('job', 'b'.repeat(64), 'c'.repeat(64), async () => new Response('', { status: 422 }))
  expect(refused.error).toContain('independently selectable')
  const conflict = await fetchAssemblyBundle('job', 'b'.repeat(64), 'c'.repeat(64), async () => new Response('', { status: 409 }))
  expect(conflict.error).toContain('changed')
  const invalid = await fetchAssemblyBundle('job', '', 'c'.repeat(64), request)
  expect(invalid.error).toContain('unavailable')
})

test('a current source in human review can be measured without offering export or snapshot creation', () => {
  const sha = 'a'.repeat(64)
  const data = { spec, stale: false, sourceSha256: sha, currentSourceSha256: sha, specSha256: 'c'.repeat(64), evidence }
  const html = render(data, 'en', 'job', false, true)
  expect(html).toContain('Run assembly geometry checks')
  expect(html).toContain('View saved evidence')
  expect(html).not.toContain('Download all parts (ZIP)')
  expect(html).not.toContain('Save new evidence snapshot')
  expect(render({ ...data, stale: true }, 'en', 'job', false, true)).not.toContain('Run assembly geometry checks')
})

test('layout download is shown only for a current fully generated assembly', () => {
  const sha = 'a'.repeat(64)
  const data = { spec: { ...spec, parts: spec.parts.filter(part => part.source === 'generated'), instances: spec.instances.filter(instance => instance.partId === 'base'), connections: [] }, stale: false, sourceSha256: sha, currentSourceSha256: sha, specSha256: 'c'.repeat(64), evidence }
  expect(render(data, 'en', 'job')).toContain('Download assembly layout (STL)')
  expect(render(data, 'en', 'job')).toContain('not a printable union or proof of fit')
  expect(render({ ...data, stale: true }, 'en', 'job')).not.toContain('Download assembly layout (STL)')
  expect(render(data, 'en', 'job', false)).not.toContain('Download assembly layout (STL)')
  expect(render({ ...data, specSha256: undefined }, 'en', 'job')).not.toContain('Download assembly layout (STL)')
  const missingPurchased = render({ ...data, spec }, 'en', 'job')
  expect(missingPurchased).toContain('Layout STL unavailable: purchased instances have no geometry')
  expect(missingPurchased).not.toContain('Download assembly layout (STL)')
  expect(missingPurchased).toContain('Download all parts (ZIP)')
})

test('full assembly 3D scene is explicit and unavailable when instance geometry is missing', () => {
  const sha = 'a'.repeat(64)
  const generated = {
    ...spec,
    parts: spec.parts.filter(part => part.source === 'generated'),
    instances: spec.instances.filter(instance => instance.partId === 'base'),
    connections: [],
  }
  const data = {
    spec: generated,
    stale: false,
    sourceSha256: sha,
    currentSourceSha256: sha,
    specSha256: 'c'.repeat(64),
    evidence,
  }
  const html = render(data, 'en', 'job')
  expect(html).toContain('View full assembly in 3D')
  expect(html).toContain('verifies every STL hash and places every generated instance')
  expect(html).toContain('No export or model call')
  expect(html).not.toContain('<canvas')
  expect(render({ ...data, stale: true }, 'en', 'job')).not.toContain('View full assembly in 3D')
  expect(render(data, 'en', 'job', false)).not.toContain('View full assembly in 3D')
  expect(render(data, 'en', undefined)).not.toContain('View full assembly in 3D')
  const missing = render({ ...data, spec }, 'en', 'job')
  expect(missing).toContain('Full assembly scene unavailable')
  expect(missing).not.toContain('View full assembly in 3D')
})

test('declared tool access appears only for a current complete generated assembly', () => {
  const sha = 'a'.repeat(64)
  const toolSpec = {
    ...spec,
    parts: spec.parts.map(part => ({ ...part, source: 'generated' })),
    toolAccess: {
      toolRadiusMm: 0.5,
      toolLengthMm: 8,
      segments: 16,
      fromMm: 12,
      contactMm: 0.3,
      contactToleranceMm: 0.5,
      samples: 12,
      approaches: [{ id: 'pin_top', instanceId: 'pin1', direction: [0, 0, 1] }],
    },
  }
  const data = {
    spec: toolSpec,
    stale: false,
    sourceSha256: sha,
    currentSourceSha256: sha,
    specSha256: 'c'.repeat(64),
    evidence,
  }
  const html = render(data, 'en', 'job')
  expect(html).toContain('Sampled tool access')
  expect(html).toContain('Run sampled tool-access check')
  expect(html).toContain('disabled=""')
  expect(html).not.toContain('Tool access: PASS')
  expect(render({ ...data, stale: true }, 'en', 'job')).not.toContain('Sampled tool access')
  expect(render(data, 'en', 'job', false)).not.toContain('Sampled tool access')
  expect(render({ ...data, spec }, 'en', 'job')).not.toContain('Sampled tool access')
})

test('full assembly scene labels placed instances and declared allowed contacts without approval', () => {
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <AssemblySceneViewer scene={{
        parts: [{
          partId: 'base',
          name: 'Base',
          stl: new Uint8Array(),
          sha256: 'a'.repeat(64),
          triangleCount: 12,
        }],
        instances: [
          { instanceId: 'base1', partId: 'base', matrix: identity },
          { instanceId: 'base2', partId: 'base', matrix: identity },
        ],
        allowedContacts: [{
          connectionId: 'joint',
          a: 'base1',
          b: 'base2',
          allowedContact: ['base1', 'base2'],
        }],
        focus: {
          label: 'remove_pin · sampled collision pose #7',
          collision: 'INTERSECT',
          instanceIds: ['base1', 'base2'],
          witnessCentroidPointMm: [1, 2, 3],
          overrides: [
            { instanceId: 'base1', matrix: identity, expectedMeshSha256: 'a'.repeat(64) },
            { instanceId: 'base2', matrix: identity, expectedMeshSha256: 'a'.repeat(64) },
          ],
        },
        poseSequence: {
          label: 'Nine-pose slider-crank sample viewer',
          protocolSha256: 'c'.repeat(64),
          bindingSha256: 'd'.repeat(64),
          cases: [
            { id: 'angle-0', angleDeg: 0, status: 'PASS', reason: 'measured', transforms: { base1: identity, base2: identity } },
            { id: 'angle-40', angleDeg: 40, status: 'PASS', reason: 'measured', transforms: { base1: identity, base2: identity } },
          ],
        },
        sourceSha256: 'b'.repeat(64),
        specificationSha256: 'c'.repeat(64),
        archiveSha256: 'd'.repeat(64),
      }} />
    </I18nContext.Provider>,
  )
  expect(html).toContain('Full generated-part assembly scene')
  expect(html).toContain('1 part design(s), 2 placed instance(s)')
  expect(html).toContain('joint: base1 ↔ base2')
  expect(html).toContain('Contact depth, force, continuous clearance and physical fit remain unverified.')
  expect(html).toContain('remove_pin · sampled collision pose #7')
  expect(html).toContain('Highlighted instances')
  expect(html).toContain('Cyan marker')
  expect(html).toContain('Sampled source pose')
  expect(html).toContain('0.000° · PASS')
  expect(html).toContain('Play sampled sequence')
  expect(html).toContain('Previous sample')
  expect(html).toContain('Next sample')
  expect(html).toContain('Sample 1 of 2')
  expect(html).not.toContain('<canvas')
})

test('layout request preserves hashes and reports conflicts and incomplete geometry', async () => {
  let url = ''
  let credentials: RequestCredentials | undefined
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    url = String(input); credentials = init?.credentials
    return new Response('stl data')
  }
  const result = await fetchAssemblyLayout('job id', 'b'.repeat(64), 'c'.repeat(64), request)
  const expected = '/api/jobs/job%20id/assembly/layout?sourceSha256=' + 'b'.repeat(64) + '&specSha256=' + 'c'.repeat(64) + '&download=1'
  expect(url).toBe(expected)
  expect(credentials).toBe('include')
  expect(result.blob?.size).toBe(8)
  const missing = await fetchAssemblyLayout('job', 'b'.repeat(64), 'c'.repeat(64), async () => new Response('', { status: 422 }))
  expect(missing.error).toContain('missing')
  const stale = await fetchAssemblyLayout('job', 'b'.repeat(64), 'c'.repeat(64), async () => new Response('', { status: 409 }))
  expect(stale.error).toContain('changed')
  const invalid = await fetchAssemblyLayout('job', '', 'c'.repeat(64), request)
  expect(invalid.error).toContain('unavailable')
})

test('user-triggered evidence check appears only when source and spec are current', () => {
  const h = 'a'.repeat(64)
  const data = { spec, stale: false, sourceSha256: h, currentSourceSha256: h, specSha256: 'c'.repeat(64), evidence }
  const html = render(data, 'en', 'job')
  expect(html).toContain('Run assembly geometry checks')
  expect(html).toContain('one-time snapshot')
  expect(html).not.toContain('Measurement snapshot')
  expect(render({ ...data, stale: true }, 'en', 'job')).not.toContain('Run assembly geometry checks')
  expect(render(data, 'en', 'job', false)).not.toContain('Run assembly geometry checks')
})

test('continuous translation is an explicit evidence mode with one check action', () => {
  const h = 'a'.repeat(64)
  const removable = {
    ...spec,
    operations: [{ id: 'remove_pin', action: 'disassemble', instanceId: 'pin1', tools: [], waypoints: [identity, [...identity.slice(0, 11), 10, 0, 0, 0, 1]] }],
  }
  const html = render({ spec: removable, stale: false, sourceSha256: h, currentSourceSha256: h, specSha256: 'c'.repeat(64), evidence }, 'en', 'job')
  expect(html).toContain('Require continuous translation certificate')
  expect(html).toContain('Rotating paths, swept-envelope overlap and budget exhaustion remain NOT_RUN.')
  expect(html.match(/Run assembly geometry checks/g)?.length).toBe(1)
  expect(html).not.toContain('Check assembly')
})

test('evidence request is version-bound and refuses a mismatched report', async () => {
  const sourceSha256 = 'b'.repeat(64)
  const specSha256 = 'c'.repeat(64)
  const report = { reportSchemaVersion: 1, sourceSha256, specificationSha256: specSha256 }
  let requestedUrl = ''
  let requestedCredentials: RequestCredentials | undefined
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    requestedUrl = String(input)
    requestedCredentials = init?.credentials
    return Response.json(report)
  }
  const success = await fetchAssemblyEvidence('job id', sourceSha256, specSha256, request)
  expect(success.report?.sourceSha256).toBe(sourceSha256)
  expect(requestedCredentials).toBe('include')
  expect(requestedUrl).toBe('/api/jobs/job%20id/assembly/evidence?sourceSha256=' + sourceSha256 + '&specSha256=' + specSha256)
  const bad = await fetchAssemblyEvidence('job', sourceSha256, specSha256, async () => Response.json({ ...report, sourceSha256: 'd'.repeat(64) }))
  expect(bad.error).toContain('does not match')
  const conflict = await fetchAssemblyEvidence('job', sourceSha256, specSha256, async () => new Response('', { status: 409 }))
  expect(conflict.error).toContain('changed')
  const invalid = await fetchAssemblyEvidence('job', '', specSha256, request)
  expect(invalid.error).toContain('unavailable')

  let continuousUrl = ''
  const continuous = await fetchAssemblyEvidence('job id', sourceSha256, specSha256, async input => {
    continuousUrl = String(input)
    return Response.json({ ...report, evidenceMode: 'continuous-translation' })
  }, 'continuous-translation')
  expect(continuous.report?.evidenceMode).toBe('continuous-translation')
  expect(continuousUrl).toBe('/api/jobs/job%20id/assembly/evidence?sourceSha256=' + sourceSha256 + '&specSha256=' + specSha256 + '&evidenceMode=continuous-translation')
  const missingMode = await fetchAssemblyEvidence('job', sourceSha256, specSha256, async () => Response.json(report), 'continuous-translation')
  expect(missingMode.error).toContain('does not match')
})

test('evidence archive actions are explicit and do not claim verified functionality on page load', () => {
  const sha = 'a'.repeat(64)
  const data = { spec, stale: false, sourceSha256: sha, currentSourceSha256: sha, specSha256: 'c'.repeat(64), evidence }
  const html = render(data, 'en', 'job')
  expect(html).toContain('Save new evidence snapshot')
  expect(html).toContain('View saved evidence')
  expect(html).not.toContain('Matches current versions')
  expect(html).toContain('re-runs the measurements on the server')
  expect(render({ ...data, stale: true }, 'en', 'job')).not.toContain('Save new evidence snapshot')
})

test('keeps saved evidence readable while the job awaits review or the assembly is stale', () => {
  const sha = 'a'.repeat(64)
  const data = { spec, stale: false, sourceSha256: sha, currentSourceSha256: sha, specSha256: 'b'.repeat(64) }
  for (const html of [
    render(data, 'en', 'job', false),
    render({ ...data, stale: true, currentSourceSha256: 'c'.repeat(64) }, 'en', 'job'),
  ]) {
    expect(html).toContain('View saved evidence')
    expect(html).not.toContain('Save new evidence snapshot')
    expect(html).not.toContain('View collision in full assembly')
    expect(html).not.toContain('Download all parts (ZIP)')
  }
})

test('snapshot history loading and saving are authenticated and reject mismatched artifacts', async () => {
  const sourceSha256 = 'b'.repeat(64), specSha256 = 'c'.repeat(64)
  const urls: string[] = []
  const calls: Array<{ method?: string; credentials?: RequestCredentials }> = []
  const snapshot = {
    schemaVersion: 1, checkedAt: '2026-11-13T12:00:00.000Z',
    checkerVersion: 'assembly-evidence/v1', snapshotSha256: 'e'.repeat(64),
    report: { sourceSha256, specificationSha256: specSha256 },
  }
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input)); calls.push({ method: init?.method, credentials: init?.credentials })
    if (init?.method === 'POST') return Response.json({ id: 'stored-1', snapshot }, { status: 201 })
    return Response.json({ snapshots: [] })
  }
  const saved = await recordAssemblyEvidenceSnapshot('job id', sourceSha256, specSha256, request)
  expect(saved.id).toBe('stored-1')
  expect(calls[0]).toEqual({ method: 'POST', credentials: 'include' })
  expect(urls[0]).toBe('/api/jobs/job%20id/assembly/evidence/snapshots?sourceSha256=' + sourceSha256 + '&specSha256=' + specSha256)
  const history = await fetchAssemblyEvidenceHistory('job id', request)
  expect(history.snapshots).toEqual([])
  expect(urls[1]).toBe('/api/jobs/job%20id/assembly/evidence/snapshots')
  expect(calls[1].credentials).toBe('include')
  const mismatch = await recordAssemblyEvidenceSnapshot('job', sourceSha256, specSha256,
    async () => Response.json({ id: 'stored-2', snapshot: { ...snapshot, report: { ...snapshot.report, sourceSha256: 'd'.repeat(64) } } }, { status: 201 }))
  expect(mismatch.error).toContain('does not match')
  const conflict = await recordAssemblyEvidenceSnapshot('job', sourceSha256, specSha256,
    async () => new Response('', { status: 409 }))
  expect(conflict.error).toContain('changed')
  const missing = await fetchAssemblyEvidenceHistory('job', async () => Response.json({ snapshots: null }))
  expect(missing.error).toContain('could not be loaded')

  let continuousUrl = ''
  const continuous = await recordAssemblyEvidenceSnapshot('job id', sourceSha256, specSha256, async input => {
    continuousUrl = String(input)
    return Response.json({
      id: 'stored-continuous',
      snapshot: {
        ...snapshot,
        report: { ...snapshot.report, evidenceMode: 'continuous-translation' },
      },
    }, { status: 201 })
  }, 'continuous-translation')
  expect(continuous.id).toBe('stored-continuous')
  expect(continuousUrl).toBe('/api/jobs/job%20id/assembly/evidence/snapshots?sourceSha256=' + sourceSha256 + '&specSha256=' + specSha256 + '&evidenceMode=continuous-translation')
})

test('saved versions distinguish the current declaration from an earlier source', () => {
  const revisions = [
    { id: 'r2', revision: 2, savedAt: '2026-10-29T00:00:00.000Z', specSha256: 'd'.repeat(64), sourceSha256: 'a'.repeat(64), stale: false, spec },
    { id: 'r1', revision: 1, savedAt: '2026-10-28T00:00:00.000Z', specSha256: 'e'.repeat(64), sourceSha256: 'b'.repeat(64), stale: true, spec },
  ]
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}><AssemblyRevisions revisions={revisions} currentSpecSha256={'d'.repeat(64)} onLoad={() => {}} /></I18nContext.Provider>,
  )
  expect(html).toContain('Saved versions')
  expect(html).toContain('Version 2')
  expect(html).toContain('Current')
  expect(html).toContain('Earlier source')
  expect(html).toContain('Load into editor')
  expect(html).toContain('not applied until you save')
  expect(renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}><AssemblyRevisions revisions={[]} onLoad={() => {}} /></I18nContext.Provider>,
  )).toBe('')
})
