import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENTSCAD_SCHEMA_VERSION,
  getOperation,
  jsonSchemaForOperation,
  type CapabilitiesReport,
  type CapabilityDescriptor,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { STEP_WRITER_VERSION } from "@/lib/core/step";
import { buildCapabilityReport, openscadAvailable } from "@/lib/core/capability-report";
import { resolveCadPython } from "@/lib/core/direct/cad-python";
import { probeRuntime } from "./probe";

/**
 * Operation environment for the runtime probe: the caller's overrides win over
 * the process environment, and an operation without overrides sees the process
 * environment unchanged.
 */
function probeEnv(ctx: OperationContext): NodeJS.ProcessEnv {
  return ctx.env ? { ...process.env, ...ctx.env } : process.env;
}

export async function capabilitiesHandler(
  _input: OperationInput<"capabilities">,
  ctx: OperationContext,
): Promise<OperationOutcome<CapabilitiesReport>> {
  return { result: await buildCapabilityReport({ env: probeEnv(ctx) }), backend: "none" };
}

export interface DoctorCheck {
  id: string;
  status: "PASS" | "FAIL";
  message: string;
  action?: string;
}

export interface DoctorResult {
  ok: boolean;
  selectedBackend: string;
  checks: DoctorCheck[];
}

function check(
  id: string,
  available: boolean,
  message: string,
  action?: string,
): DoctorCheck {
  return { id, status: available ? "PASS" : "FAIL", message, ...(action ? { action } : {}) };
}

export async function doctorHandler(
  _input: OperationInput<"doctor">,
  ctx: OperationContext,
): Promise<OperationOutcome<DoctorResult>> {
  const env = probeEnv(ctx);
  const runtime = await probeRuntime(env);
  const cadPythonPath = resolveCadPython(env);
  const cadPythonPresent = await fs.access(cadPythonPath).then(() => true, () => false);
  const checks: DoctorCheck[] = [
    check(
      "direct-stl-tx",
      true,
      "Offline STL inspect/validate, model.evidence, and model.rollback require no OpenSCAD, Python/OCCT, DB, or provider.",
    ),
    check(
      "openscad-backend",
      openscadAvailable(runtime),
      "Selected backend: " +
        runtime.selectedBackend +
        (runtime.selectedBackend === "native"
          ? " (" + (runtime.nativeOpenSCAD.version ?? "unknown version") + ")"
          : ""),
      openscadAvailable(runtime)
        ? undefined
        : "Required for compile/render/rebuild/export/model.eval. Install OpenSCAD, set OPENSCAD_BIN, or install the WASM runtime.",
    ),
    check(
      "cad-python-occt",
      cadPythonPresent,
      cadPythonPresent
        ? "CAD Python interpreter found at " + cadPythonPath + " (optional; set AGENTSCAD_PROBE_DRAWING=1 to verify OCCT HLR)."
        : "CAD Python interpreter missing at " + cadPythonPath + ".",
      cadPythonPresent
        ? undefined
        : "Optional for STEP inspect/compare/verify/edit and drawing.generate; basic direct STL and OpenSCAD ops do not need it.",
    ),
    check(
      "native-openscad",
      runtime.nativeOpenSCAD.available,
      runtime.nativeOpenSCAD.available
        ? "Native OpenSCAD " + (runtime.nativeOpenSCAD.version ?? "version unknown") + " at " + String(runtime.nativeOpenSCAD.path)
        : String(runtime.nativeOpenSCAD.reason),
      runtime.nativeOpenSCAD.available ? undefined : "Install OpenSCAD or set OPENSCAD_BIN.",
    ),
    check(
      "image-preview",
      runtime.imagePreview.available,
      runtime.imagePreview.available ? "sharp is available for previews." : String(runtime.imagePreview.reason),
    ),
    check(
      "python-mesh-validator",
      runtime.pythonMeshValidator.available,
      runtime.pythonMeshValidator.available
        ? "The Python mesh validator is installed."
        : String(runtime.pythonMeshValidator.reason),
      runtime.pythonMeshValidator.available
        ? undefined
        : "Mesh rules R001-R003 stay NOT_RUN until it is installed from the application runtime.",
    ),
    check(
      "knowledge-corpus",
      runtime.knowledge.available,
      runtime.knowledge.available
        ? "The knowledge corpus is installed at " + runtime.knowledge.path + " (" + runtime.knowledge.source + ")."
        : String(runtime.knowledge.reason),
      runtime.knowledge.available
        ? undefined
        : "Set AGENTSCAD_KNOWLEDGE_ROOT to a directory that contains skills/manifest.json and cad_knowledge/.",
    ),
    check(
      "database",
      runtime.database.available,
      runtime.database.available
        ? "A database is configured for managed jobs."
        : String(runtime.database.reason),
      runtime.database.available ? undefined : "Direct operations do not need it; managed jobs do.",
    ),
    check(
      "providers",
      runtime.providers.available,
      runtime.providers.configured + " provider credential(s) configured.",
      runtime.providers.available ? undefined : String(runtime.providers.reason),
    ),
  ];
  const ok = openscadAvailable(runtime);
  return {
    result: { ok, selectedBackend: runtime.selectedBackend, checks },
    backend: "none",
    ...(ok ? {} : { status: "FAILED" as const }),
  };
}

export interface ToolsListResult {
  tools: CapabilityDescriptor[];
}

export async function toolsListHandler(
  input: OperationInput<"tools.list">,
  ctx: OperationContext,
): Promise<OperationOutcome<ToolsListResult>> {
  const report = await buildCapabilityReport({ env: probeEnv(ctx) });
  const tools = report.tools.filter(
    (tool) =>
      (input.implementedOnly === undefined || tool.implemented === input.implementedOnly) &&
      (input.group === undefined || tool.group === input.group),
  );
  return { result: { tools }, backend: "none" };
}

export interface ToolSchemaResult {
  operation: string;
  group: string;
  summary: string;
  requiresLLM: boolean;
  modelWhen?: string;
  requiresDatabase: boolean;
  requiresNetwork: boolean;
  inputSchema: Record<string, unknown>;
  limitations?: string[];
}

export async function toolsSchemaHandler(
  input: OperationInput<"tools.schema">,
  _ctx: OperationContext,
): Promise<OperationOutcome<ToolSchemaResult>> {
  const definition = getOperation(input.operation);
  return {
    result: {
      operation: definition.name,
      group: definition.group,
      summary: definition.summary,
      requiresLLM: definition.requiresLLM,
      ...(definition.modelWhen ? { modelWhen: definition.modelWhen } : {}),
      requiresDatabase: definition.requiresDatabase,
      requiresNetwork: definition.requiresNetwork,
      inputSchema: jsonSchemaForOperation(definition.name),
      ...(definition.limitations ? { limitations: definition.limitations } : {}),
    },
    backend: "none",
  };
}

export interface VersionResult {
  engine: string;
  schemaVersion: typeof AGENTSCAD_SCHEMA_VERSION;
  stepWriter: string;
}

/**
 * Read the package version from the engine installation, independent of the
 * working directory. The nearest ancestor package.json named "agentscad" wins,
 * so a packaged bundle in dist/ reads the package manifest and a checkout reads
 * the repository manifest.
 */
export async function readEngineVersion(): Promise<string> {
  try {
    let current = path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(path.join(current, "package.json"), "utf8"));
        const manifest = parsed as { name?: unknown; version?: unknown };
        if (manifest.name === "agentscad" && typeof manifest.version === "string") {
          return manifest.version;
        }
      } catch {
        // No readable package.json here; keep walking up.
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function versionHandler(
  _input: OperationInput<"version">,
  _ctx: OperationContext,
): Promise<OperationOutcome<VersionResult>> {
  return {
    result: {
      engine: await readEngineVersion(),
      schemaVersion: AGENTSCAD_SCHEMA_VERSION,
      stepWriter: STEP_WRITER_VERSION,
    },
    backend: "none",
  };
}
