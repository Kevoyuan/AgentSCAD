#!/usr/bin/env bun
/**
 * Runs selected public benchmark self-checks and archives the aggregate result.
 * Each child writes to a new run directory. The checkpoint survives an
 * interrupted run and identifies the families that still lack evidence.
 */
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { canonicalJson, sha256Hex } from "../src/lib/canonical-json";

import { BENCHMARK_TIERS, FAMILIES } from "./families";
import { verifyPublicFreeze } from "./public-freeze";
import type { PublicTaskDigest } from "./public-task-digests";
import { evaluateSelfCheck, formatSelfCheckLine, unmatchedUnsupportedCases, type SelfCheckRow } from "./self-check";

export { FAMILIES };

const unsupportedAdversarial = new Set<string>(
  (JSON.parse(readFileSync(path.join(import.meta.dir, "unsupported-adversarial.json"), "utf8")) as {
    cases: Array<{ taskId: string; submission: string }>;
  }).cases.map(({ taskId, submission }) => `${taskId}/${submission}`),
);

export interface FamilyRow {
  family: string;
  exitCode: number;
  selfCheck: boolean;
  cases: number;
  references: number;
  adversarial: number;
  unscored: number;
  rejected?: number;
  refused?: number;
  maskedFail?: number;
  unresolved?: number;
  unsupported?: number;
  passed: number;
  failed: number;
  notRun: number;
  layers: { passed: number; observed: number };
  report: string;
  lastLine: string;
  taskSetSha256?: string;
  reportSha256?: string;
  reportProblem?: string;
}

interface ReportRow {
  taskId?: string;
  submission?: string;
  expected?: string;
  status?: string;
  layers?: { coverage?: { passed?: number; observed?: number } };
  results?: Array<{
    required?: boolean;
    status?: string;
    reason?: string;
    observation?: { reason?: string };
  }>;
}
interface ReportFile { cases?: ReportRow[]; reports?: ReportRow[]; taskDigests?: PublicTaskDigest[] }

export function reportFreezeProblem(report: ReportFile, tasks: PublicTaskDigest[]): string | null {
  if (canonicalJson(report.taskDigests) !== canonicalJson(tasks)) {
    return "Report task digests differ from the current public freeze.";
  }
  const rows = report.cases ?? report.reports;
  if (!Array.isArray(rows) || rows.some((row) => !row || !tasks.some(({ id }) => id === row.taskId))) {
    return "Report cases are missing or refer to tasks outside the public freeze.";
  }
  const statuses = new Set(["PASS", "FAIL", "ERROR", "SKIP", "NOT_RUN"]);
  if (rows.some((row) => !row.status || !statuses.has(row.status))) {
    return "Report cases have missing or invalid evidence statuses.";
  }
  const references = new Set(rows.filter((row) => row.expected === "pass").map((row) => row.taskId));
  const missing = tasks.filter(({ id }) => !references.has(id));
  return missing.length ? `Missing reference cases for ${missing.map(({ id }) => id).join(", ")}.` : null;
}

export function unboundFamilies(rows: FamilyRow[], taskSetSha256: string): string[] {
  return rows.filter((row) => row.taskSetSha256 !== taskSetSha256 || !row.reportSha256).map((row) => row.family);
}

async function archivedReportMatches(row: FamilyRow, runRoot: string): Promise<boolean> {
  const report = path.resolve(row.report);
  const runDirectory = path.dirname(report);
  if (path.dirname(runDirectory) !== runRoot || path.basename(report) !== `${row.family}.json`) return false;
  const bytes = await readFile(report).catch(() => null);
  return bytes !== null && sha256Hex(bytes) === row.reportSha256;
}

export function summarizeReport(family: string, reportPath: string, exitCode: number, stdout: string, report: ReportFile): FamilyRow {
  const rows = report.cases ?? report.reports ?? [];
  const check = evaluateSelfCheck(rows, { unsupported: unsupportedAdversarial });
  // Unsupported adversarial cases are still `expected: "fail"`, so they are
  // already included in `adversarial`. Subtracting them again produced
  // negative `unscored` counts in the published matrix.
  const unscored = rows.length - check.references - check.adversarial;
  const layers = rows.reduce((sum, row) => ({ passed: sum.passed + (row.layers?.coverage?.passed ?? 0), observed: sum.observed + (row.layers?.coverage?.observed ?? 0) }), { passed: 0, observed: 0 });
  const selfCheckLine = stdout.split("\n").find((line) => line.includes("SELF-CHECK OK")) ?? stdout.trim().split("\n").at(-1) ?? "";
  const selfCheck = exitCode === 0 && selfCheckLine.includes("SELF-CHECK OK") && check.ok;
  // The child's historical line can say "18 adversarial rejected" while the
  // aggregate treats some of them as unsupported. Report the aggregate counts.
  const lastLine = selfCheck ? formatSelfCheckLine(check) : check.failures[0] ?? selfCheckLine.trim();
  return {
    family, exitCode, selfCheck,
    cases: rows.length, references: check.references, adversarial: check.adversarial, unscored,
    rejected: check.rejected, refused: check.refused, maskedFail: check.maskedFail,
    unresolved: check.unresolved, unsupported: check.unsupported,
    passed: rows.filter((row) => row.status === "PASS").length,
    failed: rows.filter((row) => row.status === "FAIL" || row.status === "ERROR").length,
    notRun: rows.filter((row) => row.status === "NOT_RUN").length,
    layers, report: path.relative(process.cwd(), reportPath), lastLine,
  };
}

export interface MatrixProvenance {
  mode: "full" | "family-refresh";
  refreshedFamilies: string[];
  baseGeneratedAt: string | null;
}

/**
 * Merge a subset of freshly measured family rows into a previously complete
 * matrix. The untouched rows are carried over verbatim; every family must still
 * be present exactly once, so a partial refresh cannot silently drop a family.
 */
export function mergeFamilyRows(allFamilies: readonly string[], base: FamilyRow[], refreshed: FamilyRow[]): FamilyRow[] {
  const merged = new Map<string, FamilyRow>();
  for (const row of [...base, ...refreshed]) {
    if (!allFamilies.includes(row.family)) throw new Error(`Unknown family in matrix: ${row.family}`);
    merged.set(row.family, row);
  }
  const missing = allFamilies.filter((family) => !merged.has(family));
  if (missing.length) throw new Error(`Refresh matrix is missing families: ${missing.join(", ")}`);
  return allFamilies.map((family) => merged.get(family)!);
}

export function formatMatrix(rows: FamilyRow[], unverified: string[] = []): string {
  const pad = (value: string, width: number) => value.padEnd(width).slice(0, width);
  const header = [pad("family", 12), pad("self-check", 10), pad("cases", 6), pad("refs", 5), pad("adv", 5), pad("rej", 5), pad("unres", 6), pad("unsup", 6), pad("unscored", 9), pad("pass", 5), pad("fail", 5), pad("not-run", 8), pad("layers", 9)].join(" ");
  const lines = [header, "-".repeat(header.length)];
  for (const row of rows) {
    const status = unverified.includes(row.family) ? "UNVERIFIED" : row.selfCheck ? "OK" : "FAIL";
    lines.push([pad(row.family, 12), pad(status, 10), pad(String(row.cases), 6), pad(String(row.references), 5), pad(String(row.adversarial), 5), pad(String(row.rejected ?? 0), 5), pad(String(row.unresolved ?? 0), 6), pad(String(row.unsupported ?? 0), 6), pad(String(row.unscored), 9), pad(String(row.passed), 5), pad(String(row.failed), 5), pad(String(row.notRun), 8), pad(`${row.layers.passed}/${row.layers.observed}`, 9)].join(" "));
  }
  return lines.join("\n");
}

async function writeAtomic(file: string, data: string | Buffer, runId: string): Promise<void> {
  const temporary = `${file}.${runId}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, file);
}

export function planBenchmarkRun(args: readonly string[]) {
  let tier: keyof typeof BENCHMARK_TIERS | undefined;
  let dryRun = false;
  const requested = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--tier") {
      if (tier) throw new Error("Specify --tier only once.");
      const value = args[++index];
      if (value !== "core" && value !== "extended") throw new Error("--tier requires core or extended.");
      tier = value;
    } else if (arg === "--family") {
      const value = args[++index];
      if (!FAMILIES.some(({ family }) => family === value)) throw new Error(`Unknown or missing --family: ${value ?? ""}`);
      requested.add(value);
    } else {
      throw new Error(`Unknown benchmark option: ${arg}`);
    }
  }
  if (tier && requested.size) throw new Error("--tier cannot be combined with --family.");
  const selected: ReadonlySet<string> = tier ? new Set(BENCHMARK_TIERS[tier]) : requested;
  const planned = FAMILIES.filter(({ family }) => selected.size === 0 || selected.has(family));
  const scope = tier ? {
    tier,
    selectedFamilies: planned.map(({ family }) => family),
    omittedFamilies: FAMILIES.filter(({ family }) => !selected.has(family)).map(({ family }) => family),
  } : null;
  return { planned, scope, refreshing: !tier && requested.size > 0 && planned.length < FAMILIES.length, dryRun };
}

async function main(): Promise<void> {
  const { planned, scope, refreshing, dryRun } = planBenchmarkRun(process.argv.slice(2));
  if (dryRun) {
    console.log(JSON.stringify({
      mode: scope?.tier ?? (refreshing ? "family-refresh" : "full"),
      families: planned.map(({ family }) => family),
      writesPublicMatrix: scope === null,
    }, null, 2));
    return;
  }
  const bun = Bun.which("bun") ?? process.execPath;
  if (refreshing) {
    console.log(`Family-refresh mode: ${planned.map(({ family }) => family).join(", ")}; other rows are carried from the recorded full gate.`);
  }
  const matrixPath = path.join(process.cwd(), "bench", "matrix.json");
  let baseMatrix: { schemaVersion?: string; generatedAt?: string; families?: FamilyRow[] } | null = null;
  if (refreshing) {
    baseMatrix = JSON.parse(await readFile(matrixPath, "utf8")) as { schemaVersion?: string; generatedAt?: string; families?: FamilyRow[] };
    if (baseMatrix.schemaVersion !== "bench-matrix.v1" || !Array.isArray(baseMatrix.families) || baseMatrix.families.length !== FAMILIES.length) {
      throw new Error("Family refresh needs a complete bench-matrix.v1 file; run the full gate once.");
    }
  }
  const publicFreeze = await verifyPublicFreeze();
  const frozenTasks = new Map(publicFreeze.families.map(({ family, tasks }) => [family, tasks]));
  const runRoot = path.resolve(".agentscad", "bench-matrix-runs");
  await mkdir(runRoot, { recursive: true });
  const directory = await mkdtemp(path.join(runRoot, "run-"));
  const runId = path.basename(directory);
  const checkpoint = path.join(directory, "matrix.json");
  const progress = planned.map(({ family }) => ({ family, state: "NOT_RUN" as "NOT_RUN" | "STARTED" | "FINISHED" }));
  const rows: FamilyRow[] = [];
  const seenAdversarialCases: SelfCheckRow[] = [];
  const plannedTaskIds = new Set<string>();
  const startedAt = new Date().toISOString();
  const writeCheckpoint = async () => {
    await writeAtomic(checkpoint, `${JSON.stringify({
      schemaVersion: "bench-matrix.checkpoint.v1", publicFreeze, startedAt, progress, families: rows,
      ...(scope && { scope }),
    }, null, 2)}\n`, runId);
  };
  await writeCheckpoint();
  console.log(`Run evidence: ${path.relative(process.cwd(), checkpoint)}`);
  for (const [index, item] of planned.entries()) {
    progress[index].state = "STARTED";
    await writeCheckpoint();
    const started = performance.now();
    const reportPath = path.join(directory, `${item.family}.json`);
    const proc = Bun.spawn([bun, "run", item.script, "--self-check", "--json", reportPath], { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const bytes = await readFile(reportPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    let report: ReportFile | null = null;
    if (bytes) {
      try { report = JSON.parse(bytes.toString("utf8")) as ReportFile; } catch { /* preserve raw bytes */ }
    }
    const tasks = frozenTasks.get(item.family)!;
    const problem = report ? reportFreezeProblem(report, tasks) : "Child produced no readable report.";
    const row = summarizeReport(item.family, reportPath, exitCode, stdout, problem ? {} : report!);
    if (bytes) row.reportSha256 = sha256Hex(bytes);
    if (problem) {
      row.selfCheck = false;
      row.reportProblem = problem;
    } else {
      row.taskSetSha256 = publicFreeze.taskSetSha256;
      for (const reportRow of report?.cases ?? report?.reports ?? []) {
        if (reportRow.taskId) plannedTaskIds.add(reportRow.taskId);
        if (reportRow.expected === "fail" && reportRow.taskId && reportRow.submission) {
          seenAdversarialCases.push(reportRow);
        }
      }
    }
    rows.push(row);
    progress[index].state = "FINISHED";
    await writeCheckpoint();
    if (!scope && bytes && !problem) await writeAtomic(path.resolve(item.report), bytes, runId);
    console.log(`[${row.selfCheck ? "ok" : "FAIL"}] ${item.family} (${Math.round(performance.now() - started)} ms) — ${row.lastLine}`);
    if (!row.selfCheck) {
      if (problem) console.error(problem);
      const tail = (stderr || stdout).trim().split("\n").slice(-8).join("\n");
      if (tail) console.error(tail);
    }
  }
  // A family refresh only sees its own task IDs. Do not report another family's
  // registry entries as stale just because that family was not re-run.
  const relevantUnsupported = new Set(
    [...unsupportedAdversarial].filter((key) => plannedTaskIds.has(key.split("/")[0])),
  );
  const staleUnsupported = unmatchedUnsupportedCases(relevantUnsupported, seenAdversarialCases);
  if (staleUnsupported.length > 0) {
    console.warn(`Unsupported registry entries not present in this run: ${staleUnsupported.join(", ")}`);
  }
  const merged = baseMatrix ? mergeFamilyRows(FAMILIES.map((item) => item.family), baseMatrix.families!, rows) : rows;
  const unverified = unboundFamilies(merged, publicFreeze.taskSetSha256);
  for (const row of merged) {
    if (!rows.includes(row) && !unverified.includes(row.family) && !(await archivedReportMatches(row, runRoot))) {
      unverified.push(row.family);
    }
  }
  console.log(`\n${formatMatrix(merged, unverified)}`);
  const failures = merged.filter((row) => !row.selfCheck && (rows.includes(row) || !unverified.includes(row.family)));
  const overall = failures.length > 0 ? "FAIL" : unverified.length > 0 ? "NOT_RUN" : "PASS";
  const provenance: MatrixProvenance = refreshing
    ? { mode: "family-refresh", refreshedFamilies: rows.map((row) => row.family), baseGeneratedAt: baseMatrix?.generatedAt ?? null }
    : { mode: "full", refreshedFamilies: [], baseGeneratedAt: null };
  const finalReport = `${JSON.stringify({
    ...(scope ? { schemaVersion: "bench-scoped-gate.v1", scope } : { schemaVersion: "bench-matrix.v1", provenance }),
    generatedAt: new Date().toISOString(), overall, families: merged,
    failures: failures.map((row) => row.family), runId, publicFreeze, unverifiedFamilies: unverified,
    unsupportedRegistryUnmatched: staleUnsupported,
  }, null, 2)}\n`;
  const resultPath = path.join(directory, "result.json");
  await writeAtomic(resultPath, finalReport, runId);
  if (!scope) {
    await mkdir(path.dirname(matrixPath), { recursive: true });
    await writeAtomic(matrixPath, finalReport, runId);
  }
  console.log(`\n${scope ? `${scope.tier} gate` : "overall"}: ${overall}${failures.length ? ` (${failures.map((row) => row.family).join(", ")})` : ""}`);
  if (scope) {
    console.log(`Outside this gate: ${scope.omittedFamilies.join(", ")}`);
  } else {
    console.log(`provenance: ${provenance.mode}${provenance.mode === "family-refresh" ? ` (${provenance.refreshedFamilies.join(", ")}; base ${provenance.baseGeneratedAt})` : ""}`);
  }
  console.log(`result: ${path.relative(process.cwd(), scope ? resultPath : matrixPath)}`);
  if (overall !== "PASS") process.exitCode = 1;
}
if (import.meta.main) await main();
