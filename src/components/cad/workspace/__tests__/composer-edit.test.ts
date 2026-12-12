import { expect, test } from 'bun:test'
import { extractParameterDefsFromScad } from '@/lib/tools/scad-parameter-extractor'
import { composerEdit } from '../composer-edit'

test('explicit edits target one editable parameter and respect units, range and step', () => {
  const params = extractParameterDefsFromScad('diameter = 40; // [10:2:80]\nheight = 20;')
  for (const text of ['把直径改成 60mm', '将直径修改为60毫米', 'Set diameter to 60 mm', 'diameter = 60']) {
    expect(composerEdit(text, params)).toMatchObject({ key: 'diameter', value: 60 })
  }
  for (const text of ['直径改成60cm', '直径改成61mm', '直径改成100mm', '孔径改成4mm']) {
    expect(composerEdit(text, params)?.error).toBeTruthy()
  }
  expect(composerEdit('diameter=60', [...params, ...params])?.error).toBeTruthy()
  expect(composerEdit('diameter=60', params.map(p => ({ ...p, editable: false })))?.error).toBeTruthy()
  expect(composerEdit('create cylinder diameter=60', params)).toBeNull()
  expect(composerEdit('创建直径为 60mm 的圆柱', params)).toBeNull()
})
