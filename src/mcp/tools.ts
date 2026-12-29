import { registerStepPlanDiscovery, thinStepInput } from "./step-plan-discovery";
import fs from "node:fs/promises";
import path from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  compactResponse,
  OPERATIONS,
  type AgentScadResponse,
  type OperationName,
} from "@/lib/core/contracts";
import { OPERATION_SCOPES } from "@/lib/core/auth/scopes";
import { runOperation } from "@/lib/core/run-operation";
import { resolveWorkspacePath } from "@/lib/core/workspace/paths";
import { readEngineVersion } from "@/lib/core/runtime/operations";

/**
 * The MCP tool layer, shared by the stdio server and the remote server.
 *
 * A transport owns no CAD logic: every tool calls `runOperation`, so the
 * remote transport reuses the same handlers, schemas and annotations. The
 * caller may narrow the exposed operation list (a remote token does that with
 * its scopes) and may inject its own `run` function to enforce a budget and
 * write an audit entry around every call.
 */

export const TOOL_NAMES: Partial<Record<OperationName, string>> = {
  "capabilities": "agentscad_capabilities",
  "doctor": "agentscad_doctor",
  "version": "agentscad_version",
  "tools.list": "agentscad_tools_list",
  "tools.schema": "agentscad_tools_schema",
  "compile": "cad_compile",
  "render": "cad_render",
  "inspect": "cad_inspect",
  "validate": "cad_validate",
  "preview": "cad_preview",
  "parameters.extract": "cad_parameters",
  "parameters.update": "cad_edit_parameters",
  "rebuild": "cad_rebuild",
  "model.eval": "cad_model_eval",
  "model.evidence": "cad_model_evidence",
  "model.rollback": "cad_model_rollback",
  "export": "cad_export",
  "drawing.inspect": "cad_drawing_inspect",
  "drawing.diff": "cad_drawing_diff",
  "drawing.extrude": "cad_drawing_extrude",
  "assembly.inspect": "cad_inspect_assembly",
  "assembly.verify": "cad_verify_assembly",
  "assembly.verifyBundle": "cad_verify_bundle",
  "assembly.collision": "cad_check_collision",
  "assembly.clearance": "cad_check_clearance",
  "assembly.motion": "cad_check_motion",
  "assembly.removal": "cad_check_removal",
  "assembly.toolAccess": "cad_check_tool_access",
  "skill.list": "cad_list_skills",
  "skill.get": "cad_get_skill",
  "case.search": "cad_search_cases",
  "case.get": "cad_get_case",
  "case.apply": "cad_apply_case",
  "case.toSkill": "cad_case_to_skill",
  "memory.list": "cad_list_memory",
  "memory.export": "cad_export_memory",
  "memory.import": "cad_import_memory",
  "job.create": "cad_create",
  "job.get": "cad_job_status",
  "job.list": "cad_job_list",
  "job.cancel": "cad_job_cancel",
  "job.logs": "cad_job_logs",
  "job.edit": "cad_job_edit",
  "job.artifacts": "cad_job_artifacts",
  "job.process": "cad_job_run",
  "job.clarify": "cad_job_clarify",
  "job.repair": "cad_job_repair",
  "job.visualRepair": "cad_visual_repair",
  "version.list": "cad_history",
  "version.get": "cad_get_version",
  "version.compare": "cad_compare_versions",
  "version.restore": "cad_restore_version",
  "outcome.accept": "cad_accept_job",
  "outcome.reject": "cad_reject_job",
  "evidence.get": "cad_get_evidence",
  "evidence.export": "cad_export_evidence",
};

export const READ_ONLY = new Set<OperationName>([
  "capabilities",
  "doctor",
  "version",
  "tools.list",
  "tools.schema",
  "inspect",
  "validate",
  "parameters.extract",
  "model.evidence",
  "assembly.inspect",
  "assembly.verifyBundle",
  "assembly.collision",
  "assembly.clearance",
  "assembly.motion",
  "assembly.removal",
  "assembly.toolAccess",
  "skill.list",
  "skill.get",
  "case.search",
  "case.get",
  "memory.list",
  "job.get",
  "job.list",
  "job.logs",
  "job.artifacts",
  "version.list",
  "version.get",
  "version.compare",
  "evidence.get",
]);

/**
 * Tools that write only when the caller names an output path, and never replace
 * an existing file without an explicit overwrite flag. They are not read-only,
 * and they are not destructive either.
 */
export const WRITES_ON_REQUEST = new Set<OperationName>(["preview", "assembly.verify"]);

// Only stdio can select this profile. Keep the shared and remote profiles unchanged.
const importTools = {
  "drawing.interpret": "cad_drawing_interpret",
  "drawing.build": "cad_drawing_build",
  "drawing.generate": "cad_drawing_generate",
  "drawing.compareRevisions": "cad_drawing_compare_revisions",
  "step.inspect": "cad_step_inspect",
  "step.compare": "cad_step_compare",
  "step.verify": "cad_step_verify",
  "step.verifyAccept": "cad_step_verify_accept",
  "step.edit": "cad_step_edit",
} as const satisfies Partial<Record<OperationName, string>>;

const importHints: Partial<Record<OperationName, string>> = {
  "drawing.interpret": "Pass spec or specPath to validate your own observations offline. Without either, the image goes to a vision provider. Use cad_drawing_build for geometry.",
  "drawing.build": "Pass your OpenSCAD as source or sourcePath, plus optional constraints, to build offline. Without source the image goes to a model. Choose a new outputDirectory and check summary.json and model.step.",
  "drawing.generate": "Generate a local engineering drawing offline from one millimetre STEP solid. Supply exactly one of spec, specPath, or auto: true (with optional autoOptions including standard: din-iso (default, first-angle) | third-angle | custom, autoOrientation, autoViews, autoSection, sheetOrientation). Outputs SVG and optional PNG/PDF/DXF plus sheet.json, evidence.json (with standardsProfile/standardsReport), and spec.json (when auto is true) into a new outputDirectory. DXF exports AC1015 mm editable entities including native DIMENSION entities (linear/aligned/diameter/radius, ezdxf audit 0); associativeDimensions: false, autocadValidated: false, and native DWG is out of scope. Formal ISO/DIN compliance and ASME conformity remain NOT_RUN / NOT_CLAIMED.",
  "drawing.compareRevisions": "Read-only comparison of two drawing sheet.json snapshots for stable feature correspondence, matched nominal dimensions, deleted/ambiguous feature reporting, and preserved explicit manufacturing intent. Zero model calls. Standards compliance remains NOT_RUN; native DWG is out of scope.",
  "step.verifyAccept": "Freeze confirmed STEP edit constraints and permitted change envelope before evaluating ordered candidate STEP files through standalone step.verify/step.compare. Atomically promotes to promoteTo ONLY when all required checks PASS; NOT_RUN evidence gaps, ambiguity, FAIL, or ERROR preserve the original and set reviewRequired: true. Nominal geometry checks never certify manufacturing or physical function. Zero model calls.",
  "step.inspect": "Read STEP geometry offline. Pass a source-bound typed plan to preflight without editing. A selectStraightThroughBore plan compiles measured predicate/rank selection to an exact native plan. composeStraightThroughBoreEdits and composeStepEdits preflight all original targets and disjoint regions before mutation. selectPlanarFace binds a single-wire axial planar cap by normal, measured coordinates, area or rank. selectThroughSlot binds paired native capsule openings by measured dimensions, axis, coordinates or rank; eligibility is advisory. Set circularTransitions:true to measure original circular supports and trim legs. Optional compoundReview compares separate reader and planner records against the original request and shape; no model, edit or approval.",
  "step.compare": "Read-only comparison of two workspace STEP files (sourcePath and candidatePath). Reports structural validity, solid count, extents, volume, bores, planar faces, and two-way Boolean material differences as observations only (not semantic acceptance). Zero model calls; never executes scripts.",
  "step.verify": "Read-only verification of candidatePath against immutable sourcePath and explicit confirmed requirements (spec or specPath). Binds source/candidate/spec SHA-256 digests, checks structural validity, units/frame, no-op refusal, target bores/planar boundaries, and protected regions/features. Unsupported requirements stay NOT_RUN, never PASS. Zero model calls; never executes scripts.",
  "step.edit": "Offline by default. Pass a typed plan (or a planPath) bound to the source SHA and measured geometry from cad_step_inspect. For a single complete straight through-bore, selectStraightThroughBore can filter by native axis, diameter or transverse coordinates and rank by min/max diameter or transverse coordinate, then fill or resize. For several distinct straight through-bores, composeStraightThroughBoreEdits accepts actions with exact expectedCount, using an all-or-nothing transaction. For independent planar-cap extensions, straight through-bore changes and certified through-slot resizing, composeStepEdits uses family-tagged actions (plane, bore, or slot) bound against the original. For isolated straight through-slots on flat plates, selectThroughSlot changes absolute overall length or width at fixed center; native material proof is required. English instructions remain available. Choose a new outputDirectory and verify model.step with cad_step_inspect.",
};

export const PROFILES: Record<string, OperationName[]> = {
  core: ["capabilities", "doctor", "version", "tools.list", "tools.schema"],
  modeling: [
    "capabilities",
    "doctor",
    "version",
    "tools.list",
    "tools.schema",
    "compile",
    "render",
    "preview",
    "parameters.extract",
    "parameters.update",
    "rebuild",
    "export",
    "drawing.inspect",
    "drawing.diff",
    "drawing.extrude",
  ],
  verification: [
    "capabilities",
    "doctor",
    "version",
    "tools.list",
    "tools.schema",
    "inspect",
    "validate",
    "export",
    "drawing.inspect",
    "drawing.diff",
    "drawing.extrude",
    "assembly.inspect",
    "assembly.verify",
    "assembly.verifyBundle",
    "assembly.collision",
    "assembly.clearance",
    "assembly.motion",
    "assembly.removal",
    "assembly.toolAccess",
  ],
  agent: [
    "capabilities",
    "doctor",
    "version",
    "tools.list",
    "tools.schema",
    "skill.list",
    "skill.get",
    "case.search",
    "case.get",
    "case.apply",
    "case.toSkill",
    "memory.list",
    "memory.export",
    "memory.import",
    "job.create",
    "job.get",
    "job.list",
    "job.cancel",
    "job.logs",
    "job.artifacts",
    "job.clarify",
    "job.repair",
    "job.visualRepair",
    "version.list",
    "version.compare",
    "version.restore",
    "evidence.get",
    "evidence.export",
  ],
  full: Object.keys(TOOL_NAMES) as OperationName[],
};

export const MAX_TEXT_BYTES = 256 * 1024;
export const MAX_BINARY_BYTES = 1024 * 1024;
const TEXT_EXTENSIONS = new Set([".scad", ".json", ".step", ".stp", ".txt", ".md", ".off", ".wrl", ".dxf", ".svg"]);
const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".stl": "model/stl",
  ".step": "model/step",
  ".stp": "model/step",
  ".3mf": "model/3mf",
  ".scad": "text/plain",
  ".json": "application/json",
};

export type RunOperationFn = (
  operation: OperationName,
  args: unknown,
  signal?: AbortSignal,
) => Promise<AgentScadResponse<unknown>>;

export interface McpServerOptions {
  /** Absolute workspace root every path is resolved against. */
  workspace: string;
  /** Explicit operation list; defaults to the profile's list. */
  operations?: readonly OperationName[];
  profile?: string;
  /** Injected execution path; defaults to the shared runner. */
  run?: RunOperationFn;
  /** Register the workspace file resource (default true). */
  resources?: boolean;
  maxTextBytes?: number;
  maxBinaryBytes?: number;
}

export function profileOperations(profile: string): OperationName[] {
  const list = PROFILES[profile];
  if (!list) {
    throw new Error(
      "Unknown profile " + profile + ". Use one of: " + Object.keys(PROFILES).join(", ") + ".",
    );
  }
  return list;
}

const COMPACT_MODELING_TOOLS: readonly OperationName[] = [
  "model.eval",
  "model.evidence",
  "model.rollback",
  "inspect",
  "tools.list",
  "tools.schema",
];

const COMPACT_HINTS: Partial<Record<OperationName, string>> = {
  "model.eval": "model-eval/1: edit, render once, inspect, validate, export, delta and commit on PASS. FAIL/NOT_RUN/ERROR keep prior accepted state.",
  "model.evidence": "model-eval/1: read full evidence manifest for head or revisionId.",
  "model.rollback": "model-eval/1: atomically restore revisionId metadata and geometry.",
  "inspect": "Measure STL bounds, topology and components (no verdict).",
  "tools.list": "Discover advanced operations by group.",
  "tools.schema": "Fetch JSON Schema for one operation.",
};

export function stdioOperations(profile: string): OperationName[] {
  if (profile === "modeling-compact") return [...COMPACT_MODELING_TOOLS];
  if (profile !== "cad-import" && profile !== "cad-import-thin") return profileOperations(profile);
  return [...PROFILES.core, "drawing.inspect", "drawing.diff", "drawing.extrude", ...Object.keys(importTools) as OperationName[]];
}

export function toolResult(response: AgentScadResponse<unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(compactResponse(response)) }],
    isError: response.errors.length > 0,
  };
}

export async function createAgentScadMcpServer(options: McpServerOptions): Promise<McpServer> {
  const workspace = path.resolve(options.workspace);
  const operations = options.operations ?? stdioOperations(options.profile ?? "modeling");
  const run: RunOperationFn =
    options.run ??
    ((operation, args, signal) =>
      runOperation(operation, args ?? {}, {
        workspace,
        ...(signal ? { signal } : {}),
      }));
  const maxTextBytes = options.maxTextBytes ?? MAX_TEXT_BYTES;
  const maxBinaryBytes = options.maxBinaryBytes ?? MAX_BINARY_BYTES;

  const server = new McpServer({
    name: "agentscad",
    version: await readEngineVersion(),
  });

  const thin = options.profile === "cad-import-thin";
  const compact = options.profile === "modeling-compact";
  for (const operation of operations) {
    // Remote callers supply a token-filtered list. An absent scope entry must
    // never grant the same access as an explicitly public operation.
    if (options.operations && !Object.hasOwn(OPERATION_SCOPES, operation)) continue;
    const localImport = (options.profile === "cad-import" || thin) && Object.hasOwn(importTools, operation);
    const toolName = localImport ? importTools[operation as keyof typeof importTools] : TOOL_NAMES[operation];
    if (!toolName) continue;
    const definition = OPERATIONS[operation];
    const readOnly = READ_ONLY.has(operation) || operation === "step.inspect" || operation === "step.compare" || operation === "step.verify" || operation === "drawing.compareRevisions" || operation === "drawing.interpret";
    const writesOnRequest = WRITES_ON_REQUEST.has(operation);
    const description = compact
      ? (COMPACT_HINTS[operation] ?? definition.summary)
      : (importHints[operation] ?? definition.summary) +
        (definition.limitations ? " Limitations: " + definition.limitations.join(" ") : "") +
        (definition.group === "knowledge"
          ? " Reads the engine knowledge corpus (relocate it with AGENTSCAD_KNOWLEDGE_ROOT); result paths are relative to that corpus, not to the workspace."
          : " Paths are resolved inside the workspace.") +
        " Returns the AgentSCAD response envelope as JSON text.";
    server.registerTool(
      toolName,
      {
        title: definition.summary,
        description,
        inputSchema: thin && (operation === "step.edit" || operation === "step.inspect")
          ? thinStepInput(definition.input) : definition.input,
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: !localImport && !readOnly && !writesOnRequest,
          idempotentHint: operation !== "drawing.interpret" && (readOnly || writesOnRequest),
          openWorldHint: Boolean(definition.modelWhen || definition.requiresLLM),
        },
      },
      async (args: unknown, extra: { signal?: AbortSignal }) => {
        const response = await run(operation, args ?? {}, extra.signal);
        return toolResult(response);
      },
    );
  }

  if (thin && operations.some(op => op === "step.inspect" || op === "step.edit")) registerStepPlanDiscovery(server);

  if (options.resources !== false) {
    server.registerResource(
      "workspace-file",
      new ResourceTemplate("agentscad://file/{+path}", {
        list: async () => {
          const directory = path.join(workspace, ".agentscad", "out");
          const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
          const resources = await Promise.all(
            entries
              .filter((entry) => entry.isFile())
              .slice(0, 100)
              .map(async (entry) => {
                const stat = await fs.stat(path.join(directory, entry.name)).catch(() => null);
                return {
                  uri: "agentscad://file/.agentscad/out/" + entry.name,
                  name: entry.name,
                  mimeType: MIME_BY_EXTENSION[path.extname(entry.name).toLowerCase()],
                  ...(stat ? { size: stat.size } : {}),
                };
              }),
          );
          return { resources };
        },
      }),
      {
        title: "Workspace file",
        description:
          "Read a file inside the AgentSCAD workspace. Text up to 256 KB, binary up to 1 MB. " +
          "Larger artifacts are referenced by path instead of being inlined.",
      },
      async (uri, variables) => {
        const requested = Array.isArray(variables.path) ? variables.path.join("/") : String(variables.path ?? "");
        const filePath = await resolveWorkspacePath({ workspace }, requested, { mustExist: true });
        const stat = await fs.stat(filePath);
        const extension = path.extname(filePath).toLowerCase();
        const mimeType = MIME_BY_EXTENSION[extension] ?? (TEXT_EXTENSIONS.has(extension) ? "text/plain" : "application/octet-stream");
        if (TEXT_EXTENSIONS.has(extension)) {
          if (stat.size > maxTextBytes) {
            throw new Error("File is " + stat.size + " bytes; the text limit is " + maxTextBytes + ".");
          }
          return {
            contents: [{ uri: uri.href, mimeType, text: await fs.readFile(filePath, "utf8") }],
          };
        }
        if (stat.size > maxBinaryBytes) {
          throw new Error("File is " + stat.size + " bytes; the binary limit is " + maxBinaryBytes + ".");
        }
        return {
          contents: [
            {
              uri: uri.href,
              mimeType,
              blob: (await fs.readFile(filePath)).toString("base64"),
            },
          ],
        };
      },
    );
  }

  return server;
}
