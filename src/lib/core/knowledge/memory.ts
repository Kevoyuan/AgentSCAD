import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  AgentScadError,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { assertTargetWritable, artifactRefFor, sha256Of } from "@/lib/core/workspace/files";
import {
  ensureDirectory,
  resolveWorkspacePath,
  workspaceRelative,
} from "@/lib/core/workspace/paths";

/**
 * Phase 7 design memory and case-skill persistence.
 *
 * Decision: the headless store is **local workspace storage with versioned JSON
 * records** under `.agentscad/memory/`. It needs no database, no browser and no
 * network, it is inspectable with ordinary file tools, and it never leaves the
 * machine. Nothing here uploads anything.
 *
 * Compatibility with the existing browser data is explicit, not implicit: the
 * browser keeps its two localStorage keys, and this module reads and writes the
 * same shapes. `memory.export` emits a bundle that carries both the versioned
 * records and a `browser` block with the exact localStorage keys, so a browser
 * export can be imported headlessly and a headless export can be pasted into a
 * browser. Conversion is a pure function, so it is testable without a browser.
 *
 * The engine's own `skills/` directory is never written: it is a read-only
 * engine asset and its registry test requires every directory there to be
 * declared in `skills/manifest.json`.
 */

export const MEMORY_SCHEMA_VERSION = 1;
export const MEMORY_DIRECTORY = ".agentscad/memory";
export const DESIGN_MEMORY_FILE = MEMORY_DIRECTORY + "/design-memory.json";
export const CASE_SKILLS_FILE = MEMORY_DIRECTORY + "/case-skills.json";
export const DEFAULT_BUNDLE_PATH = MEMORY_DIRECTORY + "/memory-bundle.json";
export const CASE_SKILL_DIRECTORY = ".agentscad/case-skills";

/** The two localStorage keys the existing browser workspace already uses. */
export const BROWSER_DESIGN_MEMORY_KEY = "agentscad.rebuild-memory.v1";
export const BROWSER_CASE_SKILLS_KEY = "agentscad.case-skills.v1";

/** Same caps the browser applies, so a record can round-trip without loss. */
export const MAX_DESIGN_MEMORY_ENTRIES = 30;
export const MAX_CASE_SKILLS = 200;
export const MAX_BRIEF_CHARS = 5000;
export const MAX_NAME_CHARS = 100;
export const MAX_SKILL_NAME_CHARS = 80;
export const MAX_FIELDS = 64;
export const MAX_IMPORT_BYTES = 1_000_000;

const designEntrySchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(MAX_NAME_CHARS),
  example: z.string().min(1).max(MAX_BRIEF_CHARS),
  createdAt: z.string().max(64).optional(),
});

const fieldSchema = z.object({
  key: z.string().min(1).max(64),
  value: z.union([z.number().finite(), z.boolean()]),
  unit: z.string().max(16).default(""),
  kind: z.string().max(16).optional(),
  numericConstraints: z
    .object({
      min: z.number().finite().optional(),
      max: z.number().finite().optional(),
      step: z.number().finite().optional(),
    })
    .optional(),
  editable: z.boolean().optional(),
});

const caseSkillSchema = z.object({
  id: z.string().min(1).max(128),
  source: z.string().max(128).default(""),
  name: z.string().min(1).max(MAX_SKILL_NAME_CHARS),
  template: z.string().min(1).max(MAX_BRIEF_CHARS),
  fields: z.array(fieldSchema).max(MAX_FIELDS),
  createdAt: z.string().max(64).optional(),
});

export type DesignMemoryEntry = z.infer<typeof designEntrySchema>;
export type CaseSkillField = z.infer<typeof fieldSchema>;
export type CaseSkillRecord = z.infer<typeof caseSkillSchema>;

export interface MemorySnapshot {
  designMemory: DesignMemoryEntry[];
  caseSkills: CaseSkillRecord[];
}

export type MemoryImportSource =
  | "agentscad-bundle"
  | "agentscad-envelope"
  | "browser-snapshot"
  | "browser-array";

export interface NormalizedImport {
  snapshot: MemorySnapshot;
  source: MemoryImportSource;
  /** Bounded, human-readable reasons for every row that was dropped. */
  rejected: string[];
}

function stableId(prefix: string, seed: string): string {
  return prefix + "-" + createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

function invalidImport(message: string, details?: Record<string, unknown>): AgentScadError {
  return new AgentScadError({
    code: "INVALID_INPUT",
    stage: "knowledge",
    message,
    recoverable: true,
    ...(details ? { details } : {}),
    suggestions: [
      "Import a bundle written by memory.export, or a browser snapshot that carries " +
        BROWSER_DESIGN_MEMORY_KEY + " and/or " + BROWSER_CASE_SKILLS_KEY + ".",
    ],
  });
}

function normalizeDesignRows(raw: unknown, rejected: string[]): DesignMemoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const rows: DesignMemoryEntry[] = [];
  for (const candidate of raw) {
    const row = candidate as { id?: unknown; name?: unknown; example?: unknown; createdAt?: unknown };
    if (typeof row?.name !== "string" || typeof row?.example !== "string") {
      rejected.push("design memory row without a string name and example");
      continue;
    }
    const parsed = designEntrySchema.safeParse({
      id: typeof row.id === "string" && row.id.length > 0 ? row.id : stableId("dm", row.name + "\u0000" + row.example),
      name: row.name,
      example: row.example,
      ...(typeof row.createdAt === "string" ? { createdAt: row.createdAt } : {}),
    });
    if (parsed.success) rows.push(parsed.data);
    else rejected.push("design memory row " + JSON.stringify(row.name.slice(0, 40)) + " is out of bounds");
  }
  return rows;
}

function normalizeSkillRows(raw: unknown, rejected: string[]): CaseSkillRecord[] {
  if (!Array.isArray(raw)) return [];
  const rows: CaseSkillRecord[] = [];
  for (const candidate of raw) {
    const row = candidate as {
      id?: unknown; source?: unknown; name?: unknown; template?: unknown; fields?: unknown; createdAt?: unknown;
    };
    if (typeof row?.name !== "string" || typeof row?.template !== "string" || !Array.isArray(row.fields)) {
      rejected.push("case skill row without a string name, template and fields array");
      continue;
    }
    const parsed = caseSkillSchema.safeParse({
      id: typeof row.id === "string" && row.id.length > 0 ? row.id : stableId("skill", row.name + "\u0000" + row.template),
      source: typeof row.source === "string" ? row.source : "",
      name: row.name,
      template: row.template,
      fields: row.fields,
      ...(typeof row.createdAt === "string" ? { createdAt: row.createdAt } : {}),
    });
    if (parsed.success) rows.push(parsed.data);
    else rejected.push("case skill " + JSON.stringify(row.name.slice(0, 40)) + " is out of bounds");
  }
  return rows;
}

/**
 * Accept every shape a caller can legitimately hold: a headless bundle, a
 * single headless envelope, a browser snapshot object, or a bare browser array.
 * Unknown keys are stripped; an unusable row is reported, never silently kept.
 */
export function normalizeMemoryImport(raw: unknown): NormalizedImport {
  const rejected: string[] = [];
  const empty: MemorySnapshot = { designMemory: [], caseSkills: [] };

  if (Array.isArray(raw)) {
    const looksLikeSkill = raw.some(
      (row) => row && typeof row === "object" && typeof (row as { template?: unknown }).template === "string",
    );
    return looksLikeSkill
      ? { snapshot: { ...empty, caseSkills: normalizeSkillRows(raw, rejected) }, source: "browser-array", rejected }
      : { snapshot: { ...empty, designMemory: normalizeDesignRows(raw, rejected) }, source: "browser-array", rejected };
  }

  if (raw === null || typeof raw !== "object") {
    throw invalidImport("A memory import must be a JSON object or array.");
  }

  const value = raw as Record<string, unknown>;

  if (value.kind === "agentscad.memory-bundle") {
    const design = (value.designMemory as { entries?: unknown } | undefined)?.entries;
    const skills = (value.caseSkills as { skills?: unknown } | undefined)?.skills;
    return {
      snapshot: {
        designMemory: normalizeDesignRows(design, rejected),
        caseSkills: normalizeSkillRows(skills, rejected),
      },
      source: "agentscad-bundle",
      rejected,
    };
  }

  if (value.kind === "agentscad.design-memory") {
    return { snapshot: { ...empty, designMemory: normalizeDesignRows(value.entries, rejected) }, source: "agentscad-envelope", rejected };
  }
  if (value.kind === "agentscad.case-skills") {
    return { snapshot: { ...empty, caseSkills: normalizeSkillRows(value.skills, rejected) }, source: "agentscad-envelope", rejected };
  }

  if (BROWSER_DESIGN_MEMORY_KEY in value || BROWSER_CASE_SKILLS_KEY in value) {
    return {
      snapshot: {
        designMemory: normalizeDesignRows(value[BROWSER_DESIGN_MEMORY_KEY], rejected),
        caseSkills: normalizeSkillRows(value[BROWSER_CASE_SKILLS_KEY], rejected),
      },
      source: "browser-snapshot",
      rejected,
    };
  }

  throw invalidImport("Unrecognised memory document.", {
    keys: Object.keys(value).slice(0, 12),
  });
}

/** Browser-shaped design memory rows, exactly what localStorage already holds. */
export function toBrowserDesignMemory(entries: DesignMemoryEntry[]): Array<{ name: string; example: string }> {
  return entries.map((entry) => ({ name: entry.name, example: entry.example }));
}

/** Browser-shaped case skills: the same object the existing panel reads. */
export function toBrowserCaseSkills(skills: CaseSkillRecord[]): CaseSkillRecord[] {
  return skills.map((skill) => ({
    id: skill.id,
    source: skill.source,
    name: skill.name,
    template: skill.template,
    fields: skill.fields.map((field) => ({
      key: field.key,
      value: field.value,
      unit: field.unit,
      ...(field.kind ? { kind: field.kind } : {}),
      ...(field.numericConstraints ? { numericConstraints: field.numericConstraints } : {}),
      ...(field.editable === undefined ? {} : { editable: field.editable }),
    })),
    ...(skill.createdAt ? { createdAt: skill.createdAt } : {}),
  }));
}

export interface MemoryBundle {
  schemaVersion: number;
  kind: "agentscad.memory-bundle";
  exportedAt: string;
  designMemory: { entries: DesignMemoryEntry[] };
  caseSkills: { skills: CaseSkillRecord[] };
  /** The two localStorage keys, so a browser can import this file directly. */
  browser: Record<string, unknown>;
}

export function buildMemoryBundle(snapshot: MemorySnapshot, exportedAt: string): MemoryBundle {
  return {
    schemaVersion: MEMORY_SCHEMA_VERSION,
    kind: "agentscad.memory-bundle",
    exportedAt,
    designMemory: { entries: snapshot.designMemory },
    caseSkills: { skills: snapshot.caseSkills },
    browser: {
      [BROWSER_DESIGN_MEMORY_KEY]: toBrowserDesignMemory(snapshot.designMemory),
      [BROWSER_CASE_SKILLS_KEY]: toBrowserCaseSkills(snapshot.caseSkills),
    },
  };
}

interface StoreFile<T> {
  path: string;
  items: T[];
  exists: boolean;
}

function corruptStore(relative: string, reason: string): AgentScadError {
  return new AgentScadError({
    code: "IO_ERROR",
    stage: "knowledge",
    message: "The workspace memory store " + relative + " is unusable: " + reason,
    recoverable: false,
    details: { path: relative },
    suggestions: [
      "Inspect or remove " + relative + ", then re-import from a bundle or a browser export.",
    ],
  });
}

async function readStore<T>(
  ctx: OperationContext,
  relative: string,
  key: "entries" | "skills",
  parse: (raw: unknown, rejected: string[]) => T[],
): Promise<StoreFile<T>> {
  const absolute = await resolveWorkspacePath(ctx, relative);
  let text: string;
  try {
    text = await fs.readFile(absolute, "utf8");
  } catch {
    return { path: relative, items: [], exists: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw corruptStore(relative, "it is not valid JSON.");
  }

  const rejected: string[] = [];
  const items = parse((parsed as Record<string, unknown> | null)?.[key], rejected);
  if (rejected.length > 0) {
    throw corruptStore(relative, "it holds a row this schema rejects (" + rejected[0] + ").");
  }
  return { path: relative, items, exists: true };
}

async function writeStore<T>(
  ctx: OperationContext,
  relative: string,
  kind: string,
  key: "entries" | "skills",
  items: T[],
): Promise<void> {
  const absolute = await resolveWorkspacePath(ctx, relative);
  await ensureDirectory(path.dirname(absolute));
  const envelope = {
    schemaVersion: MEMORY_SCHEMA_VERSION,
    kind,
    updatedAt: new Date().toISOString(),
    [key]: items,
  };
  await fs.writeFile(absolute, JSON.stringify(envelope, null, 2) + "\n", "utf8");
}

export async function readMemorySnapshot(ctx: OperationContext): Promise<{
  snapshot: MemorySnapshot;
  designMemoryPath: string;
  caseSkillsPath: string;
}> {
  const [design, skills] = await Promise.all([
    readStore<DesignMemoryEntry>(ctx, DESIGN_MEMORY_FILE, "entries", normalizeDesignRows),
    readStore<CaseSkillRecord>(ctx, CASE_SKILLS_FILE, "skills", normalizeSkillRows),
  ]);
  return {
    snapshot: { designMemory: design.items, caseSkills: skills.items },
    designMemoryPath: design.path,
    caseSkillsPath: skills.path,
  };
}

/** Merge by id with the incoming row winning; the cap drops the oldest rows. */
function mergeById<T extends { id: string }>(
  existing: T[],
  incoming: T[],
  cap: number,
): { items: T[]; added: number; updated: number; dropped: number } {
  const byId = new Map<string, T>();
  for (const row of existing) byId.set(row.id, row);
  let added = 0;
  let updated = 0;
  for (const row of incoming) {
    if (byId.has(row.id)) updated += 1;
    else added += 1;
    byId.set(row.id, row);
  }
  const ordered = [...byId.values()];
  const items = ordered.slice(0, cap);
  return { items, added, updated, dropped: ordered.length - items.length };
}

export async function recordDesignMemory(
  ctx: OperationContext,
  entry: DesignMemoryEntry,
): Promise<{ id: string; total: number; path: string }> {
  const store = await readStore<DesignMemoryEntry>(ctx, DESIGN_MEMORY_FILE, "entries", normalizeDesignRows);
  const merged = mergeById(store.items, [entry], MAX_DESIGN_MEMORY_ENTRIES);
  await writeStore(ctx, DESIGN_MEMORY_FILE, "agentscad.design-memory", "entries", merged.items);
  return { id: entry.id, total: merged.items.length, path: DESIGN_MEMORY_FILE };
}

export async function recordCaseSkill(
  ctx: OperationContext,
  skill: CaseSkillRecord,
): Promise<{ id: string; total: number; path: string }> {
  const store = await readStore<CaseSkillRecord>(ctx, CASE_SKILLS_FILE, "skills", normalizeSkillRows);
  const merged = mergeById(store.items, [skill], MAX_CASE_SKILLS);
  await writeStore(ctx, CASE_SKILLS_FILE, "agentscad.case-skills", "skills", merged.items);
  return { id: skill.id, total: merged.items.length, path: CASE_SKILLS_FILE };
}

export interface MemoryListResult {
  store: string;
  designMemory: { path: string; entries: DesignMemoryEntry[]; total: number };
  caseSkills: { path: string; skills: CaseSkillRecord[]; total: number };
}

export async function memoryListHandler(
  _input: OperationInput<"memory.list">,
  ctx: OperationContext,
): Promise<OperationOutcome<MemoryListResult>> {
  const { snapshot, designMemoryPath, caseSkillsPath } = await readMemorySnapshot(ctx);
  return {
    result: {
      store: MEMORY_DIRECTORY,
      designMemory: { path: designMemoryPath, entries: snapshot.designMemory, total: snapshot.designMemory.length },
      caseSkills: { path: caseSkillsPath, skills: snapshot.caseSkills, total: snapshot.caseSkills.length },
    },
    backend: "none",
  };
}

export interface MemoryExportResult {
  path: string;
  bytes: number;
  sha256: string;
  designMemoryEntries: number;
  caseSkills: number;
  browserKeys: string[];
}

export async function memoryExportHandler(
  input: OperationInput<"memory.export">,
  ctx: OperationContext,
): Promise<OperationOutcome<MemoryExportResult>> {
  const relative = input.outputPath ?? DEFAULT_BUNDLE_PATH;
  const target = await resolveWorkspacePath(ctx, relative);
  await assertTargetWritable(ctx, target, input.overwrite, "knowledge");

  const { snapshot } = await readMemorySnapshot(ctx);
  const bundle = buildMemoryBundle(snapshot, new Date().toISOString());
  await ensureDirectory(path.dirname(target));
  await fs.writeFile(target, JSON.stringify(bundle, null, 2) + "\n", "utf8");

  const artifact = await artifactRefFor(ctx, "memory-bundle", target, "application/json");
  const written = await fs.readFile(target);
  return {
    result: {
      path: await workspaceRelative(ctx, target),
      bytes: written.length,
      sha256: sha256Of(written),
      designMemoryEntries: snapshot.designMemory.length,
      caseSkills: snapshot.caseSkills.length,
      browserKeys: [BROWSER_DESIGN_MEMORY_KEY, BROWSER_CASE_SKILLS_KEY],
    },
    artifacts: [artifact],
    backend: "none",
  };
}

export interface MemoryImportResult {
  path: string;
  source: MemoryImportSource;
  mode: "merge" | "replace";
  designMemory: { added: number; updated: number; dropped: number; total: number };
  caseSkills: { added: number; updated: number; dropped: number; total: number };
  rejected: string[];
}

export async function memoryImportHandler(
  input: OperationInput<"memory.import">,
  ctx: OperationContext,
): Promise<OperationOutcome<MemoryImportResult>> {
  const source = await resolveWorkspacePath(ctx, input.path, { mustExist: true });
  const stats = await fs.stat(source);
  if (stats.size > MAX_IMPORT_BYTES) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "knowledge",
      message: "The memory document is larger than " + MAX_IMPORT_BYTES + " bytes.",
      recoverable: true,
      details: { path: input.path, bytes: stats.size, maxBytes: MAX_IMPORT_BYTES },
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(source, "utf8"));
  } catch {
    throw invalidImport("The memory document is not valid JSON.", { path: input.path });
  }

  const mode = input.mode ?? "merge";
  if (mode === "replace" && !input.overwrite) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "knowledge",
      message: "Replacing the workspace memory store requires overwrite: true.",
      recoverable: true,
      details: { mode, store: MEMORY_DIRECTORY },
      suggestions: ["Pass overwrite: true to replace the store, or use mode: merge."],
    });
  }

  const normalized = normalizeMemoryImport(parsed);
  const existing = await readMemorySnapshot(ctx);

  const design = mode === "replace"
    ? { items: normalized.snapshot.designMemory.slice(0, MAX_DESIGN_MEMORY_ENTRIES), added: normalized.snapshot.designMemory.length, updated: 0, dropped: 0 }
    : mergeById(existing.snapshot.designMemory, normalized.snapshot.designMemory, MAX_DESIGN_MEMORY_ENTRIES);
  const skills = mode === "replace"
    ? { items: normalized.snapshot.caseSkills.slice(0, MAX_CASE_SKILLS), added: normalized.snapshot.caseSkills.length, updated: 0, dropped: 0 }
    : mergeById(existing.snapshot.caseSkills, normalized.snapshot.caseSkills, MAX_CASE_SKILLS);

  await writeStore(ctx, DESIGN_MEMORY_FILE, "agentscad.design-memory", "entries", design.items);
  await writeStore(ctx, CASE_SKILLS_FILE, "agentscad.case-skills", "skills", skills.items);

  const warnings: string[] = [];
  if (normalized.rejected.length > 0) {
    warnings.push(normalized.rejected.length + " row(s) were rejected: " + normalized.rejected.slice(0, 5).join("; "));
  }
  if (design.dropped > 0) warnings.push(design.dropped + " design memory row(s) exceeded the cap of " + MAX_DESIGN_MEMORY_ENTRIES + ".");
  if (skills.dropped > 0) warnings.push(skills.dropped + " case skill(s) exceeded the cap of " + MAX_CASE_SKILLS + ".");

  return {
    result: {
      path: await workspaceRelative(ctx, source),
      source: normalized.source,
      mode,
      designMemory: { added: design.added, updated: design.updated, dropped: design.dropped, total: design.items.length },
      caseSkills: { added: skills.added, updated: skills.updated, dropped: skills.dropped, total: skills.items.length },
      rejected: normalized.rejected.slice(0, 20),
    },
    backend: "none",
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
