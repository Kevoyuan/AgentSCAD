import { expect, test } from 'bun:test'
import { decodeArchive, exactArrayBuffer } from './mesh-bytes'

test('whole mesh buffers are reused and slices exclude neighboring bytes', () => {
  const bytes = new Uint8Array([99, 1, 2, 3, 99])
  expect(exactArrayBuffer(bytes)).toBe(bytes.buffer)
  expect(new Uint8Array(exactArrayBuffer(bytes.subarray(1, 4)))).toEqual(new Uint8Array([1, 2, 3]))
  expect(exactArrayBuffer(bytes.subarray(0, 3)).byteLength).toBe(3)
  expect(exactArrayBuffer(new Uint8Array(new SharedArrayBuffer(2)))).toBeInstanceOf(ArrayBuffer)
})

test('archive decoding preserves binary bytes and rejects malformed input', () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
  expect(decodeArchive(btoa(String.fromCharCode(...bytes)))).toEqual(bytes)
  expect(() => decodeArchive('!')).toThrow()
})
