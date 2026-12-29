import { resolveDrawingProfile } from "./drawing-standards";
import { drawingLayoutHints } from "../contracts/drawing-generate";
import fs from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import {
  AgentScadError, throwIfAborted, toAgentScadError,
  type AgentScadErrorCode, type ArtifactRef, type OperationContext, type OperationInput,
} from "../contracts";
import {
  defaultDrawingBranding, drawingGenerationSpec, drawingGenerationSpecV2, drawingProjectionResult,
  type DrawingGenerateResult, type DrawingGenerationSpec,
} from "../contracts/drawing-generate";
import type { OperationOutcome } from "../handler";
import { sha256Of } from "../workspace/files";
import { isInside, resolveWorkspace, resolveWorkspacePath, workspaceRelative } from "../workspace/paths";
import { runDrawingWorker } from "./cad-python";
import { renderDrawingDxf } from "./drawing-dxf";
import { renderDrawingPdf } from "./drawing-pdf";
import { verifyDrawing, type DrawingHashes } from "./drawing-verify";
import { buildDrawingEvidence, layoutViews, renderDrawingSvg, renderReviewPng } from "./drawing-sheet";

function refuse(message: string, code: AgentScadErrorCode = "INVALID_INPUT"): never {
  throw new AgentScadError({ stage: "drawing", code, message, recoverable: true });
}

async function checkedPath(ctx: OperationContext, input: string, output = false) {
  const resolved = await resolveWorkspacePath(ctx, input);
  const { realRoot } = await resolveWorkspace(ctx.workspace);
  const requested = path.resolve(realRoot, input);
  if (!isInside(realRoot, requested)) refuse("Path escapes workspace.", "PATH_OUTSIDE_WORKSPACE");
  // realpath alone loses in-workspace links and misses dangling junctions.
  let current = realRoot;
  for (const component of path.relative(realRoot, requested).split(path.sep)) {
    current = path.join(current, component);
    const stat = await fs.lstat(current).catch(e => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (stat?.isSymbolicLink()) refuse("Symlinks and junctions are not allowed.");
    if (output && stat && current === requested) refuse("Output directory already exists.", "CONFLICT");
  }
  return resolved;
}

async function snapshot(ctx: OperationContext, input: string, kind: "step" | "json") {
  const file = await checkedPath(ctx, input);
  const limit = kind === "step" ? 32 * 1024 * 1024 : 64 * 1024;
  const extensions = kind === "step" ? [".step", ".stp"] : [".json"];
  const stat = await fs.lstat(file);
  if (!extensions.includes(path.extname(file).toLowerCase()) || !stat.isFile() || stat.size > limit) {
    refuse(`Expected a regular ${kind} file of at most ${limit} bytes.`);
  }
  const handle = await fs.open(file, "r");
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      refuse("Input changed while opening.", "CONFLICT");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) refuse("Input changed while reading.", "CONFLICT");
    const data = bytes.subarray(0, offset);
    return { data, hash: sha256Of(data), ino: stat.ino, dev: stat.dev };
  } finally {
    await handle.close();
  }
}

function parseSpec(bytes: Buffer): DrawingGenerationSpec {
  try {
    return drawingGenerationSpec.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) refuse("Expected UTF-8 drawing spec JSON.");
    throw error;
  }
}

function validateProjection(raw: unknown, spec: DrawingGenerationSpec) {
  if (raw && typeof raw === "object" && "error" in raw && "stage" in raw && typeof raw.error === "string") {
    refuse(raw.error.slice(0, 1000), raw.stage === "input" ? "INVALID_INPUT" : "GEOMETRY_VALIDATION_FAILED");
  }
  const parsed = drawingProjectionResult.safeParse(raw);
  if (!parsed.success || parsed.data.sourceSha256 !== spec.sourceSha256
    || parsed.data.views.length !== spec.requestedViews.length
    || parsed.data.views.some((v, i) => v.name !== spec.requestedViews[i]
      || (!spec.allowDiscretizedFallback && v.projectionMethod !== "exact_hlr")
      || (!spec.includeHiddenLines && v.primitives.some(p => p.layer === "hidden")))) {
    refuse("Invalid or mismatched drawing worker result.", "CHECKER_FAILED");
  }
  const { dimensions, centers, features, section } = parsed.data;
  const v2 = spec.schemaVersion === "drawing-spec/2" ? spec : undefined;
  const enabled = !!v2 && v2.dimensioning.mode !== "none";
  const cut = v2?.sectionView;
  const ids = new Map(features?.map(f => [f.id, f]));
  const datum = v2?.dimensioning.datumOriginMm;
  if (!!dimensions !== enabled || !!features !== enabled || !!centers !== enabled
    || ids.size !== (features?.length ?? 0)
    || (dimensions && v2 && (dimensions.length > v2.dimensioning.maxDimensions
      || new Set(dimensions.map(d => d.id)).size !== dimensions.length
      || dimensions.some(d => {
        const f = ids.get(d.anchor.featureId);
        return d.anchor.sourceSha256 !== spec.sourceSha256 || !f
          || f.kind !== (d.kind === "location" ? "bore" : d.kind)
          || (d.kind !== "location" && d.kind !== "step" && d.nominalValue !== f.nominalValue)
          || d.anchor.datumMode !== (datum ? "declared" : "part-min-corner")
          || d.anchor.datumOriginMm.some((n, i) => n !== (datum ?? parsed.data.modelBoundsMm.min)[i])
          || !spec.requestedViews.includes(d.preferredView) || v2.dimensioning.excludeIds?.includes(d.id);
      })))
    || centers?.some(c => !ids.has(c.featureId) || !spec.requestedViews.includes(c.view))
    || !!cut !== !!section || (cut && section && (cut.label !== section.label
      || cut.keepSide !== section.keepSide || cut.planeAxis !== section.planeAxis
      || cut.positionMm !== section.positionMm || cut.parentView !== section.parentView))) {
    refuse("Invalid or mismatched drawing measurements or section.", "CHECKER_FAILED");
  }
  return parsed.data;
}

async function sameDirectory(ctx: OperationContext, dir: string, original: Stats) {
  const resolved = await checkedPath(ctx, dir);
  const current = await fs.lstat(resolved);
  return resolved === dir && current.isDirectory() && current.ino === original.ino && current.dev === original.dev;
}

async function publish(ctx: OperationContext, stage: string, output: string, files: Map<string, Buffer>) {
  const artifacts: ArtifactRef[] = [];
  for (const [name, bytes] of files) {
    const staged = path.join(stage, name);
    if (name === "evidence.json") await fs.writeFile(staged, bytes, { flag: "wx" });
    else if (!(await fs.readFile(staged)).equals(bytes)) refuse("Drawing artifact changed.", "CONFLICT");
    artifacts.push({
      type: name, path: await workspaceRelative(ctx, path.join(output, name)),
      bytes: bytes.length, sha256: sha256Of(bytes),
      contentType: name.endsWith(".json") ? "application/json" : name.endsWith(".svg") ? "image/svg+xml"
        : name.endsWith(".pdf") ? "application/pdf" : name.endsWith(".dxf") ? "image/vnd.dxf" : "image/png",
    });
  }
  throwIfAborted(ctx);
  // mkdir exclusively claims the destination. Hard links publish complete files
  // without rename's replace semantics. The evidence manifest commits the set.
  await fs.mkdir(output, { mode: 0o700 });
  const directory = await fs.lstat(output);
  const published: string[] = [];
  try {
    for (const name of files.keys()) {
      throwIfAborted(ctx);
      if (!await sameDirectory(ctx, output, directory)) refuse("Output directory changed.", "CONFLICT");
      const target = path.join(output, name);
      await fs.link(path.join(stage, name), target);
      published.push(target);
    }
    return artifacts;
  } catch (error) {
    if (await sameDirectory(ctx, output, directory).catch(() => false)) {
      for (const target of published) await fs.unlink(target).catch(() => undefined);
      await fs.rmdir(output).catch(() => undefined);
    }
    throw error;
  }
}

export async function drawingGenerateHandler(
  input: OperationInput<"drawing.generate">, ctx: OperationContext,
): Promise<OperationOutcome<DrawingGenerateResult | null>> {
  let phase: "input" | "projection" | "dimensions" | "layout" | "output"
    | "geometry-dimensions" | "export-pdf" | "export-dxf" = "input";
  let stage: string | undefined;
  let stageStat: Stats | undefined;
  try {
    throwIfAborted(ctx);
    const output = await checkedPath(ctx, input.outputDirectory, true);
    const source = await snapshot(ctx, input.path, "step");
    const specFile = input.specPath ? await snapshot(ctx, input.specPath, "json") : undefined;
    const autoOptions = input.autoOptions;
    const profile = resolveDrawingProfile(autoOptions?.standard ?? "din-iso", autoOptions?.projectionConvention);
    const initial = specFile
      ? parseSpec(specFile.data)
      : input.auto === true
        ? drawingGenerationSpecV2.parse({
          schemaVersion: "drawing-spec/2",
          sourceSha256: source.hash,
          unit: profile.unit,
          standard: profile.standard,
          sheet: {
            size: autoOptions?.sheetSize ?? "auto",
            orientation: autoOptions?.sheetOrientation ?? "landscape",
          },
          projectionConvention: profile.projectionConvention,
          frontViewDirection: [0, -1, 0],
          upDirection: [0, 0, 1],
          requestedViews: ["front", "top", "right", "iso"],
          scale: "auto",
          dimensioning: { mode: "auto" },
          branding: {
            enabled: autoOptions?.brandingEnabled ?? true,
            text: defaultDrawingBranding.text,
          },
          formats: autoOptions?.formats ?? ["svg"],
        })
        : drawingGenerationSpec.parse(input.spec);
    if (initial.sourceSha256 !== source.hash) refuse("Spec sourceSha256 does not match the input STEP SHA-256.");
    const parent = path.dirname(output);
    await fs.mkdir(parent, { recursive: true });
    await checkedPath(ctx, input.outputDirectory, true);
    stage = await fs.mkdtemp(path.join(parent, ".drawing-"));
    stageStat = await fs.lstat(stage);
    const stepPath = path.join(stage, "source.step");
    const specPath = path.join(stage, "spec.json");
    await fs.writeFile(stepPath, source.data, { flag: "wx" });
    let resolved = initial;
    if (input.auto && (autoOptions?.autoOrientation || autoOptions?.autoViews || autoOptions?.autoSection)) {
      phase = "projection";
      const args = ["--recommend", stepPath];
      if (!autoOptions.autoOrientation) args.push("--fixed");
      const hints = drawingLayoutHints.parse(await runDrawingWorker(args, ctx));
      resolved = drawingGenerationSpecV2.parse({
        ...initial,
        frontViewDirection: hints.recommendedFrontDirection,
        upDirection: hints.recommendedUpDirection,
        requestedViews: autoOptions.autoViews ? hints.recommendedViews : initial.requestedViews,
        sectionView: autoOptions.autoSection ? hints.recommendedSection : undefined,
      });
    }
    const spec = resolved;
    const json = JSON.stringify(spec);
    const specSha256 = specFile?.hash ?? sha256Of(json);
    await fs.writeFile(specPath, json, { flag: "wx" });
    phase = "projection";
    const raw = await runDrawingWorker([stepPath, specPath], ctx);
    if (raw && typeof raw === "object" && "stage" in raw && raw.stage === "input") phase = "input";
    if (raw && typeof raw === "object" && "stage" in raw && raw.stage === "dimensions") phase = "dimensions";
    const projection = validateProjection(raw, spec);
    phase = "layout";
    const sheet = layoutViews(spec, projection, specSha256);
    phase = "output";
    const svg = renderDrawingSvg(sheet);
    const sheetJson = JSON.stringify(sheet) + "\n";
    const files = new Map<string, Buffer>([["sheet.svg", Buffer.from(svg)], ["sheet.json", Buffer.from(sheetJson)]]);
    const png = input.previewPng || spec.formats.includes("png") ? await renderReviewPng(svg) : undefined;
    if (png) files.set("sheet.png", png);
    const hashes: DrawingHashes = {
      sheetSvgSha256: sha256Of(svg), sheetJsonSha256: sha256Of(sheetJson),
      ...(png ? { sheetPngSha256: sha256Of(png) } : {}),
    };
    const v2 = spec.schemaVersion === "drawing-spec/2";
    if (v2 && spec.formats.includes("pdf")) {
      phase = "export-pdf";
      const pdf = renderDrawingPdf(sheet);
      files.set("sheet.pdf", pdf);
      hashes.sheetPdfSha256 = sha256Of(pdf);
    }
    if (v2 && spec.formats.includes("dxf")) {
      phase = "export-dxf";
      const dxf = renderDrawingDxf(sheet);
      files.set("sheet.dxf", dxf);
      hashes.sheetDxfSha256 = sha256Of(dxf);
    }
    phase = "output";
    for (const [name, bytes] of files) await fs.writeFile(path.join(stage, name), bytes, { flag: "wx" });
    phase = "geometry-dimensions";
    const readback = v2 ? await verifyDrawing(stage, hashes, ctx) : undefined;
    const report = buildDrawingEvidence(sheet, projection, hashes, readback);
    if (input.auto === true) files.set("spec.json", Buffer.from(json));
    files.set("evidence.json", Buffer.from(JSON.stringify(report, null, 2) + "\n"));
    phase = "input";
    const unchanged = (a: typeof source, b: typeof source) =>
      a.hash === b.hash && a.ino === b.ino && a.dev === b.dev;
    if (!unchanged(source, await snapshot(ctx, input.path, "step"))
      || (specFile && input.specPath && !unchanged(specFile, await snapshot(ctx, input.specPath, "json")))) {
      refuse("STEP or specification changed during generation.", "CONFLICT");
    }
    phase = "output";
    if (await checkedPath(ctx, input.outputDirectory, true) !== output) refuse("Output changed.", "CONFLICT");
    if (!await sameDirectory(ctx, stage, stageStat)) refuse("Drawing stage changed.", "CONFLICT");
    const outputDirectory = await workspaceRelative(ctx, output);
    const artifacts = await publish(ctx, stage, output, files);
    return {
      result: { outputDirectory, sourceSha256: source.hash, specSha256, scale: sheet.scale,
        views: spec.requestedViews, reviewRequired: true },
      artifacts, evidence: report.evidence, backend: "native", llmCalls: 0,
    };
  } catch (error) {
    if (ctx.signal?.aborted || phase === "output") throw error;
    const failure = toAgentScadError(error, "drawing");
    if (["MISSING_DEPENDENCY", "TIMEOUT", "CANCELLED"].includes(failure.code)) throw failure;
    return {
      result: null, errors: [failure.toShape()], llmCalls: 0,
      evidence: [{ id: "drawing:" + (failure.details?.drawingCheck ?? phase), status: failure.code === "CHECKER_FAILED" ? "ERROR" : "FAIL",
        scope: failure.message }],
    };
  } finally {
    if (stage && stageStat && await sameDirectory(ctx, stage, stageStat).catch(() => false)) {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }
}
