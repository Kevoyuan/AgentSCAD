import { expect, test } from 'bun:test'
import { composerIntent } from '../composer-intent'

test('inspection and repair commands are distinct from questions and design descriptions', () => {
  expect(composerIntent('检查模型')).toBe('check')
  expect(composerIntent('请修复模型')).toBe('repair')
  expect(composerIntent('如何修复模型？')).toBe('ask')
  expect(composerIntent('make a repair bracket')).toBe('design')
  expect(composerIntent('把高度改成20mm')).toBe('design')
})
