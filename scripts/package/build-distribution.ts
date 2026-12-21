#!/usr/bin/env bun
/**
 * Build the local AgentSCAD distributable.
 *
 * The result is a packed tarball (`agentscad-<version>.tgz`) that contains the
 * CLI, the MCP stdio server and the SDK as Bun bundles, the read-only engine
 * assets (skills, case corpus, external agent skill), the type sources and the
 * licence notices. Nothing is published: the generated manifest keeps
 * `private: true`.
 *
 * Checks performed by the build, before packing:
 * - dependency completeness: every import of every shipped source file resolves
 *   inside the package, is a runtime builtin, or is a declared external;
 * - content audit: no secrets, databases, generated artifacts or unrelated
 *   repository files reach the stage or the tarball;
 * - third-party notices: the packages actually present in the bundles are read
 *   from node_modules and listed with their versions and licences.
 *
 * Usage: bun scripts/package/build-distribution.ts [--out <dir>]
 */
import stepRuntimeFiles from "./step-runtime-files.json";
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Not bundled: resolved from the host at run time. */
export const BUNDLE_EXTERNALS = [
  "sharp",
  "@prisma/client",
  "next/headers",
  "next/server",
  "@vercel/blob",
  "z-ai-web-dev-sdk",
] as const;

const ENTRYPOINTS = [
  { entry: "src/cli/agentscad.ts", outfile: "agentscad.js" },
  { entry: "src/mcp/server.ts", outfile: "server.js" },
  { entry: "src/sdk/index.ts", outfile: "index.js" },
] as const;

const ASSET_DIRECTORIES = ["skills", "cad_knowledge", "agent-skills/agentscad"] as const;
const EXCLUDED_ASSET_NAMES = new Set(["learned-patterns.json", ".DS_Store"]);

/** Paths that must never appear in the stage or the tarball. */
const FORBIDDEN_PATH_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(^|\/)\.env(\.[^/]*)?$/, reason: "environment file" },
  { pattern: /\.db(-journal)?$/, reason: "database file" },
  { pattern: /\.sqlite\d*$/, reason: "database file" },
  { pattern: /(^|\/)node_modules(\/|$)/, reason: "installed dependencies" },
  { pattern: /(^|\/)\.next(\/|$)/, reason: "build output" },
  { pattern: /^prisma\//, reason: "database schema and development database" },
  { pattern: /^bench\//, reason: "benchmark harness" },
  { pattern: /^docs\//, reason: "repository documentation" },
  { pattern: /(^|\/)\.git(\/|$)/, reason: "git metadata" },
  { pattern: /providers\.json$/, reason: "provider credentials" },
  { pattern: /\.(pem|key|p12)$/, reason: "key material" },
  { pattern: /^\.agentscad\//, reason: "workspace state" },
  { pattern: /watch-audit/, reason: "audit output" },
  { pattern: /\.tmp-db/, reason: "temporary database" },
  { pattern: /tsconfig\.tsbuildinfo$/, reason: "build cache" },
  { pattern: /bun\.lock$/, reason: "lockfile" },
  { pattern: /AGENTSCAD_HEADLESS_PROMPT\.md$/, reason: "user document" },
  { pattern: /CADAM_BENCHMARK_PILOT\.md$/, reason: "user document" },
  { pattern: /\.DS_Store$/, reason: "operating system metadata" },
];

export interface BuildOptions {
  /** Directory that receives the stage and the tarball. Default: <repo>/dist. */
  outDir?: string;
  log?: (message: string) => void;
}

export interface BuildResult {
  tarball: string;
  stageDir: string;
  version: string;
  tarballBytes: number;
  /** Every entry of the tarball, as printed by `tar -tzf`. */
  files: string[];
  /** Third-party packages found inside the bundles. */
  bundledPackages: string[];
  /** Number of TypeScript source files shipped for types. */
  sourceFiles: number;
  /** Bare packages that only type sources reference; never loaded at run time. */
  elidedPackages: string[];
}

// Line-anchored on purpose: a trailing from inside a string or a comment must
// not match an import on a later line.
const IMPORT_PATTERNS: RegExp[] = [
  /^[ \t]*(?:import|export)\b[^"'\n]*?\bfrom[ \t]*["']([^"'\n]+)["']/gm,
  /^[ \t]*\}[ \t]*from[ \t]*["']([^"'\n]+)["']/gm,
  /^[ \t]*import[ \t]*["']([^"'\n]+)["']/gm,
  /\bimport[ \t]*\([ \t]*["']([^"'\n]+)["'][ \t]*\)/g,
  /\brequire[ \t]*\([ \t]*["']([^"'\n]+)["'][ \t]*\)/g,
];

export function importSpecifiers(source: string): string[] {
  const found = new Set<string>();
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) found.add(match[1]);
  }
  return [...found];
}

const RESOLVE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".json", "/index.ts", "/index.tsx", "/index.js"];

function resolveLocal(fromFile: string, specifier: string, root: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = path.join(root, "src", specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier);
  else return null;
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not a file; try the next suffix
    }
  }
  return null;
}

function isBuiltin(specifier: string): boolean {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) return true;
  return builtinModules.includes(specifier);
}

async function copyDirectory(source: string, target: string): Promise<number> {
  let copied = 0;
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (EXCLUDED_ASSET_NAMES.has(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copied += await copyDirectory(from, to);
    else if (entry.isFile()) {
      await fs.copyFile(from, to);
      copied += 1;
    }
  }
  return copied;
}

/** Every source file reachable from the entry points, type imports included. */
async function collectSourceClosure(entries: string[]): Promise<string[]> {
  const seen = new Set<string>();
  const queue = entries.map((entry) => path.join(REPO_ROOT, entry));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await fs.readFile(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      const resolved = resolveLocal(file, specifier, REPO_ROOT);
      if (resolved && !seen.has(resolved)) queue.push(resolved);
    }
  }
  return [...seen]
    .filter((file) => !/\.test\.tsx?$/.test(file))
    .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join("/"))
    .sort();
}

/**
 * Fail when a shipped source imports something the package does not contain.
 *
 * A bare specifier must be a runtime builtin, a declared external, or a package
 * that is inside the bundles. A bare specifier that resolves in the node_modules
 * of the build machine but is in none of those sets was elided by the bundler
 * (a type-only or unused import): it is reported, not fatal, because the
 * runtime never loads it.
 */
async function checkImportClosure(
  stageDir: string,
  shipped: string[],
  bundledPackages: string[],
): Promise<{ violations: string[]; elided: string[] }> {
  const allowedBare = new Set<string>([...BUNDLE_EXTERNALS, ...bundledPackages, "bun:test"]);
  const violations: string[] = [];
  const elided = new Set<string>();
  for (const relative of shipped) {
    const file = path.join(stageDir, relative);
    const source = await fs.readFile(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      if (isBuiltin(specifier)) continue;
      if (resolveLocal(file, specifier, stageDir)) continue;
      const packageName = specifier.startsWith("@")
        ? specifier.split("/").slice(0, 2).join("/")
        : specifier.split("/")[0];
      if (allowedBare.has(packageName)) continue;
      if (existsSync(path.join(REPO_ROOT, "node_modules", packageName, "package.json"))) {
        elided.add(packageName);
        continue;
      }
      violations.push(relative + " -> " + specifier);
    }
  }
  return { violations, elided: [...elided].sort() };
}

async function walk(root: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...(await walk(root, relative)));
    else files.push(relative);
  }
  return files;
}

function auditPaths(paths: string[]): string[] {
  const problems: string[] = [];
  for (const raw of paths) {
    const relative = raw.replace(/^package\//, "");
    for (const { pattern, reason } of FORBIDDEN_PATH_PATTERNS) {
      if (pattern.test(relative)) problems.push(raw + " (" + reason + ")");
    }
  }
  return problems;
}

/** Packages whose code is inside the bundles, read from the module comments. */
async function scanBundledPackages(stageDir: string): Promise<string[]> {
  const packages = new Set<string>();
  for (const name of await fs.readdir(path.join(stageDir, "dist"))) {
    if (!name.endsWith(".js")) continue;
    const source = await fs.readFile(path.join(stageDir, "dist", name), "utf8");
    // Bun writes one comment per module, relative to the output directory, for
    // example `// ../../node_modules/zod/v4/core/core.js`.
    const pattern = /\/\/[^\n]*?node_modules\/((?:@[^/\s]+\/)?[^/\s]+)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) packages.add(match[1]);
  }
  return [...packages].sort();
}

async function thirdPartyNotices(bundled: string[], elided: string[]): Promise<string> {
  const rows: string[] = [];
  for (const name of bundled) {
    let version = "unknown";
    let license = "see package";
    try {
      const manifest = JSON.parse(
        await fs.readFile(path.join(REPO_ROOT, "node_modules", name, "package.json"), "utf8"),
      ) as { version?: unknown; license?: unknown };
      if (typeof manifest.version === "string") version = manifest.version;
      if (typeof manifest.license === "string") license = manifest.license;
      else if (manifest.license && typeof manifest.license === "object") {
        license = String((manifest.license as { type?: unknown }).type ?? "see package");
      }
    } catch {
      // Keep the defaults: the package is in the bundle but its manifest is unreadable.
    }
    rows.push("| `" + name + "` | " + version + " | " + license + " |");
  }
  const externalRows = BUNDLE_EXTERNALS.map(
    (name) => "| `" + name + "` | not bundled | resolved from the host |",
  );
  const elidedRows = elided.map(
    (name) => "| `" + name + "` | not bundled | referenced by type sources only |",
  );
  return [
    "# Third-party notices",
    "",
    "AgentSCAD is distributed under the MIT licence (see LICENSE).",
    "",
    "## Bundled packages",
    "",
    "The following packages are compiled into the bundles under `dist/`.",
    "",
    "| Package | Version | Licence |",
    "|---|---|---|",
    ...(rows.length > 0 ? rows : ["| none detected | - | - |"]),
    "",
    "## Optional and host-resolved dependencies",
    "",
    "These are not bundled. `sharp` is optional and is needed only for PNG previews.",
    "",
    "| Package | State | Note |",
    "|---|---|---|",
    ...externalRows,
    ...elidedRows,
    "",
  ].join("\n");
}

function packageReadme(version: string): string {
  return [
    "# agentscad " + version + " (local distributable)",
    "",
    "Headless AgentSCAD: the `agentscad` CLI, the `agentscad-mcp` stdio server and the",
    "TypeScript SDK, packed for local installation. This package is **not published**;",
    "install it from the tarball that `scripts/package/build-distribution.ts` produced.",
    "",
    "## Requirements",
    "",
    "- Bun (tested with 1.3.13). The bins use `#!/usr/bin/env bun`; Node is untested.",
    "- OpenSCAD on `PATH`, or `OPENSCAD_BIN` pointing at the binary, for compile, render,",
    "  rebuild, export and drawing extrude.",
    "- Native offline STEP: use Python 3.12 with build123d==0.10.0 and compatible cadquery-ocp<8.",
    "  Set AGENTSCAD_CAD_PYTHON to the absolute path of that environment’s python executable.",
    "  Source files are included; Bun, Python and native wheels are not bundled.",
    "  Example: agentscad step inspect drawer.step --json; MCP: --profile cad-import or cad-import-thin.",
    "  Provider-assisted STEP selection and drawing build require a source installation.",
    "- `sharp` is optional: install it next to this package for PNG previews.",
    "",
    "## Install",
    "",
    "```bash",
    "npm install ./agentscad-" + version + ".tgz",
    "```",
    "",
    "## Use",
    "",
    "```bash",
    "./node_modules/.bin/agentscad skills install codex   # or: skills install claude",
    "npx agentscad doctor",
    "npx agentscad render model.scad --no-preview",
    "npx agentscad verify --spec verify.json",
    "```",
    "",
    "```ts",
    'import { createAgentSCAD } from "agentscad/sdk";',
    "const cad = createAgentSCAD({ workspace: process.cwd() });",
    'const rendered = await cad.render({ sourcePath: "model.scad", preview: false });',
    "```",
    "",
    "The skill installer writes only project-local instructions; MCP registration is separate.",
    "Local STEP MCP configuration (stdio; replace paths; set AGENTSCAD_CAD_PYTHON as above):",
    "",
    "```json",
    '{ "command": "bun", "args": ["<install-dir>/node_modules/agentscad/bin/agentscad-mcp.js", "--workspace", "<absolute-project>", "--profile", "cad-import"] }',
    "```",
    "",
    "## Limitations",
    "",
    "- Managed jobs (`job.*`, `version.*`, `outcome.*`, `evidence.*`) need a database and",
    "  a model provider; in this package they return `CAPABILITY_UNAVAILABLE`.",
    "- Mesh rules R001-R003 stay `NOT_RUN`: the Python validator belongs to the",
    "  application runtime.",
    "- The SDK ships its types as TypeScript sources that use the `@/` path alias; map",
    "  `@/*` to `<package>/src/*` in a consumer `tsconfig.json` for editor type-checking.",
    "",
  ].join("\n");
}

function stageManifest(version: string): Record<string, unknown> {
  const sdk = {
    types: "./src/sdk/index.ts",
    bun: "./dist/index.js",
    import: "./dist/index.js",
    default: "./dist/index.js",
  };
  return {
    name: "agentscad",
    version,
    private: true,
    description:
      "AgentSCAD headless CAD engine: CLI, MCP stdio server and TypeScript SDK. Local distributable; not published.",
    license: "MIT",
    type: "module",
    engines: { bun: ">=1.3.0" },
    bin: {
      "agentscad": "bin/agentscad.js",
      "agentscad-mcp": "bin/agentscad-mcp.js",
    },
    exports: {
      ".": sdk,
      "./sdk": sdk,
      "./package.json": "./package.json",
    },
    files: [
      "bin",
      "dist",
      "src",
      "runtime/step",
      "scripts",
      "skills",
      "cad_knowledge",
      "agent-skills",
      "LICENSE",
      "README.md",
      "THIRD_PARTY_NOTICES.md",
    ],
    dependencies: {},
    peerDependencies: { sharp: "^0.34.3" },
    peerDependenciesMeta: { sharp: { optional: true } },
  };
}

export async function buildDistribution(options: BuildOptions = {}): Promise<BuildResult> {
  const log = options.log ?? (() => {});
  const outDir = path.resolve(options.outDir ?? path.join(REPO_ROOT, "dist"));
  const stageDir = path.join(outDir, "agentscad-package");
  const rootManifest = JSON.parse(await fs.readFile(path.join(REPO_ROOT, "package.json"), "utf8")) as {
    version: string;
  };
  const version = rootManifest.version;

  await fs.rm(stageDir, { recursive: true, force: true });
  await fs.mkdir(path.join(stageDir, "dist"), { recursive: true });
  await fs.mkdir(path.join(stageDir, "bin"), { recursive: true });

  // 1. Bundles. Externals stay host-resolved; everything else is compiled in.
  // Splitting is required: without it the bundler hoists the external
  // @prisma/client import of the lazily loaded job modules to the top of the
  // entry file, and a package without a generated Prisma client fails at
  // startup instead of only when a managed operation is called.
  for (const { entry, outfile } of ENTRYPOINTS) {
    const result = await Bun.build({
      entrypoints: [path.join(REPO_ROOT, entry)],
      target: "bun",
      outdir: path.join(stageDir, "dist"),
      splitting: true,
      external: [...BUNDLE_EXTERNALS],
      minify: false,
    });
    if (!result.success) {
      throw new Error(
        "Bundle failed for " + entry + ": " + result.logs.map((item) => String(item)).join("; "),
      );
    }
    if (!existsSync(path.join(stageDir, "dist", outfile))) {
      throw new Error("Bundle for " + entry + " did not produce dist/" + outfile);
    }
    log("bundled " + entry + " -> dist/" + outfile);
  }

  // 2. Bin launchers.
  await fs.writeFile(
    path.join(stageDir, "bin", "agentscad.js"),
    '#!/usr/bin/env bun\n// agentscad CLI launcher (local distributable)\nimport "../dist/agentscad.js";\n',
  );
  await fs.writeFile(
    path.join(stageDir, "bin", "agentscad-mcp.js"),
    '#!/usr/bin/env bun\n// AgentSCAD MCP stdio server launcher (local distributable)\nimport "../dist/server.js";\n',
  );

  // 3. Engine assets.
  for (const directory of ASSET_DIRECTORIES) {
    await copyDirectory(path.join(REPO_ROOT, directory), path.join(stageDir, directory));
  }

  // Only runtime modules identified for offline STEP. Never copy a benchmark directory.
  for (const [from, to, files] of [
    ["bench/cadgenbench", "runtime/step", stepRuntimeFiles],
    ["scripts", "scripts", ["step_pipeline.py", "step_intent.py", "step_compound_review.py"]],
  ] as const) {
    await fs.mkdir(path.join(stageDir, to), { recursive: true });
    for (const file of files) {
      if (!/^[a-z][a-z0-9_]*\.py$/.test(file) || file.startsWith("test_") || file === "run.py")
        throw new Error("Not an offline STEP runtime asset: " + file);
      await fs.copyFile(path.join(REPO_ROOT, from, file), path.join(stageDir, to, file));
    }
  }

  // 4. Type sources: the import closure of the three entry points.
  const shipped = await collectSourceClosure(ENTRYPOINTS.map((item) => item.entry));
  for (const relative of shipped) {
    const target = path.join(stageDir, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(REPO_ROOT, relative), target);
  }
  const bundledPackages = await scanBundledPackages(stageDir);
  const { violations, elided } = await checkImportClosure(stageDir, shipped, bundledPackages);
  if (violations.length > 0) {
    throw new Error("Dependency completeness check failed:\n  " + violations.join("\n  "));
  }
  log(
    "shipped " + shipped.length + " source files; import closure complete; elided type-only packages: " +
      (elided.length > 0 ? elided.join(", ") : "none"),
  );

  // 5. Manifest, README, licence, notices.
  await fs.writeFile(
    path.join(stageDir, "package.json"),
    JSON.stringify(stageManifest(version), null, 2) + "\n",
  );
  await fs.writeFile(path.join(stageDir, "README.md"), packageReadme(version));
  await fs.copyFile(path.join(REPO_ROOT, "LICENSE"), path.join(stageDir, "LICENSE"));
  await fs.writeFile(
    path.join(stageDir, "THIRD_PARTY_NOTICES.md"),
    await thirdPartyNotices(bundledPackages, elided),
  );

  // 6. Content audit of the stage.
  const stageProblems = auditPaths(await walk(stageDir));
  if (stageProblems.length > 0) {
    throw new Error("Content audit failed:\n  " + stageProblems.join("\n  "));
  }

  // 7. Pack.
  const pack = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", outDir], {
    cwd: stageDir,
    encoding: "utf8",
  });
  if (pack.status !== 0) {
    throw new Error("npm pack failed: " + (pack.stderr || pack.stdout));
  }
  const tarballName = (pack.stdout.trim().split("\n").pop() ?? "").trim();
  const tarball = path.join(outDir, tarballName);
  const listing = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" });
  if (listing.status !== 0) throw new Error("tar failed: " + listing.stderr);
  const files = listing.stdout.trim().split("\n").filter(Boolean);
  const tarballProblems = auditPaths(files);
  if (tarballProblems.length > 0) {
    throw new Error("Tarball audit failed:\n  " + tarballProblems.join("\n  "));
  }

  const stat = await fs.stat(tarball);
  log("packed " + tarball + " (" + stat.size + " bytes, " + files.length + " entries)");
  return {
    tarball,
    stageDir,
    version,
    tarballBytes: stat.size,
    files,
    bundledPackages,
    sourceFiles: shipped.length,
    elidedPackages: elided,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const outIndex = argv.indexOf("--out");
  const outDir = outIndex >= 0 && argv[outIndex + 1] ? argv[outIndex + 1] : undefined;
  const result = await buildDistribution({ outDir, log: (message) => console.error(message) });
  console.log(
    JSON.stringify(
      {
        tarball: result.tarball,
        stageDir: result.stageDir,
        version: result.version,
        tarballBytes: result.tarballBytes,
        files: result.files,
        bundledPackages: result.bundledPackages,
        sourceFiles: result.sourceFiles,
        elidedPackages: result.elidedPackages,
      },
      null,
      2,
    ),
  );
}
