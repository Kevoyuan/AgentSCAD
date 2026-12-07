#!/usr/bin/env bun
/**
 * Compare two benchmark reports after removing the fields that are not
 * scheduling-stable:
 *
 *   - `createdAt`: wall-clock timestamp;
 *   - `timingsMs`: measured duration;
 *   - `sha256` / `artifactSha256`: raw STL bytes can differ between two serial
 *     runs because OpenSCAD's CGAL facet order is not stable, even when the
 *     measured triangle count and volume are identical.
 *
 * Everything else (case status, each requirement status, bounds, triangle
 * counts, volumes, reasons) must match. This is the evidence check for a serial
 * vs concurrent run, not a claim that the two files are byte-identical.
 *
 * Usage:
 *   bun scripts/ci/compare-bench-reports.ts serial.json parallel.json
 */
import { readFileSync } from "node:fs";
import { canonicalJson } from "../../src/lib/canonical-json";

const VOLATILE_KEYS = new Set(["createdAt", "sha256", "artifactSha256", "timingsMs"]);

export function stripVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !VOLATILE_KEYS.has(key))
        .map(([key, entry]) => [key, stripVolatile(entry)]),
    );
  }
  return value;
}

export function compareBenchReports(left: unknown, right: unknown): string | null {
  const a = canonicalJson(stripVolatile(left));
  const b = canonicalJson(stripVolatile(right));
  return a === b
    ? null
    : "Reports differ after removing timestamps, timings and raw content hashes.";
}

if (import.meta.main) {
  const [leftPath, rightPath] = process.argv.slice(2);
  if (!leftPath || !rightPath) {
    console.error("usage: bun scripts/ci/compare-bench-reports.ts <left.json> <right.json>");
    process.exit(2);
  }
  const left = JSON.parse(readFileSync(leftPath, "utf8"));
  const right = JSON.parse(readFileSync(rightPath, "utf8"));
  const problem = compareBenchReports(left, right);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  console.log("MATCH: scheduling-stable fields are identical.");
}
