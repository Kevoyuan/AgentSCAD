import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import {
  AgentScadError,
  type EvidenceEntry,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { resolveWorkspacePath, workspaceRelative } from "@/lib/core/workspace/paths";
import { assertTargetsWritable } from "@/lib/core/workspace/files";
import { throwIfAborted } from "@/lib/core/contracts";
import {
  artifactRefFor,
  currentBackend,
  renderPreviewPng,
  renderScadToStl,
  resolveOutputDirectory,
  sha256Of,
} from "./common";

const MAX_DRAWING_BYTES = 64 * 1024 * 1024;

export type DrawingKind = "image" | "pdf" | "dxf" | "svg" | "unknown";

export interface DrawingInspectResult {
  path: string;
  kind: DrawingKind;
  bytes: number;
  sha256: string;
  image?: { format: string; width: number; height: number };
  readable: {
    /** OpenSCAD can import the outline and extrude it without a model call. */
    deterministic: boolean;
    /** null: not determined. The probe never calls a model to classify it. */
    vision: boolean | null;
    reason: string;
  };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function detectDrawingKind(buffer: Buffer, extension: string): DrawingKind {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) return "image";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image";
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image";
  }
  if (buffer.subarray(0, 5).toString("ascii") === "%PDF-") return "pdf";
  const head = buffer.subarray(0, 8_192).toString("utf8");
  if (/<svg[\s>]/i.test(head)) return "svg";
  if (/^\s*0\s*\r?\n\s*SECTION\b/m.test(head) || /\bENTITIES\b/.test(head)) return "dxf";
  if (extension === ".dxf") return "dxf";
  if (extension === ".svg") return "svg";
  return "unknown";
}

export async function readDrawing(
  ctx: OperationContext,
  requested: string,
): Promise<{ filePath: string; buffer: Buffer; kind: DrawingKind; extension: string }> {
  const filePath = await resolveWorkspacePath(ctx, requested, { mustExist: true });
  const stat = await fs.stat(filePath);
  if (stat.size > MAX_DRAWING_BYTES) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "drawing",
      message: "Drawing is " + stat.size + " bytes; the limit is " + MAX_DRAWING_BYTES + ".",
      recoverable: true,
    });
  }
  const buffer = await fs.readFile(filePath);
  const extension = path.extname(filePath).toLowerCase();
  return { filePath, buffer, kind: detectDrawingKind(buffer, extension), extension };
}

export async function drawingInspectHandler(
  input: OperationInput<"drawing.inspect">,
  ctx: OperationContext,
): Promise<OperationOutcome<DrawingInspectResult>> {
  const { filePath, buffer, kind } = await readDrawing(ctx, input.path);

  const result: DrawingInspectResult = {
    path: await workspaceRelative(ctx, filePath),
    kind,
    bytes: buffer.length,
    sha256: sha256Of(buffer),
    readable: {
      deterministic: kind === "dxf" || kind === "svg",
      vision: null,
      reason:
        kind === "dxf" || kind === "svg"
          ? "OpenSCAD can import this outline; drawing.extrude turns it into a solid without a model call."
          : kind === "image"
            ? "A raster drawing carries no machine-readable outline here. Use drawing.interpret with a vision provider."
            : kind === "pdf"
              ? "No PDF extractor is installed. Convert the page to DXF or SVG for a deterministic path, or to PNG for a vision model."
              : "The file is not a recognised drawing format.",
    },
  };

  if (kind === "image") {
    try {
      const sharp = (await import("sharp")).default;
      const metadata = await sharp(buffer).metadata();
      if (metadata.width && metadata.height) {
        result.image = {
          format: metadata.format ?? "unknown",
          width: metadata.width,
          height: metadata.height,
        };
      }
    } catch {
      // Metadata is a convenience; identification already succeeded.
    }
  }

  return { result, backend: "none" };
}

export interface DrawingExtrudeResult {
  drawingPath: string;
  scadPath: string;
  stlPath: string;
  pngPath: string | null;
  heightMm: number;
  triangles: number;
  warnings: string[];
  durationMs: number;
}

export async function drawingExtrudeHandler(
  input: OperationInput<"drawing.extrude">,
  ctx: OperationContext,
): Promise<OperationOutcome<DrawingExtrudeResult>> {
  const { filePath, kind } = await readDrawing(ctx, input.path);
  if (kind !== "dxf" && kind !== "svg") {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "drawing",
      message: "drawing.extrude needs a DXF or SVG outline; this file was identified as " + kind + ".",
      recoverable: true,
      suggestions: ["Run drawing.inspect first, or convert the drawing to DXF or SVG."],
    });
  }

  const directory = await resolveOutputDirectory(ctx, input.outputDirectory);
  const basename =
    input.basename ?? (path.basename(filePath).replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "drawing");
  const scadPath = path.join(directory, basename + ".scad");
  const stlPath = path.join(directory, basename + ".stl");
  const pngPath = input.preview === false ? null : path.join(directory, basename + ".png");

  // Overwrite policy: checked before anything is written or rendered.
  throwIfAborted(ctx);
  await assertTargetsWritable(
    ctx,
    [scadPath, stlPath, ...(pngPath ? [pngPath] : [])],
    input.overwrite,
    "drawing",
  );

  // OpenSCAD resolves a relative import against the directory of the file that
  // contains it, so the wrapper refers to the drawing relative to the output.
  const importPath = path.relative(directory, filePath).split(path.sep).join("/");
  const wrapper = [
    "// Generated by AgentSCAD from " + importPath,
    "// The outline comes from the drawing; the height is the value the caller supplied.",
    "linear_extrude(height = " + String(input.heightMm) +
      ", center = " + (input.center ? "true" : "false") +
      (input.scale === undefined ? "" : ", scale = " + String(input.scale)) +
      ")",
    "  import(\"" + importPath + "\");",
    "",
  ].join("\n");
  await fs.writeFile(scadPath, wrapper, "utf8");

  const startedAt = Date.now();
  const render = await renderScadToStl(ctx, "drawing.extrude", scadPath, stlPath, undefined);
  let previewRenderer: "openscad" | "mesh-projection" | undefined;
  let warnings = [...render.warnings];
  if (pngPath) {
    const preview = await renderPreviewPng(ctx, "drawing.extrude", {
      source: wrapper,
      scadFilePath: scadPath,
      stlFilePath: stlPath,
      pngFilePath: pngPath,
    });
    previewRenderer = preview.renderer;
    warnings = [...warnings, ...preview.warnings];
  }

  const evidence: EvidenceEntry[] = [
    {
      id: "drawing:extrude",
      status: "PASS",
      reason: "OpenSCAD imported the outline and extruded it into " + render.triangles + " triangles.",
      scope:
        "OpenSCAD import() of the 2D outline followed by linear_extrude. No dimension was read from " +
        "the drawing: the height and scale are the values the caller supplied.",
    },
  ];

  return {
    result: {
      drawingPath: await workspaceRelative(ctx, filePath),
      scadPath: await workspaceRelative(ctx, scadPath),
      stlPath: await workspaceRelative(ctx, stlPath),
      pngPath: pngPath ? await workspaceRelative(ctx, pngPath) : null,
      heightMm: input.heightMm,
      triangles: render.triangles,
      warnings,
      ...(previewRenderer ? { previewRenderer } : {}),
      durationMs: Date.now() - startedAt,
    },
    artifacts: [
      await artifactRefFor(ctx, "scad", scadPath, "text/plain"),
      await artifactRefFor(ctx, "stl", stlPath, "model/stl"),
      ...(pngPath ? [await artifactRefFor(ctx, "png", pngPath, "image/png")] : []),
    ],
    evidence,
    warnings,
    backend: currentBackend(),
  };
}

const drawingDiffReport = z.looseObject({
  reportPath: z.string(),
  contactSheetPath: z.string().nullable(),
  advisoryOnly: z.literal(true),
  includeHidden: z.boolean(),
  views: z.array(z.looseObject({
    name: z.string(),
    verdict: z.enum(["MATCH", "WARN", "MISMATCH"]),
    artifactPath: z.string(),
  })).min(1),
  summary: z.looseObject({
    viewCount: z.number(),
    matchCount: z.number(),
    warnCount: z.number(),
    mismatchCount: z.number(),
    meanSilhouetteIou: z.number(),
    meanEdgeF1_2Pct: z.number(),
  }),
});

export type DrawingDiffResult = z.infer<typeof drawingDiffReport>;

export async function drawingDiffHandler(
  input: OperationInput<"drawing.diff">,
  ctx: OperationContext,
): Promise<OperationOutcome<DrawingDiffResult>> {
  const drawing = await resolveWorkspacePath(ctx, input.drawingPath, { mustExist: true });
  const model = await resolveWorkspacePath(ctx, input.modelPath, { mustExist: true });
  const views = input.viewsPath && await resolveWorkspacePath(ctx, input.viewsPath, { mustExist: true });
  const out = await resolveWorkspacePath(ctx, input.outputDirectory ??
    path.join(path.dirname(model), path.parse(model).name + "-hlr-diff"));
  if (!/\.(png|jpe?g|webp)$/i.test(drawing) || !/\.(step|stp|stl)$/i.test(model)) {
    throw new AgentScadError({
      code: "INVALID_INPUT", stage: "drawing", recoverable: true,
      message: "Expected a PNG, JPEG or WebP drawing and a STEP, STP or STL model.",
    });
  }

  const packed = typeof import.meta.dir === "string" && path.basename(import.meta.dir) === "dist";
  const project = packed ? path.dirname(import.meta.dir) : typeof import.meta.dir === "string"
    ? path.resolve(import.meta.dir, "../../../..") : process.cwd();
  const python = process.env.AGENTSCAD_CAD_PYTHON ||
    path.join(os.homedir(), ".local/share/agentscad/.agentscad/python/bin/python");
  const script = path.join(project, packed ? "runtime/step" : "bench/cadgenbench", "hlr_drawing_diff.py");
  const args = [script, "--drawing", drawing, "--model", model, "--out", out];
  if (input.viewBox) args.push("--view-box", input.viewBox.join(","));
  if (input.regionBoxMm) args.push("--region-box", input.regionBoxMm.flat().join(","));
  if (views) args.push("--views", views);
  if (input.section) {
    const { axis, positionMm, keepSide } = input.section;
    const side = keepSide === undefined ? "" : keepSide === 1 ? ":+1" : ":-1";
    args.push("--section", axis + "=" + positionMm + side);
  }
  if (input.orientation) {
    const { viewDir, upDir } = input.orientation;
    args.push("--orientation", viewDir.join(",") + ":" + upDir.join(","));
  }
  if (input.includeHidden === false) args.push("--no-hidden");
  args.push("--json");

  throwIfAborted(ctx);
  try {
    // Python writes directly into out. Reject links before it opens any output.
    const entries = await fs.readdir(out, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    if (entries.some(entry => entry.isSymbolicLink() && /^(hlr_diff_report\.json|contact_sheet\.png|.*_diff\.png)$/i.test(entry.name))) {
      throw new AgentScadError({
        code: "CONFLICT", stage: "drawing", recoverable: true,
        message: "Choose an output directory without symlinked drawing diff artifacts.",
      });
    }
    const { stdout } = await promisify(execFile)(python, args, {
      signal: ctx.signal, maxBuffer: 16 * 1024 * 1024, timeout: 180_000, encoding: "utf8",
    });
    const result = drawingDiffReport.parse(JSON.parse(stdout));
    const images = result.views.map(view => view.artifactPath);
    if (result.contactSheetPath) images.unshift(result.contactSheetPath);
    const artifacts = [await artifactRefFor(ctx, "json", path.join(out, "hlr_diff_report.json"), "application/json")];
    for (const image of images) {
      const file = await resolveWorkspacePath(ctx, image, { mustExist: true });
      if (path.dirname(file) !== out || !file.endsWith(".png")) throw new Error("Unexpected diff image path.");
      artifacts.push(await artifactRefFor(ctx, "png", file, "image/png"));
    }
    const { matchCount, warnCount, mismatchCount } = result.summary;
    return {
      result, artifacts, backend: "none",
      evidence: [{
        id: "drawing:diff",
        status: warnCount || mismatchCount ? "WARN" : "PASS",
        reason: `${matchCount} matching views, ${warnCount} warnings, ${mismatchCount} mismatches.`,
        scope: "Advisory projected pixel comparison only. Dimensions, fit and physical function remain unverified.",
      }],
    };
  } catch (error) {
    throwIfAborted(ctx);
    if (error instanceof AgentScadError) throw error;
    const failure = error as Error & { code?: string | number; stderr?: string; killed?: boolean };
    const missing = failure.code === "ENOENT" && "syscall" in failure && String(failure.syscall).startsWith("spawn");
    throw new AgentScadError({
      code: missing ? "MISSING_DEPENDENCY" : failure.killed ? "TIMEOUT" :
        failure.code === 2 ? "INVALID_INPUT" : "CHECKER_FAILED",
      stage: "drawing", recoverable: true, cause: error,
      message: missing ? "CAD Python unavailable. Set AGENTSCAD_CAD_PYTHON." :
        failure.killed ? "Drawing comparison timed out." :
        "Drawing comparison failed: " + (failure.stderr?.trim() || failure.message).slice(-2000),
    });
  }
}
