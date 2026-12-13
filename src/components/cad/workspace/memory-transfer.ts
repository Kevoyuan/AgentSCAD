'use client'

/**
 * Explicit browser import and export of design memory and case skills.
 *
 * The browser keeps its own localStorage copy; nothing is uploaded anywhere.
 * These helpers move data between that copy and a file, in the same shape
 * `memory.export` writes headlessly, so a headless export can be loaded here
 * and this export can be imported by `memory.import`.
 *
 * Import is a *replacement* of the browser copy, and it is explicit about it:
 * every row is validated before a single key is written, a document that is not
 * a memory snapshot is refused outright, and unusable rows are dropped and
 * reported instead of being half-written into storage.
 */

/** The two localStorage keys the workspace already uses (see design-memory.ts). */
export const BROWSER_DESIGN_MEMORY_KEY = 'agentscad.rebuild-memory.v1'
export const BROWSER_CASE_SKILLS_KEY = 'agentscad.case-skills.v1'

/*
 * The same caps the headless store applies in src/lib/core/knowledge/memory.ts,
 * so a file written here round-trips through memory.import without loss and a
 * file written by memory.export loads here without being trimmed.
 */
export const MAX_DESIGN_MEMORY_ROWS = 30
export const MAX_CASE_SKILL_ROWS = 200
export const MAX_BRIEF_CHARS = 5000
export const MAX_NAME_CHARS = 100
export const MAX_SKILL_NAME_CHARS = 80
export const MAX_FIELD_KEY_CHARS = 64
export const MAX_FIELD_UNIT_CHARS = 16
export const MAX_FIELDS = 64
export const MAX_IMPORT_BYTES = 1_000_000
/** Bounded rejection report: enough to act on, never a dump of the whole file. */
export const MAX_REPORTED_REJECTIONS = 20

export interface BrowserMemorySnapshot {
  schemaVersion: 1
  kind: 'agentscad.memory-bundle'
  exportedAt: string
  browser: Record<string, unknown>
}

export interface BrowserMemoryImportResult {
  /** Rows written to the design-memory key; 0 when the file carries no such key. */
  designMemory: number
  /** Rows written to the case-skills key; 0 when the file carries no such key. */
  caseSkills: number
  /** Bounded, human-readable reasons for every row that was not imported. */
  rejected: string[]
}

type Row = Record<string, unknown>

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A non-empty string inside the cap; anything else is unusable. */
function usableText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

/** Current localStorage contents as a downloadable snapshot. */
export function exportMemorySnapshot(): BrowserMemorySnapshot {
  const read = (key: string): unknown[] => {
    try {
      const raw = localStorage.getItem(key)
      const parsed: unknown = raw === null ? [] : JSON.parse(raw)
      /* Only rows survive: a key holding an object would export a file that
         import has to refuse, which is worse than exporting an empty list. */
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return {
    schemaVersion: 1,
    kind: 'agentscad.memory-bundle',
    exportedAt: new Date().toISOString(),
    browser: {
      [BROWSER_DESIGN_MEMORY_KEY]: read(BROWSER_DESIGN_MEMORY_KEY),
      [BROWSER_CASE_SKILLS_KEY]: read(BROWSER_CASE_SKILLS_KEY),
    },
  }
}

/** The snapshot as file text, byte-for-byte what the download writes. */
export function serializeMemorySnapshot(): string {
  return JSON.stringify(exportMemorySnapshot(), null, 2) + '\n'
}

export function memorySnapshotFileName(now: Date = new Date()): string {
  return `agentscad-memory-${now.toISOString().slice(0, 10)}.json`
}

function designRowProblem(row: unknown): string | undefined {
  if (!isRow(row)) return 'a design memory row is not an object'
  if (!usableText(row.name, MAX_NAME_CHARS)) return 'a design memory row has no usable name'
  if (!usableText(row.example, MAX_BRIEF_CHARS)) return 'a design memory row has no usable example'
  return undefined
}

function fieldProblem(field: unknown): string | undefined {
  if (!isRow(field)) return 'a field is not an object'
  if (!usableText(field.key, MAX_FIELD_KEY_CHARS)) return 'a field has no usable key'
  const value = field.value
  if (typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'boolean') {
    return 'a field value is neither a finite number nor a boolean'
  }
  if (field.unit !== undefined && (typeof field.unit !== 'string' || field.unit.length > MAX_FIELD_UNIT_CHARS)) {
    return 'a field unit is not a short string'
  }
  return undefined
}

function skillRowProblem(row: unknown): string | undefined {
  if (!isRow(row)) return 'a case skill row is not an object'
  if (!usableText(row.name, MAX_SKILL_NAME_CHARS)) return 'a case skill row has no usable name'
  if (!usableText(row.template, MAX_BRIEF_CHARS)) return 'a case skill row has no usable template'
  if (!Array.isArray(row.fields) || row.fields.length > MAX_FIELDS) {
    return `a case skill row has no fields array of at most ${MAX_FIELDS} fields`
  }
  for (const field of row.fields) {
    const problem = fieldProblem(field)
    if (problem) return problem
  }
  return undefined
}

/**
 * The block that carries the two keys. A headless `memory.export` bundle and a
 * browser export both nest it under `browser`; a raw browser snapshot carries
 * the two keys at the top level. Anything else is refused.
 */
function readBrowserBlock(snapshot: unknown): Row {
  if (!isRow(snapshot)) throw Error('Not an AgentSCAD memory snapshot')
  const nested = snapshot.browser
  const block = isRow(nested) ? nested : snapshot
  const carriesDesign = BROWSER_DESIGN_MEMORY_KEY in block
  const carriesSkills = BROWSER_CASE_SKILLS_KEY in block
  if (!carriesDesign && !carriesSkills) throw Error('Not an AgentSCAD memory snapshot')
  return block
}

/**
 * Validated rows for one key, capped. Nothing is written here: an unusable
 * document fails before the first `setItem`.
 */
function collectRows(
  raw: unknown,
  problem: (row: unknown) => string | undefined,
  cap: number,
  label: string,
  rejected: string[],
): unknown[] {
  if (!Array.isArray(raw)) throw Error('Snapshot rows must be arrays')
  const kept: unknown[] = []
  raw.forEach((row, index) => {
    const reason = problem(row)
    if (reason) rejected.push(`${label} row ${index + 1} was not imported: ${reason}`)
    else kept.push(row)
  })
  if (kept.length > cap) {
    rejected.push(`${kept.length - cap} ${label} row(s) exceeded the cap of ${cap} and were not imported`)
    kept.length = cap
  }
  return kept
}

/**
 * Replace the browser copy with a snapshot. A headless bundle carries the same
 * two keys under `browser`, so both directions use one format. Only the keys
 * the file actually carries are written; a key it omits is left untouched.
 */
export function importMemorySnapshot(snapshot: unknown): BrowserMemoryImportResult {
  const block = readBrowserBlock(snapshot)
  const carriesDesign = BROWSER_DESIGN_MEMORY_KEY in block
  const carriesSkills = BROWSER_CASE_SKILLS_KEY in block
  const rejected: string[] = []

  const designRows = carriesDesign
    ? collectRows(block[BROWSER_DESIGN_MEMORY_KEY], designRowProblem, MAX_DESIGN_MEMORY_ROWS, 'design memory', rejected)
    : []
  const skillRows = carriesSkills
    ? collectRows(block[BROWSER_CASE_SKILLS_KEY], skillRowProblem, MAX_CASE_SKILL_ROWS, 'case skill', rejected)
    : []

  if (carriesDesign) localStorage.setItem(BROWSER_DESIGN_MEMORY_KEY, JSON.stringify(designRows))
  if (carriesSkills) localStorage.setItem(BROWSER_CASE_SKILLS_KEY, JSON.stringify(skillRows))

  return {
    designMemory: designRows.length,
    caseSkills: skillRows.length,
    rejected: rejected.slice(0, MAX_REPORTED_REJECTIONS),
  }
}

/**
 * Import from file text. The byte cap is enforced here as well as on the file
 * itself, so a pasted or streamed document cannot bypass it.
 */
export function importMemorySnapshotText(text: string): BrowserMemoryImportResult {
  if (text.length > MAX_IMPORT_BYTES) {
    throw Error(`The memory file is larger than ${MAX_IMPORT_BYTES} bytes`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw Error('The memory file is not valid JSON')
  }
  return importMemorySnapshot(parsed)
}
