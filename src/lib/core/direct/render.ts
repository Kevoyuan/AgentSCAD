import fs from "node:fs/promises";
import path from "node:path";
import {
  AgentScadError,
  type AgentScadErrorShape,
  type EvidenceEntry,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { workspaceRelative } from "@/lib/core/workspace/paths";
import { checkCompile } from "@/lib/validation/compile-check";
import { getValidationEvidenceStatus } from "@/lib/validation/evidence-status";
import type { ValidationCheck } from "@/lib/validation/validation-types";
import { writeScadParameters } from "@/lib/tools/scad-parameter-writer";
import {
  artifactRefFor,
  boundedDiagnostics,
  createTempFile,
  currentBackend,
  loadSource,
  renderPreviewPng,
  renderScadToStl,
  resolveOutputDirectory,
} from "./common";
import { assertTargetsWritable } from "@/lib/core/workspace/files";
import { throwIfAborted } from "@/lib/core/contracts";

export function defaultBasename(sourcePath: string | null): string {
  if (!sourcePath) return "model";
  const base = path.basename(sourcePath).replace(/\.[^.]+$/, "");
  return base.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "model";
}

interface Produced {
  stlPath: string;
  pngPath: string | null;
  triangles: number;
  warnings: string[];
  previewRenderer?: "openscad" | "mesh-projection";
  durationMs: number;
}

async function produce(
  ctx: OperationContext,
  operation: string,
  request: {
    scadPath: string;
    directory: string;
    basename: string;
    definitions?: Record<string, unknown>;
    preview: boolean;
  },
): Promise<Produced> {
  const stlPath = path.join(request.directory, request.basename + ".stl");
  const pngPath = request.preview ? path.join(request.directory, request.basename + ".png") : null;
  const startedAt = Date.now();
  const render = await renderScadToStl(
    ctx,
    operation,
    request.scadPath,
    stlPath,
    request.definitions,
  );
  let previewRenderer: Produced["previewRenderer"];
  let previewWarnings: string[] = [];
  if (pngPath) {
    const source = await fs.readFile(request.scadPath, "utf8");
    const preview = await renderPreviewPng(ctx, operation, {
      source,
      scadFilePath: request.scadPath,
      stlFilePath: stlPath,
      pngFilePath: pngPath,
      definitions: request.definitions,
    });
    previewRenderer = preview.renderer;
    previewWarnings = preview.warnings;
  }
  return {
    stlPath,
    pngPath,
    triangles: render.triangles,
    warnings: [...render.warnings, ...previewWarnings],
    ...(previewRenderer ? { previewRenderer } : {}),
    durationMs: Date.now() - startedAt,
  };
}

function compileCheck(produced: Produced): ValidationCheck {
  return checkCompile({
    openscad_version: currentBackend(),
    render_time_ms: produced.durationMs,
    stl_triangles: produced.triangles,
    stl_vertices: 0,
    png_resolution: produced.pngPath ? "800x600" : null,
    warnings: produced.warnings,
  });
}

function compileEvidence(check: ValidationCheck): EvidenceEntry {
  return {
    id: check.rule_id,
    layer: check.level,
    status: getValidationEvidenceStatus(check),
    reason: check.message,
    scope: "OpenSCAD compilation and mesh output of this source.",
    ...(check.details ? { details: check.details } : {}),
  };
}

/**
 * A compile check that measured FAIL is a compile failure (exit code 4), not a
 * silent success: the artifacts stay listed and the measured row stays visible.
 */
function compileFailure(check: ValidationCheck): AgentScadErrorShape[] {
  if (getValidationEvidenceStatus(check) !== "FAIL") return [];
  return [
    {
      code: "COMPILE_FAILED",
      stage: "compile",
      message: check.message,
      recoverable: true,
      ...(check.details ? { details: check.details } : {}),
      suggestions: [
        "Read the diagnostics and fix the source.",
        "An unresolved include or library makes OpenSCAD exit 0 with a partial model.",
      ],
    },
  ];
}

export interface CompileResult {
  compiled: true;
  triangles: number;
  warnings: string[];
  diagnostics: string[];
  sourceSha256: string;
  durationMs: number;
}

export async function compileHandler(
  input: OperationInput<"compile">,
  ctx: OperationContext,
): Promise<OperationOutcome<CompileResult>> {
  const loaded = await loadSource(input, ctx);
  const scadPath = loaded.filePath ?? (await createTempFile(ctx, "compile", ".scad", loaded.text));
  const stlPath = await createTempFile(ctx, "compile", ".stl");
  const startedAt = Date.now();
  try {
    const render = await renderScadToStl(ctx, "compile", scadPath, stlPath, input.definitions);
    const produced: Produced = {
      stlPath,
      pngPath: null,
      triangles: render.triangles,
      warnings: render.warnings,
      durationMs: Date.now() - startedAt,
    };
    const check = compileCheck(produced);
    const errors = compileFailure(check);
    return {
      result: {
        compiled: true,
        triangles: render.triangles,
        warnings: render.warnings,
        diagnostics: boundedDiagnostics(render.output),
        sourceSha256: loaded.sha256,
        durationMs: produced.durationMs,
      },
      evidence: [compileEvidence(check)],
      warnings: render.warnings,
      backend: currentBackend(),
      ...(errors.length > 0 ? { status: "FAILED" as const, errors } : {}),
    };
  } finally {
    await fs.rm(stlPath, { force: true });
    if (!loaded.filePath) await fs.rm(scadPath, { force: true });
  }
}

export interface RenderResult {
  /** The source that was rendered: the caller's file, or the copy written next to the artifacts. */
  scadPath: string;
  stlPath: string;
  pngPath: string | null;
  triangles: number;
  warnings: string[];
  previewRenderer?: "openscad" | "mesh-projection";
  durationMs: number;
  sourceSha256: string;
}

export async function renderHandler(
  input: OperationInput<"render">,
  ctx: OperationContext,
): Promise<OperationOutcome<RenderResult>> {
  const loaded = await loadSource(input, ctx);
  const directory = await resolveOutputDirectory(ctx, input.outputDirectory);
  const basename = input.basename ?? defaultBasename(loaded.filePath);
  const preview = input.preview ?? true;

  // Inline source is written next to its artifacts so the output set is
  // reproducible; a file source is never copied or modified.
  const inlineScadPath = loaded.filePath ? null : path.join(directory, basename + ".scad");
  const scadPath = loaded.filePath ?? (inlineScadPath as string);

  // Overwrite policy: every file this operation would write is checked before
  // the renderer starts, so a refusal leaves the workspace untouched.
  throwIfAborted(ctx);
  await assertTargetsWritable(
    ctx,
    [
      ...(inlineScadPath ? [inlineScadPath] : []),
      path.join(directory, basename + ".stl"),
      ...(preview ? [path.join(directory, basename + ".png")] : []),
    ],
    input.overwrite,
    "render",
  );

  if (inlineScadPath) await fs.writeFile(inlineScadPath, loaded.text, "utf8");

  const produced = await produce(ctx, "render", {
    scadPath,
    directory,
    basename,
    definitions: input.definitions,
    preview,
  });

  const artifacts = [
    ...(loaded.filePath ? [] : [await artifactRefFor(ctx, "scad", scadPath, "text/plain")]),
    await artifactRefFor(ctx, "stl", produced.stlPath, "model/stl"),
    ...(produced.pngPath ? [await artifactRefFor(ctx, "png", produced.pngPath, "image/png")] : []),
  ];
  const check = compileCheck(produced);
  const errors = compileFailure(check);

  return {
    result: {
      scadPath: await workspaceRelative(ctx, scadPath),
      stlPath: await workspaceRelative(ctx, produced.stlPath),
      pngPath: produced.pngPath ? await workspaceRelative(ctx, produced.pngPath) : null,
      triangles: produced.triangles,
      warnings: produced.warnings,
      ...(produced.previewRenderer ? { previewRenderer: produced.previewRenderer } : {}),
      durationMs: produced.durationMs,
      sourceSha256: loaded.sha256,
    },
    artifacts,
    evidence: [compileEvidence(check)],
    warnings: produced.warnings,
    backend: currentBackend(),
    ...(errors.length > 0 ? { status: "FAILED" as const, errors } : {}),
  };
}

export interface RebuildResult extends RenderResult {
  appliedParameters: Record<string, unknown>;
}

export async function rebuildHandler(
  input: OperationInput<"rebuild">,
  ctx: OperationContext,
): Promise<OperationOutcome<RebuildResult>> {
  const loaded = await loadSource(input, ctx);
  const appliedParameters = input.values ?? {};
  let text = loaded.text;
  if (Object.keys(appliedParameters).length > 0) {
    try {
      text = writeScadParameters(text, appliedParameters);
    } catch (error) {
      throw new AgentScadError({
        code: "PARAMETER_INVALID",
        stage: "parameters",
        message: error instanceof Error ? error.message : String(error),
        recoverable: true,
        cause: error,
      });
    }
  }

  const directory = await resolveOutputDirectory(ctx, input.outputDirectory);
  const basename = input.basename ?? defaultBasename(loaded.filePath);
  const scadPath = path.join(directory, basename + ".scad");
  const preview = input.preview ?? true;

  // Overwrite policy: checked before anything is written or rendered.
  throwIfAborted(ctx);
  await assertTargetsWritable(
    ctx,
    [
      scadPath,
      path.join(directory, basename + ".stl"),
      ...(preview ? [path.join(directory, basename + ".png")] : []),
    ],
    input.overwrite,
    "render",
  );

  await fs.writeFile(scadPath, text, "utf8");

  const produced = await produce(ctx, "rebuild", {
    scadPath,
    directory,
    basename,
    preview,
  });

  const check = compileCheck(produced);
  const errors = compileFailure(check);
  return {
    result: {
      scadPath: await workspaceRelative(ctx, scadPath),
      stlPath: await workspaceRelative(ctx, produced.stlPath),
      pngPath: produced.pngPath ? await workspaceRelative(ctx, produced.pngPath) : null,
      triangles: produced.triangles,
      warnings: produced.warnings,
      ...(produced.previewRenderer ? { previewRenderer: produced.previewRenderer } : {}),
      durationMs: produced.durationMs,
      sourceSha256: loaded.sha256,
      appliedParameters,
    },
    artifacts: [
      await artifactRefFor(ctx, "scad", scadPath, "text/plain"),
      await artifactRefFor(ctx, "stl", produced.stlPath, "model/stl"),
      ...(produced.pngPath ? [await artifactRefFor(ctx, "png", produced.pngPath, "image/png")] : []),
    ],
    evidence: [compileEvidence(check)],
    warnings: produced.warnings,
    backend: currentBackend(),
    ...(errors.length > 0 ? { status: "FAILED" as const, errors } : {}),
  };
}
