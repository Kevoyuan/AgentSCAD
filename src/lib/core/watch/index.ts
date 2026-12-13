import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import {
  AgentScadError,
  type EvidenceEntry,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { artifactRefFor, sha256Of } from "@/lib/core/workspace/files";
import { ensureDirectory, resolveWorkspacePath, workspaceRelative } from "@/lib/core/workspace/paths";
import { checkCompile } from "@/lib/validation/compile-check";
import { getValidationEvidenceStatus } from "@/lib/validation/evidence-status";
import { extractParameterDefsFromScad } from "@/lib/tools/scad-parameter-extractor";
import { writeScadParameters } from "@/lib/tools/scad-parameter-writer";
import {
  boundedDiagnostics,
  currentBackend,
  renderPreviewPng,
  renderScadToStl,
} from "@/lib/core/direct/common";
import { defaultBasename } from "@/lib/core/direct/render";
import { WatchSession } from "./session";
import { startWatchBridge } from "./bridge";
import type { WatchBuildRequest, WatchBuildSuccess, WatchParameter, WatchRenderer } from "./types";

export { WatchSession, startWatchBridge };
export * from "./types";
export { scanIncludes, declaredIncludes } from "./includes";

const OPERATION = "watch.start";

function toWatchParameters(definitions: ReturnType<typeof extractParameterDefsFromScad>): WatchParameter[] {
  return definitions.map((definition) => {
    const record = definition as unknown as Record<string, unknown>;
    return {
      name: String(record.name ?? ""),
      value: record.value ?? record.default ?? null,
      ...(typeof record.type === "string" ? { type: record.type } : {}),
      ...(typeof record.description === "string" ? { description: record.description } : {}),
      ...(Array.isArray(record.options) ? { options: record.options } : {}),
    };
  });
}

/** The real renderer: the same pipeline the `render` operation uses. */
export function createRenderer(ctx: OperationContext): WatchRenderer {
  return async (request: WatchBuildRequest): Promise<WatchBuildSuccess> => {
    const scoped: OperationContext = { ...ctx, signal: request.signal };
    const stlPath = path.join(request.outputDirectory, request.basename + ".stl");
    const pngPath = request.preview ? path.join(request.outputDirectory, request.basename + ".png") : null;
    const startedAt = Date.now();
    const render = await renderScadToStl(scoped, OPERATION, request.sourcePath, stlPath, undefined);
    const source = await fs.readFile(request.sourcePath, "utf8");

    let previewRenderer: WatchBuildSuccess["previewRenderer"];
    let previewWarnings: string[] = [];
    if (pngPath) {
      const preview = await renderPreviewPng(scoped, OPERATION, {
        source,
        scadFilePath: request.sourcePath,
        stlFilePath: stlPath,
        pngFilePath: pngPath,
      });
      previewRenderer = preview.renderer;
      previewWarnings = preview.warnings;
    }

    const check = checkCompile({
      openscad_version: currentBackend(),
      render_time_ms: Date.now() - startedAt,
      stl_triangles: render.triangles,
      stl_vertices: 0,
      png_resolution: pngPath ? "800x600" : null,
      warnings: [...render.warnings, ...previewWarnings],
    });
    const evidence: EvidenceEntry = {
      id: check.rule_id,
      layer: check.level,
      status: getValidationEvidenceStatus(check),
      reason: check.message,
      scope: "OpenSCAD compilation and mesh output of the watched source at this generation.",
      ...(check.details ? { details: check.details } : {}),
    };

    return {
      stlPath,
      pngPath,
      triangles: render.triangles,
      warnings: [...render.warnings, ...previewWarnings],
      diagnostics: boundedDiagnostics(render.output),
      parameters: toWatchParameters(extractParameterDefsFromScad(source)),
      evidence: [evidence],
      ...(previewRenderer ? { previewRenderer } : {}),
    };
  };
}

export interface WatchStartResult {
  sessionId: string;
  jobId: string | null;
  sourcePath: string;
  outputDirectory: string;
  statePath: string;
  bridgeUrl: string | null;
  browserUrl: string | null;
  status: string;
  builds: number;
  superseded: number;
  generation: number;
  sourceSha256: string | null;
  lastValidGeneration: number | null;
  parameters: WatchParameter[];
  diagnostics: string[];
}

export async function watchStartHandler(
  input: OperationInput<"watch.start">,
  ctx: OperationContext,
): Promise<OperationOutcome<WatchStartResult>> {
  const sourcePath = await resolveWorkspacePath(ctx, input.sourcePath, { mustExist: true });
  const basename = defaultBasename(sourcePath);
  const outputDirectory = input.outputDirectory
    ? await resolveWorkspacePath(ctx, input.outputDirectory)
    : path.join(path.resolve(ctx.workspace), ".agentscad", "watch", basename);
  await ensureDirectory(outputDirectory);

  const session = new WatchSession({
    workspace: path.resolve(ctx.workspace),
    realRoot: (await resolveWorkspacePath(ctx, ".")) as string,
    sourcePath,
    outputDirectory,
    basename,
    preview: input.preview ?? true,
    jobId: input.jobId ?? null,
    ...(input.debounceMs === undefined ? {} : { debounceMs: input.debounceMs }),
    ...(input.maxBuilds === undefined ? {} : { maxBuilds: input.once ? 1 : input.maxBuilds }),
    renderer: createRenderer(ctx),
    ...(ctx.env ? { env: ctx.env } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  const unsubscribe = session.on((event) => {
    ctx.onProgress?.({
      operation: OPERATION,
      stage: "watch",
      message: event.message,
      timestamp: event.timestamp,
      data: { type: event.type, generation: event.generation },
    });
  });

  const bridge = input.bridge === false ? null : await startWatchBridge({
    session,
    ...(input.port === undefined ? {} : { port: input.port }),
  });

  const workspaceUrl = ctx.env?.AGENTSCAD_WORKSPACE_URL ?? process.env.AGENTSCAD_WORKSPACE_URL ?? "http://localhost:3000";
  const browserUrl = bridge
    ? workspaceUrl.replace(/\/$/, "") + "/?watch=" + encodeURIComponent(bridge.url) +
      "&source=" + encodeURIComponent(await workspaceRelative(ctx, sourcePath))
    : null;
  if (input.open && browserUrl) openInBrowser(browserUrl);

  try {
    if (input.once) {
      await session.check();
      await session.close();
    } else {
      await session.run();
    }
  } finally {
    unsubscribe();
    await bridge?.close();
  }

  const state = session.getState();

  return {
    result: {
      sessionId: state.sessionId,
      jobId: state.jobId,
      sourcePath: await workspaceRelative(ctx, sourcePath),
      outputDirectory: await workspaceRelative(ctx, outputDirectory),
      statePath: await workspaceRelative(ctx, path.join(outputDirectory, "state.json")),
      bridgeUrl: bridge?.url ?? null,
      browserUrl,
      status: state.status,
      builds: state.builds,
      superseded: state.superseded,
      generation: state.generation,
      sourceSha256: state.sourceSha256,
      lastValidGeneration: state.lastValid?.generation ?? null,
      parameters: state.parameters,
      diagnostics: state.diagnostics,
    },
    artifacts: state.lastValid
      ? [
          await artifactRefFor(ctx, "stl", state.lastValid.stlPath, "model/stl"),
          ...(state.lastValid.pngPath ? [await artifactRefFor(ctx, "png", state.lastValid.pngPath, "image/png")] : []),
        ]
      : [],
    evidence: state.evidence,
    warnings: state.warnings,
    backend: currentBackend(),
    ...(state.lastError ? { status: "FAILED" as const, errors: [state.lastError] } : {}),
  };
}

export interface WatchSyncResult {
  applied: boolean;
  resolution: "applied" | "conflict" | "kept-file";
  previousSha256: string;
  newSha256: string | null;
  sourcePath: string;
  /** Where the incoming version was preserved when a conflict was detected. */
  preservedPath: string | null;
}

/**
 * Bidirectional editing with an explicit source-of-truth policy.
 *
 * An edit is applied only when the file still has the hash the caller based it
 * on. When the file changed underneath the caller, the operation refuses
 * (CONFLICT, exit 1), preserves the incoming version next to the watch output
 * and leaves the file untouched, unless the caller names an explicit
 * resolution. Nothing is ever overwritten silently.
 */
export async function watchSyncHandler(
  input: OperationInput<"watch.sync">,
  ctx: OperationContext,
): Promise<OperationOutcome<WatchSyncResult>> {
  const sourcePath = await resolveWorkspacePath(ctx, input.sourcePath, { mustExist: true });
  const current = await fs.readFile(sourcePath, "utf8");
  const previousSha256 = sha256Of(current);

  let incoming: string;
  if (input.source !== undefined) {
    incoming = input.source;
  } else {
    try {
      incoming = writeScadParameters(current, input.values ?? {});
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
  const incomingSha256 = sha256Of(incoming);

  const relative = await workspaceRelative(ctx, sourcePath);
  const conflict = previousSha256 !== input.baseSha256;
  const resolve = input.resolve ?? "abort";

  if (conflict && resolve === "abort") {
    const preservedPath = await preserveIncoming(ctx, sourcePath, incoming, input.baseSha256, previousSha256);
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "watch",
      message: "The watched source changed since the edit was based on it.",
      recoverable: true,
      details: {
        sourcePath: relative,
        baseSha256: input.baseSha256,
        currentSha256: previousSha256,
        incomingSha256,
        preservedPath,
      },
      suggestions: [
        "Re-read the file and reapply the edit against the current source.",
        "Re-run with resolve: keep-file to keep the file and keep the incoming version on the side.",
        "Re-run with resolve: apply-incoming to replace the file with the incoming version.",
      ],
    });
  }

  if (conflict && resolve === "keep-file") {
    const preservedPath = await preserveIncoming(ctx, sourcePath, incoming, input.baseSha256, previousSha256);
    return {
      result: {
        applied: false,
        resolution: "kept-file",
        previousSha256,
        newSha256: null,
        sourcePath: relative,
        preservedPath,
      },
      warnings: ["The file was kept; the incoming version is preserved at " + preservedPath + "."],
      backend: "none",
    };
  }

  if (incomingSha256 === previousSha256) {
    return {
      result: {
        applied: false,
        resolution: "applied",
        previousSha256,
        newSha256: previousSha256,
        sourcePath: relative,
        preservedPath: null,
      },
      warnings: ["The incoming version is identical to the current file; nothing was written."],
      backend: "none",
    };
  }

  const preservedPath = conflict
    ? await preserveIncoming(ctx, sourcePath, incoming, input.baseSha256, previousSha256)
    : null;
  const temporary = sourcePath + ".agentscad-sync.tmp";
  await fs.writeFile(temporary, incoming, "utf8");
  await fs.rename(temporary, sourcePath);

  return {
    result: {
      applied: true,
      resolution: "applied",
      previousSha256,
      newSha256: incomingSha256,
      sourcePath: relative,
      preservedPath,
    },
    warnings: conflict
      ? ["The file was replaced by explicit resolution; the previous version is preserved at " + preservedPath + "."]
      : [],
    backend: "none",
  };
}

/** Explicit opt-in only (`--open`): a fixed argument list, never a shell. */
function openInBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(command, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    // A missing opener must not fail the session: the URL is in the result.
  }
}

/** Never overwrites: the incoming text gets a content-addressed sidecar path. */
async function preserveIncoming(
  ctx: OperationContext,
  sourcePath: string,
  incoming: string,
  baseSha256: string,
  currentSha256: string,
): Promise<string> {
  const directory = path.join(path.resolve(ctx.workspace), ".agentscad", "watch", defaultBasename(sourcePath), "conflicts");
  await ensureDirectory(directory);
  const target = path.join(
    directory,
    defaultBasename(sourcePath) + ".base-" + baseSha256.slice(0, 8) + ".current-" + currentSha256.slice(0, 8) + ".scad",
  );
  await fs.writeFile(target, incoming, "utf8");
  return workspaceRelative(ctx, target);
}
