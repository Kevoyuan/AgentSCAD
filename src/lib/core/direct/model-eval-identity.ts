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

// Mask comments and string literals without changing newlines, so commented
// include/use text cannot trigger dependency errors or disable caching.
const SCAD_MASK = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"/g;

function maskCommentsAndStrings(source: string): string {
  return source.replace(SCAD_MASK, (match) => match.replace(/[^\r\n]/g, " "));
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

export interface DependencyScanResult {
  dependencies: ModelDependencyDigest[];
  unresolvedDependencies: string[];
  cacheable: boolean;
  warnings: string[];
}

/**
 * Scan and SHA-256 hash workspace-local SCAD `include`/`use` dependencies.
 * - Rejects traversal/symlink escapes outside the workspace (`PATH_OUTSIDE_WORKSPACE`).
 * - Disables cache reuse (`cacheable: false`) on unresolved/external dependencies
 *   or when scan bounds are exceeded, so stale cached PASS verdicts cannot occur.
 */
export async function resolveScadDependencies(
  sourceText: string,
  sourceFilePath: string | null,
  workspace: string,
): Promise<DependencyScanResult> {
  const { realRoot } = await resolveWorkspace(workspace);
  const rootDir = sourceFilePath ? path.dirname(sourceFilePath) : realRoot;
  const resolvedMap = new Map<string, string>();
  const unresolved = new Set<string>();
  const warnings: string[] = [];
  let cacheable = true;

  const seenPaths = new Set<string>(sourceFilePath ? [sourceFilePath] : []);
  let frontier: Array<{ dir: string; text: string; depth: number }> = [
    { dir: rootDir, text: sourceText, depth: 0 },
  ];

  while (frontier.length > 0) {
    const next: Array<{ dir: string; text: string; depth: number }> = [];
    for (const item of frontier) {
      const masked = maskCommentsAndStrings(item.text);
      const targets = declaredIncludes(masked);
      // Detect non-angle-bracket or dynamic include/use statements.
      for (const line of masked.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^(?:include|use)\b/.test(trimmed) && !/^(?:include|use)\s*<[^>]+>/.test(trimmed)) {
          cacheable = false;
          unresolved.add(trimmed.slice(0, 120));
          warnings.push(`Cache disabled: non-literal include/use directive detected (${trimmed.slice(0, 80)}).`);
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

        const candidate = path.isAbsolute(target)
          ? path.resolve(target)
          : path.resolve(item.dir, target);

        // Explicitly reject explicit parent traversal or absolute path escaping workspace.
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
          // May be an external library (e.g. MCAD) or missing file: fail closed for caching.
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

        if (seenPaths.has(realTarget)) continue;
        if (resolvedMap.size >= MAX_DEP_FILES) {
          cacheable = false;
          warnings.push(`Cache disabled: SCAD dependency count exceeded limit (${MAX_DEP_FILES}).`);
          continue;
        }
        seenPaths.add(realTarget);

        const stat = await fs.stat(realTarget).catch(() => null);
        if (!stat || !stat.isFile() || stat.size > MAX_DEP_BYTES) {
          cacheable = false;
          unresolved.add(target);
          warnings.push(`Cache disabled: dependency "${target}" is unreadable or exceeds ${MAX_DEP_BYTES} bytes.`);
          continue;
        }

        const depText = await fs.readFile(realTarget, "utf8");
        const rel = path.relative(realRoot, realTarget).split(path.sep).join("/");
        resolvedMap.set(rel, sha256Of(depText));

        if (item.depth + 1 >= MAX_DEP_DEPTH) {
          if (declaredIncludes(maskCommentsAndStrings(depText)).length > 0) {
            cacheable = false;
            warnings.push(`Cache disabled: SCAD include depth exceeded limit (${MAX_DEP_DEPTH}).`);
          }
          continue;
        }
        next.push({ dir: path.dirname(realTarget), text: depText, depth: item.depth + 1 });
      }
    }
    frontier = next;
  }

  const dependencies: ModelDependencyDigest[] = [...resolvedMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([depPath, sha256]) => ({ path: depPath, sha256 }));

  return {
    dependencies,
    unresolvedDependencies: [...unresolved].sort(),
    cacheable,
    warnings,
  };
}
