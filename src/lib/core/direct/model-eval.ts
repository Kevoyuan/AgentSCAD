import fs from "node:fs/promises";
import path from "node:path";
import {
  AGENTSCAD_SCHEMA_VERSION,
  AgentScadError,
  throwIfAborted,
  toAgentScadError,
  type AgentScadErrorShape,
  type ArtifactRef,
  type EvidenceEntry,
  type OperationContext,
} from "@/lib/core/contracts";
import {
  MODEL_EVAL_CONTRACT_VERSION,
  type ModelArtifactRecord,
  type ModelCheckCounts,
  type ModelEvalCheckSummary,
  type ModelEvalInput,
  type ModelEvalResult,
  type ModelEvalVerdict,
  type ModelEvidenceInput,
  type ModelEvidenceResult,
  type ModelMeasurements,
  type ModelRollbackInput,
  type ModelRollbackResult,
} from "@/lib/core/contracts/model-eval";
import type { OperationOutcome } from "@/lib/core/handler";
import { probeMeshValidator } from "@/lib/core/runtime/probe";
import { compareStepToMesh, parseStl, parseStep, weldMesh, writeStepFromStl } from "@/lib/core/step";
import { isInside, resolveWorkspace, workspaceRelative } from "@/lib/core/workspace/paths";
import { usesOpenScadWasm } from "@/lib/tools/openscad-backend";
import { writeScadParameters } from "@/lib/tools/scad-parameter-writer";
import { renderBinaryStlPreview } from "@/lib/tools/stl-preview";
import { checkBoundingBox } from "@/lib/validation/bbox-check";
import { checkCompile } from "@/lib/validation/compile-check";
import { checkComponents } from "@/lib/validation/component-check";
import { checkDegenerateGeometry } from "@/lib/validation/degeneracy-check";
import { getValidationEvidenceStatus } from "@/lib/validation/evidence-status";
import { checkHoleCount } from "@/lib/validation/hole-check";
import {
  boundedDiagnostics,
  currentBackend,
  loadSource,
  renderPreviewPng,
  renderScadToStl,
  sha256Of,
} from "./common";
import { computeModelDelta } from "./model-delta";
import { resolveRuntimeIdentity, resolveScadDependencies } from "./model-eval-identity";
import { analyzeStlBuffer } from "./mesh-data";
import { exportWithOpenScad } from "./openscad-export";
import { topLevelAssignments } from "./parameters";
import { defaultBasename } from "./render";
import {
  cleanupStagingDir,
  commitRevision,
  computeModelEvalDigest,
  createStagingDir,
  lookupVerifiedCache,
  readHead,
  readRevisionManifest,
  readRevisionSource,
  rollbackRevision,
  type StagedArtifactInput,
} from "./workspace-tx";

const OPENSCAD_EXPORT_FORMATS = new Set(["off", "3mf", "wrl"]);

const MODEL_SCOPE =
  "Direct OpenSCAD compile/mesh evaluation (model-eval/1). Checks cover measured mesh topology, " +
  "axis-aligned bounds, and requested exports only; they do not prove physical manufacturability " +
  "or analytic B-rep equivalence (use step.verify for source-bound STEP verification).";

function countChecks(checks: readonly ModelEvalCheckSummary[]): ModelCheckCounts {
  const counts: ModelCheckCounts = { pass: 0, fail: 0, error: 0, skip: 0, notRun: 0, warn: 0 };
  for (const check of checks) {
    if (check.status === "PASS") counts.pass += 1;
    else if (check.status === "FAIL") counts.fail += 1;
    else if (check.status === "ERROR") counts.error += 1;
    else if (check.status === "SKIP") counts.skip += 1;
    else if (check.status === "NOT_RUN") counts.notRun += 1;
    else if (check.status === "WARN") counts.warn += 1;
  }
  return counts;
}

function toEvidenceEntries(
  checks: readonly ModelEvalCheckSummary[],
  sourceSha256: string,
  meshSha256: string | null,
  compact: boolean,
): EvidenceEntry[] {
  return checks.map((check) =>
    compact
      ? {
          id: check.id,
          status: check.status,
          ...(check.status === "PASS" ? {} : { reason: check.reason }),
        }
      : {
          id: check.id,
          layer: check.category,
          status: check.status,
          reason: check.reason,
          scope: check.scope,
          provenance: {
            checker: "agentscad/model-eval",
            checkerVersion: MODEL_EVAL_CONTRACT_VERSION,
            sourceSha256,
            ...(meshSha256 ? { artifactSha256: meshSha256 } : {}),
          },
          ...(check.measurement !== undefined ? { details: { measurement: check.measurement } } : {}),
        },
  );
}

function deriveVerdict(checks: readonly ModelEvalCheckSummary[], hasError: boolean): {
  verdict: ModelEvalVerdict;
  reviewRequired: boolean;
} {
  if (hasError || checks.some((c) => c.status === "ERROR")) {
    return { verdict: "ERROR", reviewRequired: true };
  }
  if (checks.some((c) => c.required && c.status === "FAIL")) {
    return { verdict: "FAIL", reviewRequired: true };
  }
  if (checks.some((c) => c.required && (c.status === "NOT_RUN" || c.status === "SKIP"))) {
    return { verdict: "NOT_RUN", reviewRequired: true };
  }
  return { verdict: "PASS", reviewRequired: false };
}

function roleForFormat(format: string): ModelArtifactRecord["role"] {
  if (format === "stl") return "mesh";
  if (format === "step") return "step";
  if (format === "png") return "preview";
  return "export";
}

function checkBackendMatch(requested: ModelEvalInput["backend"]): "native" | "wasm" | "daemon" {
  const raw = currentBackend();
  const actual: "native" | "wasm" | "daemon" = raw === "none" ? "native" : raw;
  if (requested === "auto") return actual;
  if (requested === "wasm" && actual !== "wasm") {
    throw new AgentScadError({
      code: "CAPABILITY_UNAVAILABLE",
      stage: "runtime",
      message: `Requested backend "wasm", but active backend is "${actual}".`,
      recoverable: true,
      suggestions: ["Set AGENTSCAD_OPENSCAD_BACKEND=wasm or pass --backend wasm."],
    });
  }
  if (requested === "native" && actual === "wasm") {
    throw new AgentScadError({
      code: "CAPABILITY_UNAVAILABLE",
      stage: "runtime",
      message: 'Requested backend "native", but active backend is "wasm".',
      recoverable: true,
      suggestions: ["Set AGENTSCAD_OPENSCAD_BACKEND=native or pass --backend native."],
    });
  }
  return actual;
}

export async function modelEvalHandler(
  input: ModelEvalInput,
  ctx: OperationContext,
): Promise<OperationOutcome<ModelEvalResult>> {
  throwIfAborted(ctx);
  const backend = checkBackendMatch(input.backend);
  const outputs = [...new Set(input.outputs)].sort();
  if (outputs.some((f) => OPENSCAD_EXPORT_FORMATS.has(f)) && usesOpenScadWasm()) {
    throw new AgentScadError({
      code: "CAPABILITY_UNAVAILABLE",
      stage: "export",
      message: "OFF, 3MF and WRL export requires native OpenSCAD; WASM cannot write them.",
      recoverable: true,
      suggestions: ["Use --backend native or request stl/png/step outputs."],
    });
  }

  const loaded = await loadSource(input, ctx);
  const normalizedParams: Record<string, unknown> = {};
  const requestedValues = input.values ?? {};
  for (const key of Object.keys(requestedValues).sort()) {
    normalizedParams[key] = requestedValues[key];
  }

  let effectiveSource = loaded.text;
  if (Object.keys(normalizedParams).length > 0) {
    if (input.strict) {
      const declared = topLevelAssignments(loaded.text);
      const missing = Object.keys(normalizedParams).filter((name) => !declared.has(name));
      if (missing.length > 0) {
        throw new AgentScadError({
          code: "PARAMETER_INVALID",
          stage: "parameters",
          message: `Strict mode: source does not declare ${missing.join(", ")}.`,
          recoverable: true,
          details: { missing },
          suggestions: ["Declare the parameter in the source or pass strict: false."],
        });
      }
    }
    try {
      effectiveSource = writeScadParameters(loaded.text, normalizedParams);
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
  const effectiveSourceSha256 = sha256Of(effectiveSource);
  const basename = input.basename ?? defaultBasename(loaded.filePath);
  const compactStep = process.env.AGENTSCAD_COMPACT_STEP === "1";
  const constraints = input.constraints ?? {};
  const deps = await resolveScadDependencies(effectiveSource, loaded.filePath, ctx.workspace, {
    strict: true,
    backend,
    env: process.env,
  });
  const runtimeIdentity = await resolveRuntimeIdentity(backend, process.env);
  const libraryEnvHash = sha256Of(
    JSON.stringify({
      OPENSCADPATH: process.env.OPENSCADPATH ?? "",
      OPENSCAD_LIBRARY_PATHS: process.env.OPENSCAD_LIBRARY_PATHS ?? "",
    }),
  );
  const cacheWarnings: string[] = [
    ...deps.warnings,
    ...runtimeIdentity.uncacheableReasons.map((reason) => `Cache disabled: ${reason}`),
  ];
  const cacheAllowed = runtimeIdentity.cacheable && deps.cacheable;
  const contentDigest = computeModelEvalDigest({
    schemaVersion: AGENTSCAD_SCHEMA_VERSION,
    contractVersion: MODEL_EVAL_CONTRACT_VERSION,
    sourceSha256: effectiveSourceSha256,
    normalizedParams,
    units: input.units,
    backendIdentity: runtimeIdentity.engine.fingerprint ?? backend,
    runtimeIdentity,
    dependencies: deps.dependencies,
    libraryEnvHash,
    outputs,
    constraints,
    strict: input.strict,
    basename,
    compactStep,
    ...(input.stepSchema ? { stepSchema: input.stepSchema } : {}),
    ...(input.stepClosedSolids !== undefined ? { stepClosedSolids: input.stepClosedSolids } : {}),
    ...(input.productName ? { productName: input.productName } : {}),
  });

  const head = await readHead(ctx.workspace);
  const previousManifest = head
    ? (await readRevisionManifest(ctx.workspace, head.revisionId)).manifest
    : null;

  // Fail fast on stale parent revision before spending render work.
  if (
    input.expectedParentRevision !== undefined &&
    input.expectedParentRevision !== (head?.revisionId ?? null)
  ) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "version",
      message: `Stale parent revision: expected ${String(input.expectedParentRevision)}, current head is ${String(head?.revisionId ?? null)}.`,
      recoverable: true,
      details: { expected: input.expectedParentRevision, current: head?.revisionId ?? null },
      suggestions: ["Refresh state via model.evidence and retry."],
    });
  }

  // Verified content-addressed cache lookup (fails closed on mismatch/corruption,
  // and disabled whenever runtime identity or SCAD dependencies cannot be verified).
  if (input.reuseCache && cacheAllowed) {
    const cached = await lookupVerifiedCache(ctx.workspace, contentDigest);
    if (cached && (!input.commit || head?.revisionId === cached.manifest.revisionId)) {
      const m = cached.manifest;
      const failedChecks = m.checks.filter((c) => c.status === "FAIL" || c.status === "ERROR");
      const notRunChecks = m.checks.filter((c) => c.status === "NOT_RUN");
      const delta = computeModelDelta(previousManifest, {
        sourceSha256: m.effectiveSourceSha256,
        meshSha256: m.meshSha256,
        stepSha256: m.stepSha256,
        normalizedParams: m.normalizedParams,
        measurements: m.measurements,
        checks: m.checks,
      });
      return {
        result: {
          contractVersion: MODEL_EVAL_CONTRACT_VERSION,
          verdict: m.verdict,
          committed: head?.revisionId === m.revisionId,
          cacheHit: true,
          reviewRequired: m.reviewRequired,
          revisionId: m.revisionId,
          parentRevisionId: m.parentRevisionId,
          sourceSha256: m.effectiveSourceSha256,
          meshSha256: m.meshSha256,
          stepSha256: m.stepSha256,
          contentDigest,
          backend: m.backend,
          units: "mm",
          measurements: m.measurements,
          delta,
          checkSummary: m.checkSummary,
          failedChecks: input.detail === "full" ? failedChecks : failedChecks.map((c) => ({ ...c, scope: "" })),
          notRunChecks: input.detail === "full" ? notRunChecks : [],
          artifacts: m.artifacts,
          warnings: m.warnings,
          scope: input.detail === "full" ? m.scope : "model-eval/1: mesh & declared checks only; see model.evidence for full scope.",
          evidenceRef: {
            revisionId: m.revisionId,
            manifestPath: `.agentscad/model-state/revisions/${m.revisionId}/manifest.json`,
          },
          ...(input.detail === "full" ? { checks: m.checks } : {}),
        },
        evidence: toEvidenceEntries(m.checks, m.effectiveSourceSha256, m.meshSha256, input.detail !== "full"),
        warnings: m.warnings,
        backend,
      };
    }
  }

  // Isolated staging evaluation: mirror workspace-relative directory layout so
  // nested include/use directives resolve against the exact hashed bytes (zero TOCTOU).
  const staging = await createStagingDir(ctx.workspace);
  const stageSrcRoot = path.join(staging.dir, "src");
  const { realRoot: wsRealRoot } = await resolveWorkspace(ctx.workspace);
  const rootRel = loaded.filePath
    ? path.relative(wsRealRoot, loaded.filePath)
    : `${basename}.scad`;
  const stagedScad = path.resolve(stageSrcRoot, rootRel);
  if (!isInside(stageSrcRoot, stagedScad)) {
    await cleanupStagingDir(staging.dir);
    throw new AgentScadError({
      code: "PATH_OUTSIDE_WORKSPACE",
      stage: "input",
      message: "Staged source path escapes staging workspace.",
      recoverable: false,
    });
  }
  const stagedStl = path.join(staging.dir, `${basename}.stl`);
  const warnings: string[] = [...cacheWarnings];
  const checks: ModelEvalCheckSummary[] = [];
  const stagedArtifacts: StagedArtifactInput[] = [];
  const errors: AgentScadErrorShape[] = [];
  let meshSha256: string | null = null;
  let stepSha256: string | null = null;
  let measurements: ModelMeasurements | null = null;

  try {
    throwIfAborted(ctx);
    await fs.mkdir(path.dirname(stagedScad), { recursive: true });
    for (const dep of deps.stagedFiles) {
      const depDest = path.resolve(stageSrcRoot, dep.relPath);
      if (!isInside(stageSrcRoot, depDest)) {
        throw new AgentScadError({
          code: "PATH_OUTSIDE_WORKSPACE",
          stage: "input",
          message: `Staged dependency path escapes staging workspace: ${dep.relPath}`,
          recoverable: false,
        });
      }
      await fs.mkdir(path.dirname(depDest), { recursive: true });
      await fs.writeFile(depDest, dep.content);
    }
    await fs.writeFile(stagedScad, effectiveSource, "utf8");

    const renderStartedAt = Date.now();
    const rendered = await renderScadToStl(ctx, "model.eval", stagedScad, stagedStl, undefined);
    warnings.push(...rendered.warnings);
    const stlBuffer = await fs.readFile(stagedStl);
    meshSha256 = sha256Of(stlBuffer);

    // Fail closed on missing includes, unknown modules/functions, and ERROR lines
    // even when OpenSCAD exits 0 with fallback geometry (reusing checkCompile).
    const diagnosticWarnings = boundedDiagnostics(rendered.output).filter((line) =>
      /can't (?:open|find) (?:include file|library)|ignoring unknown (?:module|function)|unknown (?:module|function|variable)|^error:/i.test(line),
    );
    const allCompileWarnings = [...new Set([...rendered.warnings, ...diagnosticWarnings])];
    const compileCheckResult = checkCompile({
      openscad_version: backend,
      render_time_ms: Date.now() - renderStartedAt,
      stl_triangles: rendered.triangles,
      stl_vertices: 0,
      png_resolution: null,
      warnings: allCompileWarnings,
    });
    const compileStatus = getValidationEvidenceStatus(compileCheckResult);
    checks.push({
      id: "C001",
      category: "structural",
      status: compileStatus,
      required: true,
      reason: compileCheckResult.message,
      scope: "OpenSCAD compilation, staged dependency resolution, and single STL render.",
      measurement: { triangles: rendered.triangles },
    });

    if (outputs.includes("stl")) {
      stagedArtifacts.push({
        format: "stl",
        filename: `${basename}.stl`,
        stagedPath: stagedStl,
        role: "mesh",
      });
    }

    throwIfAborted(ctx);
    const analysis = analyzeStlBuffer(stlBuffer);
    warnings.push(...analysis.warnings);
    measurements = {
      units: "mm",
      bounds: analysis.raw.bbox ? analysis.bounds : null,
      triangles: analysis.raw.faces,
      vertices: analysis.raw.vertices,
      watertight: analysis.raw.isWatertight,
      componentCount: analysis.raw.componentCount,
      genus: analysis.raw.genus,
      volumeMm3: analysis.raw.volume ?? null,
    };

    // Structural checks: watertightness, components, degeneracy.
    const requireWatertight = constraints.requireWatertight ?? true;
    checks.push({
      id: "W001",
      category: "structural",
      status: analysis.raw.isWatertight ? "PASS" : "FAIL",
      required: requireWatertight,
      reason: analysis.raw.isWatertight
        ? "Mesh is closed and manifold at the edge level (watertight alone does not prove validity)."
        : "Mesh is not watertight (open shells or non-manifold edges detected).",
      scope: "Edge-welded STL shell topology.",
      measurement: {
        watertight: analysis.raw.isWatertight,
        boundaryEdges: analysis.topology.boundaryEdgeCount,
        nonManifoldEdges: analysis.topology.nonManifoldEdgeCount,
      },
    });

    const compCheck = checkComponents(analysis.raw, {
      allow_multiple_components: constraints.allowMultipleComponents,
      expected_component_count: constraints.expectedComponentCount,
    });
    checks.push({
      id: compCheck.rule_id,
      category: "structural",
      status: getValidationEvidenceStatus(compCheck),
      required: true,
      reason: compCheck.message,
      scope: "Edge-connected shells of the whole mesh.",
      measurement: { componentCount: analysis.raw.componentCount },
    });

    const degenCheck = checkDegenerateGeometry(analysis.raw);
    checks.push({
      id: degenCheck.rule_id,
      category: "structural",
      status: getValidationEvidenceStatus(degenCheck),
      required: degenCheck.status !== "SKIP",
      reason: degenCheck.message,
      scope: "Degenerate/volume shell check.",
    });

    // Dimensional check: bbox (never loosens existing 3 mm cap).
    const bboxCheck = checkBoundingBox(analysis.raw, constraints.expectedBbox);
    let bboxStatus = getValidationEvidenceStatus(bboxCheck);
    let bboxReason = bboxCheck.message;
    if (
      constraints.expectedBbox &&
      constraints.bboxToleranceMm !== undefined &&
      analysis.raw.bbox
    ) {
      const actual = [analysis.raw.bbox.length, analysis.raw.bbox.width, analysis.raw.bbox.height];
      const maxDev = Math.max(
        Math.abs(actual[0] - constraints.expectedBbox[0]),
        Math.abs(actual[1] - constraints.expectedBbox[1]),
        Math.abs(actual[2] - constraints.expectedBbox[2]),
      );
      if (maxDev > constraints.bboxToleranceMm) {
        bboxStatus = "FAIL";
        bboxReason = `Tighter bbox tolerance violated: max deviation ${maxDev.toFixed(4)} mm > ±${constraints.bboxToleranceMm} mm (actual [${actual.join(", ")}] vs expected [${constraints.expectedBbox.join(", ")}]).`;
      }
    }
    checks.push({
      id: bboxCheck.rule_id,
      category: "dimensional",
      status: bboxStatus,
      required: constraints.expectedBbox !== undefined,
      reason: bboxReason,
      scope: constraints.bboxToleranceMm !== undefined
        ? `Axis-aligned bbox per axis, ±${constraints.bboxToleranceMm} mm tolerance.`
        : "Axis-aligned bbox, ±3 mm tolerance (existing B001 semantics).",
      measurement: analysis.bounds.size,
    });

    // Topological check: through-hole genus estimate.
    const holeCheck = checkHoleCount(
      analysis.raw,
      constraints.expectedThroughHoles,
      constraints.expectedThroughHoles,
    );
    checks.push({
      id: holeCheck.rule_id,
      category: "topological",
      status: getValidationEvidenceStatus(holeCheck),
      required: constraints.expectedThroughHoles !== undefined,
      reason: holeCheck.message,
      scope: "Euler characteristic of watertight shells (topological handles only, not hole diameter/position).",
      measurement: { genus: analysis.raw.genus },
    });

    // Optional dimensional volume check.
    if (constraints.expectedVolumeMm3) {
      const actualVolume = analysis.raw.volume;
      if (actualVolume === null || actualVolume === undefined || !Number.isFinite(actualVolume)) {
        checks.push({
          id: "V001",
          category: "dimensional",
          status: "NOT_RUN",
          required: true,
          reason: "Enclosed volume is unavailable because the mesh is not closed.",
          scope: "Signed mesh volume check.",
        });
      } else {
        const dev = Math.abs(actualVolume - constraints.expectedVolumeMm3.value);
        const passed = dev <= constraints.expectedVolumeMm3.toleranceMm3;
        checks.push({
          id: "V001",
          category: "dimensional",
          status: passed ? "PASS" : "FAIL",
          required: true,
          reason: passed
            ? `Volume ${actualVolume.toFixed(3)} mm3 matches ${constraints.expectedVolumeMm3.value} ±${constraints.expectedVolumeMm3.toleranceMm3} mm3.`
            : `Volume mismatch: actual ${actualVolume.toFixed(3)} mm3 vs expected ${constraints.expectedVolumeMm3.value} ±${constraints.expectedVolumeMm3.toleranceMm3} mm3 (delta ${dev.toFixed(3)} mm3).`,
          scope: "Signed enclosed volume of welded mesh.",
          measurement: { volumeMm3: actualVolume, deviationMm3: dev },
        });
      }
    }

    // Deterministic max-dimension check (independent of Python validator).
    if (constraints.maxDimensionMm !== undefined) {
      const maxExtent = Math.max(...analysis.bounds.size);
      const passed = maxExtent <= constraints.maxDimensionMm;
      checks.push({
        id: "D001",
        category: "dimensional",
        status: passed ? "PASS" : "FAIL",
        required: true,
        reason: passed
          ? `Maximum extent ${maxExtent.toFixed(3)} mm <= ${constraints.maxDimensionMm} mm.`
          : `Maximum extent ${maxExtent.toFixed(3)} mm exceeds limit ${constraints.maxDimensionMm} mm.`,
        scope: "Axis-aligned mesh bounding box maximum extent.",
        measurement: { maxExtentMm: maxExtent, limitMm: constraints.maxDimensionMm },
      });
    }

    // Manufacturing checks: honest NOT_RUN when Python mesh validator is absent
    // or when custom minWallThicknessMm threshold cannot be forwarded to validateStl.
    if (constraints.minWallThicknessMm !== undefined) {
      checks.push({
        id: "R001",
        category: "manufacturing",
        status: "NOT_RUN",
        required: true,
        reason:
          "Custom minWallThicknessMm threshold is not forwarded to the Python mesh validator; " +
          "leaving NOT_RUN rather than silently evaluating against default limits.",
        scope: "Custom wall-thickness constraint (requires threshold-aware validator).",
        measurement: { requestedMinWallMm: constraints.minWallThicknessMm },
      });
    }
    const validator = await probeMeshValidator();
    if (!validator.installed) {
      for (const ruleId of (constraints.minWallThicknessMm !== undefined ? ["R002", "R003"] : ["R001", "R002", "R003"]) as Array<"R001" | "R002" | "R003">) {
        checks.push({
          id: ruleId,
          category: ruleId === "R003" ? "structural" : "manufacturing",
          status: "NOT_RUN",
          required: false,
          reason: `Not run - ${String(validator.reason)}`,
          scope: "Optional Python mesh validator (trimesh).",
        });
      }
    } else {
      const { invalidateValidationCacheEntry, validateStl } = await import("@/lib/mesh-validator");
      invalidateValidationCacheEntry(stagedStl, "agentscad-model-eval");
      const pyResults = await validateStl(stagedStl, undefined, "agentscad-model-eval");
      for (const r of pyResults) {
        if (constraints.minWallThicknessMm !== undefined && r.rule_id === "R001") continue;
        const status = r.status ?? (r.passed ? "PASS" : "FAIL");
        checks.push({
          id: r.rule_id,
          category: r.rule_id === "R003" ? "structural" : "manufacturing",
          status: status === "PASS" || status === "FAIL" || status === "ERROR" || status === "SKIP" || status === "NOT_RUN" || status === "WARN" ? status : "NOT_RUN",
          required: false,
          reason: r.message,
          scope: "Python mesh validator (trimesh) over the rendered STL.",
          ...(r.details ? { measurement: r.details } : {}),
        });
      }
    }

    // Requested exports from the single rendered STL.
    for (const format of outputs) {
      if (format === "stl") continue;
      throwIfAborted(ctx);
      const target = path.join(staging.dir, `${basename}.${format}`);
      if (format === "png") {
        try {
          await renderBinaryStlPreview(stlBuffer, target);
        } catch {
          await renderPreviewPng(ctx, "model.eval", {
            source: effectiveSource,
            scadFilePath: stagedScad,
            stlFilePath: stagedStl,
            pngFilePath: target,
          });
        }
        stagedArtifacts.push({ format: "png", filename: `${basename}.png`, stagedPath: target, role: "preview" });
        checks.push({
          id: "export:png",
          category: "export",
          status: "PASS",
          required: true,
          reason: "Rendered PNG preview from the evaluated mesh.",
          scope: "Monochrome mesh projection or OpenSCAD preview.",
        });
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
        if (!consistent) {
          checks.push({
            id: "export:step",
            category: "export",
            status: "FAIL",
            required: true,
            reason: "Faceted STEP export failed structural read-back against the welded mesh.",
            scope: "Faceted B-rep tessellated from STL (not analytic B-rep).",
            measurement: { errors: parsed.errors.slice(0, 10), differences: differences.slice(0, 10) },
          });
        } else {
          await fs.writeFile(target, step.step, "utf8");
          stepSha256 = sha256Of(step.step);
          stagedArtifacts.push({ format: "step", filename: `${basename}.step`, stagedPath: target, role: "step" });
          checks.push({
            id: "export:step",
            category: "export",
            status: "PASS",
            required: true,
            reason: "Faceted STEP export passed structural read-back against the welded mesh.",
            scope: "Faceted B-rep tessellated from STL (not analytic B-rep).",
          });
        }
      } else {
        await exportWithOpenScad(stagedScad, target, undefined, ctx.signal);
        stagedArtifacts.push({
          format,
          filename: `${basename}.${format}`,
          stagedPath: target,
          role: roleForFormat(format),
        });
        checks.push({
          id: `export:${format}`,
          category: "export",
          status: "PASS",
          required: true,
          reason: `Exported ${format.toUpperCase()} via native OpenSCAD.`,
          scope: "OpenSCAD CSG export.",
        });
      }
    }

    const checkSummary = countChecks(checks);
    const { verdict, reviewRequired } = deriveVerdict(checks, errors.length > 0);
    const failedChecks = checks.filter((c) => c.status === "FAIL" || c.status === "ERROR");
    const notRunChecks = checks.filter((c) => c.status === "NOT_RUN");

    const delta = computeModelDelta(previousManifest, {
      sourceSha256: effectiveSourceSha256,
      meshSha256,
      stepSha256,
      normalizedParams,
      measurements,
      checks,
    });

    // Promote ONLY when verdict === PASS and caller requested commit.
    const shouldCommit = input.commit && verdict === "PASS";
    let committed = false;
    let revisionId: string | null = head?.revisionId ?? null;
    let manifestPath: string | null = head
      ? `.agentscad/model-state/revisions/${head.revisionId}/manifest.json`
      : null;
    let finalArtifacts: ModelArtifactRecord[] = [];
    const responseArtifacts: ArtifactRef[] = [];

    if (shouldCommit) {
      const committedState = await commitRevision({
        workspace: ctx.workspace,
        expectedParentRevision: input.expectedParentRevision,
        manifest: {
          schemaVersion: "1.0",
          contractVersion: MODEL_EVAL_CONTRACT_VERSION,
          contentDigest,
          sourceSha256: loaded.sha256,
          effectiveSourceSha256,
          dependencies: deps.dependencies,
          unresolvedDependencies: deps.unresolvedDependencies,
          runtimeIdentity,
          meshSha256,
          stepSha256,
          normalizedParams,
          constraints,
          outputs,
          strict: input.strict,
          units: "mm",
          backend,
          verdict,
          reviewRequired,
          measurements,
          checks,
          checkSummary,
          delta,
          warnings,
          scope: MODEL_SCOPE,
        },
        sourceText: effectiveSource,
        stagedArtifacts,
        stagedDependencies: deps.stagedFiles,
        ...(cacheAllowed ? { cacheDigest: contentDigest } : {}),
      });
      committed = true;
      revisionId = committedState.manifest.revisionId;
      manifestPath = `.agentscad/model-state/revisions/${revisionId}/manifest.json`;
      finalArtifacts = committedState.artifacts;
      for (const a of finalArtifacts) {
        responseArtifacts.push({
          type: a.format,
          path: a.path,
          bytes: a.bytes,
          sha256: a.sha256,
        });
      }
    } else {
      // Uncommitted candidates are discarded when staging is cleaned up;
      // never return dangling paths to deleted staging files.
      finalArtifacts = [];
    }

    const errorStatus = verdict === "ERROR" ? { status: "FAILED" as const, errors } : {};
    // Keep compact mode terse: evidence[] already carries full check rows, so
    // avoid duplicating unchanged warnings/scope bloat inside result.
    const result: ModelEvalResult = {
      contractVersion: MODEL_EVAL_CONTRACT_VERSION,
      verdict,
      committed,
      cacheHit: false,
      reviewRequired,
      revisionId,
      parentRevisionId: head?.revisionId ?? null,
      sourceSha256: effectiveSourceSha256,
      meshSha256,
      stepSha256,
      contentDigest,
      backend,
      units: "mm",
      measurements,
      delta,
      checkSummary,
      failedChecks: input.detail === "full" ? failedChecks : failedChecks.map((c) => ({ ...c, scope: "" })),
      notRunChecks: input.detail === "full" ? notRunChecks : [],
      artifacts: finalArtifacts,
      warnings,
      scope: input.detail === "full" ? MODEL_SCOPE : "model-eval/1: mesh & declared checks only; see model.evidence for full scope.",
      evidenceRef: { revisionId, manifestPath },
      ...(input.detail === "full" ? { checks } : {}),
    };

    return {
      result,
      artifacts: responseArtifacts,
      evidence: toEvidenceEntries(checks, effectiveSourceSha256, meshSha256, input.detail !== "full"),
      warnings,
      backend,
      ...(errors.length > 0 ? errorStatus : {}),
    };
  } catch (error) {
    throw toAgentScadError(error, "render");
  } finally {
    // Always remove ephemeral staging files on commit or failure/abort/timeout.
    await cleanupStagingDir(staging.dir);
  }
}

export async function modelEvidenceHandler(
  input: ModelEvidenceInput,
  ctx: OperationContext,
): Promise<OperationOutcome<ModelEvidenceResult>> {
  const revisionId = input.revisionId ?? (await readHead(ctx.workspace))?.revisionId;
  if (!revisionId) {
    throw new AgentScadError({
      code: "IO_ERROR",
      stage: "evidence",
      message: "No committed model revision exists in this workspace yet.",
      recoverable: true,
      suggestions: ["Run model.eval with commit: true first."],
    });
  }
  const { manifest, manifestSha256 } = await readRevisionManifest(ctx.workspace, revisionId);
  const source = input.includeSource ? await readRevisionSource(ctx.workspace, revisionId) : undefined;
  return {
    result: {
      contractVersion: MODEL_EVAL_CONTRACT_VERSION,
      revisionId,
      manifestSha256,
      manifest,
      ...(source !== undefined ? { source } : {}),
    },
    backend: "none",
  };
}

export async function modelRollbackHandler(
  input: ModelRollbackInput,
  ctx: OperationContext,
): Promise<OperationOutcome<ModelRollbackResult>> {
  const rolled = await rollbackRevision({
    workspace: ctx.workspace,
    targetRevisionId: input.revisionId,
    expectedCurrentRevision: input.expectedCurrentRevision,
  });
  return {
    result: {
      contractVersion: MODEL_EVAL_CONTRACT_VERSION,
      previousRevisionId: rolled.previousRevisionId,
      restoredRevisionId: rolled.manifest.revisionId,
      manifestSha256: rolled.manifestSha256,
      restoredArtifacts: rolled.restoredArtifacts,
      verdict: rolled.manifest.verdict,
      measurements: rolled.manifest.measurements,
    },
    backend: "none",
  };
}
