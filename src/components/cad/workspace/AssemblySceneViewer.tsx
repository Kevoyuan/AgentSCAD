'use client'

import { CadSelect } from './CadSelect'

import * as React from 'react'
import { exactArrayBuffer } from './mesh-bytes'
import { renderOnOrbit } from '../orbit-render'
import { useI18n } from '@/components/i18n-provider'
import type { BufferGeometry, MeshStandardMaterial, Object3D } from 'three'
import type { AssemblyScene } from './assembly-scene-data'

const PART_COLORS = [0x48a5eb, 0xffb45c, 0x7bd88f, 0xd58cff, 0xf06c7f, 0x6fd6c7, 0xd4d77a, 0xa7a9ff]

/**
 * Read-only placement of every generated instance from one authenticated
 * bundle. It does not claim continuous clearance, contact depth or physical fit.
 */
export function AssemblySceneViewer({ scene }: { scene: AssemblyScene }) {
  const { t } = useI18n()
  const mount = React.useRef<HTMLDivElement>(null)
  const requestRender = React.useRef<(() => void) | null>(null)
  const meshesByInstance = React.useRef(new Map<string, import('three').Mesh>())
  const [error, setError] = React.useState('')
  const [poseIndex, setPoseIndex] = React.useState(0)
  const [playing, setPlaying] = React.useState(false)
  const selectedPose = scene.poseSequence?.cases[
    Math.min(poseIndex, (scene.poseSequence?.cases.length ?? 1) - 1)
  ]

  React.useEffect(() => {
    setPoseIndex(0)
    setPlaying(false)
  }, [scene])

  React.useEffect(() => {
    if (!playing || !scene.poseSequence) return
    const timer = window.setInterval(() => {
      setPoseIndex(current => {
        if (current >= scene.poseSequence!.cases.length - 1) {
          setPlaying(false)
          return current
        }
        return current + 1
      })
    }, 800)
    return () => window.clearInterval(timer)
  }, [playing, scene.poseSequence])

  React.useEffect(() => {
    if (!selectedPose) return
    for (const [instanceId, mesh] of meshesByInstance.current) {
      const matrix = selectedPose.transforms[instanceId]
      if (!matrix) continue
      mesh.matrix.set(
        matrix[0], matrix[1], matrix[2], matrix[3],
        matrix[4], matrix[5], matrix[6], matrix[7],
        matrix[8], matrix[9], matrix[10], matrix[11],
        matrix[12], matrix[13], matrix[14], matrix[15],
      )
      mesh.matrixWorldNeedsUpdate = true
      mesh.updateMatrixWorld(true)
    }
    requestRender.current?.()
  }, [selectedPose])

  React.useEffect(() => {
    let disposed = false
    let cleanup = () => {}
    setError('')
    const setup = async () => {
      const [THREE, { STLLoader }, { OrbitControls }] = await Promise.all([
        import('three'),
        import('three/examples/jsm/loaders/STLLoader.js'),
        import('three/examples/jsm/controls/OrbitControls.js'),
      ])
      if (disposed || !mount.current) return
      const host = mount.current
      const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
      renderer.setClearColor(0x171b22, 1)
      renderer.outputColorSpace = THREE.SRGBColorSpace
      renderer.domElement.style.width = '100%'
      renderer.domElement.style.height = '100%'
      host.appendChild(renderer.domElement)

      const viewScene = new THREE.Scene()
      viewScene.background = new THREE.Color(0x171b22)
      const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 5000)
      camera.up.set(0, 0, 1)
      const controls = new OrbitControls(camera, renderer.domElement)
      controls.enableDamping = true
      controls.enablePan = true
      viewScene.add(new THREE.AmbientLight(0xffffff, 1.15))
      const keyLight = new THREE.DirectionalLight(0xffffff, 2.1)
      keyLight.position.set(30, -24, 48)
      viewScene.add(keyLight)
      const fillLight = new THREE.DirectionalLight(0x9fd5ff, 0.65)
      fillLight.position.set(-28, 20, 12)
      viewScene.add(fillLight)

      const loader = new STLLoader()
      const objects: Object3D[] = []
      const geometries: BufferGeometry[] = []
      const materials: MeshStandardMaterial[] = []
      const geometryByPart = new Map<string, BufferGeometry>()
      const materialByPart = new Map<string, MeshStandardMaterial>()
      const focusedInstances = new Set(scene.focus?.instanceIds ?? [])
      meshesByInstance.current.clear()

      scene.parts.forEach((part, index) => {
        const geometry = loader.parse(exactArrayBuffer(part.stl))
        geometries.push(geometry)
        geometryByPart.set(part.partId, geometry)
        const material = new THREE.MeshStandardMaterial({
          color: PART_COLORS[index % PART_COLORS.length],
          roughness: 0.62,
          metalness: 0.08,
          side: THREE.DoubleSide,
        })
        materials.push(material)
        materialByPart.set(part.partId, material)
      })

      for (const instance of scene.instances) {
        const geometry = geometryByPart.get(instance.partId)
        const sharedMaterial = materialByPart.get(instance.partId)
        if (!geometry || !sharedMaterial) throw new Error('Assembly instance references missing geometry.')
        let material = sharedMaterial
        if (focusedInstances.has(instance.instanceId)) {
          material = sharedMaterial.clone()
          material.color.set(0xf05261)
          material.emissive.set(0x5a0d18)
          material.emissiveIntensity = 1.2
          materials.push(material)
        }
        const mesh = new THREE.Mesh(geometry, material)
        mesh.userData.instanceId = instance.instanceId
        mesh.matrixAutoUpdate = false
        mesh.matrix.set(
          instance.matrix[0], instance.matrix[1], instance.matrix[2], instance.matrix[3],
          instance.matrix[4], instance.matrix[5], instance.matrix[6], instance.matrix[7],
          instance.matrix[8], instance.matrix[9], instance.matrix[10], instance.matrix[11],
          instance.matrix[12], instance.matrix[13], instance.matrix[14], instance.matrix[15],
        )
        mesh.matrixWorldNeedsUpdate = true
        viewScene.add(mesh)
        objects.push(mesh)
        meshesByInstance.current.set(instance.instanceId, mesh)
      }

      const bounds = new THREE.Box3()
      const poseCases = scene.poseSequence?.cases ?? [];
      if (poseCases.length) {
        for (const pose of poseCases) {
          for (const instance of scene.instances) {
            const mesh = meshesByInstance.current.get(instance.instanceId)
            const matrix = pose.transforms[instance.instanceId]
            if (!mesh || !matrix) continue
            mesh.matrix.set(
              matrix[0], matrix[1], matrix[2], matrix[3],
              matrix[4], matrix[5], matrix[6], matrix[7],
              matrix[8], matrix[9], matrix[10], matrix[11],
              matrix[12], matrix[13], matrix[14], matrix[15],
            )
            mesh.updateMatrixWorld(true)
            bounds.expandByObject(mesh)
          }
        }
      } else {
        for (const object of objects) bounds.expandByObject(object)
      }
      if (selectedPose) {
        for (const [instanceId, mesh] of meshesByInstance.current) {
          const matrix = selectedPose.transforms[instanceId]
          if (!matrix) continue
          mesh.matrix.set(
            matrix[0], matrix[1], matrix[2], matrix[3],
            matrix[4], matrix[5], matrix[6], matrix[7],
            matrix[8], matrix[9], matrix[10], matrix[11],
            matrix[12], matrix[13], matrix[14], matrix[15],
          )
          mesh.updateMatrixWorld(true)
        }
      }
      if (bounds.isEmpty()) throw new Error('Assembly scene contains no placed geometry.')
      const center = bounds.getCenter(new THREE.Vector3())
      const span = Math.max(bounds.getSize(new THREE.Vector3()).length(), 2)
      viewScene.add(new THREE.AxesHelper(Math.max(3, span * 0.1)))
      let markerGeometry: import('three').SphereGeometry | null = null
      let markerMaterial: import('three').MeshBasicMaterial | null = null
      const witness = scene.focus?.witnessCentroidPointMm
      const focus = witness ? new THREE.Vector3(...witness) : center
      if (witness) {
        markerGeometry = new THREE.SphereGeometry(Math.max(0.08, span * 0.009), 16, 12)
        markerMaterial = new THREE.MeshBasicMaterial({ color: 0x7ce7ff, depthTest: false })
        const marker = new THREE.Mesh(markerGeometry, markerMaterial)
        marker.position.copy(focus)
        marker.renderOrder = 10
        viewScene.add(marker)
      }
      camera.near = Math.max(0.001, span / 5000)
      camera.far = Math.max(1000, span * 30)
      camera.position.copy(focus).add(new THREE.Vector3(span * 0.82, -span * 0.82, span * 0.65))
      camera.updateProjectionMatrix()
      controls.target.copy(focus)
      controls.update()

      const orbit = renderOnOrbit(controls, renderer.domElement, () => renderer.render(viewScene, camera))
      requestRender.current = orbit.request
      const resize = () => {
        const width = Math.max(1, host.clientWidth)
        const height = Math.max(1, host.clientHeight)
        camera.aspect = width / height
        camera.updateProjectionMatrix()
        renderer.setSize(width, height, false)
        orbit.request()
      }
      const observer = new ResizeObserver(resize)
      observer.observe(host)
      resize()

      cleanup = () => {
        orbit.dispose()
        requestRender.current = null
        observer.disconnect()
        controls.dispose()
        for (const geometry of geometries) geometry.dispose()
        for (const material of materials) material.dispose()
        markerGeometry?.dispose()
        markerMaterial?.dispose()
        renderer.dispose()
        renderer.domElement.remove()
        meshesByInstance.current.clear()
      }
    }
    void setup().catch(cause => {
      if (!disposed) setError(cause instanceof Error ? cause.message : 'Assembly scene unavailable.')
    })
    return () => {
      disposed = true
      cleanup()
    }
  }, [scene])

  return <div className="mt-2">
    <p className="font-medium">{t('Full generated-part assembly scene')}</p>
    <p className="mt-1 text-[var(--shell-text-label)]">
      {t('{0} part design(s), {1} placed instance(s). This is the current authenticated bundle.', {
        0: scene.parts.length,
        1: scene.instances.length,
      })}
    </p>
    {scene.focus && <div className="mt-2 rounded border border-[var(--shell-fail)] p-2 text-[var(--shell-text-label)]">
      <p className="font-medium text-[var(--shell-fail)]">{scene.focus.label}</p>
      <p className="mt-1">
        {t('Highlighted instances')}: {scene.focus.instanceIds.join(' ↔ ')} · {scene.focus.collision}
      </p>
      <p>
        {t('The moving and obstacle instances use the saved measured transforms. Other instances use their declared assembly transforms.')}
      </p>
      {scene.focus.witnessCentroidPointMm && <p>
        {t('Cyan marker: BVH triangle-centroid midpoint approximation, not an exact contact point or penetration depth.')}
      </p>}
    </div>}
    {scene.poseSequence && selectedPose && <section className="mt-2 rounded border border-[color:var(--shell-hairline)] p-2">
      <p className="font-medium">{scene.poseSequence.label}</p>
      <div className="mt-1 flex flex-col gap-1 text-[var(--shell-text-label)]">
        {t('Sampled source pose')}
        <CadSelect
          label={t('Sampled source pose')}
          value={String(poseIndex)}
          onChange={value => {
            setPlaying(false)
            setPoseIndex(Number(value))
          }}
          options={scene.poseSequence.cases.map((pose, index) => ({
            value: String(index),
            label: `${pose.angleDeg.toFixed(3)}° · ${pose.status}`,
          }))}
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        <button type="button" disabled={poseIndex === 0} onClick={() => {
          setPlaying(false)
          setPoseIndex(current => Math.max(0, current - 1))
        }} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">
          {t('Previous sample')}
        </button>
        <button type="button" onClick={() => setPlaying(current => !current)}
          className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">
          {playing ? t('Pause sampled sequence') : t('Play sampled sequence')}
        </button>
        <button type="button" disabled={poseIndex >= scene.poseSequence.cases.length - 1} onClick={() => {
          setPlaying(false)
          setPoseIndex(current => Math.min(scene.poseSequence!.cases.length - 1, current + 1))
        }} className="rounded border border-[color:var(--shell-hairline)] px-2 py-1">
          {t('Next sample')}
        </button>
      </div>
      <p className="mt-1 text-[var(--shell-text-label)]">
        {t('Sample {0} of {1}', { 0: poseIndex + 1, 1: scene.poseSequence.cases.length })}
      </p>
      <p className="mt-1 text-[var(--shell-text-label)]">{selectedPose.reason}</p>
      <p className="mt-1 text-[var(--shell-text-label)]">
        {t('Protocol SHA-256')}: <code className="break-all">{scene.poseSequence.protocolSha256}</code>
      </p>
      <p className="text-[var(--shell-text-label)]">
        {t('Binding SHA-256')}: <code className="break-all">{scene.poseSequence.bindingSha256}</code>
      </p>
      <p className="mt-1 text-[var(--shell-text-label)]">
        {t('These are discrete server-derived sample poses. Playback advances only through recorded samples and does not interpolate or imply continuous motion or physical function.')}
      </p>
    </section>}
    <div
      ref={mount}
      className="relative mt-2 h-[360px] w-full overflow-hidden rounded border border-[color:var(--shell-hairline)]"
      role="img"
      aria-label={t('Full assembly scene with all generated part instances')}
    />
    {error && <p role="alert" className="mt-1 text-[var(--shell-fail)]">
      {t('Assembly scene unavailable')}: {error}
    </p>}
    <ul className="mt-2 space-y-1 text-[var(--shell-text-label)]" aria-label={t('Assembly scene parts')}>
      {scene.parts.map((part, index) => <li key={part.partId}>
        <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{
          backgroundColor: '#' + PART_COLORS[index % PART_COLORS.length].toString(16).padStart(6, '0'),
        }} />
        {part.name} ({part.partId}) · {t('{0} instance(s)', {
          0: scene.instances.filter(instance => instance.partId === part.partId).length,
        })}
      </li>)}
    </ul>
    <section className="mt-2 rounded border border-[color:var(--shell-hairline)] p-2" aria-label={t('Declared allowed contacts')}>
      <p className="font-medium">{t('Declared allowed contacts')}</p>
      {scene.allowedContacts.length === 0
        ? <p className="mt-1 text-[var(--shell-text-label)]">{t('No allowed contacts are declared. This does not prove separation.')}</p>
        : <ul className="mt-1 space-y-1 text-[var(--shell-text-label)]">
          {scene.allowedContacts.map(contact => <li key={contact.connectionId}>
            {contact.connectionId}: {contact.a} ↔ {contact.b} · {contact.allowedContact.join(', ')}
          </li>)}
        </ul>}
      <p className="mt-1 text-[var(--shell-text-label)]">
        {t('Allowed contact is a declaration for review. Contact depth, force, continuous clearance and physical fit remain unverified.')}
      </p>
    </section>
    <p className="mt-2 text-[var(--shell-text-label)]">
      {scene.focus
        ? t('Drag to rotate and scroll to zoom. This sampled collision pose does not prove continuous clearance, exact contact, motion or physical fit.')
        : t('Drag to rotate and scroll to zoom. The scene places every generated instance from the ZIP bytes at its declared matrix. It does not simulate motion or export the assembly.')}
    </p>
  </div>
}
