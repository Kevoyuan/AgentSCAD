#!/usr/bin/env bun
/**
 * Render the published benchmark matrix from bench/matrix.json into the docs.
 *
 * `bench/matrix.json` is the only source of truth for the gate numbers. This
 * script keeps the README and merge checklist in sync with it so the same totals
 * are not hand-copied into several files. Use `--check` in CI to fail on drift.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface MatrixFamily {
  family: string;
  selfCheck: string;
  cases: number;
  references: number;
  adversarial: number;
  rejected?: number;
  unresolved?: number;
  unsupported?: number;
  unscored: number;
  passed: number;
  failed: number;
  notRun: number;
  layers: { passed: number; observed: number };
}

export interface BenchMatrix {
  schemaVersion: number;
  generatedAt: string;
  overall: string;
  families: MatrixFamily[];
  provenance?: { mode: "full" | "family-refresh"; refreshedFamilies: string[]; baseGeneratedAt: string | null };
}

export const README_START = "<!-- BENCH-GATE-MATRIX:START -->";
export const README_END = "<!-- BENCH-GATE-MATRIX:END -->";
export const README_TOTALS_START = "<!-- BENCH-GATE-TOTALS:START -->";
export const README_TOTALS_END = "<!-- BENCH-GATE-TOTALS:END -->";
export const CHECKLIST_START = "<!-- BENCH-GATE-SUMMARY:START -->";
export const CHECKLIST_END = "<!-- BENCH-GATE-SUMMARY:END -->";

export function validateMatrix(value: unknown): BenchMatrix {
  if (!value || typeof value !== "object") throw new Error("bench/matrix.json must be an object");
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.families) || raw.families.length !== 13) throw new Error("bench/matrix.json must contain 13 families");
  const unverified = new Set(Array.isArray(raw.unverifiedFamilies) ? raw.unverifiedFamilies : []);
  const families = raw.families.map((entry, index) => {
    const row = entry as Record<string, unknown>;
    const layers = row.layers as { passed?: unknown; observed?: unknown } | undefined;
    const number = (field: unknown, name: string) => {
      if (typeof field !== "number" || !Number.isFinite(field)) throw new Error(`families[${index}].${name} must be a number`);
      return field;
    };
    const optionalNumber = (field: unknown, name: string) => field === undefined ? undefined : number(field, name);
    if (typeof row.family !== "string" || !/^[a-z0-9]+$/.test(row.family)) throw new Error(`families[${index}].family is invalid`);
    return {
      family: row.family,
      selfCheck: unverified.has(row.family) ? "UNVERIFIED"
        : row.selfCheck === true || row.selfCheck === "OK" ? "OK"
        : row.selfCheck === false || row.selfCheck === "FAIL" ? "FAIL"
        : "?",
      cases: number(row.cases, "cases"),
      references: number(row.references, "references"),
      adversarial: number(row.adversarial, "adversarial"),
      rejected: optionalNumber(row.rejected, "rejected"),
      unresolved: optionalNumber(row.unresolved, "unresolved"),
      unsupported: optionalNumber(row.unsupported, "unsupported"),
      unscored: number(row.unscored, "unscored"),
      passed: number(row.passed, "passed"),
      failed: number(row.failed, "failed"),
      notRun: number(row.notRun, "notRun"),
      layers: {
        passed: number(layers?.passed, "layers.passed"),
        observed: number(layers?.observed, "layers.observed"),
      },
    };
  });
  const provenance = raw.provenance as BenchMatrix["provenance"] | undefined;
  return {
    schemaVersion: 1,
    generatedAt: typeof raw.generatedAt === "string" ? raw.generatedAt : "",
    overall: typeof raw.overall === "string" ? raw.overall : "",
    families,
    ...(provenance && provenance.mode === "family-refresh" && Array.isArray(provenance.refreshedFamilies)
      ? { provenance } : {}),
  };
}

export function totals(matrix: BenchMatrix): { cases: number; references: number; adversarial: number; rejected: number; unresolved: number; unsupported: number; unscored: number; passed: number; failed: number; notRun: number; layersPassed: number; layersObserved: number } {
  const sum = (pick: (row: MatrixFamily) => number) => matrix.families.reduce((total, row) => total + pick(row), 0);
  return {
    cases: sum((row) => row.cases),
    references: sum((row) => row.references),
    adversarial: sum((row) => row.adversarial),
    rejected: sum((row) => row.rejected ?? 0),
    unresolved: sum((row) => row.unresolved ?? 0),
    unsupported: sum((row) => row.unsupported ?? 0),
    unscored: sum((row) => row.unscored),
    passed: sum((row) => row.passed),
    failed: sum((row) => row.failed),
    notRun: sum((row) => row.notRun),
    layersPassed: sum((row) => row.layers.passed),
    layersObserved: sum((row) => row.layers.observed),
  };
}

function hasSelfCheckCounts(matrix: BenchMatrix): boolean {
  return matrix.families.some((row) => row.rejected !== undefined || row.unresolved !== undefined || row.unsupported !== undefined);
}

export function renderMatrixTable(matrix: BenchMatrix): string {
  const withCounts = hasSelfCheckCounts(matrix);
  const header = withCounts
    ? "family       self-check cases  refs  adv   rej   unres  unsup  unscored  pass  fail  not-run  layers"
    : "family       self-check cases  refs  adv   unscored  pass  fail  not-run  layers";
  const lines = matrix.families.map((row) => withCounts
    ? `${row.family.padEnd(12)} ${row.selfCheck.padEnd(10)} ${String(row.cases).padEnd(5)} ${String(row.references).padEnd(5)} ${String(row.adversarial).padEnd(5)} ${String(row.rejected ?? 0).padEnd(5)} ${String(row.unresolved ?? 0).padEnd(6)} ${String(row.unsupported ?? 0).padEnd(6)} ${String(row.unscored).padEnd(9)} ${String(row.passed).padEnd(5)} ${String(row.failed).padEnd(5)} ${String(row.notRun).padEnd(8)} ${row.layers.passed}/${row.layers.observed}`.trimEnd()
    : `${row.family.padEnd(12)} ${row.selfCheck.padEnd(10)} ${String(row.cases).padEnd(5)} ${String(row.references).padEnd(5)} ${String(row.adversarial).padEnd(5)} ${String(row.unscored).padEnd(9)} ${String(row.passed).padEnd(5)} ${String(row.failed).padEnd(5)} ${String(row.notRun).padEnd(8)} ${row.layers.passed}/${row.layers.observed}`.trimEnd(),
  );
  return [header.trimEnd(), "-".repeat(withCounts ? 113 : 94), ...lines].join("\n");
}

export function renderTotals(matrix: BenchMatrix, extras: { generatedAt?: string } = {}): string {
  const unverified = matrix.families.filter((row) => row.selfCheck === "UNVERIFIED");
  const t = totals({ ...matrix, families: matrix.families.filter((row) => row.selfCheck !== "UNVERIFIED") });
  const stamp = extras.generatedAt ? ` Generated ${extras.generatedAt}.` : "";
  const provenance = matrix.provenance?.mode === "family-refresh"
    ? ` Rows for unchanged families are carried from the recorded full gate${matrix.provenance.baseGeneratedAt ? ` (${matrix.provenance.baseGeneratedAt})` : ""}; refreshed in this matrix: ${matrix.provenance.refreshedFamilies.join(", ")}.`
    : "";
  const coverage = unverified.length > 0 ? ` Totals exclude ${unverified.length} unverified families.` : "";
  const adversarialDetail = hasSelfCheckCounts(matrix)
    ? ` (${t.rejected} rejected, ${t.unsupported} unsupported, ${t.unresolved} unresolved)`
    : "";
  return `overall: ${matrix.overall || "UNKNOWN"}; **${t.cases} cases** — ${t.references} reference, ${t.adversarial} adversarial${adversarialDetail}, ${t.unscored} unscored; ${t.passed} PASS / ${t.failed} FAIL-or-ERROR / ${t.notRun} NOT_RUN; **${t.layersPassed}/${t.layersObserved}** observed layer entries.${stamp}${provenance}${coverage} This paragraph and the matrix above are generated from \`bench/matrix.json\` by \`bun run bench:docs\`; do not hand-edit them.`;
}

function spliceBlock(document: string, start: string, end: string, body: string, file: string): string {
  const startIndex = document.indexOf(start);
  const endIndex = document.indexOf(end);
  if (startIndex < 0 || endIndex < 0 || endIndex < startIndex) throw new Error(`${file}: missing ${start} / ${end} markers`);
  return `${document.slice(0, startIndex + start.length)}\n${body}\n${document.slice(endIndex)}`;
}

export async function syncBenchDocs(root: string, checkOnly: boolean): Promise<string[]> {
  const matrix = validateMatrix(JSON.parse(await readFile(path.join(root, "bench/matrix.json"), "utf8")) as unknown);
  const table = renderMatrixTable(matrix);
  const totalsLine = renderTotals(matrix, { generatedAt: matrix.generatedAt });
  const targets: Array<{ file: string; start: string; end: string; body: string }> = [
    { file: "bench/README.md", start: README_START, end: README_END, body: "```\n" + table + "\n```" },
    { file: "bench/README.md", start: README_TOTALS_START, end: README_TOTALS_END, body: totalsLine },
    { file: "docs/PHASE_MERGE_CHECKLIST.md", start: CHECKLIST_START, end: CHECKLIST_END, body: table + "\n\n" + totalsLine },
  ];
  const drifted = new Set<string>();
  for (const target of targets) {
    const filePath = path.join(root, target.file);
    const original = await readFile(filePath, "utf8");
    const updated = spliceBlock(original, target.start, target.end, target.body, target.file);
    if (updated !== original) {
      drifted.add(target.file);
      if (!checkOnly) await writeFile(filePath, updated);
    }
  }
  if (checkOnly) {
    if (drifted.size) throw new Error(`Bench docs are stale: ${[...drifted].join(", ")}. Run bun run bench:docs.`);
    return [];
  }
  return [...drifted];
}

if (import.meta.main) {
  const root = process.cwd();
  const checkOnly = process.argv.includes("--check");
  try {
    const changed = await syncBenchDocs(root, checkOnly);
    console.log(checkOnly ? "Bench docs are in sync with bench/matrix.json." : `Updated: ${changed.join(", ") || "nothing"}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
