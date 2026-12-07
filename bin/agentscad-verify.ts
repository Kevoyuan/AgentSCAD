#!/usr/bin/env bun
/**
 * Verify supplied STL meshes against an assembly specification.
 *
 * Usage:
 *   bun run verify --spec verify.json --out report.json
 *   bun run verify --spec spec.json --parts-dir ./parts --out report.json
 *
 * The bundle is either:
 *   { "schemaVersion": "agentscad.verify.v1", "spec": {...}, "parts": { "part-id": "part.stl" } }
 * or a raw AssemblySpec (schemaVersion: 1) with --parts-dir.
 *
 * This command does not compile or render OpenSCAD. It binds the supplied STL
 * bytes and reuses the deterministic assembly checkers.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "../src/lib/canonical-json";
import {
  VerifyInputError,
  VerifyRuntimeError,
  verifyAssembly,
  verifyExitCode,
  type VerifyAssemblyReport,
} from "../src/lib/verify/verify-assembly";

interface Bundle {
  schemaVersion?: string;
  spec?: unknown;
  parts?: Record<string, string>;
  source?: string;
  sourceFile?: string;
  fitRequirements?: unknown[];
  kinematics?: Record<string, unknown>;
  assemblyMesh?: string;
}

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new VerifyInputError(`${name} requires a value.`);
  return value;
}

function usage(): string {
  return `Usage: bun run verify --spec <bundle.json> [--parts-dir <dir>] [--out <report.json>] [--strict]

Input:
  A bundle with "spec" and an optional "parts" map, or a raw AssemblySpec
  plus --parts-dir. Part paths are relative to the bundle file. When both a
  declared path and --parts-dir are supplied, --parts-dir is the base.

Exit codes:
  0  no measured FAIL or ERROR (NOT_RUN may remain)
  1  at least one FAIL or ERROR; with --strict, also any NOT_RUN
  2  invalid input
  3  checker/runtime failure`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function looksLikeSpec(value: unknown): boolean {
  return isRecord(value) && value.schemaVersion === 1 && Array.isArray(value.parts) && Array.isArray(value.instances);
}

async function loadBundle(specPath: string): Promise<{ bundle: Bundle; baseDir: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(specPath, "utf8"));
  } catch (error) {
    throw new VerifyInputError(`Cannot read or parse ${specPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (looksLikeSpec(parsed)) {
    return { bundle: { spec: parsed, parts: {} }, baseDir: path.dirname(path.resolve(specPath)) };
  }
  if (!isRecord(parsed) || !isRecord(parsed.spec)) {
    throw new VerifyInputError("The bundle must contain a top-level \"spec\" object, or be a raw AssemblySpec.");
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== "agentscad.verify.v1") {
    throw new VerifyInputError(`Unsupported bundle schemaVersion: ${String(parsed.schemaVersion)}.`);
  }
  if (parsed.source !== undefined && parsed.sourceFile !== undefined) {
    throw new VerifyInputError("Use either \"source\" or \"sourceFile\", not both.");
  }
  if (parsed.parts !== undefined && !isRecord(parsed.parts)) {
    throw new VerifyInputError("The bundle's \"parts\" field must be an object mapping part IDs to STL paths.");
  }
  if (parsed.parts && Object.values(parsed.parts).some((value) => typeof value !== "string")) {
    throw new VerifyInputError("Every \"parts\" value must be an STL path string.");
  }
  return { bundle: parsed as unknown as Bundle, baseDir: path.dirname(path.resolve(specPath)) };
}

function partPath(partId: string, bundle: Bundle, baseDir: string, partsDir: string | null): string {
  const declared = bundle.parts?.[partId];
  if (declared) return path.resolve(partsDir ?? baseDir, declared);
  if (partsDir) return path.resolve(partsDir, `${partId}.stl`);
  throw new VerifyInputError(
    `No STL path for part "${partId}". Add it to "parts" or pass --parts-dir.`,
  );
}

function printReport(report: VerifyAssemblyReport): void {
  console.log(`spec: ${report.specSha256}`);
  console.log(`source: ${report.source.kind} (${report.source.scadSourceUsedForBinding.slice(0, 12)}…)`);
  for (const part of report.parts) {
    console.log(`part: ${part.partId}  ${part.sha256.slice(0, 12)}…  ${part.triangleCount} triangles`);
  }
  console.log("");
  for (const [layer, value] of Object.entries(report.evidence)) {
    if (!value || typeof value.status !== "string") continue;
    console.log(`${value.status.padEnd(8)} ${layer}${value.reason ? `  ${value.reason}` : ""}`);
  }
  const fits = Array.isArray(report.fits) ? report.fits : [];
  for (const fit of fits) {
    if (!isRecord(fit) || typeof fit.status !== "string") continue;
    console.log(`${fit.status.padEnd(8)} fit:${String(fit.connectionId ?? "?")}${fit.reason ? `  ${String(fit.reason)}` : ""}`);
  }
  console.log("");
  console.log(`summary: ${report.summary.pass} PASS / ${report.summary.fail} FAIL / ${report.summary.error} ERROR / ${report.summary.notRun} NOT_RUN / ${report.summary.skip} SKIP`);
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(usage());
    return;
  }
  const specPath = argument("--spec");
  if (!specPath) throw new VerifyInputError(`--spec is required.\n\n${usage()}`);
  const partsDir = argument("--parts-dir");
  const outPath = argument("--out");
  const jsonOnly = process.argv.includes("--json");
  const strict = process.argv.includes("--strict");

  const { bundle, baseDir } = await loadBundle(specPath);
  const spec = bundle.spec as { parts?: Array<{ id: string; source: string }> } | undefined;
  if (!spec || !Array.isArray(spec.parts)) throw new VerifyInputError("The bundle's spec has no parts array.");

  const meshes: Record<string, Buffer> = {};
  for (const part of spec.parts) {
    if (part.source !== "generated") continue;
    const file = partPath(part.id, bundle, baseDir, partsDir ? path.resolve(partsDir) : null);
    try {
      meshes[part.id] = await readFile(file);
    } catch (error) {
      throw new VerifyInputError(`Cannot read STL for part "${part.id}" at ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let source = bundle.source;
  if (!source && bundle.sourceFile) {
    source = await readFile(path.resolve(baseDir, bundle.sourceFile), "utf8");
  }
  let assemblyMesh: { stl: Buffer; sha256: string } | null = null;
  if (bundle.assemblyMesh) {
    const file = path.resolve(baseDir, bundle.assemblyMesh);
    const stl = await readFile(file);
    assemblyMesh = { stl, sha256: sha256Hex(stl) };
  }

  const report = await verifyAssembly({
    spec,
    meshes,
    source,
    fitRequirements: bundle.fitRequirements as never,
    kinematics: bundle.kinematics as never,
    assemblyMesh,
  });

  if (outPath) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.resolve(outPath), `${JSON.stringify(report, null, 2)}\n`);
    if (!jsonOnly) printReport(report);
    console.log(`report: ${path.resolve(outPath)}`);
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
  process.exitCode = verifyExitCode(report, { strict });
}

main().catch((error: unknown) => {
  if (error instanceof VerifyInputError) {
    console.error(`input error: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  if (error instanceof VerifyRuntimeError) {
    console.error(`verification failed: ${error.message}`);
    process.exitCode = 3;
    return;
  }
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 3;
});
