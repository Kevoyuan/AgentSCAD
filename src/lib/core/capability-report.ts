import {
  AGENTSCAD_SCHEMA_VERSION,
  jsonSchemaForOperation,
  OPERATION_NAMES,
  OPERATIONS,
  type CapabilitiesReport,
  type CapabilityDescriptor,
  type OperationName,
  type RuntimeAvailability,
} from "./contracts";
import { IMPLEMENTED_OPERATIONS } from "./registry";
import { probeRuntime } from "./runtime/probe";

const NEEDS_OPENSCAD = new Set<OperationName>([
  "compile",
  "render",
  "rebuild",
  "model.eval",
  "export",
  "drawing.build",
  "drawing.extrude",
  "job.process",
  "job.edit",
  "job.repair",
  "job.visualRepair",
]);

/** Availability of the backend the renderer would actually select. */
export function openscadAvailable(runtime: RuntimeAvailability): boolean {
  if (runtime.selectedBackend === "wasm") return runtime.wasm.available;
  if (runtime.selectedBackend === "daemon") return runtime.daemon.available;
  return runtime.nativeOpenSCAD.available;
}

function selectedBackendReason(runtime: RuntimeAvailability): string {
  const source =
    runtime.selectedBackend === "wasm"
      ? runtime.wasm
      : runtime.selectedBackend === "daemon"
        ? runtime.daemon
        : runtime.nativeOpenSCAD;
  return (
    "The selected OpenSCAD backend (" +
    runtime.selectedBackend +
    ") is not available: " +
    String(source.reason ?? "unknown reason")
  );
}

/** Operations that read the engine's knowledge corpus. */
const NEEDS_KNOWLEDGE = new Set<OperationName>([
  "skill.list",
  "skill.get",
  "case.search",
  "case.get",
  "case.apply",
  "case.toSkill",
]);

/**
 * Describe one operation against the probed runtime.
 *
 * `implemented` says that a handler exists. `available` says that every
 * requirement it declares is satisfied right now. They are different on purpose:
 * a tool can be implemented and still unavailable because a dependency is
 * missing.
 */
export function describeOperation(
  name: OperationName,
  runtime: RuntimeAvailability,
  includeInputSchema = false,
): CapabilityDescriptor {
  const definition = OPERATIONS[name];
  const implemented = IMPLEMENTED_OPERATIONS.has(name);
  let available = implemented;
  let unavailableReason: string | undefined;

  if (!implemented) {
    unavailableReason = "No handler is registered for this operation yet.";
  } else if (NEEDS_OPENSCAD.has(name) && !openscadAvailable(runtime)) {
    available = false;
    unavailableReason = selectedBackendReason(runtime);
  } else if (name === "drawing.generate" && !runtime.drawingProjection?.available) {
    available = false;
    unavailableReason = runtime.drawingProjection?.reason ??
      "CAD Python unprobed. Set AGENTSCAD_PROBE_DRAWING=1 to check OCCT HLR.";
  } else if (name === "preview" && !runtime.imagePreview.available) {
    available = false;
    unavailableReason = runtime.imagePreview.reason;
  } else if (NEEDS_KNOWLEDGE.has(name) && !runtime.knowledge.available) {
    available = false;
    unavailableReason = runtime.knowledge.reason;
  } else if (definition.requiresLLM && !runtime.providers.available) {
    available = false;
    unavailableReason = runtime.providers.reason;
  } else if (definition.requiresDatabase && !runtime.database.available) {
    available = false;
    unavailableReason = runtime.database.reason;
  } else if (definition.requiresNetwork && runtime.network.available === false) {
    available = false;
    unavailableReason = runtime.network.reason;
  }

  return {
    name,
    group: definition.group,
    summary: definition.summary,
    implemented,
    available,
    requiresLLM: definition.requiresLLM,
    ...(definition.modelWhen ? { modelWhen: definition.modelWhen } : {}),
    requiresDatabase: definition.requiresDatabase,
    requiresNetwork: definition.requiresNetwork,
    ...(includeInputSchema ? { inputSchema: jsonSchemaForOperation(name) } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(definition.limitations ? { limitations: definition.limitations } : {}),
    interfaces: definition.interfaces,
  };
}

export interface CapabilityReportOptions {
  /** Schemas are large; they are omitted by default and fetched per operation. */
  includeInputSchemas?: boolean;
  /** Operation environment; it overrides the process environment for the probe. */
  env?: NodeJS.ProcessEnv;
}

export async function buildCapabilityReport(
  options: CapabilityReportOptions = {},
): Promise<CapabilitiesReport> {
  const runtime = await probeRuntime(options.env);
  return {
    schemaVersion: AGENTSCAD_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    runtime,
    tools: OPERATION_NAMES.map((name) =>
      describeOperation(name, runtime, options.includeInputSchemas ?? false),
    ),
  };
}
