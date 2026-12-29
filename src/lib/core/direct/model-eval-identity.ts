import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import openScadPolicy from "../../../../config/openscad-wasm-runtime.json";
import { AgentScadError, type ExecutionBackend } from "@/lib/core/contracts";
import type { ModelRuntimeIdentity, ModelDependencyDigest } from "@/lib/core/contracts/model-eval";
import { probeMeshValidator } from "@/lib/core/runtime/probe";
import { sha256Of } from "@/lib/core/workspace/files";
import { isInside, resolveWorkspace } from "@/lib/core/workspace/paths";
import { declaredIncludes } from "@/lib/core/watch/includes";
import { resolveCsgBackend } from "@/lib/tools/openscad-backend";
import { resolveOpenScadDaemonPath } from "@/lib/tools/openscad-daemon-runtime";

const execFileAsync = promisify(execFile);
const MAX_HASH_BINARY_BYTES = 16 * 1024 * 1024;
const MAX_DEP_DEPTH = 8;
const MAX_DEP_FILES = 64;
const MAX_DEP_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_DEP_BYTES = 16 * 1024 * 1024;

// Mask comments and string literals without changing newlines, so commented
// include/use text cannot trigger dependency errors or disable caching.
const SCAD_MASK = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"/g;

function maskCommentsAndStrings(source: string): string {
  return source.replace(SCAD_MASK, (match) => match.replace(/[^\r\n]/g, " "));
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

async function resolveExecutablePath(command: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (command.includes("/") || command.includes("\\") || path.isAbsolute(command)) {
    return path.resolve(command);
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  const exts = process.platform === "win32"
    ? (env.PATHEXT?.split(";").filter(Boolean) ?? [".EXE", ".CMD", ".BAT", ".COM"])
    : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of process.platform === "win32" && !path.extname(command) ? ["", ...exts] : [""]) {
      const candidate = path.join(dir, command + ext);
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

async function fingerprintFile(filePath: string): Promise<{ realPath: string; fingerprint: string } | null> {
  try {
    const realPath = await fs.realpath(filePath);
    const stat = await fs.stat(realPath);
    if (!stat.isFile()) return null;
    if (stat.size <= MAX_HASH_BINARY_BYTES) {
      const bytes = await fs.readFile(realPath);
      return { realPath, fingerprint: `sha256:${sha256Of(bytes)}` };
    }
    return {
      realPath,
      // Omit ctimeMs: Windows NTFS/AV scans can bump ctime on unchanged executables.
      fingerprint: `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
    };
  } catch {
    return null;
  }
}

async function probeNativeVersion(command: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, ["--version"], {
      timeout: 5_000,
      env,
      shell: false,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    return combined ? combined.split(/\r?\n/)[0].slice(0, 200) : null;
  } catch {
    return null;
  }
}

/**
 * Compute a strict runtime identity for cache-key binding and provenance.
 * Fails closed for caching (`cacheable: false`) whenever executable, WASM
 * runtime, worker/sandbox script, CSG backend, or validator identity cannot
 * be established reliably.
 */
export async function resolveRuntimeIdentity(
  backend: Exclude<ExecutionBackend, "none">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelRuntimeIdentity> {
  const uncacheableReasons: string[] = [];
  let csgBackend = "unknown";
  try {
    csgBackend = resolveCsgBackend(env);
  } catch {
    uncacheableReasons.push("CSG backend configuration could not be resolved.");
  }

  let engine: ModelRuntimeIdentity["engine"];
  if (backend === "wasm") {
    const configuredPath = env.AGENTSCAD_OPENSCAD_WASM_PATH?.trim()
      || path.join(process.cwd(), ".openscad-runtime", openScadPolicy.runtime_filename);
    const fp = await fingerprintFile(configuredPath);
    const workerFp = await fingerprintFile(path.join(process.cwd(), "scripts", "openscad-wasm-worker.cjs"));
    const sandboxFp = await fingerprintFile(path.join(process.cwd(), "scripts", "openscad-wasm-sandbox.cjs"));
    const nodeBin = env.AGENTSCAD_NODE_BIN?.trim() || (process.versions.bun ? process.execPath : "node");
    if (!fp) {
      uncacheableReasons.push("OpenSCAD WASM runtime file could not be fingerprinted.");
      engine = { kind: "wasm", path: configuredPath, fingerprint: null, version: openScadPolicy.version };
    } else if (!workerFp || !sandboxFp) {
      uncacheableReasons.push("OpenSCAD WASM worker/sandbox scripts could not be fingerprinted.");
      engine = { kind: "wasm", path: fp.realPath, fingerprint: fp.fingerprint, version: openScadPolicy.version };
    } else {
      const actualSha = fp.fingerprint.startsWith("sha256:") ? fp.fingerprint.slice("sha256:".length) : null;
      if (actualSha && actualSha !== openScadPolicy.runtime_sha256) {
        uncacheableReasons.push("OpenSCAD WASM runtime SHA-256 does not match policy.");
      }
      const combined = sha256Of(
        JSON.stringify({
          runtime: fp.fingerprint,
          worker: workerFp.fingerprint,
          sandbox: sandboxFp.fingerprint,
          policyVersion: openScadPolicy.version,
          policySha: openScadPolicy.runtime_sha256,
          nodeBin,
          hostVersion: process.version,
        }),
      );
      engine = {
        kind: "wasm",
        path: fp.realPath,
        fingerprint: `wasm:${combined}`,
        version: openScadPolicy.version,
      };
    }
  } else if (backend === "daemon") {
    const daemonPath = resolveOpenScadDaemonPath(env);
    const fp = await fingerprintFile(daemonPath);
    if (!fp) {
      uncacheableReasons.push("OpenSCAD daemon binary could not be fingerprinted.");
    }
    engine = {
      kind: "daemon",
      path: fp?.realPath ?? daemonPath,
      fingerprint: fp?.fingerprint ?? null,
      version: null,
    };
  } else {
    const command = env.OPENSCAD_BIN?.trim() || "openscad";
    const resolved = await resolveExecutablePath(command, env);
    const fp = resolved ? await fingerprintFile(resolved) : null;
    const version = resolved ? await probeNativeVersion(resolved, env) : null;
    if (!resolved || !fp || !version) {
      uncacheableReasons.push("Native OpenSCAD binary path, fingerprint, or version could not be established.");
    }
    engine = {
      kind: "native",
      path: fp?.realPath ?? resolved ?? command,
      fingerprint: fp && version ? `${fp.fingerprint}|ver:${version}` : fp?.fingerprint ?? null,
      version,
    };
  }

  let meshValidator: ModelRuntimeIdentity["meshValidator"];
  try {
    const validator = await probeMeshValidator();
    if (!validator.installed) {
      meshValidator = { installed: false, pythonPath: null, scriptSha256: null };
    } else {
      const pyFp = await fingerprintFile(validator.pythonPath);
      const scriptFp = await fingerprintFile(validator.scriptPath);
      if (!pyFp || !scriptFp) {
        uncacheableReasons.push("Installed Python mesh validator could not be fingerprinted.");
      }
      meshValidator = {
        installed: true,
        pythonPath: pyFp?.realPath ?? validator.pythonPath,
        scriptSha256: scriptFp ? `${scriptFp.fingerprint}|py:${pyFp?.fingerprint ?? "unknown"}` : null,
      };
    }
  } catch {
    uncacheableReasons.push("Python mesh validator probe failed.");
    meshValidator = { installed: false, pythonPath: null, scriptSha256: null };
  }

  return {
    backend,
    csgBackend,
    engine,
    meshValidator,
    cacheable: uncacheableReasons.length === 0,
    uncacheableReasons,
  };
}

export interface StagedDependencyFile {
  /** Workspace-relative lexical POSIX path where OpenSCAD expects the file. */
  relPath: string;
  /** SHA-256 of the exact bytes read once (zero TOCTOU). */
  sha256: string;
  /** Exact dependency bytes written into staging and committed revision deps/. */
  content: Buffer;
}

export interface DependencyScanResult {
  dependencies: ModelDependencyDigest[];
  stagedFiles: StagedDependencyFile[];
  unresolvedDependencies: string[];
  cacheable: boolean;
  warnings: string[];
}

export interface ResolveDependenciesOptions {
  /**
   * When true (used by model.eval), fail closed BEFORE rendering on missing,
   * non-literal, external-unresolvable, or over-limit include/use dependencies.
   */
  strict?: boolean;
  backend?: Exclude<ExecutionBackend, "none">;
  env?: NodeJS.ProcessEnv;
}

function configuredLibraryRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  for (const key of ["OPENSCADPATH", "OPENSCAD_LIBRARY_PATHS"] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    for (const part of raw.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) roots.push(path.resolve(trimmed));
    }
  }
  return roots;
}

async function existsInLibraryRoots(target: string, roots: string[]): Promise<boolean> {
  if (path.isAbsolute(target) || target.split(/[\\/]/).includes("..")) return false;
  for (const root of roots) {
    const candidate = path.resolve(root, target);
    if (!isInside(root, candidate)) continue;
    try {
      const real = await fs.realpath(candidate);
      if (!isInside(root, real)) continue;
      const stat = await fs.stat(real);
      if (stat.isFile()) return true;
    } catch {
      // keep checking next root
    }
  }
  return false;
}

/**
 * Scan, verify, and snapshot workspace-local SCAD `include`/`use` dependencies.
 * - Reads each dependency ONCE into `stagedFiles` so staging and hashing share
 *   the exact same bytes (no TOCTOU window).
 * - Preserves workspace-relative lexical paths so nested includes and symlinks
 *   pointing inside the workspace resolve identically inside isolated staging.
 * - Rejects traversal/symlink escapes outside the workspace (`PATH_OUTSIDE_WORKSPACE`).
 * - In `strict` mode, rejects non-literal directives, missing/unavailable
 *   dependencies, WASM local includes, and cap overflows BEFORE rendering.
 */
export async function resolveScadDependencies(
  sourceText: string,
  sourceFilePath: string | null,
  workspace: string,
  options: ResolveDependenciesOptions = {},
): Promise<DependencyScanResult> {
  const { realRoot } = await resolveWorkspace(workspace);
  let canonicalSource: string | null = null;
  if (sourceFilePath) {
    try {
      canonicalSource = await fs.realpath(sourceFilePath);
    } catch {
      canonicalSource = path.resolve(sourceFilePath);
    }
    if (!isInside(realRoot, canonicalSource)) {
      throw new AgentScadError({
        code: "PATH_OUTSIDE_WORKSPACE",
        stage: "input",
        message: `Source file escapes workspace: ${sourceFilePath}`,
        recoverable: true,
      });
    }
  }
  const rootDir = canonicalSource ? path.dirname(canonicalSource) : realRoot;
  const strict = options.strict ?? false;
  const env = options.env ?? process.env;
  const libRoots = configuredLibraryRoots(env);

  const stagedByRelPath = new Map<string, StagedDependencyFile>();
  const unresolved = new Set<string>();
  const warnings: string[] = [];
  let cacheable = true;
  let totalBytes = 0;

  const rootRel = canonicalSource ? toPosix(path.relative(realRoot, canonicalSource)) : null;
  const seenLexical = new Set<string>(rootRel ? [rootRel] : []);
  let frontier: Array<{ dir: string; text: string; depth: number }> = [
    { dir: rootDir, text: sourceText, depth: 0 },
  ];

  while (frontier.length > 0) {
    const next: Array<{ dir: string; text: string; depth: number }> = [];
    for (const item of frontier) {
      const masked = maskCommentsAndStrings(item.text);
      const targets = declaredIncludes(masked);

      // Detect non-angle-bracket or dynamic include/use statements (including after ';').
      for (const line of masked.split(/\r?\n/)) {
        const segments = line.split(";").map((s) => s.trim()).filter(Boolean);
        for (const trimmed of segments) {
          if (/^(?:include|use)\b/.test(trimmed) && !/^(?:include|use)\s*<[^>]+>/.test(trimmed)) {
            if (strict) {
              throw new AgentScadError({
                code: "INVALID_INPUT",
                stage: "input",
                message: `Non-literal or dynamic SCAD include/use directive is not supported: ${trimmed.slice(0, 120)}`,
                recoverable: true,
                suggestions: ["Replace dynamic include/use with a literal workspace-relative path."],
              });
            }
            cacheable = false;
            unresolved.add(trimmed.slice(0, 120));
            warnings.push(`Cache disabled: non-literal include/use directive detected (${trimmed.slice(0, 80)}).`);
          }
        }
      }

      for (const target of targets) {
        if (target.includes("\0")) {
          throw new AgentScadError({
            code: "INVALID_INPUT",
            stage: "input",
            message: "SCAD include/use target must not contain null bytes.",
            recoverable: true,
          });
        }

        // Preserve existing WASM stdlib support.
        if (options.backend === "wasm" && target === "agentscad_std.scad") {
          continue;
        }

        const candidate = path.isAbsolute(target)
          ? path.resolve(target)
          : path.resolve(item.dir, target);

        // Explicitly reject parent traversal or absolute path escaping workspace.
        if (!isInside(realRoot, candidate)) {
          throw new AgentScadError({
            code: "PATH_OUTSIDE_WORKSPACE",
            stage: "input",
            message: `SCAD include/use target escapes workspace: ${target}`,
            recoverable: true,
            details: { target },
          });
        }

        let realTarget: string;
        try {
          realTarget = await fs.realpath(candidate);
        } catch {
          if (options.backend !== "wasm" && await existsInLibraryRoots(target, libRoots)) {
            // Resolved externally via OPENSCADPATH/OPENSCAD_LIBRARY_PATHS: do not cache.
            cacheable = false;
            unresolved.add(target);
            warnings.push(`Cache disabled: external library dependency "${target}" resolved outside workspace.`);
            continue;
          }
          if (strict) {
            throw new AgentScadError({
              code: "COMPILE_FAILED",
              stage: "compile",
              message: `Unresolved SCAD include/use dependency: ${target}`,
              recoverable: true,
              details: { target },
              suggestions: [
                "Ensure the included file exists inside the workspace (or configure OPENSCADPATH for native OpenSCAD libraries).",
              ],
            });
          }
          cacheable = false;
          unresolved.add(target);
          warnings.push(`Cache disabled: include/use dependency "${target}" could not be resolved inside workspace.`);
          continue;
        }

        if (!isInside(realRoot, realTarget)) {
          throw new AgentScadError({
            code: "PATH_OUTSIDE_WORKSPACE",
            stage: "input",
            message: `SCAD include/use symlink escapes workspace: ${target}`,
            recoverable: true,
            details: { target },
          });
        }

        // WASM cannot load workspace-local include/use files at runtime.
        if (strict && options.backend === "wasm") {
          throw new AgentScadError({
            code: "CAPABILITY_UNAVAILABLE",
            stage: "runtime",
            message: `OpenSCAD WASM cannot resolve workspace-local include/use dependency: ${target}`,
            recoverable: true,
            details: { target },
            suggestions: ["Use --backend native or inline the included source for WASM."],
          });
        }

        const lexicalRel = toPosix(path.relative(realRoot, candidate));
        if (!lexicalRel || lexicalRel === "." || lexicalRel.startsWith("..")) {
          throw new AgentScadError({
            code: "PATH_OUTSIDE_WORKSPACE",
            stage: "input",
            message: `Invalid workspace-relative dependency path: ${target}`,
            recoverable: true,
          });
        }
        if (seenLexical.has(lexicalRel)) continue;

        if (stagedByRelPath.size >= MAX_DEP_FILES) {
          if (strict) {
            throw new AgentScadError({
              code: "INVALID_INPUT",
              stage: "input",
              message: `SCAD dependency count exceeded limit (${MAX_DEP_FILES}).`,
              recoverable: true,
            });
          }
          cacheable = false;
          warnings.push(`Cache disabled: SCAD dependency count exceeded limit (${MAX_DEP_FILES}).`);
          continue;
        }
        seenLexical.add(lexicalRel);

        const stat = await fs.stat(realTarget).catch(() => null);
        if (!stat || !stat.isFile() || stat.size > MAX_DEP_BYTES) {
          if (strict) {
            throw new AgentScadError({
              code: "INVALID_INPUT",
              stage: "input",
              message: `SCAD dependency "${target}" is unreadable or exceeds ${MAX_DEP_BYTES} bytes.`,
              recoverable: true,
            });
          }
          cacheable = false;
          unresolved.add(target);
          warnings.push(`Cache disabled: dependency "${target}" is unreadable or exceeds ${MAX_DEP_BYTES} bytes.`);
          continue;
        }

        // Read exact bytes ONCE (zero TOCTOU between hash and staged copy).
        const content = await fs.readFile(realTarget);
        totalBytes += content.length;
        if (totalBytes > MAX_TOTAL_DEP_BYTES) {
          if (strict) {
            throw new AgentScadError({
              code: "INVALID_INPUT",
              stage: "input",
              message: `Total SCAD dependency size exceeded limit (${MAX_TOTAL_DEP_BYTES} bytes).`,
              recoverable: true,
            });
          }
          cacheable = false;
          warnings.push(`Cache disabled: total SCAD dependency size exceeded limit (${MAX_TOTAL_DEP_BYTES} bytes).`);
          continue;
        }

        const digest = sha256Of(content);
        stagedByRelPath.set(lexicalRel, { relPath: lexicalRel, sha256: digest, content });

        const depText = content.toString("utf8");
        if (item.depth + 1 >= MAX_DEP_DEPTH) {
          if (declaredIncludes(maskCommentsAndStrings(depText)).length > 0) {
            if (strict) {
              throw new AgentScadError({
                code: "INVALID_INPUT",
                stage: "input",
                message: `SCAD include/use nesting depth exceeded limit (${MAX_DEP_DEPTH}).`,
                recoverable: true,
              });
            }
            cacheable = false;
            warnings.push(`Cache disabled: SCAD include depth exceeded limit (${MAX_DEP_DEPTH}).`);
          }
          continue;
        }
        next.push({ dir: path.dirname(candidate), text: depText, depth: item.depth + 1 });
      }
    }
    frontier = next;
  }

  const stagedFiles = [...stagedByRelPath.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const dependencies: ModelDependencyDigest[] = stagedFiles.map((f) => ({ path: f.relPath, sha256: f.sha256 }));

  return {
    dependencies,
    stagedFiles,
    unresolvedDependencies: [...unresolved].sort(),
    cacheable,
    warnings,
  };
}
