import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { runDrawingWorker } from "../direct/cad-python";
import { drawingRuntime } from "../contracts/drawing-generate";
import { PROVIDER_PRESETS } from "@/lib/provider-catalog";
import { probeKnowledgeRoot } from "@/lib/core/knowledge/root";
import { usesOpenScadWasm } from "@/lib/tools/openscad-backend";
import {
  resolveOpenScadDaemonPath,
  shouldUseOpenScadDaemon,
} from "@/lib/tools/openscad-daemon-runtime";
import type {
  Availability,
  KnowledgeAvailability,
  NativeOpenScadAvailability,
  ProviderAvailability,
  RuntimeAvailability,
} from "@/lib/core/contracts";

const execFileAsync = promisify(execFile);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function canAccess(target: string, mode: number = fsConstants.F_OK): Promise<boolean> {
  try {
    await fs.access(target, mode);
    return true;
  } catch {
    return false;
  }
}

export function openScadCommand(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENSCAD_BIN?.trim() || "openscad";
}

async function probeNativeOpenScad(env: NodeJS.ProcessEnv): Promise<NativeOpenScadAvailability> {
  const command = openScadCommand(env);
  try {
    const { stdout, stderr } = await execFileAsync(command, ["--version"], { timeout: 5_000, env });
    const version = (stdout + "\n" + stderr).match(/OpenSCAD version (\S+)/i)?.[1];
    return { available: true, path: command, ...(version ? { version } : {}) };
  } catch (error) {
    return {
      available: false,
      path: command,
      reason: command + " --version failed: " + messageOf(error),
    };
  }
}

async function probeWasm(): Promise<Availability> {
  const runtime = path.join(process.cwd(), ".openscad-runtime", "openscad.js");
  return (await canAccess(runtime))
    ? { available: true }
    : {
        available: false,
        reason: "The WASM runtime is not installed. Run bun run runtime:openscad:install.",
      };
}

async function probeDaemon(env: NodeJS.ProcessEnv): Promise<Availability> {
  const daemonPath = resolveOpenScadDaemonPath(env);
  if (await canAccess(daemonPath, fsConstants.X_OK)) {
    return { available: true, reason: daemonPath + " is executable." };
  }
  return {
    available: false,
    reason:
      "No executable daemon at " +
      daemonPath +
      ". Run bun run runtime:openscad:daemon:build or set AGENTSCAD_OPENSCAD_DAEMON_BIN.",
  };
}

export interface MeshValidatorInstall {
  installed: boolean;
  pythonPath: string;
  scriptPath: string;
  reason?: string;
}

/**
 * Cheap local check for the Python mesh validator.
 *
 * Direct operations never install a runtime dependency: when the managed
 * interpreter or the script is missing, the mesh rules stay NOT_RUN and the
 * reason says how to install it.
 */
export async function probeMeshValidator(): Promise<MeshValidatorInstall> {
  const { getManagedMeshValidatorPath } = await import("@/lib/mesh-validator");
  const pythonPath = getManagedMeshValidatorPath();
  const scriptPath = path.join(process.cwd(), "scripts", "validate_stl.py");
  const python = await canAccess(pythonPath, fsConstants.X_OK);
  const script = await canAccess(scriptPath);
  if (python && script) return { installed: true, pythonPath, scriptPath };
  return {
    installed: false,
    pythonPath,
    scriptPath,
    reason: python
      ? "The validator script is missing at " + scriptPath + "."
      : "The managed Python environment is missing at " + pythonPath + ".",
  };
}

async function probeImagePreview(): Promise<Availability> {
  try {
    const sharp = (await import("sharp")).default;
    return typeof sharp === "function"
      ? { available: true }
      : { available: false, reason: "sharp did not export a callable default export." };
  } catch (error) {
    return { available: false, reason: "sharp cannot be loaded: " + messageOf(error) };
  }
}

/**
 * Locate the read-only knowledge corpus. It belongs to the engine
 * installation, so this never looks at the caller's workspace.
 */
async function probeKnowledge(env: NodeJS.ProcessEnv): Promise<KnowledgeAvailability> {
  const probe = await probeKnowledgeRoot(env);
  return {
    available: probe.available,
    path: probe.path,
    source: probe.source,
    ...(probe.reason ? { reason: probe.reason } : {}),
  };
}

async function probeDatabase(env: NodeJS.ProcessEnv): Promise<Availability> {
  const generated = await canAccess(
    path.join(process.cwd(), "node_modules", ".prisma", "client", "index.js"),
  );
  if (!generated) {
    return {
      available: false,
      reason: "The Prisma client is not generated. Run bun run db:generate.",
    };
  }
  if (env.DATABASE_URL?.trim()) return { available: true };
  const devDb = path.join(process.cwd(), "prisma", "dev.db");
  if (await canAccess(devDb)) return { available: true, reason: "Using prisma/dev.db." };
  return {
    available: false,
    reason: "DATABASE_URL is not set and prisma/dev.db does not exist. Run bun run db:push.",
  };
}

function countEnvProviders(env: NodeJS.ProcessEnv): number {
  return PROVIDER_PRESETS.filter(
    (preset) =>
      preset.category !== "local" &&
      Boolean(preset.apiKeyEnv) &&
      Boolean(env[preset.apiKeyEnv as string]?.trim()),
  ).length;
}

/** Count saved providers without reading or emitting any credential value. */
async function countFileProviders(): Promise<number> {
  try {
    const raw = await fs.readFile(path.join(process.cwd(), ".agentscad", "providers.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    let entries: unknown[] = [];
    if (Array.isArray(parsed)) {
      entries = parsed;
    } else if (parsed !== null && typeof parsed === "object") {
      const nested = (parsed as { providers?: unknown }).providers;
      entries = Array.isArray(nested) ? nested : Object.values(parsed as Record<string, unknown>);
    }
    return entries.filter((entry) => entry !== null && typeof entry === "object").length;
  } catch {
    return 0;
  }
}

async function probeProviders(env: NodeJS.ProcessEnv): Promise<ProviderAvailability> {
  const configured = countEnvProviders(env) + (await countFileProviders());
  return {
    available: configured > 0,
    configured,
    // Classifying a model as vision-capable would need a model call. The probe
    // never makes one; drawing.interpret reports the real failure instead.
    visionCapable: null,
    ...(configured > 0
      ? {}
      : {
          reason:
            "No provider credentials are configured. Managed jobs and drawing.interpret are unavailable.",
        }),
  };
}

async function probeDrawing(env: NodeJS.ProcessEnv): Promise<Availability> {
  try {
    drawingRuntime.parse(await runDrawingWorker(["--probe"], { env, timeoutMs: 15_000 }));
    return { available: true };
  } catch (error) {
    return { available: false, reason: messageOf(error) };
  }
}

/**
 * Report what the installed runtime can do right now.
 *
 * The probe reads files and environment variables and runs openscad --version.
 * It never opens a network connection, never constructs a database client and
 * never reads a credential value.
 */
export async function probeRuntime(env: NodeJS.ProcessEnv = process.env): Promise<RuntimeAvailability> {
  const [nativeOpenSCAD, wasm, daemon, pythonMeshValidator, imagePreview, knowledge, database, providers] =
    await Promise.all([
      probeNativeOpenScad(env),
      probeWasm(),
      probeDaemon(env),
      probeMeshValidator(),
      probeImagePreview(),
      probeKnowledge(env),
      probeDatabase(env),
      probeProviders(env),
    ]);

  const selectedBackend = usesOpenScadWasm()
    ? "wasm"
    : shouldUseOpenScadDaemon(env)
      ? "daemon"
      : "native";

  return {
    selectedBackend,
    nativeOpenSCAD,
    wasm,
    daemon,
    pythonMeshValidator: pythonMeshValidator.installed
      ? { available: true }
      : {
          available: false,
          reason:
            String(pythonMeshValidator.reason) +
            " Install it from the application runtime; direct operations do not install dependencies.",
        },
    imagePreview,
    ...(env.AGENTSCAD_PROBE_DRAWING === "1" ? { drawingProjection: await probeDrawing(env) } : {}),
    knowledge,
    database,
    providers,
    network: {
      available: null,
      reason: "Not probed. Direct operations never require network access.",
    },
  };
}
