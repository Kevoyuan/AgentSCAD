import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  AgentScadError,
  emitProgress,
  toAgentScadError,
  type ExecutionBackend,
  type OperationContext,
} from "@/lib/core/contracts";
import { isRepairableScadCompileError } from "@/lib/tools/scad-compile-error";
import {
  ensureDirectory,
  resolveWorkspacePath,
} from "@/lib/core/workspace/paths";
import { artifactRefFor, assertTargetWritable, sha256Of } from "@/lib/core/workspace/files";
import {
  collectOpenScadWarnings,
  countStlTriangles,
  renderPng,
  renderStl,
  renderStlPreview,
} from "@/lib/tools/scad-renderer";
import {
  shouldUseOpenScadDaemon,
} from "@/lib/tools/openscad-daemon-runtime";
import { usesOpenScadWasm } from "@/lib/tools/openscad-backend";

export const MAX_SOURCE_BYTES = 4_000_000;
export const MAX_STL_BYTES = 256 * 1024 * 1024;

export interface SourceInput {
  source?: string;
  sourcePath?: string;
}

export interface LoadedSource {
  text: string;
  /** Absolute path when the caller supplied a file; null for inline source. */
  filePath: string | null;
  sha256: string;
}

export { artifactRefFor, assertTargetWritable, sha256Of };

export function currentBackend(): ExecutionBackend {
  return usesOpenScadWasm() ? "wasm" : shouldUseOpenScadDaemon() ? "daemon" : "native";
}

export async function loadSource(input: SourceInput, ctx: OperationContext): Promise<LoadedSource> {
  if (input.sourcePath) {
    const filePath = await resolveWorkspacePath(ctx, input.sourcePath, { mustExist: true });
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_SOURCE_BYTES) {
      throw new AgentScadError({
        code: "INVALID_INPUT",
        stage: "input",
        message: "Source file is " + stat.size + " bytes; the limit is " + MAX_SOURCE_BYTES + ".",
        recoverable: true,
      });
    }
    const text = await fs.readFile(filePath, "utf8");
    return { text, filePath, sha256: sha256Of(text) };
  }
  const text = input.source ?? "";
  if (Buffer.byteLength(text, "utf8") > MAX_SOURCE_BYTES) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: "Source text exceeds " + MAX_SOURCE_BYTES + " bytes.",
      recoverable: true,
    });
  }
  return { text, filePath: null, sha256: sha256Of(text) };
}

export function workspaceStateDirectory(ctx: OperationContext): string {
  return path.join(path.resolve(ctx.workspace), ".agentscad");
}

export function defaultOutputDirectory(ctx: OperationContext): string {
  return path.join(workspaceStateDirectory(ctx), "out");
}

/** A scratch file inside the workspace. Never reused, so concurrent runs cannot collide. */
export async function createTempFile(
  ctx: OperationContext,
  basename: string,
  extension: string,
  contents?: string,
): Promise<string> {
  const directory = path.join(workspaceStateDirectory(ctx), "tmp");
  await ensureDirectory(directory);
  const safe = basename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "model";
  const filePath = path.join(directory, randomUUID() + "-" + safe + extension);
  if (contents !== undefined) await fs.writeFile(filePath, contents, "utf8");
  return filePath;
}

export async function resolveOutputDirectory(ctx: OperationContext, requested?: string): Promise<string> {
  const directory = requested
    ? await resolveWorkspacePath(ctx, requested)
    : defaultOutputDirectory(ctx);
  await ensureDirectory(directory);
  return directory;
}

// File helpers moved to workspace/files so other operation groups can reuse them.

/**
 * Classify an OpenSCAD failure.
 *
 * The renderer throws plain errors, so without this every compile problem would
 * surface as INTERNAL. Existing classifications (timeout, cancellation, IO,
 * named errors) are kept; only the INTERNAL fallback is refined using the
 * renderer's own repairability test, which separates a source diagnostic from an
 * operational failure.
 */
export function classifyOpenScadError(error: unknown): AgentScadError {
  const structured = toAgentScadError(error, "render");
  if (structured.code !== "INTERNAL") return structured;

  const message = structured.message;
  if (/spawn .* ENOENT|ENOENT|EACCES/i.test(message)) {
    return new AgentScadError({
      code: "MISSING_DEPENDENCY",
      stage: "runtime",
      message: "OpenSCAD could not be started: " + message,
      recoverable: true,
      suggestions: ["Install OpenSCAD, or set OPENSCAD_BIN to its path."],
      cause: error,
    });
  }
  const sourceDiagnostic = isRepairableScadCompileError(error);
  return new AgentScadError({
    code: sourceDiagnostic ? "COMPILE_FAILED" : "RENDER_FAILED",
    stage: sourceDiagnostic ? "compile" : "render",
    message,
    recoverable: true,
    details: { diagnostics: boundedDiagnostics(message) },
    cause: error,
  });
}

export interface StlRender {
  stlPath: string;
  output: string;
  warnings: string[];
  triangles: number;
}

export async function renderScadToStl(
  ctx: OperationContext,
  operation: string,
  scadFilePath: string,
  stlFilePath: string,
  definitions: Record<string, unknown> | undefined,
): Promise<StlRender> {
  emitProgress(ctx, operation, "render", "Rendering STL.");
  let output: string;
  try {
    output = await renderStl(scadFilePath, stlFilePath, definitions, {
      signal: ctx.signal,
      onDiagnostic: (message) => emitProgress(ctx, operation, "render", message),
    });
  } catch (error) {
    throw classifyOpenScadError(error);
  }
  const buffer = await fs.readFile(stlFilePath);
  if (buffer.length > MAX_STL_BYTES) {
    throw new AgentScadError({
      code: "RENDER_FAILED",
      stage: "render",
      message: "The rendered STL is " + buffer.length + " bytes; the limit is " + MAX_STL_BYTES + ".",
      recoverable: true,
    });
  }
  const triangles = countStlTriangles(buffer);
  if (triangles === 0) {
    throw new AgentScadError({
      code: "RENDER_FAILED",
      stage: "render",
      message: "OpenSCAD produced an empty mesh (0 triangles).",
      recoverable: true,
      details: { output: output.slice(0, 2_000) },
      suggestions: [
        "Check that the source produces geometry at the top level.",
        "Check that every include and library resolves; OpenSCAD exits 0 when it silently drops them.",
      ],
    });
  }
  return { stlPath: stlFilePath, output, warnings: collectOpenScadWarnings(output), triangles };
}

export interface PreviewRender {
  pngPath: string;
  triangles: number;
  renderer: "openscad" | "mesh-projection";
  warnings: string[];
}

/**
 * Preview policy copied from the job renderer: coloured sources need the
 * OpenSCAD renderer because the mesh projection is monochrome; everything else
 * uses the cheap projection and falls back to OpenSCAD when it is over budget.
 */
export async function renderPreviewPng(
  ctx: OperationContext,
  operation: string,
  request: {
    source: string;
    scadFilePath: string;
    stlFilePath: string;
    pngFilePath: string;
    definitions?: Record<string, unknown>;
  },
): Promise<PreviewRender> {
  emitProgress(ctx, operation, "preview", "Rendering preview.");
  const prefersColoredPreview = !usesOpenScadWasm() && /\bcolor\s*\(/.test(request.source);
  if (prefersColoredPreview) {
    try {
      const output = await renderPng(request.scadFilePath, request.pngFilePath, request.definitions, {
        signal: ctx.signal,
      });
      const triangles = countStlTriangles(await fs.readFile(request.stlFilePath));
      return {
        pngPath: request.pngFilePath,
        triangles,
        renderer: "openscad",
        warnings: collectOpenScadWarnings(output),
      };
    } catch {
      // A failed shaded preview must not lose the render; the projection is
      // still a valid monochrome preview.
    }
  }
  try {
    const { triangleCount } = await renderStlPreview(request.stlFilePath, request.pngFilePath);
    return {
      pngPath: request.pngFilePath,
      triangles: triangleCount,
      renderer: "mesh-projection",
      warnings: [],
    };
  } catch (error) {
    if (usesOpenScadWasm()) throw error;
    const output = await renderPng(request.scadFilePath, request.pngFilePath, request.definitions, {
      signal: ctx.signal,
    });
    const triangles = countStlTriangles(await fs.readFile(request.stlFilePath));
    return {
      pngPath: request.pngFilePath,
      triangles,
      renderer: "openscad",
      warnings: collectOpenScadWarnings(output),
    };
  }
}

/** Bounded diagnostic text for a response: enough to act on, small enough to read. */
export function boundedDiagnostics(output: string, limit = 4_000): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 200)
    .map((line) => (line.length > limit ? line.slice(0, limit) + "..." : line));
}
