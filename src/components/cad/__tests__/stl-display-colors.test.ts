import { expect, test } from 'bun:test'
import * as THREE from 'three'
import { applyStlDisplayColors } from '../stl-display-colors'

function mesh(vertices: number[]) {
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
}

const triangle = [0, 0, 0, 1, 0, 0, 0, 1, 0]

test('a later joining face merges earlier groups without modifying STL vertices', () => {
  const vertices = [
    ...triangle, 1, 1, 0, 2, 1, 0, 2, 0, 0,
    1, 0, 0, 1, 1, 0, 0, 1, 0,
    4, 0, 0, 4, 1, 0, 5, 0, 0,
  ]
  const geometry = mesh(vertices)
  applyStlDisplayColors(THREE, geometry)
  const colors = geometry.getAttribute('color')
  expect(Array.from(geometry.getAttribute('position').array)).toEqual(vertices)
  expect(colors.getX(0)).toEqual(colors.getX(5))
  expect(colors.getX(0)).toEqual(colors.getX(8))
  expect(colors.getX(0)).not.toEqual(colors.getX(9))
})

test('single surfaces, embedded colors and large meshes keep their original attributes', () => {
  const geometry = mesh(triangle)
  applyStlDisplayColors(THREE, geometry)
  expect(geometry.hasAttribute('color')).toBe(false)
  const original = new THREE.Float32BufferAttribute(triangle, 3)
  geometry.setAttribute('color', original)
  applyStlDisplayColors(THREE, geometry)
  expect(geometry.getAttribute('color')).toBe(original)
  const large = mesh(Array(150003 * 3).fill(0))
  applyStlDisplayColors(THREE, large)
  expect(large.hasAttribute('color')).toBe(false)
})
