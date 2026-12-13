/*
 * Camera preservation across a geometry swap.
 *
 * The viewport rebuilds its whole scene when the mesh URL changes, which is what
 * watch mode does on every accepted generation. Without help that would drop the
 * user back on the canonical isometric stop and on the fitted distance, so an
 * agent editing a part would yank the view away from whoever is watching it.
 *
 * The rule is: keep the orientation and the user's zoom relative to the fitted
 * framing. A part that grows is re-framed (it must still fit the safe rectangle)
 * but it is seen from the same direction at the same relative zoom.
 *
 * Pure math, no three.js, so it is testable without WebGL.
 */

export interface CameraSnapshot {
  /** degrees; 0 = front, +90 = right */
  azimuth: number
  /** degrees; +90 = looking straight down */
  elevation: number
  /** Distance from the orbit target when the snapshot was taken. */
  distance: number
  /** Fitted distance of the scene the snapshot was taken in. */
  fitDistance: number
}

export interface CameraPoint {
  x: number
  y: number
  z: number
}

/** Mirrors MAX_ELEVATION in three-d-viewer.tsx: at exactly +/-90 the view is undefined. */
export const MAX_CAMERA_ELEVATION = 89.8

export function snapshotFromCamera(
  position: CameraPoint,
  target: CameraPoint,
  fitDistance: number,
): CameraSnapshot | null {
  const dx = position.x - target.x
  const dy = position.y - target.y
  const dz = position.z - target.z
  const distance = Math.hypot(dx, dy, dz)
  if (!Number.isFinite(distance) || distance <= 0) return null
  return {
    azimuth: (Math.atan2(dx, dz) * 180) / Math.PI,
    elevation: (Math.asin(Math.max(-1, Math.min(1, dy / distance))) * 180) / Math.PI,
    distance,
    fitDistance: Number.isFinite(fitDistance) && fitDistance > 0 ? fitDistance : 0,
  }
}

export function cameraPositionForSnapshot(
  center: CameraPoint,
  fitDistance: number,
  snapshot: CameraSnapshot,
  limits?: { min: number; max: number },
): CameraPoint & { distance: number } {
  /*
   * With a known previous fit the zoom is relative: the same multiple of the new
   * fitted distance. Without one there is nothing to be relative to, so the
   * absolute distance the user was at is carried over instead.
   */
  const base = Number.isFinite(fitDistance) && fitDistance > 0 ? fitDistance : snapshot.distance
  let distance = snapshot.fitDistance > 0 ? base * (snapshot.distance / snapshot.fitDistance) : snapshot.distance
  if (limits) distance = Math.max(limits.min, Math.min(limits.max, distance))

  const azimuth = (snapshot.azimuth * Math.PI) / 180
  const elevation =
    (Math.max(-MAX_CAMERA_ELEVATION, Math.min(MAX_CAMERA_ELEVATION, snapshot.elevation)) * Math.PI) / 180

  return {
    x: center.x + distance * Math.cos(elevation) * Math.sin(azimuth),
    y: center.y + distance * Math.sin(elevation),
    z: center.z + distance * Math.cos(elevation) * Math.cos(azimuth),
    distance,
  }
}
