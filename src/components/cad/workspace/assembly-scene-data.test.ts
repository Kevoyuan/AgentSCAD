import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { strToU8, zipSync, type Zippable } from 'fflate'
import { canonicalJson } from '@/lib/canonical-json'
import { boxStl } from '@/lib/geometry/__tests__/solids'
import { fetchAssemblyScene, openMeasuredAssemblyScene, prepareAssemblyScene } from './assembly-scene-data'

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const sourceSha256 = 'a'.repeat(64)
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
const moved = [0, -1, 0, 12, 1, 0, 0, -3, 0, 0, 1, 8, 0, 0, 0, 1]
const baseStl = boxStl([0, 0, 0], [3, 2, 1])
const pinStl = boxStl([0, 0, 0], [1, 1, 2])

const spec = {
  schemaVersion: 1,
  units: 'mm',
  coordinateSystem: 'right-handed',
  parts: [
    { id: 'base', name: 'Base', selector: 'base', source: 'generated', material: null },
    { id: 'pin', name: 'Pin', selector: 'pin', source: 'generated', material: null },
  ],
  instances: [
    { id: 'base1', partId: 'base', subassemblyId: null, transform: identity },
    { id: 'pin1', partId: 'pin', subassemblyId: null, transform: moved },
    { id: 'pin2', partId: 'pin', subassemblyId: null, transform: identity },
  ],
  subassemblies: [],
  connections: [{
    id: 'joint',
    type: 'revolute',
    a: 'base1',
    b: 'pin1',
    frameA: { origin: [0, 0, 0], direction: [0, 0, 1] },
    frameB: { origin: [0, 0, 0], direction: [0, 0, 1] },
    range: { min: -45, max: 45, unit: 'deg' },
    pitchMm: null,
    ratio: null,
    boreInstanceId: 'base1',
    allowedContact: ['base1', 'pin1'],
  }],
  groundedInstanceId: 'base1',
  motions: [],
  operations: [],
  manufacturing: null,
  assumptions: [],
  unknowns: [],
}

function fixture(options: {
  modifiedPin?: Uint8Array;
  purchasedPin?: boolean;
  unexpectedEntry?: boolean;
  unusedPurchasedPart?: boolean;
} = {}) {
  const sourceParts = options.purchasedPin
    ? spec.parts.map(part => part.id === 'pin' ? { ...part, source: 'purchased' } : part)
    : [...spec.parts]
  if (options.unusedPurchasedPart) {
    sourceParts.push({
      id: 'spare',
      name: 'Unused purchased spare',
      selector: 'spare',
      source: 'purchased',
      material: null,
    })
  }
  const sourceSpec = { ...spec, parts: sourceParts }
  const specBytes = strToU8(canonicalJson(sourceSpec))
  const specSha256 = sha(specBytes)
  const manifest = {
    bundleSchemaVersion: 2,
    sourceSha256,
    specificationSha256: specSha256,
    parts: [
      {
        id: 'base',
        source: 'generated',
        fileName: 'base.stl',
        artifactSha256: sha(baseStl),
        triangleCount: baseStl.readUInt32LE(80),
        quantity: 1,
      },
      {
        id: 'pin',
        source: options.purchasedPin ? 'purchased' : 'generated',
        fileName: options.purchasedPin ? null : 'pin.stl',
        artifactSha256: options.purchasedPin ? null : sha(pinStl),
        triangleCount: options.purchasedPin ? null : pinStl.readUInt32LE(80),
        quantity: 2,
      },
      ...(options.unusedPurchasedPart ? [{
        id: 'spare',
        source: 'purchased',
        fileName: null,
        artifactSha256: null,
        triangleCount: null,
        quantity: 0,
      }] : []),
    ],
  }
  const files: Zippable = {
    'manifest.json': strToU8(JSON.stringify(manifest)),
    'specification.json': specBytes,
    'model.scad': strToU8('cube(1);'),
    'README.txt': strToU8('Fixture'),
    'base.stl': baseStl,
    'evidence/source-poses/0000.stl': baseStl,
    ...(options.purchasedPin ? {} : { 'pin.stl': options.modifiedPin ?? pinStl }),
    ...(options.unexpectedEntry ? { 'notes.txt': strToU8('unexpected') } : {}),
  }
  return { archive: zipSync(files), specSha256 }
}

describe('hash-bound full assembly scene data', () => {
  test('verifies every part and places repeated instances at their actual matrices', async () => {
    const { archive, specSha256 } = fixture()
    const scene = await prepareAssemblyScene(archive, sourceSha256, specSha256)
    expect(scene.parts.map(part => part.partId)).toEqual(['base', 'pin'])
    expect(scene.parts.map(part => part.triangleCount)).toEqual([12, 12])
    expect(scene.instances).toHaveLength(3)
    expect(scene.instances.find(instance => instance.instanceId === 'pin1')?.matrix).toEqual(moved)
    expect(scene.instances.filter(instance => instance.partId === 'pin')).toHaveLength(2)
    expect(scene.allowedContacts).toEqual([{
      connectionId: 'joint',
      a: 'base1',
      b: 'pin1',
      allowedContact: ['base1', 'pin1'],
    }])
    expect(scene.archiveSha256).toBe(sha(archive))
  })

  test('tampered, stale, incomplete and unexpected bundle content fails closed', async () => {
    const { archive, specSha256 } = fixture()
    const modified = Buffer.from(pinStl)
    modified[140] ^= 0x01
    await expect(prepareAssemblyScene(fixture({ modifiedPin: modified }).archive, sourceSha256, specSha256))
      .rejects.toThrow('inventory hash')
    await expect(prepareAssemblyScene(archive, 'b'.repeat(64), specSha256))
      .rejects.toThrow('another source/specification')
    await expect(prepareAssemblyScene(archive, sourceSha256, 'b'.repeat(64)))
      .rejects.toThrow('Specification bytes')
    await expect(prepareAssemblyScene(fixture({ unexpectedEntry: true }).archive, sourceSha256, specSha256))
      .rejects.toThrow('Unexpected')
  })

  test('purchased or missing instance geometry is never presented as a full scene', async () => {
    const { archive, specSha256 } = fixture({ purchasedPin: true })
    await expect(prepareAssemblyScene(archive, sourceSha256, specSha256))
      .rejects.toThrow('generated geometry for every instance')
  })

  test('an uninstantiated purchased spare does not need invented geometry', async () => {
    const { archive, specSha256 } = fixture({ unusedPurchasedPart: true })
    const scene = await prepareAssemblyScene(archive, sourceSha256, specSha256)
    expect(scene.parts.map(part => part.partId)).toEqual(['base', 'pin'])
    expect(scene.instances).toHaveLength(3)
  })

  test('a saved collision focus verifies witness meshes and overlays both measured transforms', async () => {
    const { archive, specSha256 } = fixture()
    const scene = await prepareAssemblyScene(archive, sourceSha256, specSha256, {
      label: 'remove_pin · sampled collision pose #6',
      collision: 'INTERSECT',
      instanceIds: ['pin1', 'base1'],
      witnessCentroidPointMm: [4.5, -1, 2],
      overrides: [
        {
          instanceId: 'pin1',
          matrix: moved,
          expectedMeshSha256: sha(pinStl),
        },
        {
          instanceId: 'base1',
          matrix: identity,
          expectedMeshSha256: sha(baseStl),
        },
      ],
    })
    expect(scene.focus).toMatchObject({
      label: 'remove_pin · sampled collision pose #6',
      collision: 'INTERSECT',
      instanceIds: ['pin1', 'base1'],
      witnessCentroidPointMm: [4.5, -1, 2],
    })
    expect(scene.instances.find(instance => instance.instanceId === 'pin1')?.matrix).toEqual(moved)
    expect(scene.instances.find(instance => instance.instanceId === 'pin2')?.matrix).toEqual(identity)
    await expect(prepareAssemblyScene(archive, sourceSha256, specSha256, {
      label: 'bad mesh',
      collision: 'CONTAINED',
      instanceIds: ['pin1', 'base1'],
      witnessCentroidPointMm: null,
      overrides: [
        { instanceId: 'pin1', matrix: moved, expectedMeshSha256: 'f'.repeat(64) },
        { instanceId: 'base1', matrix: identity, expectedMeshSha256: sha(baseStl) },
      ],
    })).rejects.toThrow('mesh hash differs')
  })

  test('the explicit request is authenticated, version-bound and does not record an export', async () => {
    const { archive, specSha256 } = fixture()
    const observed: Array<{ url: string; credentials?: RequestCredentials }> = []
    const request = async (url: RequestInfo | URL, init?: RequestInit) => {
      observed.push({ url: String(url), credentials: init?.credentials })
      return new Response(new Uint8Array(archive).buffer, {
        headers: { 'X-AgentSCAD-Bundle-SHA256': sha(archive) },
      })
    }
    const scene = await fetchAssemblyScene('job id', sourceSha256, specSha256, request)
    expect(scene.instances).toHaveLength(3)
    expect(observed).toEqual([{
      url: '/api/jobs/job%20id/assembly/bundle?sourceSha256=' + sourceSha256 + '&specSha256=' + specSha256,
      credentials: 'include',
    }])
    expect(observed[0].url).not.toContain('download=1')
    await expect(fetchAssemblyScene('job', sourceSha256, specSha256,
      async () => new Response('', { status: 409 }))).rejects.toThrow('changed')
    await expect(fetchAssemblyScene('job', sourceSha256, specSha256,
      async () => new Response(new Uint8Array(archive).buffer, {
        headers: { 'X-AgentSCAD-Bundle-SHA256': 'f'.repeat(64) },
      }))).rejects.toThrow('authenticated response')
  })

  test('a saved collision scene uses the snapshot archive and rejects changed bytes', async () => {
    const { archive, specSha256 } = fixture()
    const observed: string[] = []
    const request = async (url: RequestInfo | URL) => {
      observed.push(String(url))
      return new Response(new Uint8Array(archive).buffer, {
        headers: { 'X-AgentSCAD-Bundle-SHA256': sha(archive) },
      })
    }
    const focus = {
      label: 'saved collision',
      collision: 'INTERSECT' as const,
      instanceIds: ['pin1', 'base1'] as [string, string],
      witnessCentroidPointMm: [4.5, -1, 2] as [number, number, number],
      overrides: [
        { instanceId: 'pin1', matrix: moved, expectedMeshSha256: sha(pinStl) },
        { instanceId: 'base1', matrix: identity, expectedMeshSha256: sha(baseStl) },
      ],
    }
    const scene = await fetchAssemblyScene('job', sourceSha256, specSha256, request, {
      focus,
      savedReplay: { snapshotId: 'snapshot/1', archiveSha256: sha(archive) },
    })
    expect(scene.focus?.label).toBe('saved collision')
    expect(observed[0]).toBe('/api/jobs/job/assembly/evidence/snapshots?sourceSha256=' +
      sourceSha256 + '&specSha256=' + specSha256 + '&replaySnapshotId=snapshot%2F1')
    expect(observed[0]).not.toContain('download=1')
    await expect(fetchAssemblyScene('job', sourceSha256, specSha256, request, {
      focus,
      savedReplay: { snapshotId: 'snapshot-1', archiveSha256: 'f'.repeat(64) },
    })).rejects.toThrow('saved collision evidence')
  })

  test('a bound pose sequence must transform every scene instance rigidly', async () => {
    const { archive, specSha256 } = fixture()
    const transforms = { base1: identity, pin1: moved, pin2: identity }
    const scene = await prepareAssemblyScene(archive, sourceSha256, specSha256, undefined, {
      label: 'Nine sampled slider-crank poses',
      protocolSha256: '1'.repeat(64),
      bindingSha256: '2'.repeat(64),
      cases: [
        { id: 'angle-0', angleDeg: 0, status: 'PASS', reason: 'measured', transforms },
        { id: 'angle-40', angleDeg: 40, status: 'PASS', reason: 'measured', transforms },
      ],
    })
    expect(scene.poseSequence?.cases).toHaveLength(2)
    expect(scene.poseSequence?.cases[1]).toMatchObject({ id: 'angle-40', angleDeg: 40, status: 'PASS' })
    await expect(prepareAssemblyScene(archive, sourceSha256, specSha256, undefined, {
      label: 'Incomplete sample',
      protocolSha256: '1'.repeat(64),
      bindingSha256: '2'.repeat(64),
      cases: [
        { id: 'angle-0', angleDeg: 0, status: 'PASS', reason: 'measured', transforms: { base1: identity } },
        { id: 'angle-40', angleDeg: 40, status: 'PASS', reason: 'measured', transforms },
      ],
    })).rejects.toThrow('every assembly instance')
  })
})

test('source-pose playback opens the measured archive and rejects stale or corrupt data', async () => {
  const { archive, specSha256 } = fixture()
  const transforms = { base1: identity, pin1: moved, pin2: identity }
  const poses = {
    label: 'Measured poses', protocolSha256: '1'.repeat(64), bindingSha256: '2'.repeat(64),
    cases: [0, 40].map(angleDeg => ({ id: 'angle-' + angleDeg, angleDeg, status: 'PASS', reason: 'measured', transforms })),
  }
  const retained = { sha256: sha(archive), base64: Buffer.from(archive).toString('base64') }
  const request = async (url: RequestInfo | URL) => {
    expect(String(url)).toBe('/api/jobs/job/assembly')
    return Response.json({ jobState: "DELIVERED", currentSourceSha256: sourceSha256, specSha256, stale: false })
  }
  const scene = await openMeasuredAssemblyScene('job', sourceSha256, specSha256, retained, poses, request)
  expect(scene.parts.find(part => part.partId === 'pin')?.sha256).toBe(sha(pinStl))
  expect(scene.poseSequence?.cases[1].transforms.pin1).toEqual(moved)
  await expect(openMeasuredAssemblyScene('job', sourceSha256, specSha256, {
    ...retained, sha256: 'f'.repeat(64),
  }, poses, request)).rejects.toThrow('archive digest does not match')
  await expect(openMeasuredAssemblyScene('job', sourceSha256, specSha256, retained, poses,
    async () => Response.json({ jobState: "DELIVERED", currentSourceSha256: 'f'.repeat(64), specSha256, stale: false }),
  )).rejects.toThrow('Assembly changed')
  await expect(openMeasuredAssemblyScene('job', sourceSha256, specSha256, retained, poses,
    async () => Response.json({ jobState: "HUMAN_REVIEW", currentSourceSha256: sourceSha256, specSha256, stale: false }),
  )).rejects.toThrow('Assembly changed')

})
