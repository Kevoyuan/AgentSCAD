#!/usr/bin/env bun
/**
 * Classify every TypeScript module by how it can be reached.
 *
 * The point is to answer "what is actually dead?" with evidence instead of a
 * guess. A file is only reported as unwired when three independent channels
 * agree that nothing consumes it:
 *
 *   1. the import graph (static `import` / `from` / `require` specifiers);
 *   2. the package.json script targets;
 *   3. a raw text scan of every other tracked text file, which catches the
 *      consumers the graph cannot see: vercel.json build commands, CI
 *      workflows, Dockerfile, `.cjs` helpers and documentation.
 *
 * Channel 3 is why this exists as a script and not as a one-off grep: the same
 * file can look dead to the graph and still be the entry point of a Vercel
 * build. The output keeps those cases separate instead of folding them into
 * one "dead" bucket.
 *
 * Usage:
 *   bun scripts/ci/import-reachability.ts
 *   bun scripts/ci/import-reachability.ts --json /tmp/reachability.json
 *   bun scripts/ci/import-reachability.ts --fail-on-unwired
 *
 * Exit code is 0 unless `--fail-on-unwired` is passed and a file is unwired.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const SCANNED_DIRECTORIES = ["src", "scripts", "bench", "bin"];
const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".mjs"];
const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js", ".json", ".md", ".mdx",
  ".yml", ".yaml", ".toml", ".sh", ".py", ".scad", ".txt", ".html", "",
]);
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".next", ".git", "dist", "coverage"]);

export type ReachabilityClass = "PROD" | "TEST_FILE" | "SCRIPT_ONLY" | "TEST_ONLY" | "UNWIRED";

export interface ModuleRecord {
  file: string;
  lines: number;
  imports: string[];
  importedBy: string[];
  reachability: ReachabilityClass;
  /** Files outside the graph that mention this module, split by channel. */
  externalReferences: Array<{ file: string; channel: "config" | "docs" | "code" }>;
}

export interface ReachabilityResult {
  root: string;
  files: number;
  roots: { prod: number; script: number; test: number };
  reachableFromProd: number;
  modules: ModuleRecord[];
  totals: Record<ReachabilityClass, { files: number; lines: number }>;
  /** Unwired modules split by what (if anything) still points at them. */
  unwiredBreakdown: {
    unreferenced: { files: number; lines: number };
    configReferenced: ModuleRecord[];
    documentedOnly: ModuleRecord[];
  };
}

export function listModuleFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (MODULE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
        files.push(absolute);
      }
    }
  };
  for (const directory of SCANNED_DIRECTORIES) walk(path.join(root, directory));
  return files.sort();
}

/** Resolve an import specifier to a file in the module set, or null for packages. */
export function resolveSpecifier(
  from: string,
  specifier: string,
  moduleSet: Set<string>,
  root: string
): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = path.join(root, "src", specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier);
  else return null;
  const withoutExtension = base.replace(/\.(ts|tsx|mts|mjs|js)$/, "");
  for (const candidate of [
    `${withoutExtension}.ts`,
    `${withoutExtension}.tsx`,
    `${withoutExtension}.mts`,
    path.join(withoutExtension, "index.ts"),
    path.join(withoutExtension, "index.tsx"),
  ]) {
    if (moduleSet.has(candidate)) return candidate;
  }
  return null;
}

/** Line count with `wc -l` semantics: a trailing newline does not open a new line. */
export function countLines(source: string): number {
  if (source === "") return 0;
  const newlines = (source.match(/\n/g) ?? []).length;
  return source.endsWith("\n") ? newlines : newlines + 1;
}

const IMPORT_PATTERN =
  /(?:import\s+[^"'`]*?from\s*|import\s*\(\s*|require\s*\(\s*|export\s+[^"'`]*?from\s*)["'`]([^"'`]+)["'`]/g;

export function buildGraph(root: string): {
  files: string[];
  moduleSet: Set<string>;
  imports: Map<string, string[]>;
  importedBy: Map<string, string[]>;
} {
  const files = listModuleFiles(root);
  const moduleSet = new Set(files);
  const imports = new Map<string, string[]>();
  const importedBy = new Map<string, string[]>();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const targets = new Set<string>();
    for (const match of source.matchAll(IMPORT_PATTERN)) {
      const resolved = resolveSpecifier(file, match[1], moduleSet, root);
      if (resolved) targets.add(resolved);
    }
    imports.set(file, [...targets]);
    for (const target of targets) {
      const existing = importedBy.get(target) ?? [];
      existing.push(file);
      importedBy.set(target, existing);
    }
  }
  return { files, moduleSet, imports, importedBy };
}

export function isTestFile(file: string, root: string): boolean {
  const relative = path.relative(root, file).split(path.sep).join("/");
  return /(^|\/)(__tests__\/|.*\.(test|spec)\.(ts|tsx|mts)$)/.test(relative);
}

export function findProdRoots(files: string[], root: string): string[] {
  return files.filter((file) => {
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (/^(src\/)?(middleware|instrumentation|proxy)\.(ts|mts)$/.test(relative)) return true;
    return (
      relative.startsWith("src/app/") &&
      /(^|\/)(route|page|layout|loading|error|not-found|template|default|global-error)\.(ts|tsx|mts)$/.test(
        relative
      )
    );
  });
}

export function findScriptRoots(files: string[], root: string): string[] {
  const fileSet = new Set(files);
  const packageJsonPath = path.join(root, "package.json");
  let parsed: { scripts?: Record<string, string> };
  try {
    parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { scripts?: Record<string, string> };
  } catch {
    return [];
  }
  const roots = new Set<string>();
  for (const command of Object.values(parsed.scripts ?? {})) {
    for (const token of String(command).split(/[\s|;&]+/)) {
      const cleaned = token.replace(/^["']|["']$/g, "");
      if (!MODULE_EXTENSIONS.some((extension) => cleaned.endsWith(extension))) continue;
      const absolute = path.join(root, cleaned);
      if (fileSet.has(absolute)) roots.add(absolute);
    }
  }
  return [...roots].sort();
}

function reachableFrom(seeds: string[], imports: Map<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const stack = [...seeds];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const target of imports.get(file) ?? []) {
      if (!seen.has(target)) stack.push(target);
    }
  }
  return seen;
}

export function indexTextFiles(root: string): Map<string, string> {
  const index = new Map<string, string>();
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      const extension = path.extname(entry.name);
      if (!TEXT_EXTENSIONS.has(extension)) continue;
      try {
        if (statSync(absolute).size > 2 * 1024 * 1024) continue;
        index.set(absolute, readFileSync(absolute, "utf8"));
      } catch {
        // Unreadable files cannot contribute references; skip them.
      }
    }
  };
  walk(root);
  return index;
}

function channelOf(file: string, root: string): "config" | "docs" | "code" {
  const relative = path.relative(root, file).split(path.sep).join("/");
  const base = path.basename(file);
  if (/\.(md|mdx)$/.test(relative)) return "docs";
  if (
    base === "package.json" ||
    base === "vercel.json" ||
    base === "Dockerfile" ||
    base.startsWith("Dockerfile.") ||
    /^\.github\//.test(relative) ||
    /\.(ya?ml|json|toml|sh|cjs|mjs)$/.test(relative)
  ) {
    return "config";
  }
  return "code";
}

/** Names a reference could plausibly use for a module. */
function referenceTokens(file: string, root: string): string[] {
  const relative = path.relative(root, file).split(path.sep).join("/");
  const withoutExtension = relative.replace(/\.(ts|tsx|mts|mjs)$/, "");
  const base = path.basename(relative);
  // Bare identifiers are too noisy ("sidebar" appears in prose); keep the
  // path-shaped tokens and the "@/" alias form that real imports use.
  const alias = withoutExtension.startsWith("src/") ? `@/${withoutExtension.slice(4)}` : null;
  return [...new Set([relative, base, withoutExtension, ...(alias ? [alias] : [])])];
}

export function analyse(root: string): ReachabilityResult {
  const { files, imports, importedBy } = buildGraph(root);
  const prodRoots = findProdRoots(files, root);
  const scriptRoots = findScriptRoots(files, root);
  const testRoots = files.filter((file) => isTestFile(file, root));

  const fromProd = reachableFrom(prodRoots, imports);
  const fromScript = reachableFrom([...scriptRoots, ...prodRoots], imports);
  const fromTest = reachableFrom([...testRoots, ...scriptRoots, ...prodRoots], imports);

  const textFiles = indexTextFiles(root);
  const modules: ModuleRecord[] = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    const lineCount = countLines(readFileSync(file, "utf8"));
    let reachability: ReachabilityClass;
    if (isTestFile(file, root)) reachability = "TEST_FILE";
    else if (fromProd.has(file)) reachability = "PROD";
    else if (fromScript.has(file)) reachability = "SCRIPT_ONLY";
    else if (fromTest.has(file)) reachability = "TEST_ONLY";
    else reachability = "UNWIRED";

    const externalReferences: ModuleRecord["externalReferences"] = [];
    if (reachability === "UNWIRED") {
      const tokens = referenceTokens(file, root);
      for (const [other, content] of textFiles) {
        if (other === file) continue;
        if (tokens.some((token) => content.includes(token))) {
          externalReferences.push({ file: path.relative(root, other).split(path.sep).join("/"), channel: channelOf(other, root) });
        }
      }
    }

    modules.push({
      file: relative,
      lines: lineCount,
      imports: (imports.get(file) ?? []).map((target) => path.relative(root, target).split(path.sep).join("/")),
      importedBy: (importedBy.get(file) ?? []).map((source) => path.relative(root, source).split(path.sep).join("/")),
      reachability,
      externalReferences,
    });
  }

  const totals: Record<ReachabilityClass, { files: number; lines: number }> = {
    PROD: { files: 0, lines: 0 },
    TEST_FILE: { files: 0, lines: 0 },
    SCRIPT_ONLY: { files: 0, lines: 0 },
    TEST_ONLY: { files: 0, lines: 0 },
    UNWIRED: { files: 0, lines: 0 },
  };
  for (const record of modules) {
    totals[record.reachability].files += 1;
    totals[record.reachability].lines += record.lines;
  }

  const unwired = modules.filter((record) => record.reachability === "UNWIRED");
  const configReferenced = unwired.filter((record) => record.externalReferences.some((reference) => reference.channel === "config"));
  const documentedOnly = unwired.filter(
    (record) =>
      !configReferenced.includes(record) &&
      record.externalReferences.length > 0 &&
      record.externalReferences.every((reference) => reference.channel === "docs")
  );
  const unreferenced = unwired.filter(
    (record) => !configReferenced.includes(record) && !documentedOnly.includes(record)
  );

  return {
    root,
    files: files.length,
    roots: { prod: prodRoots.length, script: scriptRoots.length, test: testRoots.length },
    reachableFromProd: fromProd.size,
    modules,
    totals,
    unwiredBreakdown: {
      unreferenced: {
        files: unreferenced.length,
        lines: unreferenced.reduce((sum, record) => sum + record.lines, 0),
      },
      configReferenced,
      documentedOnly,
    },
  };
}

export function formatReport(result: ReachabilityResult): string {
  const lines: string[] = [];
  lines.push(
    `modules: ${result.files} | roots: ${result.roots.prod} prod, ${result.roots.script} script, ${result.roots.test} test`
  );
  lines.push(`reachable from a product entry: ${result.reachableFromProd}`);
  lines.push(
    `PROD ${result.totals.PROD.files} files / ${result.totals.PROD.lines} lines | ` +
      `TEST_FILE ${result.totals.TEST_FILE.files}/${result.totals.TEST_FILE.lines} | ` +
      `SCRIPT_ONLY ${result.totals.SCRIPT_ONLY.files}/${result.totals.SCRIPT_ONLY.lines} | ` +
      `TEST_ONLY ${result.totals.TEST_ONLY.files}/${result.totals.TEST_ONLY.lines} | ` +
      `UNWIRED ${result.totals.UNWIRED.files}/${result.totals.UNWIRED.lines}`
  );
  const { unreferenced, configReferenced, documentedOnly } = result.unwiredBreakdown;
  lines.push("");
  lines.push(`unwired: ${result.totals.UNWIRED.files} files / ${result.totals.UNWIRED.lines} lines`);
  lines.push(`  no reference anywhere: ${unreferenced.files} files / ${unreferenced.lines} lines`);
  lines.push(`  referenced by config/CI: ${configReferenced.length} files (not dead, do not delete)`);
  for (const record of configReferenced) {
    const channels = [...new Set(record.externalReferences.map((reference) => reference.file))].slice(0, 3);
    lines.push(`    ${record.file} <- ${channels.join(", ")}`);
  }
  const documentedLines = documentedOnly.reduce((sum, record) => sum + record.lines, 0);
  lines.push(`  referenced only by docs: ${documentedOnly.length} files / ${documentedLines} lines (update the docs with the deletion)`);

  const list = (title: string, modules: ModuleRecord[]): void => {
    if (modules.length === 0) return;
    lines.push("");
    lines.push(`== ${title} ==`);
    for (const record of [...modules].sort((a, b) => b.lines - a.lines)) {
      lines.push(`${String(record.lines).padStart(5)}  ${record.file}`);
    }
  };
  const unreferencedModules = result.modules.filter(
    (record) =>
      record.reachability === "UNWIRED" &&
      record.externalReferences.length === 0
  );
  list("UNWIRED: no reference", unreferencedModules);
  list("UNWIRED: docs only", documentedOnly);
  list("TEST_ONLY", result.modules.filter((record) => record.reachability === "TEST_ONLY"));
  return lines.join("\n");
}

function main(): number {
  const argv = process.argv.slice(2);
  const rootIndex = argv.indexOf("--root");
  const root = rootIndex >= 0 ? path.resolve(argv[rootIndex + 1]) : path.resolve(import.meta.dir, "..", "..");
  const jsonIndex = argv.indexOf("--json");
  const result = analyse(root);
  console.log(formatReport(result));
  if (jsonIndex >= 0) {
    const jsonPath = argv[jsonIndex + 1];
    if (!jsonPath) throw new Error("--json requires a path");
    writeFileSync(jsonPath, JSON.stringify(result, null, 2), "utf8");
    console.log(`\nreport written to ${jsonPath}`);
  }
  if (argv.includes("--fail-on-unwired") && result.totals.UNWIRED.files > 0) return 1;
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
