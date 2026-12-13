import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  BROWSER_CASE_SKILLS_KEY,
  BROWSER_DESIGN_MEMORY_KEY,
  MAX_CASE_SKILL_ROWS,
  MAX_DESIGN_MEMORY_ROWS,
  MAX_IMPORT_BYTES,
  MAX_REPORTED_REJECTIONS,
  exportMemorySnapshot,
  importMemorySnapshot,
  importMemorySnapshotText,
  memorySnapshotFileName,
  serializeMemorySnapshot,
} from '../memory-transfer'

/*
 * Browser design-memory transfer, tested against an in-memory Storage stand-in.
 * Nothing here touches a real browser, a database, a network or a model.
 */

function createStorage(): Storage {
  const rows = new Map<string, string>()
  return {
    getItem: (key: string) => (rows.has(key) ? (rows.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      rows.set(key, String(value))
    },
    removeItem: (key: string) => {
      rows.delete(key)
    },
    clear: () => rows.clear(),
    key: (index: number) => [...rows.keys()][index] ?? null,
    get length() {
      return rows.size
    },
  } as Storage
}

const originalStorage = (globalThis as { localStorage?: Storage }).localStorage

beforeEach(() => {
  ;(globalThis as { localStorage?: Storage }).localStorage = createStorage()
})

afterEach(() => {
  ;(globalThis as { localStorage?: Storage }).localStorage = originalStorage
})

const designRow = (name: string) => ({ name, example: 'width=40' })
const skillRow = (name: string) => ({
  id: 'skill-' + name,
  source: 'job-1',
  name,
  template: 'width={{width}}',
  fields: [{ key: 'width', value: 40, unit: 'mm' }],
})

const stored = (key: string): unknown => JSON.parse(localStorage.getItem(key) ?? 'null')

function seed(design: unknown[], skills: unknown[]) {
  localStorage.setItem(BROWSER_DESIGN_MEMORY_KEY, JSON.stringify(design))
  localStorage.setItem(BROWSER_CASE_SKILLS_KEY, JSON.stringify(skills))
}

describe('browser design memory export', () => {
  test('exports both browser keys, and an empty store exports empty arrays', () => {
    const empty = exportMemorySnapshot()
    expect(empty.schemaVersion).toBe(1)
    expect(empty.kind).toBe('agentscad.memory-bundle')
    expect(empty.browser[BROWSER_DESIGN_MEMORY_KEY]).toEqual([])
    expect(empty.browser[BROWSER_CASE_SKILLS_KEY]).toEqual([])
    expect(Number.isNaN(Date.parse(empty.exportedAt))).toBe(false)

    seed([designRow('bracket')], [skillRow('Bracket')])
    const filled = exportMemorySnapshot()
    expect(filled.browser[BROWSER_DESIGN_MEMORY_KEY]).toEqual([designRow('bracket')])
    expect(filled.browser[BROWSER_CASE_SKILLS_KEY]).toEqual([skillRow('Bracket')])
  })

  test('serializes to file text that parses back to the same snapshot', () => {
    seed([designRow('bracket')], [])
    const text = serializeMemorySnapshot()
    expect(text.endsWith('\n')).toBe(true)
    expect(JSON.parse(text).browser[BROWSER_DESIGN_MEMORY_KEY]).toEqual([designRow('bracket')])
  })

  test('names the file by date', () => {
    expect(memorySnapshotFileName(new Date('2026-12-13T10:00:00.000Z'))).toBe('agentscad-memory-2026-12-13.json')
  })

  test('a damaged localStorage value exports as an empty list instead of throwing', () => {
    localStorage.setItem(BROWSER_DESIGN_MEMORY_KEY, '{not json')
    localStorage.setItem(BROWSER_CASE_SKILLS_KEY, '{"not":"an array"}')
    const snapshot = exportMemorySnapshot()
    expect(snapshot.browser[BROWSER_DESIGN_MEMORY_KEY]).toEqual([])
    expect(snapshot.browser[BROWSER_CASE_SKILLS_KEY]).toEqual([])
  })
})

describe('browser design memory import', () => {
  test('an export round-trips through import', () => {
    seed([designRow('bracket'), designRow('gear')], [skillRow('Bracket')])
    const snapshot = exportMemorySnapshot()
    localStorage.clear()

    const result = importMemorySnapshot(snapshot)
    expect(result).toEqual({ designMemory: 2, caseSkills: 1, rejected: [] })
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('bracket'), designRow('gear')])
    expect(stored(BROWSER_CASE_SKILLS_KEY)).toEqual([skillRow('Bracket')])
  })

  test('a headless memory.export bundle loads here', () => {
    const bundle = {
      schemaVersion: 1,
      kind: 'agentscad.memory-bundle',
      exportedAt: '2026-12-01T00:00:00.000Z',
      designMemory: { entries: [{ id: 'dm-1', name: 'bracket', example: 'width=40' }] },
      caseSkills: { skills: [skillRow('Bracket')] },
      browser: {
        [BROWSER_DESIGN_MEMORY_KEY]: [designRow('bracket')],
        [BROWSER_CASE_SKILLS_KEY]: [skillRow('Bracket')],
      },
    }
    const result = importMemorySnapshot(bundle)
    expect(result.designMemory).toBe(1)
    expect(result.caseSkills).toBe(1)
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('bracket')])
  })

  test('a raw browser snapshot with the keys at the top level loads', () => {
    const result = importMemorySnapshot({
      [BROWSER_DESIGN_MEMORY_KEY]: [designRow('pipe')],
      [BROWSER_CASE_SKILLS_KEY]: [],
    })
    expect(result).toEqual({ designMemory: 1, caseSkills: 0, rejected: [] })
  })

  test('only the keys the file carries are written', () => {
    seed([designRow('keep me')], [skillRow('Keep me')])
    const result = importMemorySnapshot({ browser: { [BROWSER_CASE_SKILLS_KEY]: [skillRow('New')] } })
    expect(result.designMemory).toBe(0)
    expect(result.caseSkills).toBe(1)
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('keep me')])
    expect(stored(BROWSER_CASE_SKILLS_KEY)).toEqual([skillRow('New')])
  })

  test('a document that is not a memory snapshot is refused and nothing is written', () => {
    seed([designRow('bracket')], [skillRow('Bracket')])
    for (const document of [null, undefined, 42, 'text', [], { hello: 'world' }, { browser: {} }, { browser: { other: [] } }]) {
      expect(() => importMemorySnapshot(document)).toThrow('Not an AgentSCAD memory snapshot')
    }
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('bracket')])
    expect(stored(BROWSER_CASE_SKILLS_KEY)).toEqual([skillRow('Bracket')])
  })

  test('a non-array row collection is refused before anything is written', () => {
    seed([designRow('bracket')], [skillRow('Bracket')])
    expect(() =>
      importMemorySnapshot({
        browser: { [BROWSER_DESIGN_MEMORY_KEY]: { name: 'x' }, [BROWSER_CASE_SKILLS_KEY]: [skillRow('New')] },
      }),
    ).toThrow('Snapshot rows must be arrays')
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('bracket')])
    expect(stored(BROWSER_CASE_SKILLS_KEY)).toEqual([skillRow('Bracket')])
  })

  test('unusable rows are dropped and reported while valid rows are kept', () => {
    const result = importMemorySnapshot({
      browser: {
        [BROWSER_DESIGN_MEMORY_KEY]: [
          designRow('valid'),
          { name: 42, example: 'broken' },
          { name: 'no example' },
          { name: '', example: 'empty name' },
          { name: 'too long', example: 'x'.repeat(5001) },
          'not an object',
          null,
        ],
        [BROWSER_CASE_SKILLS_KEY]: [
          skillRow('Valid'),
          { name: 'No fields', template: 'width={{width}}' },
          { name: 'Bad field', template: 'width={{width}}', fields: [{ key: 'width', value: 'forty' }] },
          { name: 'Too many fields', template: 'x', fields: Array.from({ length: 65 }, (_, i) => ({ key: 'k' + i, value: 1 })) },
          { name: 'Bad unit', template: 'x', fields: [{ key: 'width', value: 1, unit: 'x'.repeat(17) }] },
        ],
      },
    })

    expect(result.designMemory).toBe(1)
    expect(result.caseSkills).toBe(1)
    expect(result.rejected).toHaveLength(10)
    expect(result.rejected[0]).toContain('design memory row 2')
    expect(result.rejected.some((reason) => reason.includes('case skill row 2'))).toBe(true)
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('valid')])
    expect(stored(BROWSER_CASE_SKILLS_KEY)).toEqual([skillRow('Valid')])
  })

  test('a field may carry a boolean, an omitted unit and its own extra keys', () => {
    const row = {
      name: 'Flags',
      template: 'wall={{wall}}',
      fields: [{ key: 'wall', value: 2.5 }, { key: 'draft', value: true, unit: '', kind: 'toggle', editable: false }],
    }
    const result = importMemorySnapshot({ browser: { [BROWSER_CASE_SKILLS_KEY]: [row] } })
    expect(result.caseSkills).toBe(1)
    expect(result.rejected).toEqual([])
    expect(stored(BROWSER_CASE_SKILLS_KEY)).toEqual([row])
  })

  test('the caps are applied and the overflow is reported', () => {
    const design = Array.from({ length: MAX_DESIGN_MEMORY_ROWS + 3 }, (_, i) => designRow('row-' + i))
    const skills = Array.from({ length: MAX_CASE_SKILL_ROWS + 2 }, (_, i) => skillRow('skill-' + i))
    const result = importMemorySnapshot({
      browser: { [BROWSER_DESIGN_MEMORY_KEY]: design, [BROWSER_CASE_SKILLS_KEY]: skills },
    })
    expect(result.designMemory).toBe(MAX_DESIGN_MEMORY_ROWS)
    expect(result.caseSkills).toBe(MAX_CASE_SKILL_ROWS)
    expect(result.rejected.some((reason) => reason.includes('exceeded the cap of ' + MAX_DESIGN_MEMORY_ROWS))).toBe(true)
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toHaveLength(MAX_DESIGN_MEMORY_ROWS)
    expect(stored(BROWSER_CASE_SKILLS_KEY)).toHaveLength(MAX_CASE_SKILL_ROWS)
  })

  test('the rejection report is bounded', () => {
    const broken = Array.from({ length: 40 }, () => ({ name: 1 }))
    const result = importMemorySnapshot({ browser: { [BROWSER_DESIGN_MEMORY_KEY]: broken } })
    expect(result.designMemory).toBe(0)
    expect(result.rejected).toHaveLength(MAX_REPORTED_REJECTIONS)
  })
})

describe('browser design memory import from file text', () => {
  test('valid text imports', () => {
    const text = JSON.stringify({ browser: { [BROWSER_DESIGN_MEMORY_KEY]: [designRow('bracket')] } })
    expect(importMemorySnapshotText(text).designMemory).toBe(1)
  })

  test('text that is not JSON is refused and nothing is written', () => {
    seed([designRow('bracket')], [])
    expect(() => importMemorySnapshotText('{not json')).toThrow('The memory file is not valid JSON')
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('bracket')])
  })

  test('a document over the byte cap is refused and nothing is written', () => {
    seed([designRow('bracket')], [])
    const oversized = JSON.stringify({
      browser: { [BROWSER_DESIGN_MEMORY_KEY]: [{ name: 'x', example: 'y'.repeat(MAX_IMPORT_BYTES) }] },
    })
    expect(oversized.length).toBeGreaterThan(MAX_IMPORT_BYTES)
    expect(() => importMemorySnapshotText(oversized)).toThrow('larger than ' + MAX_IMPORT_BYTES + ' bytes')
    expect(stored(BROWSER_DESIGN_MEMORY_KEY)).toEqual([designRow('bracket')])
  })
})
