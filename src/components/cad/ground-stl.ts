import type { BufferGeometry } from 'three'

/** Center the loaded mesh horizontally and place its lowest point on the grid. */
export function groundStl(three: typeof import('three'), geometry: BufferGeometry) {
  geometry.computeBoundingBox()
  const box = geometry.boundingBox
  if (!box || box.isEmpty()) throw new Error('STL has no renderable geometry')

  const center = box.getCenter(new three.Vector3())
  // Rebuild normals from the final positions instead of transforming discarded normals.
  geometry.getAttribute('position').applyMatrix4(
    new three.Matrix4().makeTranslation(-center.x, -box.min.y, -center.z)
  )
  geometry.computeBoundingBox()
  if (geometry.boundingSphere) geometry.computeBoundingSphere()
  geometry.computeVertexNormals()
}
