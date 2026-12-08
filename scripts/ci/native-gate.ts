#!/usr/bin/env bun
/**
 * Local native OpenSCAD gate.
 *
 * CI runs Core CI only. This script maps changed paths to the native OpenSCAD
 * test files that cover them, so a geometry change does not need the full
 * ~10-20 minute suite. It is intentionally local: no workflow calls it.
 *
 * Usage:
 *   bun run native:gate            # changed-only, since origin/main + working tree
 *   bun run native:gate --list     # print the mapped test files without running
 *   bun run native:gate --full     # run every native test file
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const TIMEOUT_MS = 60_000;
const MAX_CONCURRENCY = "1";

type Group = "render" | "assembly" | "sourcePose" | "mechanism";

const TEST_FILES: Record<Group, string[]> = {
  render: [
    "src/lib/tools/__tests__/circular-feature-observation.openscad.test.ts",
    "src/lib/tools/__tests__/scad-renderer.openscad.test.ts",
    "src/lib/tools/__tests__/openscad-daemon.openscad.test.ts",
    "src/lib/tools/__tests__/cad-manufacturing.openscad.test.ts",
    "src/lib/tools/__tests__/parameter-rebuild-dual-hole.openscad.test.ts",
  ],
  assembly: [
    "src/lib/tools/__tests__/assembly-hinge.openscad.test.ts",
    "src/lib/tools/__tests__/slider-crank.openscad.test.ts",
    "src/lib/tools/__tests__/retention-release.openscad.test.ts",
    "src/lib/tools/__tests__/pipeline-assembly.openscad.test.ts",
    "src/lib/tools/__tests__/assembly-reconstruction.openscad.test.ts",
    "src/lib/tools/__tests__/two-hole-hinge.openscad.test.ts",
    "src/lib/validation/__tests__/assembly-a001-contract.openscad.test.ts",
  ],
  sourcePose: [
    "src/lib/tools/__tests__/source-pose-verification.openscad.test.ts",
    "src/lib/tools/__tests__/slider-crank-source-pose.openscad.test.ts",
    "src/lib/tools/__tests__/slider-crank-product-source.openscad.test.ts",
  ],
  mechanism: [
    "src/lib/tools/__tests__/prismatic-guide.openscad.test.ts",
    "src/lib/tools/__tests__/piston-crank-product.openscad.test.ts",
    "src/lib/tools/__tests__/gear-coupling.openscad.test.ts",
    "src/lib/tools/__tests__/planetary-gear.openscad.test.ts",
  ],
};

const ALL_GROUPS: Group[] = ["render", "assembly", "sourcePose", "mechanism"];
const ALL_TESTS = [...new Set(ALL_GROUPS.flatMap((group) => TEST_FILES[group]))];

type Rule = {
  match: RegExp;
  groups: Group[];
  reason: string;
};

const RULES: Rule[] = [
  { match: /^src\/lib\/assembly\//, groups: ["assembly", "sourcePose", "mechanism"], reason: "assembly library" },
  { match: /^src\/lib\/geometry\//, groups: ["render", "sourcePose", "mechanism"], reason: "geometry library" },
  { match: /^src\/lib\/requirements\//, groups: ["assembly", "sourcePose"], reason: "requirement contract" },
  { match: /^src\/lib\/repair\//, groups: ["assembly", "sourcePose"], reason: "repair loop" },
  { match: /^src\/lib\/validation\//, groups: ["render", "assembly"], reason: "validation" },
  { match: /^src\/lib\/pipeline\//, groups: ["assembly", "sourcePose"], reason: "pipeline" },
  { match: /^src\/app\/api\/jobs\//, groups: ["assembly", "sourcePose"], reason: "job assembly routes" },
  { match: /^benchmarks\//, groups: ALL_GROUPS, reason: "native fixture" },
  { match: /^src\/lib\/tools\/__tests__\/[^/]+\.openscad\.test\.ts$/, groups: ALL_GROUPS, reason: "native test file" },
  { match: /^src\/lib\/tools\/(scad-renderer|cad-manufacturing|scad-library|scad-parameter)/, groups: ["render"], reason: "SCAD renderer" },
  { match: /^src\/lib\/tools\/(assembly-part-renderer|assembly-)/, groups: ["assembly", "sourcePose"], reason: "assembly renderer" },
  { match: /^src\/lib\/tools\/source-pose-/, groups: ["sourcePose"], reason: "source pose" },
  { match: /^src\/lib\/tools\/(slider-|retention-|pipeline-)/, groups: ["assembly", "sourcePose"], reason: "mechanism test path" },
  { match: /^src\/lib\/tools\/(gear-|planetary-|prismatic-|piston-)/, groups: ["mechanism", "assembly"], reason: "mechanism" },
  { match: /^src\/lib\/tools\//, groups: ALL_GROUPS, reason: "unclassified tool" },
  { match: /^package\.json$/, groups: ALL_GROUPS, reason: "test command or dependency" },
];

function runGit(args: string[]): string {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) return "";
  return result.stdout.trim();
}

function changedFiles(): string[] {
  const files = new Set<string>();
  const add = (output: string) => {
    for (const line of output.split("\n")) {
      const file = line.trim();
      if (file) files.add(file);
    }
  };

  const base = runGit(["rev-parse", "--verify", "origin/main"])
    ? "origin/main"
    : runGit(["rev-parse", "--verify", "main"])
      ? "main"
      : "";
  if (base) {
    add(runGit(["diff", "--name-only", "--diff-filter=ACMRTUXB", `${base}...HEAD`]));
  }
  add(runGit(["diff", "--name-only", "--diff-filter=ACMRTUXB"]));
  add(runGit(["diff", "--cached", "--name-only", "--diff-filter=ACMRTUXB"]));
  add(runGit(["ls-files", "--others", "--exclude-standard"]));

  return [...files].filter((file) => existsSync(path.join(ROOT, file))).sort();
}

function mapFiles(files: string[]): { tests: string[]; warnings: string[]; matched: boolean } {
  const tests = new Set<string>();
  const warnings: string[] = [];
  let matched = false;

  for (const file of files) {
    if (file.startsWith("bench/")) {
      warnings.push(`${file}: benchmark changes are not native tests; run bun run bench:smoke or the changed family check.`);
      continue;
    }

    if (ALL_TESTS.includes(file)) {
      matched = true;
      tests.add(file);
      continue;
    }

    const rule = RULES.find((candidate) => candidate.match.test(file));
    if (!rule) continue;

    matched = true;
    for (const group of rule.groups) {
      for (const testFile of TEST_FILES[group]) tests.add(testFile);
    }
  }

  return { tests: [...tests].sort(), warnings, matched };
}

function printHelp(): void {
  console.log(`Usage: bun run native:gate [--changed|--full|--list]

  --changed   Native tests for changed paths since origin/main plus the working tree (default)
  --full      Every native OpenSCAD test file
  --list      Print the mapped test files, do not render
  --help      Show this message

The gate is local only. CI runs Core CI; native OpenSCAD is not a workflow job.`);
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    printHelp();
    return;
  }

  const full = args.has("--full");
  const list = args.has("--list");
  const files = full ? [] : changedFiles();
  const mapped = full
    ? { tests: ALL_TESTS, warnings: [], matched: true }
    : mapFiles(files);

  if (!full && !mapped.matched) {
    console.log("NATIVE GATE: no native-relevant changes.");
    for (const warning of mapped.warnings) console.log(`  note: ${warning}`);
    return;
  }

  for (const warning of mapped.warnings) console.log(`  note: ${warning}`);

  if (mapped.tests.length === 0) {
    console.log("NATIVE GATE: no native tests mapped; nothing to run.");
    return;
  }

  console.log(`NATIVE GATE: ${full ? "full suite" : `${files.length} changed file(s)`} -> ${mapped.tests.length} test file(s)`);
  if (!full) {
    for (const file of files) console.log(`  changed: ${file}`);
  }
  for (const testFile of mapped.tests) console.log(`  test: ${testFile}`);

  if (list) {
    console.log("NATIVE GATE: --list only; no render started.");
    return;
  }

  console.log(`NATIVE GATE: running bun test --max-concurrency=${MAX_CONCURRENCY} --timeout ${TIMEOUT_MS} ...`);
  const result = spawnSync(
    "bun",
    ["test", `--max-concurrency=${MAX_CONCURRENCY}`, "--timeout", String(TIMEOUT_MS), ...mapped.tests],
    { cwd: ROOT, stdio: "inherit" },
  );

  if (result.error) {
    console.error(`NATIVE GATE: failed to start bun test: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`NATIVE GATE: FAILED (exit ${result.status ?? "unknown"}).`);
    process.exit(result.status ?? 1);
  }
  console.log("NATIVE GATE: OK.");
}

if (import.meta.main) main();
