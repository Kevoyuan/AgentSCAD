import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

// OrbitControls emits change while damping settles. Coalesce those events
// with resize and UI changes, then leave a stationary scene idle.
export function renderOnOrbit(controls: OrbitControls, canvas: HTMLCanvasElement, draw: () => void) {
  let frame: number | null = null
  const request = () => {
    if (frame !== null) return
    frame = requestAnimationFrame(() => {
      frame = null
      controls.update()
      draw()
      if (controls.autoRotate) request()
    })
  }
  controls.addEventListener('change', request)
  canvas.addEventListener('webglcontextrestored', request)
  request()
  return {
    request,
    dispose() {
      controls.removeEventListener('change', request)
      canvas.removeEventListener('webglcontextrestored', request)
      if (frame !== null) cancelAnimationFrame(frame)
    },
  }
}
