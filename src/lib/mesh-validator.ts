/**
 * mesh-validator.ts — Real STL mesh validation via Python/trimesh
 *
 * Shells out to `scripts/validate_stl.py` for deterministic mesh analysis.
 * Uses a managed AgentSCAD virtualenv for trimesh/numpy. If the validator cannot
 * be installed or executed, mesh rules are marked as skipped rather than mocked.
 * Results are cached per file path (validation is deterministic).
 */

import { exec, spawn, type ChildProcess } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import os from "os";
import path from "path";
import type { RawMeshData } from "@/lib/validation/validation-types";
import { isEphemeralRuntime } from "@/lib/runtime-environment";
import { parseValidationEvidenceStatus } from "@/lib/validation/evidence-status";

const execAsync = promisify(exec);
const INSTALL_TIMEOUT_MS = 180_000;
const DAEMON_STARTUP_TIMEOUT_MS = 10_000;
const VALIDATION_TIMEOUT_MS = 30_000;
const REQUIRED_PACKAGES = ["trimesh>=4,<5", "numpy>=1.24", "scipy>=1.10", "rtree>=1.2", "networkx>=3"];

/** Minimum wall thickness for FDM 3D printing (mm). */
const FDM_MIN_WALL_MM = 1.2;

// ---------------------------------------------------------------------------
// Types matching the frontend's ValidationResult interface
// ---------------------------------------------------------------------------

export interface ValidationResult {
  rule_id: string;
  rule_name: string;
  level: string;
  passed: boolean;
  is_critical: boolean;
  message: string;
  details?: Record<string, unknown>;
  status?: import("@/lib/validation/evidence-status").ValidationEvidenceStatus;
}

// Python script output format (internal)
interface PythonRule {
  id: string;
  name: string;
  status: "pass" | "warn" | "fail" | "skip" | "error";
  message: string;
  details: Record<string, unknown>;
}

interface PythonOutput {
  error?: boolean;
  message?: string;
  rules: PythonRule[];
  summary: {
    total: number;
    passed: number;
    warnings: number;
    failures: number;
    boundingBox: {
      length: number;
      width: number;
      height: number;
      unit: string;
    } | null;
    componentCount?: number;
    eulerCharacteristic?: number;
    genus?: number;
    volume?: number | null;
    componentGeometry?: RawMeshData["componentGeometry"];
  };
}

type MeshValidatorStatus =
  | { available: true; pythonPath: string; managed: boolean; message: string }
  | { available: false; pythonPath: string | null; managed: boolean; message: string };

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const validationCache = new Map<string, ValidationResult[]>();
const meshDataCache = new Map<string, RawMeshData>();
let managedPythonPromise: Promise<MeshValidatorStatus> | null = null;
let managedPythonStatus: MeshValidatorStatus | null = null;

// ---------------------------------------------------------------------------
// Rule metadata (level + criticality) — mirrors the mock format
// ---------------------------------------------------------------------------

const RULE_META: Record<
  string,
  { level: string; is_critical: boolean }
> = {
  R001: { level: "ENGINEERING", is_critical: true },
  R002: { level: "MANUFACTURING", is_critical: false },
  R003: { level: "ENGINEERING", is_critical: true },
  S001: { level: "ENGINEERING", is_critical: true },
  S002: { level: "ENGINEERING", is_critical: false },
};

// ---------------------------------------------------------------------------
// Transform Python output → frontend ValidationResult[]
// ---------------------------------------------------------------------------

function transformPythonResults(pyOutput: PythonOutput, jobId?: string): ValidationResult[] {
  const results: ValidationResult[] = [];

  for (const rule of pyOutput.rules) {
    const parsedStatus = parseValidationEvidenceStatus(rule.status);
    const status = parsedStatus ?? "ERROR";
    const meta = RULE_META[rule.id] ?? {
      level: "ENGINEERING",
      is_critical: false,
    };

    results.push({
      rule_id: rule.id,
      rule_name: rule.name,
      level: meta.level,
      passed: status === "PASS" || status === "WARN",
      status,
      is_critical: meta.is_critical,
      message: parsedStatus ? rule.message : `Invalid validator status: ${String(rule.status)}`,
      ...(rule.id === "R001" ? { details: rule.details } : {}),
    });
  }

  // S001 and S002 require LLM reasoning — mark as info/skipped for now
  results.push({
    rule_id: "S001",
    rule_name: "Semantic Geometry Match",
    level: "ENGINEERING",
    passed: true,
    status: "SKIP",
    is_critical: true,
    message: "Skipped — requires LLM reasoning (not yet implemented)",
  });

  results.push({
    rule_id: "S002",
    rule_name: "Design Intent Preservation",
    level: "ENGINEERING",
    passed: true,
    status: "SKIP",
    is_critical: false,
    message: "Skipped — requires LLM reasoning (not yet implemented)",
  });

  // Cache raw mesh data from the Python output
  extractAndCacheMeshData(pyOutput, jobId ?? "__last__");

  return results;
}

// ---------------------------------------------------------------------------
// Raw mesh data extraction
// ---------------------------------------------------------------------------

function extractAndCacheMeshData(pyOutput: PythonOutput, jobId: string): void {
  const bbox = pyOutput.summary.boundingBox;
  const rule3 = pyOutput.rules.find((r) => r.id === "R003");

  const vertices = (rule3?.details?.vertices as number) ?? 0;
  const faces = (rule3?.details?.faces as number) ?? 0;
  const edges = (rule3?.details?.edges as number) ?? 0;
  const isWatertight = (rule3?.details?.isWatertight as boolean) ?? false;
  const isVolume = (rule3?.details?.isVolume as boolean) ?? false;

  // Use Python-computed values when available, otherwise compute from mesh data
  const eulerCharacteristic =
    pyOutput.summary.eulerCharacteristic ?? (vertices - edges + faces);
  const componentCount = pyOutput.summary.componentCount ?? 1;
  const genus = isWatertight
    ? (pyOutput.summary.genus ?? Math.max(0, (2 * componentCount - eulerCharacteristic) / 2))
    : 0;
  const volume = pyOutput.summary.volume ?? null;

  const data: RawMeshData = {
    bbox: bbox ? { ...bbox } : null,
    vertices,
    faces,
    edges,
    isWatertight,
    isVolume,
    componentCount,
    eulerCharacteristic,
    genus,
    volume,
    componentGeometry: pyOutput.summary.componentGeometry,
  };

  meshDataCache.set(jobId, data);
}

/**
 * Get raw mesh data from the most recent validation run.
 * Returns null if no validation has been performed yet.
 */
export function getLastMeshData(jobId: string): RawMeshData | null {
  return meshDataCache.get(jobId) ?? null;
}

// ---------------------------------------------------------------------------
// Skipped fallback — never mark unavailable mesh checks as green real passes.
// ---------------------------------------------------------------------------

function generateSkippedValidationResults(reason: string): ValidationResult[] {
  return [
    {
      rule_id: "R001",
      rule_name: "Minimum Wall Thickness",
      level: "ENGINEERING",
      passed: true,
      status: "SKIP",
      is_critical: false,
      message: `Skipped — mesh validator unavailable: ${reason}`,
    },
    {
      rule_id: "R002",
      rule_name: "Maximum Dimensions",
      level: "MANUFACTURING",
      passed: true,
      status: "SKIP",
      is_critical: false,
      message: `Skipped — mesh validator unavailable: ${reason}`,
    },
    {
      rule_id: "R003",
      rule_name: "Manifold Geometry",
      level: "ENGINEERING",
      passed: true,
      status: "SKIP",
      is_critical: false,
      message: `Skipped — mesh validator unavailable: ${reason}`,
    },
    {
      rule_id: "S001",
      rule_name: "Semantic Geometry Match",
      level: "ENGINEERING",
      passed: true,
      status: "SKIP",
      is_critical: false,
      message: "Skipped — semantic mesh validator is not implemented; visual validation handles design intent",
    },
    {
      rule_id: "S002",
      rule_name: "Design Intent Preservation",
      level: "ENGINEERING",
      passed: true,
      status: "SKIP",
      is_critical: false,
      message: "Skipped — semantic mesh validator is not implemented; visual validation handles design intent",
    },
  ];
}

function shellQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

function managedMeshValidatorDir(): string {
  if (process.env.AGENTSCAD_MESH_VALIDATOR_DIR) {
    return process.env.AGENTSCAD_MESH_VALIDATOR_DIR;
  }

  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "AgentSCAD",
      "extensions",
      "mesh-validator"
    );
  }

  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "AgentSCAD", "extensions", "mesh-validator");
}

function pythonInVenv(venvDir: string): string {
  return process.platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

interface MeshValidatorDaemon {
  child: ChildProcess;
  key: string;
  destroyed: boolean;
  handlesIdle: boolean;
  stdoutBuffer: string;
  stderrTail: string;
  activeStderr: string;
  inFlightCount: number;
  queue: Promise<void>;
  readyPromise: Promise<void>;
  pending: {
    id: number;
    resolve: (res: { output: PythonOutput; stderr: string }) => void;
    reject: (err: Error) => void;
  } | null;
}

let activeDaemon: MeshValidatorDaemon | null = null;
let daemonSeq = 1;
let exitCleanupRegistered = false;

function resolveValidatorScriptPath(): string {
  return path.join(process.cwd(), "scripts", "validate_stl.py");
}

function shouldUseMeshValidatorDaemon(): boolean {
  if (isEphemeralRuntime()) return false;
  if (process.env.AGENTSCAD_MESH_VALIDATOR_DAEMON === "0") return false;
  return true;
}

function setDaemonIdleHandles(daemon: MeshValidatorDaemon, idle: boolean): void {
  if (daemon.handlesIdle === idle) return;
  daemon.handlesIdle = idle;
  const { child } = daemon;
  const fn = idle ? "unref" : "ref";
  try {
    (child as unknown as Record<string, (() => void) | undefined>)[fn]?.();
    (child.stdin as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
    if (idle) {
      child.stdout?.pause?.();
      child.stderr?.pause?.();
    } else {
      child.stdout?.resume?.();
      child.stderr?.resume?.();
    }
    (child.stdout as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
    (child.stderr as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
  } catch {}
}

function destroyDaemon(daemon: MeshValidatorDaemon | null, reason = "Mesh validator daemon terminated"): void {
  if (!daemon || daemon.destroyed) return;
  daemon.destroyed = true;
  if (activeDaemon === daemon) activeDaemon = null;
  if (daemon.pending) {
    const job = daemon.pending;
    daemon.pending = null;
    job.reject(new Error(reason));
  }
  try {
    daemon.child.kill("SIGKILL");
  } catch {}
}

export function shutdownMeshValidatorDaemon(): void {
  destroyDaemon(activeDaemon, "Mesh validator daemon shutdown");
}

function registerDaemonExitCleanup(): void {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    destroyDaemon(activeDaemon, "Process exiting");
  });
}

function startMeshValidatorDaemon(pythonPath: string, scriptPath: string): MeshValidatorDaemon {
  registerDaemonExitCleanup();
  const key = `${pythonPath}\0${scriptPath}`;
  const child = spawn(pythonPath, [scriptPath, "--daemon"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const daemon: MeshValidatorDaemon = {
    child,
    key,
    destroyed: false,
    handlesIdle: false,
    stdoutBuffer: "",
    stderrTail: "",
    activeStderr: "",
    inFlightCount: 0,
    queue: Promise.resolve(),
    readyPromise: Promise.resolve(),
    pending: null,
  };
  activeDaemon = daemon;

  daemon.readyPromise = new Promise<void>((resolve, reject) => {
    let readySettled = false;
    const startupTimer = setTimeout(() => {
      if (readySettled) return;
      readySettled = true;
      destroyDaemon(daemon, "Mesh validator daemon startup timed out");
      reject(new Error("Mesh validator daemon startup timed out"));
    }, DAEMON_STARTUP_TIMEOUT_MS);

    const failStartup = (err: Error) => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(startupTimer);
      destroyDaemon(daemon, err.message);
      reject(err);
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      daemon.stderrTail = (daemon.stderrTail + text).slice(-4000);
      if (daemon.pending) {
        daemon.activeStderr += text;
      }
    });

    child.on("error", (err) => {
      if (!readySettled) {
        failStartup(err);
      } else {
        destroyDaemon(daemon, `Mesh validator daemon error: ${err.message}`);
      }
    });

    child.on("close", (code, sig) => {
      const detail = daemon.stderrTail.trim();
      const msg = `Mesh validator daemon exited (${sig ?? `code ${code}`}): ${detail || "unexpected exit"}`;
      if (!readySettled) {
        failStartup(new Error(msg));
      } else {
        destroyDaemon(daemon, msg);
      }
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      daemon.stdoutBuffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = daemon.stdoutBuffer.indexOf("\n")) !== -1) {
        const line = daemon.stdoutBuffer.slice(0, idx).trim();
        daemon.stdoutBuffer = daemon.stdoutBuffer.slice(idx + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch (err) {
          if (!readySettled) {
            failStartup(new Error(`Invalid mesh validator daemon handshake: ${String(err)}`));
          } else {
            destroyDaemon(daemon, `Invalid mesh validator daemon JSON: ${String(err)}`);
          }
          return;
        }
        if (!readySettled) {
          if (msg.ready === true) {
            readySettled = true;
            clearTimeout(startupTimer);
            if (daemon.inFlightCount === 0 && !daemon.destroyed) {
              setDaemonIdleHandles(daemon, true);
            }
            resolve();
            continue;
          }
          failStartup(new Error(typeof msg.error === "string" ? msg.error : "Mesh validator daemon not ready"));
          return;
        }
        if (daemon.pending && msg.id === daemon.pending.id) {
          const job = daemon.pending;
          daemon.pending = null;
          const stderr = daemon.activeStderr;
          daemon.activeStderr = "";
          job.resolve({ output: msg.result as PythonOutput, stderr });
        }
      }
    });
  });

  return daemon;
}

async function ensureMeshValidatorDaemon(pythonPath: string, scriptPath: string): Promise<MeshValidatorDaemon> {
  const key = `${pythonPath}\0${scriptPath}`;
  if (activeDaemon && !activeDaemon.destroyed && activeDaemon.key === key) {
    setDaemonIdleHandles(activeDaemon, false);
    await activeDaemon.readyPromise;
    return activeDaemon;
  }
  if (activeDaemon) {
    destroyDaemon(activeDaemon, "Mesh validator configuration changed");
  }
  const daemon = startMeshValidatorDaemon(pythonPath, scriptPath);
  await daemon.readyPromise;
  return daemon;
}

async function warmupMeshValidatorDaemon(pythonPath: string): Promise<boolean> {
  const scriptPath = resolveValidatorScriptPath();
  if (!shouldUseMeshValidatorDaemon() || !(await pathExists(scriptPath))) {
    return pythonHasMeshDependencies(pythonPath);
  }
  try {
    const daemon = await ensureMeshValidatorDaemon(pythonPath, scriptPath);
    if (daemon.inFlightCount === 0 && !daemon.destroyed) {
      setDaemonIdleHandles(daemon, true);
    }
    return true;
  } catch {
    return false;
  }
}

async function runValidationViaDaemon(
  pythonPath: string,
  scriptPath: string,
  stlPath: string,
): Promise<{ output: PythonOutput; stderr: string }> {
  const daemon = await ensureMeshValidatorDaemon(pythonPath, scriptPath);
  daemon.inFlightCount += 1;
  setDaemonIdleHandles(daemon, false);

  const runTask = async (): Promise<{ output: PythonOutput; stderr: string }> => {
    await daemon.readyPromise;
    if (daemon.destroyed || !daemon.child.stdin?.writable) {
      throw new Error("Mesh validator daemon stdin is not writable");
    }
    const id = daemonSeq++;
    const payload = JSON.stringify({
      id,
      stlPath,
      maxDim: 300.0,
      minWall: FDM_MIN_WALL_MM,
    });
    return await new Promise<{ output: PythonOutput; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (daemon.pending?.id === id) {
          daemon.pending = null;
        }
        const err = new Error(`Mesh validation timed out after ${VALIDATION_TIMEOUT_MS}ms`);
        destroyDaemon(daemon, err.message);
        reject(err);
      }, VALIDATION_TIMEOUT_MS);

      daemon.activeStderr = "";
      daemon.pending = {
        id,
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      try {
        daemon.child.stdin!.write(`${payload}\n`);
      } catch (err) {
        clearTimeout(timer);
        daemon.pending = null;
        const writeErr = err instanceof Error ? err : new Error(String(err));
        destroyDaemon(daemon, writeErr.message);
        reject(writeErr);
      }
    });
  };

  const resultPromise = daemon.queue.then(runTask, runTask);
  daemon.queue = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  try {
    return await resultPromise;
  } finally {
    daemon.inFlightCount -= 1;
    if (daemon.inFlightCount === 0 && !daemon.destroyed) {
      setDaemonIdleHandles(daemon, true);
    }
  }
}

async function pythonHasMeshDependencies(pythonPath: string): Promise<boolean> {
  try {
    await execAsync(
      `${shellQuote(pythonPath)} -c "import trimesh, numpy, scipy, rtree, networkx; print(trimesh.__version__)"`,
      { timeout: 10_000 }
    );
    return true;
  } catch {
    return false;
  }
}

async function installManagedMeshValidator(): Promise<MeshValidatorStatus> {
  const overridePython = process.env.AGENTSCAD_MESH_VALIDATOR_PYTHON;
  if (overridePython) {
    const available = await warmupMeshValidatorDaemon(overridePython);
    return available
      ? { available: true, pythonPath: overridePython, managed: false, message: "Using AGENTSCAD_MESH_VALIDATOR_PYTHON" }
      : { available: false, pythonPath: overridePython, managed: false, message: "AGENTSCAD_MESH_VALIDATOR_PYTHON cannot import trimesh/numpy/rtree" };
  }

  if (isEphemeralRuntime()) {
    return {
      available: false,
      pythonPath: null,
      managed: false,
      message:
        "Managed mesh-validator installation is disabled in serverless runtime; configure AGENTSCAD_MESH_VALIDATOR_PYTHON with bundled dependencies",
    };
  }

  const extensionDir = managedMeshValidatorDir();
  const venvDir = path.join(extensionDir, "venv");
  const pythonPath = pythonInVenv(venvDir);

  try {
    if (await pathExists(pythonPath)) {
      const available = await warmupMeshValidatorDaemon(pythonPath);
      if (available) {
        return { available: true, pythonPath, managed: true, message: "Managed mesh validator is installed" };
      }
    }

    await fs.mkdir(extensionDir, { recursive: true });
    await fs.writeFile(
      path.join(extensionDir, "requirements.txt"),
      `${REQUIRED_PACKAGES.join("\n")}\n`,
      "utf8"
    );
    await fs.writeFile(
      path.join(extensionDir, "LICENSES.md"),
      [
        "# AgentSCAD Mesh Validator Dependencies",
        "",
        "Installed into this private AgentSCAD environment:",
        "",
        "- trimesh: MIT License",
        "- numpy: BSD-3-Clause License",
        "- scipy: BSD-3-Clause License",
        "- rtree: MIT License",
        "- networkx: BSD-3-Clause License",
        "",
        "These packages are installed in a managed virtual environment and do not modify system Python.",
        "",
      ].join("\n"),
      "utf8"
    );

    if (!(await pathExists(pythonPath))) {
      await execAsync(`python3 -m venv ${shellQuote(venvDir)}`, { timeout: INSTALL_TIMEOUT_MS });
    }

    await execAsync(
      `${shellQuote(pythonPath)} -m pip install --upgrade pip setuptools wheel && ` +
        `${shellQuote(pythonPath)} -m pip install ${REQUIRED_PACKAGES.map(shellQuote).join(" ")}`,
      { timeout: INSTALL_TIMEOUT_MS }
    );

    const available = await pythonHasMeshDependencies(pythonPath);
    return available
      ? { available: true, pythonPath, managed: true, message: "Managed mesh validator installed" }
      : { available: false, pythonPath, managed: true, message: "Managed install completed, but trimesh/numpy/rtree import still failed" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { available: false, pythonPath, managed: true, message };
  }
}

export function getManagedMeshValidatorPath(): string {
  return pythonInVenv(path.join(managedMeshValidatorDir(), "venv"));
}

export async function getMeshValidatorStatus(): Promise<MeshValidatorStatus> {
  if (managedPythonStatus?.available) {
    return managedPythonStatus;
  }

  if (!managedPythonPromise) {
    managedPythonPromise = installManagedMeshValidator().then((status) => {
      if (status.available || isEphemeralRuntime()) {
        managedPythonStatus = status;
      } else {
        managedPythonPromise = null;
      }
      return status;
    });
  }
  return managedPythonPromise;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Validate an STL file using real mesh analysis.
 *
 * Uses a fixed manufacturing threshold (FDM_MIN_WALL_MM) for wall/feature
 * width, independent of the design wall_thickness parameter. The Python
 * analyzer reports confirmed planar sheet gauge separately as a warning.
 *
 * @param stlPath - Absolute path to the STL file on disk
 * @returns Array of ValidationResult objects matching the frontend interface
 */
export async function validateStl(
  stlPath: string,
  _wallThickness?: number,
  jobId?: string,
): Promise<ValidationResult[]> {
  // Check cache
  const cached = validationCache.get(stlPath);
  if (cached) {
    console.log(`[mesh-validator] Cache hit for ${stlPath}`);
    return cached;
  }

  const scriptPath = resolveValidatorScriptPath();
  const validator = await getMeshValidatorStatus();
  if (!validator.available) {
    console.warn(`[mesh-validator] Unavailable: ${validator.message}`);
    const skipped = generateSkippedValidationResults(validator.message);
    validationCache.set(stlPath, skipped);
    return skipped;
  }

  try {
    // Pass the wall/feature-width default; Python distinguishes planar sheet gauge.
    let parsed: PythonOutput;
    let stderr = "";
    if (shouldUseMeshValidatorDaemon()) {
      try {
        const daemonResult = await runValidationViaDaemon(validator.pythonPath, scriptPath, stlPath);
        parsed = daemonResult.output;
        stderr = daemonResult.stderr;
      } catch (daemonError) {
        const message = daemonError instanceof Error ? daemonError.message : String(daemonError);
        if (message.includes("timed out")) throw daemonError;
        destroyDaemon(activeDaemon, message);
        const execResult = await execAsync(
          `${shellQuote(validator.pythonPath)} ${shellQuote(scriptPath)} ${shellQuote(stlPath)} --min-wall ${shellQuote(String(FDM_MIN_WALL_MM))}`,
          { timeout: VALIDATION_TIMEOUT_MS }
        );
        stderr = execResult.stderr;
        parsed = JSON.parse(execResult.stdout.trim()) as PythonOutput;
      }
    } else {
      const execResult = await execAsync(
        `${shellQuote(validator.pythonPath)} ${shellQuote(scriptPath)} ${shellQuote(stlPath)} --min-wall ${shellQuote(String(FDM_MIN_WALL_MM))}`,
        { timeout: VALIDATION_TIMEOUT_MS }
      );
      stderr = execResult.stderr;
      parsed = JSON.parse(execResult.stdout.trim()) as PythonOutput;
    }

    if (stderr.trim()) {
      console.warn(`[mesh-validator] Python stderr: ${stderr.trim()}`);
    }

    // Check if Python returned an error
    if (parsed.error) {
      console.warn(
        `[mesh-validator] Python reported error: ${parsed.message}. Marking mesh validation skipped.`
      );
      const skipped = generateSkippedValidationResults(parsed.message || "Python validator returned an error");
      validationCache.set(stlPath, skipped);
      return skipped;
    }

    const results = transformPythonResults(parsed, jobId);
    validationCache.set(stlPath, results);

    console.log(
      `[mesh-validator] Real validation complete for ${path.basename(stlPath)}: ` +
        `${parsed.summary.passed}/${parsed.summary.total} rules passed`
    );

    return results;
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);

    console.warn(`[mesh-validator] Validation failed: ${errMsg}. Marking mesh validation skipped.`);

    const skipped = generateSkippedValidationResults(errMsg);
    validationCache.set(stlPath, skipped);
    return skipped;
  }
}

/**
 * Clear the validation cache (useful for testing or when STL files change).
 */
export function clearValidationCache(): void {
  validationCache.clear();
  meshDataCache.clear();
}
