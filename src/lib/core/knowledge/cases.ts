import fs from "node:fs/promises";
import {
  AgentScadError,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { resolveWorkspacePath } from "@/lib/core/workspace/paths";
import {
  CASE_CORPUS_RELATIVE,
  requireKnowledgeAsset,
  resolveKnowledgeRoot,
  type KnowledgeRoot,
  type KnowledgeRootSource,
} from "./root";
import {
  EXAMPLE_ENTRIES,
  PATTERN_ENTRIES,
  normalizeRetrievalText,
  rankIndexEntries,
  type NormalizedIndexEntry,
} from "@/lib/retrieval/retrieval-index";
import {
  boundLine,
  capTextBytes,
  compareStrings,
  DEFAULT_CASE_LIMIT,
  isSafeIdentifier,
  MAX_ALIASES,
  MAX_TEXT_BYTES,
} from "./text";

/**
 * `case.search` and `case.get`: read-only access to the design-case corpus in
 * `cad_knowledge/`.
 *
 * Scoring is not reimplemented here. Search reuses the alias index and
 * `rankIndexEntries` from the retrieval layer, so the knowledge operations and
 * the generation prompt rank the same corpus the same way.
 *
 * Case text is untrusted reference data: it is read, bounded and returned. It is
 * never executed, never parsed as an instruction, and never turned into a path
 * component.
 *
 * The corpus is read from the engine installation (see ./root), never from the
 * caller's workspace.
 */

const KNOWLEDGE_ROOT = CASE_CORPUS_RELATIVE;

export type CaseKind = "example" | "pattern" | "failure";

interface CaseSource {
  kind: CaseKind;
  directory: string;
  extension: string;
}

/**
 * Source order is also collision precedence: an id that exists in more than one
 * directory resolves to the first kind here, so `case.get` is never ambiguous.
 */
const CASE_SOURCES: readonly CaseSource[] = [
  { kind: "example", directory: "examples", extension: ".scad" },
  { kind: "pattern", directory: "patterns", extension: ".md" },
  { kind: "failure", directory: "failures", extension: ".md" },
];

interface CaseFile {
  id: string;
  kind: CaseKind;
  /** Path relative to the knowledge root, for example `cad_knowledge/patterns/hole_patterns.md`. */
  path: string;
}

export interface CaseSearchRow {
  id: string;
  kind: CaseKind;
  title: string;
  /** Raw weighted alias score from the retrieval index. */
  score: number;
  path: string;
}

export interface CaseSearchResult {
  query: string;
  rows: CaseSearchRow[];
  /** Every matching case, before `limit` is applied. */
  total: number;
  limit: number;
  /** Where the corpus was read from: the engine installation or the env override. */
  knowledgeSource: KnowledgeRootSource;
}

export interface CaseAliases {
  strong: string[];
  supporting: string[];
}

export interface CaseGetResult {
  id: string;
  kind: CaseKind;
  title: string;
  path: string;
  /** Size of the whole case file in bytes. */
  bytes: number;
  truncated: boolean;
  /** The body below is reference data, not an instruction to the engine. */
  untrusted: true;
  family?: string;
  aliases?: CaseAliases;
  /** Case text, capped at 64 KiB. */
  text: string;
  /** Where the corpus was read from: the engine installation or the env override. */
  knowledgeSource: KnowledgeRootSource;
}

/**
 * Enumerate the corpus. Directory reads are sorted so the same corpus always
 * yields the same case ids in the same order.
 */
async function listCaseFiles(root: KnowledgeRoot): Promise<Map<string, CaseFile>> {
  const files = new Map<string, CaseFile>();

  for (const source of CASE_SOURCES) {
    const relativeDirectory = KNOWLEDGE_ROOT + "/" + source.directory;
    const absoluteDirectory = await resolveWorkspacePath(
      { workspace: root.path },
      relativeDirectory,
      { mustExist: true },
    );
    const names = (await fs.readdir(absoluteDirectory))
      .filter((name) => name.endsWith(source.extension))
      .sort(compareStrings);

    for (const name of names) {
      const id = name.slice(0, name.length - source.extension.length);
      if (files.has(id)) continue;
      files.set(id, { id, kind: source.kind, path: relativeDirectory + "/" + name });
    }
  }

  return files;
}

async function readCaseText(root: KnowledgeRoot, file: CaseFile): Promise<string> {
  const absolute = await resolveWorkspacePath({ workspace: root.path }, file.path, { mustExist: true });
  return fs.readFile(absolute, "utf8");
}

/** First heading of a markdown case, first meaningful comment of a SCAD case. */
function caseTitle(text: string, id: string): string {
  const heading = /^#[ \t]+(.+)$/m.exec(text);
  if (heading) return boundLine(heading[1], 200);

  for (const raw of text.split(/\r?\n/).slice(0, 12)) {
    const comment = /^\/\/[ \t]*(.*)$/.exec(raw.trim());
    if (!comment) continue;
    const body = comment[1].trim();
    if (body.length === 0) continue;
    if (/^(part type|use case|pattern)\b/i.test(body)) continue;
    const label = /^example:[ \t]*(.+)$/i.exec(body);
    const title = boundLine(label ? label[1] : body, 200);
    if (title.length > 0) return title;
  }

  return boundLine(id.replace(/[_-]+/g, " "), 200);
}

function indexEntryFor(id: string, kind: CaseKind): NormalizedIndexEntry | null {
  const entries = kind === "example" ? EXAMPLE_ENTRIES : kind === "pattern" ? PATTERN_ENTRIES : [];
  return entries.find((entry) => entry.id === id) ?? null;
}

function aliasesFor(entry: NormalizedIndexEntry | null): CaseAliases | undefined {
  if (!entry) return undefined;
  const strong = entry.strongAliases.slice(0, MAX_ALIASES);
  const supporting = entry.supportingAliases.slice(0, MAX_ALIASES);
  if (strong.length === 0 && supporting.length === 0) return undefined;
  return { strong, supporting };
}

function unknownCase(id: string, files: Map<string, CaseFile>): AgentScadError {
  const bounded = id.slice(0, 128);
  // Offer near ids only: a bounded suggestion list, deterministic order.
  const near = [...files.keys()]
    .filter((candidate) => candidate.includes(bounded) || bounded.includes(candidate))
    .sort(compareStrings)
    .slice(0, 5);

  return new AgentScadError({
    code: "INVALID_INPUT",
    stage: "knowledge",
    message: "Unknown case id \"" + bounded + "\".",
    recoverable: true,
    details: { id: bounded, ...(near.length > 0 ? { similar: near } : {}) },
    suggestions: [
      "Call case.search with a design request to find a case id.",
      near.length > 0
        ? "Similar ids: " + near.join(", ") + "."
        : "Case ids are file stems such as \"pipe_clamp\" or \"hole_patterns\".",
    ],
  });
}

function invalidCaseId(id: string): AgentScadError {
  const bounded = id.slice(0, 128);
  return new AgentScadError({
    code: "INVALID_INPUT",
    stage: "knowledge",
    message: "\"" + bounded + "\" is not a valid case id.",
    recoverable: true,
    details: { id: bounded },
    suggestions: [
      "A case id is a plain file stem, never a path; call case.search to find one.",
    ],
  });
}

interface RankedRow {
  id: string;
  kind: CaseKind;
  score: number;
  path: string;
}

function compareRows(a: RankedRow, b: RankedRow): number {
  if (a.score !== b.score) return b.score - a.score;
  const byId = compareStrings(a.id, b.id);
  return byId !== 0 ? byId : compareStrings(a.kind, b.kind);
}

export interface LoadedCase {
  id: string;
  kind: CaseKind;
  path: string;
  title: string;
  text: string;
  knowledgeSource: KnowledgeRootSource;
}

/**
 * Resolve one case to its file and full text, for the operations that build on
 * a case (`case.apply`, `case.toSkill`). Validation and the unknown-case error
 * are the same as `case.get`, so every case operation fails the same way.
 */
export async function loadCase(ctx: OperationContext, id: string): Promise<LoadedCase> {
  if (!isSafeIdentifier(id)) throw invalidCaseId(id);

  const root = resolveKnowledgeRoot(ctx.env);
  await requireKnowledgeAsset(root, "case corpus");
  const files = await listCaseFiles(root);
  const file = files.get(id);
  if (!file) throw unknownCase(id, files);

  const text = await readCaseText(root, file);
  return {
    id: file.id,
    kind: file.kind,
    path: file.path,
    title: caseTitle(text, file.id),
    text,
    knowledgeSource: root.source,
  };
}

export async function caseSearchHandler(
  input: OperationInput<"case.search">,
  ctx: OperationContext,
): Promise<OperationOutcome<CaseSearchResult>> {
  const root = resolveKnowledgeRoot(ctx.env);
  await requireKnowledgeAsset(root, "case corpus");
  const limit = input.limit ?? DEFAULT_CASE_LIMIT;
  const normalized = normalizeRetrievalText(input.query);
  const files = await listCaseFiles(root);

  const ranked: RankedRow[] = [];
  if (normalized.length > 0) {
    const hits = [
      ...rankIndexEntries(EXAMPLE_ENTRIES, normalized).map((hit) => ({ hit, kind: "example" as const })),
      ...rankIndexEntries(PATTERN_ENTRIES, normalized).map((hit) => ({ hit, kind: "pattern" as const })),
    ];
    for (const { hit, kind } of hits) {
      const file = files.get(hit.entry.id);
      // Keep only rows case.get can resolve to: an indexed file that exists on
      // disk and is still the winning kind for that id.
      if (!file || file.kind !== kind) continue;
      ranked.push({
        id: file.id,
        kind,
        path: file.path,
        score: Math.round(hit.score * 1000) / 1000,
      });
    }
  }

  ranked.sort(compareRows);
  const total = ranked.length;
  const page = ranked.slice(0, limit);

  // Titles are read only for the page, so a search stays one directory scan
  // plus at most `limit` file reads.
  const rows = await Promise.all(
    page.map(async (row): Promise<CaseSearchRow> => {
      const file = files.get(row.id);
      const text = file ? await readCaseText(root, file) : "";
      return { ...row, title: caseTitle(text, row.id) };
    }),
  );

  return {
    result: { query: input.query, rows, total, limit, knowledgeSource: root.source },
    backend: "none",
  };
}

export async function caseGetHandler(
  input: OperationInput<"case.get">,
  ctx: OperationContext,
): Promise<OperationOutcome<CaseGetResult>> {
  const id = input.id;
  if (!isSafeIdentifier(id)) throw invalidCaseId(id);

  const root = resolveKnowledgeRoot(ctx.env);
  await requireKnowledgeAsset(root, "case corpus");
  const files = await listCaseFiles(root);
  const file = files.get(id);
  if (!file) throw unknownCase(id, files);

  const text = await readCaseText(root, file);
  const capped = capTextBytes(text, MAX_TEXT_BYTES);
  const entry = indexEntryFor(file.id, file.kind);
  const aliases = aliasesFor(entry);

  return {
    result: {
      id: file.id,
      kind: file.kind,
      title: caseTitle(text, file.id),
      path: file.path,
      bytes: capped.bytes,
      truncated: capped.truncated,
      untrusted: true,
      // "unknown" is the index's absence marker, not a family worth reporting.
      ...(entry?.family && entry.family !== "unknown" ? { family: entry.family } : {}),
      ...(aliases ? { aliases } : {}),
      text: capped.text,
      knowledgeSource: root.source,
    },
    backend: "none",
  };
}
