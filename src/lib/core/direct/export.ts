import fs from "node:fs/promises";
import path from "node:path";
import {
  AgentScadError,
  toAgentScadError,
  type AgentScadErrorShape,
  type ArtifactRef,
  type EvidenceEntry,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { workspaceRelative } from "@/lib/core/workspace/paths";
import { compareStepToMesh, parseStl, parseStep, StepWriteError, weldMesh, writeStepFromStl } from "@/lib/core/step";
import { renderBinaryStlPreview } from "@/lib/tools/stl-preview";
import { usesOpenScadWasm } from "@/lib/tools/openscad-backend";
import { collectOpenScadWarnings } from "@/lib/tools/scad-renderer";
import {
  artifactRefFor,
  assertTargetWritable,
  createTempFile,
  currentBackend,
  loadSource,
  renderScadToStl,
  resolveOutputDirectory,
  sha256Of,
} from "./common";
import { defaultBasename } from "./render";
import { exportWithOpenScad } from "./openscad-export";

export interface ExportFormatResult {
  format: string;
  path: string;
  bytes: number;
  sha256: string;
  details?: Record<string, unknown>;
}

export interface ExportResult {
  formats: ExportFormatResult[];
  triangles: number;
  warnings: string[];
}

const OPENSCAD_FORMATS = new Set(["off", "3mf", "wrl"]);

const SCOPES: Record<string, string> = {
  stl: "Binary STL written by OpenSCAD from this source.",
  png: "Mesh projection of the rendered STL; monochrome unless the source calls color().",
  step:
    "Faceted B-rep tessellated from the rendered STL, checked by structural read-back against the welded mesh. " +
    "It is not an analytic B-rep and no CAD kernel import was performed here.",
  off: "OpenSCAD export with its default CSG backend.",
  "3mf": "OpenSCAD export with its default CSG backend.",
  wrl: "OpenSCAD export with its default CSG backend.",
};

const CONTENT_TYPES: Record<string, string> = {
  stl: "model/stl",
  png: "image/png",
  step: "model/step",
  off: "application/octet-stream",
  "3mf": "model/3mf",
  wrl: "model/vrml",
};

/**
 * Render once, then write every requested format.
 *
 * A format that fails does not cancel the others: the operation reports PARTIAL
 * with one evidence row per format, so an agent can see exactly what exists.
 */
export async function exportHandler(
  input: OperationInput<"export">,
  ctx: OperationContext,
): Promise<OperationOutcome<ExportResult>> {
  const loaded = await loadSource(input, ctx);
  const directory = await resolveOutputDirectory(ctx, input.outputDirectory);
  const basename = input.basename ?? defaultBasename(loaded.filePath);

  if (input.formats.some((format) => OPENSCAD_FORMATS.has(format)) && usesOpenScadWasm()) {
    throw new AgentScadError({
      code: "CAPABILITY_UNAVAILABLE",
      stage: "export",
      message: "OFF, 3MF and WRL export requires native OpenSCAD; the WASM backend cannot write them.",
      recoverable: true,
      suggestions: ["Set AGENTSCAD_OPENSCAD_BACKEND=native, or export STL and convert downstream."],
    });
  }

  const targets = new Map<string, string>();
  for (const format of input.formats) {
    const target = path.join(directory, basename + "." + format);
    await assertTargetWritable(ctx, target, input.overwrite);
    targets.set(format, target);
  }

  const scadPath = loaded.filePath ?? (await createTempFile(ctx, basename, ".scad", loaded.text));
  const tempStl = await createTempFile(ctx, basename, ".stl");
  const evidence: EvidenceEntry[] = [];
  const errors: AgentScadErrorShape[] = [];
  const formats: ExportFormatResult[] = [];
  const artifacts: ArtifactRef[] = [];
  const warnings: string[] = [];

  try {
    const render = await renderScadToStl(ctx, "export", scadPath, tempStl, input.definitions);
    warnings.push(...render.warnings);
    const stlBuffer = await fs.readFile(tempStl);

    for (const format of input.formats) {
      const target = targets.get(format) as string;
      const scope = SCOPES[format] ?? "Exported from the rendered mesh.";
      try {
        let details: Record<string, unknown> | undefined;
        let formatWarnings: string[] = [];

        if (format === "stl") {
          await fs.copyFile(tempStl, target);
        } else if (format === "png") {
          const { triangleCount } = await renderBinaryStlPreview(stlBuffer, target);
          details = { triangles: triangleCount };
        } else if (format === "step") {
          const step = writeStepFromStl(stlBuffer, {
            closedSolids: input.stepClosedSolids,
            compactPlanarPairs: process.env.AGENTSCAD_COMPACT_STEP === "1",
            schema: input.stepSchema ?? "AP214",
            ...(input.productName ? { productName: input.productName } : {}),
          });
          const parsed = parseStep(step.step);
          const welded = weldMesh(parseStl(stlBuffer), step.weldToleranceMm);
          const differences = parsed.ok ? compareStepToMesh(parsed, welded) : [];
          const consistent = parsed.ok && differences.length === 0;
          details = {
            ...(step.preflight ? { stepPreflight: step.preflight } : {}),
            schema: step.schema,
            representation: step.representation,
            closedShells: step.closedShellCount,
            openShells: step.openShellCount,
            solidCount: step.solidCount,
            voidCount: step.voidCount,
            ...(step.voidCount > 0 ? { materialVolumeMm3: step.materialVolumeMm3 } : {}),
            faces: step.faceCount,
            vertices: step.vertexCount,
            triangles: step.triangleCount,
            reorientedShells: step.reorientedShellCount,
            limitations: step.limitations,
            readBack: {
              consistent,
              errors: parsed.errors.slice(0, 20),
              differences: differences.slice(0, 20),
            },
          };
          evidence.push({
            id: "export:step",
            status: consistent ? "PASS" : "FAIL",
            reason: consistent
              ? "The written STEP file matched the welded mesh on readback (shells, faceted geometry and bounds)."
              : "The written STEP file did not read back consistently with the welded mesh.",
            scope,
            details,
          });
          if (!consistent) {
            errors.push({
              code: "EXPORT_FAILED",
              stage: "export",
              message: "The written STEP file did not read back consistently.",
              recoverable: true,
              details: { errors: parsed.errors.slice(0, 20), differences: differences.slice(0, 20) },
            });
            continue; // An inconsistent STEP must never be published.
          }
          await fs.writeFile(target, step.step, "utf8");
        } else {
          const output = await exportWithOpenScad(scadPath, target, input.definitions, ctx.signal);
          formatWarnings = collectOpenScadWarnings(output);
        }

        const buffer = await fs.readFile(target);
        formats.push({
          format,
          path: await workspaceRelative(ctx, target),
          bytes: buffer.length,
          sha256: sha256Of(buffer),
          ...(details ? { details } : {}),
        });
        artifacts.push({
          type: format,
          path: await workspaceRelative(ctx, target),
          bytes: buffer.length,
          sha256: sha256Of(buffer),
          ...(CONTENT_TYPES[format] ? { contentType: CONTENT_TYPES[format] } : {}),
        });
        warnings.push(...formatWarnings);
        if (format !== "step") {
          evidence.push({ id: "export:" + format, status: "PASS", scope });
        }
      } catch (error) {
        const structured = toAgentScadError(error, "export");
        const preflight = error instanceof StepWriteError ? error.preflight : undefined;
        errors.push({
          ...structured.toShape(),
          ...(preflight ? { details: { measurementStage: "pre_step_export", stepPreflight: preflight } } : {}),
        });
        evidence.push({
          id: "export:" + format,
          status: preflight ? (preflight.status === "MISMATCH" ? "FAIL" : "NOT_RUN") : "ERROR",
          reason: structured.message,
          scope: preflight ? "Welded mesh and cavity plan before STEP serialization; no native readback." : scope,
        });
      }
    }

    const status = errors.length === 0 ? "COMPLETED" : formats.length === 0 ? "FAILED" : "PARTIAL";
    return {
      result: { formats, triangles: render.triangles, warnings },
      artifacts,
      evidence,
      warnings,
      backend: currentBackend(),
      status,
      ...(errors.length > 0 ? { errors } : {}),
    };
  } finally {
    await fs.rm(tempStl, { force: true });
    if (!loaded.filePath) await fs.rm(scadPath, { force: true });
  }
}
