import { expect, test } from 'bun:test'
import fs from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nContext } from '@/components/i18n-provider'
import { createTranslator } from '@/lib/i18n'
import chineseMessages from '@/lib/i18n/zh-CN.json'
import { MemoryTransferPanel } from '../MemoryTransferPanel'

/*
 * The design-memory controls in Settings -> Data.
 *
 * The panel is rendered on the server (no portal, no browser) in both
 * interface languages, and the Settings wiring is asserted on the sheet's own
 * source, because the sheet itself renders through a Radix portal that a
 * static render cannot open.
 */

const source = (relative: string) =>
  fs.readFileSync(new URL(relative, import.meta.url), 'utf8')

const panelSource = source('../MemoryTransferPanel.tsx')
const sheetSource = source('../SettingsSheet.tsx')

const english = renderToStaticMarkup(
  <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
    <MemoryTransferPanel />
  </I18nContext.Provider>,
)

const chinese = renderToStaticMarkup(
  <I18nContext.Provider value={{ locale: 'zh-CN', setLocale() {}, t: createTranslator('zh-CN') }}>
    <MemoryTransferPanel />
  </I18nContext.Provider>,
)

test('the panel offers an explicit export and an explicit import', () => {
  expect(english).toContain('Design memory')
  expect(english).toContain('Export design memory')
  expect(english).toContain('Import design memory')
  expect(english).toContain('type="file"')
  expect(english).toContain('accept="application/json,.json"')
  expect(english).toContain('aria-label="Choose a memory file"')
})

test('the panel states what export writes and what import replaces', () => {
  expect(english).toContain('Nothing is uploaded anywhere')
  expect(english).toContain('Importing replaces the design references and case skills in this browser')
  expect(english).toContain('Export first if you want to keep what is here.')
})

test('every label the panel uses exists in the Chinese catalog and renders in Chinese', () => {
  /* Only real calls: the lookbehind keeps createElement('a') out of the list. */
  const keys = [...panelSource.matchAll(/(?<![A-Za-z0-9_$.])t\('((?:[^'\\]|\\.)*)'/g)].map((match) => match[1])
  expect(keys.length).toBeGreaterThanOrEqual(10)

  const catalog = chineseMessages as Record<string, string>
  const translated = createTranslator('zh-CN')
  /* Rendered labels must appear in the Chinese markup. Toast-only strings are
     checked through the translator, because a static render never calls them. */
  const visible = new Set([
    'Design memory',
    'Export design memory',
    'Import design memory',
    'Choose a memory file',
    'Design references and case skills saved in this browser, as one JSON file. Nothing is uploaded anywhere — the file is written straight to your downloads.',
    'Importing replaces the design references and case skills in this browser with the file you choose. Export first if you want to keep what is here.',
  ])
  for (const key of keys) {
    expect(Object.prototype.hasOwnProperty.call(catalog, key)).toBe(true)
    expect(catalog[key].length).toBeGreaterThan(0)
    expect(translated(key, { 0: 2, 1: 3 })).not.toBe(key)
    if (visible.has(key)) expect(chinese).toContain(catalog[key])
  }

  expect(chinese).toContain('设计记忆')
  expect(chinese).toContain('导出设计记忆')
  expect(chinese).toContain('导入设计记忆')
  expect(chinese).not.toContain('Export design memory')
  expect(chinese).not.toContain('Import design memory')
})

test('Settings -> Data renders the panel and keeps its own controls', () => {
  expect(sheetSource).toContain("import { MemoryTransferPanel } from './MemoryTransferPanel'")
  expect(sheetSource).toContain('<MemoryTransferPanel />')
  expect(sheetSource).toContain('Export all workspace data')
  expect(sheetSource).toContain('Clear rebuild memory')

  const dataTab = sheetSource.indexOf('value="data"')
  const panel = sheetSource.indexOf('<MemoryTransferPanel />')
  expect(dataTab).toBeGreaterThan(-1)
  expect(panel).toBeGreaterThan(dataTab)
  expect(sheetSource.slice(dataTab, panel)).toContain('Workspace data')
})

test('the panel reads its rules from memory-transfer rather than repeating them', () => {
  expect(panelSource).toContain("from './memory-transfer'")
  expect(panelSource).toContain('importMemorySnapshotText')
  expect(panelSource).toContain('serializeMemorySnapshot')
  /* The panel may name localStorage in a comment; it must never read or write it. */
  expect(panelSource).not.toContain('localStorage.getItem')
  expect(panelSource).not.toContain('localStorage.setItem')
  expect(panelSource).not.toContain('localStorage.removeItem')
})
