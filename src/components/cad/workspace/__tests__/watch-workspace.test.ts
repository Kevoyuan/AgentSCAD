import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import {
  buildWatchJob,
  normalizeWatchEvent,
  normalizeWatchState,
  parseWatchQuery,
  watchArtifactUrl,
} from '../watch/watch-bridge-client'
import {
  cameraPositionForSnapshot,
  snapshotFromCamera,
  MAX_CAMERA_ELEVATION,
} from '../watch/camera-preserve'
import { WATCH_EVENT_TYPES } from '../watch/useWatchBridge'

/*
 * The workspace side of watch mode: the bridge client, the camera preservation
 * maths, and the wiring that puts them in front of the real 3D viewport.
 *
 * Nothing here needs a browser or a running bridge: the client is pure, and the
 * wiring is asserted against the sources, which is how the other shell tests in
 * this directory hold a layout contract.
 */

const root = resolve(__dirname, '../../../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf-8')

const readyState = {
  sessionId: 'session-1',
  jobId: null,
  sourcePath: 'model.scad',
  status: 'ready',
  generation: 3,
  sourceSha256: 'abcdef0123456789',
  dependencies: ['lib/a.scad'],
  parameters: [
    { name: 'width', value: 20, type: 'number' },
    { name: 'label', value: 'bracket' },
    { name: 'points', value: [1, 2, 3] },
  ],
  evidence: [{ id: 'compile', status: 'PASS', reason: 'compiled' }],
  warnings: [],
  diagnostics: [],
  lastValid: { generation: 3, sourceSha256: 'abcdef0123456789', triangles: 12 },
  lastError: null,
  builds: 3,
  superseded: 1,
  updatedAt: '2026-12-13T10:00:00.000Z',
}

describe('watch bridge client', () => {
  test('a loopback bridge is accepted and reduced to its origin', () => {
    const parsed = parseWatchQuery('?watch=' + encodeURIComponent('http://127.0.0.1:53124/') + '&source=model.scad')
    expect(parsed.error).toBeNull()
    expect(parsed.target).toEqual({ bridgeUrl: 'http://127.0.0.1:53124', sourcePath: 'model.scad' })
  })

  test('localhost and [::1] are accepted', () => {
    expect(parseWatchQuery('?watch=http://localhost:3001').target?.bridgeUrl).toBe('http://localhost:3001')
    expect(parseWatchQuery('?watch=http://[::1]:3001').target?.bridgeUrl).toBe('http://[::1]:3001')
  })

  test('a non-loopback bridge is refused, never streamed into the viewport', () => {
    const parsed = parseWatchQuery('?watch=https://evil.example:1234')
    expect(parsed.target).toBeNull()
    expect(parsed.error).toContain('loopback')
  })

  test('a non-http scheme and a malformed URL are refused', () => {
    expect(parseWatchQuery('?watch=file:///tmp/x').target).toBeNull()
    expect(parseWatchQuery('?watch=not-a-url').target).toBeNull()
    expect(parseWatchQuery('?watch=not-a-url').error).toContain('not a valid URL')
  })

  test('no ?watch= means no watch mode and no error', () => {
    expect(parseWatchQuery('')).toEqual({ target: null, error: null })
    expect(parseWatchQuery('?other=1')).toEqual({ target: null, error: null })
  })

  test('every generation is its own artifact URL', () => {
    expect(watchArtifactUrl('http://127.0.0.1:53124', 'stl', 4)).toBe(
      'http://127.0.0.1:53124/artifacts/current.stl?g=4',
    )
    expect(watchArtifactUrl('http://127.0.0.1:53124/', 'png', 5)).toBe(
      'http://127.0.0.1:53124/artifacts/current.png?g=5',
    )
  })

  test('a state without a session id is refused', () => {
    expect(normalizeWatchState(null)).toBeNull()
    expect(normalizeWatchState({ generation: 1 })).toBeNull()
    expect(normalizeWatchState('ready')).toBeNull()
  })

  test('a published state keeps its last valid generation and parameters', () => {
    const state = normalizeWatchState(readyState)
    expect(state).not.toBeNull()
    expect(state!.generation).toBe(3)
    expect(state!.lastValid?.triangles).toBe(12)
    expect(state!.parameters.map((parameter) => parameter.name)).toEqual(['width', 'label', 'points'])
    expect(state!.evidence[0]).toEqual({ id: 'compile', status: 'PASS', reason: 'compiled' })
  })

  test('a failed build keeps lastValid and carries the diagnostics', () => {
    const state = normalizeWatchState({
      ...readyState,
      status: 'error',
      generation: 4,
      diagnostics: ['syntax error at line 3'],
      lastError: { code: 'COMPILE_FAILED', message: 'syntax error', stage: 'watch', recoverable: true },
    })
    expect(state!.status).toBe('error')
    expect(state!.lastValid?.generation).toBe(3)
    expect(state!.diagnostics).toEqual(['syntax error at line 3'])
    expect(state!.lastError?.code).toBe('COMPILE_FAILED')
  })

  test('an event carries its state; an event without one is refused', () => {
    const event = normalizeWatchEvent({ type: 'build-success', generation: 3, message: 'Published.', state: readyState })
    expect(event?.type).toBe('build-success')
    expect(event?.state.generation).toBe(3)
    expect(normalizeWatchEvent({ type: 'build-success', message: 'no state' })).toBeNull()
    expect(normalizeWatchEvent('build-success')).toBeNull()
  })

  test('the published generation becomes the job the real viewport renders', () => {
    const state = normalizeWatchState(readyState)!
    const job = buildWatchJob(state, 'http://127.0.0.1:53124')
    expect(job).not.toBeNull()
    expect(job!.state).toBe('DELIVERED')
    expect(job!.stlPath).toBe('http://127.0.0.1:53124/artifacts/current.stl?g=3')
    expect(job!.pngPath).toBe('http://127.0.0.1:53124/artifacts/current.png?g=3')
    /* Only scalar values reach parameterValues: the viewport parses it as numbers. */
    expect(JSON.parse(job!.parameterValues!)).toEqual({ width: 20, label: 'bracket' })
  })

  test('nothing is rendered before the first generation is published', () => {
    const state = normalizeWatchState({ ...readyState, lastValid: null, status: 'building' })!
    expect(buildWatchJob(state, 'http://127.0.0.1:53124')).toBeNull()
  })
})

describe('camera preservation across a geometry swap', () => {
  const positionFor = (azimuth: number, elevation: number, distance: number) => {
    const az = (azimuth * Math.PI) / 180
    const el = (elevation * Math.PI) / 180
    return {
      x: distance * Math.cos(el) * Math.sin(az),
      y: distance * Math.sin(el),
      z: distance * Math.cos(el) * Math.cos(az),
    }
  }

  test('orientation and relative zoom survive a refit of a different size', () => {
    const before = snapshotFromCamera(positionFor(30, 20, 200), { x: 0, y: 0, z: 0 }, 100)
    expect(before).not.toBeNull()
    expect(before!.azimuth).toBeCloseTo(30, 6)
    expect(before!.elevation).toBeCloseTo(20, 6)

    /* The next generation is framed at 150 instead of 100: the user was at 2x the
       fitted distance, so the new scene is seen from 300. */
    const restored = cameraPositionForSnapshot({ x: 0, y: 0, z: 0 }, 150, before!)
    expect(restored.distance).toBeCloseTo(300, 6)
    const after = snapshotFromCamera(restored, { x: 0, y: 0, z: 0 }, 150)!
    expect(after.azimuth).toBeCloseTo(30, 6)
    expect(after.elevation).toBeCloseTo(20, 6)
    expect(after.distance).toBeCloseTo(300, 6)
  })

  test('a snapshot with no known fit distance keeps its absolute distance', () => {
    const before = snapshotFromCamera(positionFor(0, 0, 120), { x: 0, y: 0, z: 0 }, 0)!
    expect(cameraPositionForSnapshot({ x: 0, y: 0, z: 0 }, 400, before).distance).toBeCloseTo(120, 6)
  })

  test('elevation is clamped short of the poles and the distance respects the orbit limits', () => {
    const atPole = snapshotFromCamera({ x: 0, y: 50, z: 0 }, { x: 0, y: 0, z: 0 }, 50)!
    expect(atPole.elevation).toBeCloseTo(90, 6)
    const restored = cameraPositionForSnapshot({ x: 0, y: 0, z: 0 }, 50, atPole)
    const after = snapshotFromCamera(restored, { x: 0, y: 0, z: 0 }, 50)!
    expect(after.elevation).toBeCloseTo(MAX_CAMERA_ELEVATION, 6)

    const far = snapshotFromCamera(positionFor(45, 27, 900), { x: 0, y: 0, z: 0 }, 100)!
    expect(cameraPositionForSnapshot({ x: 0, y: 0, z: 0 }, 100, far, { min: 5, max: 400 }).distance).toBe(400)
  })

  test('a degenerate camera is not snapshotted', () => {
    expect(snapshotFromCamera({ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }, 100)).toBeNull()
  })
})

describe('watch wiring', () => {
  test('the workspace subscribes the real viewport to the bridge', () => {
    const shell = read('src/components/cad/workspace/MainWorkspace.tsx')
    expect(shell).toContain("import { WatchViewportPanel } from './watch/WatchViewportPanel'")
    expect(shell).toContain('const watch = useWatchTarget()')
    expect(shell).toContain('<WatchViewportPanel')
    expect(shell).toContain('target={watch.target}')
    expect(shell).toContain('configError={watch.error}')
    /* The job viewport is still there for every other session. */
    expect(shell).toContain('<ViewerPanel')
  })

  test('the panel renders the real viewer with camera preservation and the workspace camera', () => {
    const panel = read('src/components/cad/workspace/watch/WatchViewportPanel.tsx')
    expect(panel).toContain("import('@/components/cad/three-d-viewer')")
    expect(panel).toContain('preserveCamera')
    expect(panel).toContain('viewCommand={viewCommand}')
    expect(panel).toContain('onViewChange={onViewChange}')
    expect(panel).toContain('buildWatchJob')
  })

  test('the subscriber listens to every event the bridge emits and closes the stream', () => {
    const hook = read('src/components/cad/workspace/watch/useWatchBridge.ts')
    for (const type of WATCH_EVENT_TYPES) {
      expect(hook).toContain("'" + type + "',")
    }
    expect(hook).toContain('source.addEventListener(type, handle)')
    expect(hook).toContain('source.removeEventListener(type, handle)')
    expect(hook).toContain('source.close()')
    expect(hook).toContain("fetch(bridgeUrl + '/state'")
  })

  test('the viewer restores the carried camera only when asked', () => {
    const viewer = read('src/components/cad/three-d-viewer.tsx')
    expect(viewer).toContain('preserveCamera?: boolean')
    expect(viewer).toContain('preserveCameraRef.current ? cameraSnapshotRef.current : null')
    expect(viewer).toContain('cameraPositionForSnapshot(fitted.center, fitted.dist, carried')
    expect(viewer).toContain('snapshotFromCamera(cam.position, target, fitDistanceRef.current)')
  })
})
