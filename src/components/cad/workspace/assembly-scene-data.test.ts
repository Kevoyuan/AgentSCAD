import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { strToU8, zipSync, type Zippable } from 'fflate'
import { canonicalJson } from '@/lib/canonical-json'
import { boxStl } from '@/lib/geometry/__tests__/solids'
import { fetchAssemblyScene, prepareAssemblyScene } from './assembly-scene-data'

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
})
