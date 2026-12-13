import type { BufferGeometry } from 'three'

// Presentation only. Shared vertices do not establish CAD part identity.
const palette = [0x89969d, 0xdf7656, 0xc3c1b6, 0xaab4ba, 0xd0d5d7, 0xb9c5cc]

export function applyStlDisplayColors(three: typeof import('three'), geometry: BufferGeometry) {
  const pos = geometry.getAttribute('position')
  // STLLoader returns non-indexed triangles. Bound the temporary vertex map
  // on large meshes and preserve any embedded material colours.
  if (!pos || geometry.index || geometry.hasAttribute('color') ||
      pos.count > 150000 || pos.count % 3 !== 0) return

  const faces = pos.count / 3
  const parent = Uint32Array.from({ length: faces }, (_, i) => i)
  function root(i: number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const owner = new Map<string, number>()
  for (let i = 0; i < pos.count; i++) {
    const key = `${pos.getX(i)},${pos.getY(i)},${pos.getZ(i)}`
    const face = Math.floor(i / 3)
    const previous = owner.get(key)
    if (previous === undefined) owner.set(key, face)
    else parent[root(face)] = root(previous)
  }

  const bounds = new Map<number, InstanceType<typeof three.Box3>>()
  const point = new three.Vector3()
  for (let i = 0; i < faces; i++) {
    const id = root(i)
    let box = bounds.get(id)
    if (!box) {
      if (bounds.size >= 64) return
      box = new three.Box3()
      bounds.set(id, box)
    }
    for (let j = 0; j < 3; j++) box.expandByPoint(point.fromBufferAttribute(pos, i * 3 + j))
  }
  if (bounds.size < 2) return
  const ranked = Array.from(bounds, ([id, box]) => ({ id, span: box.getSize(point).lengthSq() }))
    .sort((a, b) => b.span - a.span)
  const colors = new Map(ranked.map(({ id }, i) => [id, new three.Color(palette[i % palette.length])]))
  const attribute = new three.Float32BufferAttribute(new Float32Array(pos.count * 3), 3)
  for (let i = 0; i < faces; i++) {
    const color = colors.get(root(i))!
    for (let j = 0; j < 3; j++) attribute.setXYZ(i * 3 + j, color.r, color.g, color.b)
  }
  geometry.setAttribute('color', attribute)
}
