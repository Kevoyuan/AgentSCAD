import { hostSource, invalidHost, readHostJson } from "./host-input";
import { drawingSpec, hostConstraints, stepEditPlan } from "../contracts/operations";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AgentScadError,
  throwIfAborted,
  type OperationContext,
  type OperationInput,
} from "../contracts";
import { resolveWorkspacePath, workspaceRelative } from "../workspace/paths";
import { artifactRefFor, sha256Of } from "../workspace/files";

import { runCadWorkspace } from "./cad-workspace-runtime";

type ImportName = "drawing.build" | "step.edit" | "step.inspect";

export async function localImport(
  name: ImportName,
  input: OperationInput<ImportName>,
  ctx: OperationContext,
) {
  const source = await resolveWorkspacePath(ctx, input.path, {
    mustExist: true,
  });
  const ext = path.extname(source).toLowerCase();
  const drawing = name === "drawing.build";
  const inspect = name === "step.inspect";
  const valid = drawing
    ? [".png", ".jpg", ".jpeg", ".webp"]
    : [".step", ".stp"];
  const stat = await fs.stat(source);
  if (
    !valid.includes(ext) ||
    !stat.isFile() ||
    !stat.size ||
    stat.size > 32 * 1024 * 1024
  ) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: "Expected " + valid.join(" or ") + " up to 32 MB.",
      recoverable: true,
    });
  }
  const opts: Partial<
    OperationInput<"drawing.build"> & OperationInput<"step.edit"> & OperationInput<"step.inspect">
  > = input;
  const scad = drawing ? await hostSource(opts, ctx) : undefined;
  const supplied = opts.spec || opts.specPath || opts.constraints || opts.constraintsPath;
  if (supplied && !scad) invalidHost("Provide source or sourcePath with host observations and constraints.");
  if ((opts.spec && opts.specPath) || (opts.constraints && opts.constraintsPath)) invalidHost("Choose inline data or a workspace file.");
  const spec = opts.specPath ? drawingSpec.safeParse(await readHostJson(opts.specPath, ctx)) : undefined;
  const constraints = opts.constraintsPath ? hostConstraints.safeParse(await readHostJson(opts.constraintsPath, ctx)) : undefined;
  const parsedPlan = opts.planPath ? stepEditPlan.safeParse(await readHostJson(opts.planPath, ctx)) : undefined;
  if (spec && !spec.success) invalidHost("Invalid drawing spec: " + spec.error.message.slice(0, 300));
  if (constraints && !constraints.success) invalidHost("Invalid constraints: " + constraints.error.message.slice(0, 300));
  if (parsedPlan && !parsedPlan.success) {
    const [issue] = parsedPlan.error.issues;
    if (parsedPlan.error.issues.length === 1 && issue?.code === "custom"
        && issue.path.join(".") === "operation.expectedSpacingMm") {
      return { result: null, llmCalls: 0, status: "CLARIFICATION_REQUIRED" as const,
        errors: [{ code: "CLARIFICATION_REQUIRED" as const, stage: "plan" as const,
          message: issue.message, recoverable: true }] };
    }
    invalidHost("Invalid STEP plan: " + parsedPlan.error.message.slice(0, 300));
  }
  const stepPlan = opts.plan ?? parsedPlan?.data;
  const destination = inspect
    ? undefined
    : await resolveWorkspacePath(
        ctx,
        opts.outputDirectory ??
          path.parse(source).name + (drawing ? "-build" : "-edit"),
      );
  if (
    destination &&
    (await fs.lstat(destination).then(
      () => true,
      () => false,
    ))
  ) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "export",
      message:
        "Choose a new --out directory. Existing directories are preserved.",
      recoverable: true,
    });
  }
  // Browser routes run from the trusted application root; bundled Next modules
  // do not preserve the source module's physical directory.
  const browserKey = ctx.env?.AGENTSCAD_BROWSER_IMPORT_CACHE_KEY;
  const browserImport = Boolean(browserKey && /^[a-f0-9]{64}$/.test(browserKey));
  const packed = !browserImport && typeof import.meta.dir === "string" && path.basename(import.meta.dir) === "dist";
  const project = packed ? path.dirname(import.meta.dir) : browserImport || typeof import.meta.dir !== "string"
    ? process.cwd() : path.resolve(import.meta.dir, "../../../..");
  const python =
    process.env.AGENTSCAD_CAD_PYTHON ||
    path.join(os.homedir(), ".local/share/agentscad/.agentscad/python/bin/python");
  if (packed && (drawing || opts.vision === true)) throw new AgentScadError({
    code: "MISSING_DEPENDENCY", stage: "runtime", recoverable: true,
    message: "The packaged runtime supports offline STEP. Use a source installation for drawing build or provider-assisted selection.",
  });
  const workerDirectory = path.join(project, packed ? "runtime/step" : "bench/cadgenbench");
  const script = path.join(workerDirectory, "workspace.py");
  if (
    !(await fs.access(script).then(
      () => true,
      () => false,
    ))
  )
    throw new AgentScadError({
      code: "MISSING_DEPENDENCY",
      stage: "runtime",
      message: "Offline STEP worker assets are missing. Reinstall the AgentSCAD distribution or restore its source checkout.",
      recoverable: true,
    });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-cli-"));
  const calls = path.join(root, "calls");
  let stage: string | undefined;
  try {
    let model = opts.model || "provider:env-deepseek:deepseek-flash";
    if (opts.provider && (drawing ? !scad : opts.vision === true)) {
      const { resolveModelSelection } = await import("../jobs/model-selection");
      model = (
        await resolveModelSelection({
          provider: opts.provider,
          model:
            opts.model ??
            (["deepseek", "env-deepseek"].includes(opts.provider.toLowerCase())
              ? "deepseek-flash"
              : undefined),
        })
      ).modelId;
    }
    const text = opts.instruction ?? opts.hint ?? "";
    const key = sha256Of(JSON.stringify([ctx.workspace, model, text]));
    const cache = browserImport && browserKey
      ? path.join(project, ".agentscad", "import-cache", browserKey)
      : path.join(project, ".agentscad", "cli-cache", key);
    await fs.mkdir(path.join(root, "input"));
    await fs.copyFile(source, path.join(root, "input", "source" + ext));
    await fs.writeFile(
      path.join(root, "settings.json"),
      JSON.stringify({
        inspect,
        editing: !drawing,
        model,
        text,
        cache,
        vision: opts.vision === true,
        featureIds: opts.featureIds,
        stepPlan,
        compoundReview: opts.compoundReview,
        materialSelfCheck: inspect && opts.materialSelfCheck === true,
        circularTransitions: inspect && opts.circularTransitions === true,
        stepPreview: opts.preview !== false,
        retainReviewCandidate: opts.retainReviewCandidate === true,
        host: scad ? { scad, spec: opts.spec ?? spec?.data, constraints: opts.constraints ?? constraints?.data } : undefined,
        repair: opts.repair !== false,
      }),
    );
    throwIfAborted(ctx);
    const callCount = async () =>
      (await fs.readFile(calls, "utf8").catch(() => "")).length;
    // Give the optional comparison a deadline even in cold/fallback mode.
    const cadSignal = opts.compoundReview && !ctx.timeoutMs
      ? AbortSignal.any([AbortSignal.timeout(60_000), ...(ctx.signal ? [ctx.signal] : [])])
      : ctx.signal;
    try {
      await runCadWorkspace({python, project, workerDirectory, root, callLog: calls, signal: cadSignal,
        isolationKey: ctx.env?.AGENTSCAD_BROWSER_IMPORT_OWNER ?? ctx.workspace,
        offlineStep: (name === "step.edit" ||
          (name === "step.inspect" && opts.materialSelfCheck !== true && opts.circularTransitions !== true))
          && opts.vision !== true && opts.retainReviewCandidate !== true
          && ctx.env?.AGENTSCAD_DISABLE_WARM_STEP !== "1"});
    } catch (error) {
      cadSignal?.throwIfAborted();
      throwIfAborted(ctx);
      const missing =
        (error as NodeJS.ErrnoException).code === "ENOENT" ||
        String(error).includes("ModuleNotFoundError");
      const reviewFailure = opts.compoundReview
        ? await fs.readFile(path.join(root, "review-binding-error.json"), "utf8")
          .then(text => JSON.parse(text)).catch(() => null)
        : null;
      const ambiguityRaw = await fs.readFile(path.join(root, "error.json"), "utf8")
        .then((text) => JSON.parse(text)).catch(() => null);
      const ambiguity = Array.isArray(ambiguityRaw?.conflicts)
        && ambiguityRaw.conflicts.every((value: unknown) => typeof value === "string")
        ? ambiguityRaw : null;
      const verificationRaw = await fs.readFile(path.join(root, "verification-error.json"), "utf8")
        .then((text) => JSON.parse(text)).catch(() => null);
      const verification = verificationRaw &&
        ["INCONCLUSIVE", "MISMATCH"].includes(verificationRaw.status) &&
        typeof verificationRaw.reason === "string" ? verificationRaw : null;
      if (name === "step.edit" && opts.retainReviewCandidate && destination
        && verification?.status === "INCONCLUSIVE") {
        const review = await fs.readFile(path.join(root, "review.json"), "utf8")
          .then((text) => JSON.parse(text)).catch(() => null);
        if (review?.version === "step-review-candidate/1" && review.accepted === false
          && review.reviewRequired === true && review.verificationStatus === "INCONCLUSIVE") {
          const files = ["review.step", "review.json"];
          await fs.mkdir(path.dirname(destination), { recursive: true });
          stage = await fs.mkdtemp(destination + ".tmp-");
          for (const file of files) {
            await fs.copyFile(path.join(root, file), path.join(stage, file));
          }
          throwIfAborted(ctx);
          await fs.rename(stage, destination);
          stage = undefined;
          const artifacts = await Promise.all(files.map((file) =>
            artifactRefFor(ctx, path.extname(file).slice(1), path.join(destination, file))));
          return {
            status: "PARTIAL" as const,
            result: { ...review, outputDirectory: await workspaceRelative(ctx, destination) },
            llmCalls: await callCount(),
            artifacts,
            warnings: ["STEP retained for review only; the edit did not pass verification."],
            errors: [{
              code: "VERIFICATION_FAILED" as const,
              stage: "verify" as const,
              message: "INCONCLUSIVE: " + verification.reason,
              details: { verificationStatus: verification.status, reviewCandidateRetained: true },
              recoverable: true,
            }],
          };
        }
      }
      const editTimings = name === "step.edit"
        ? await fs.readFile(path.join(root, "step-edit-timings.json"), "utf8")
          .then((text) => JSON.parse(text)).catch(() => null)
        : null;
      const nativeStage = typeof editTimings?.active === "string"
        && /^[a-zA-Z0-9_]{1,96}$/.test(editTimings.active) ? editTimings.active : undefined;
      const meshRaw = drawing
        ? await fs.readFile(path.join(root, "drawing-preflight-error.json"), "utf8")
          .then(text => text.length <= 16_384 ? JSON.parse(text) : null).catch(() => null)
        : null;
      const meshPreflight = meshRaw?.version === "step-mesh-preflight/1"
        && ["MISMATCH", "INCONCLUSIVE"].includes(meshRaw.status)
        && ["STEP_NO_SOLID", "STEP_OPEN_SHELL", "STEP_SOLID_COUNT_MISMATCH", "STEP_NESTED_SHELL_UNSUPPORTED"]
          .includes(meshRaw.failure)
        && Array.isArray(meshRaw.shellSamples) && meshRaw.shellSamples.length <= 8
        && Array.isArray(meshRaw.edgeSamples) && meshRaw.edgeSamples.length <= 6
        ? meshRaw : null;
      const dimensionalRaw = drawing && scad
        ? await fs.readFile(path.join(root, "drawing-dimension-error.json"), "utf8")
          .then((text) => JSON.parse(text)).catch(() => null)
        : null;
      const dimensional = dimensionalRaw?.version === "step-brep-extents/1" &&
        ["INCONCLUSIVE", "MISMATCH"].includes(dimensionalRaw.status) &&
        typeof dimensionalRaw.reason === "string" ? dimensionalRaw : null;
      const preflightRaw = name === "step.edit"
        ? await fs.readFile(path.join(root, "source-preflight-error.json"), "utf8")
          .then((text) => JSON.parse(text)).catch(() => null)
        : null;
      const sourcePreflight = preflightRaw?.version === "step-edit-source-preflight/1"
        && Number.isSafeInteger(preflightRaw.solidCount) && preflightRaw.solidCount >= 0
        && ((preflightRaw.failure === "STEP_SOURCE_SOLID_COUNT"
          && preflightRaw.solidCount !== 1 && preflightRaw.kernelValid === null)
          || (preflightRaw.failure === "STEP_SOURCE_INVALID_BREP"
            && preflightRaw.solidCount === 1 && preflightRaw.kernelValid === false))
        ? preflightRaw : null;
      const editPreflightRaw = name === "step.edit"
        ? await fs.readFile(path.join(root, "step-edit-intent-preflight.json"), "utf8")
          .then((text) => JSON.parse(text)).catch(() => null)
        : null;
      const editPreflight = editPreflightRaw?.version === "step-edit-intent-preflight/1"
        && ["needsClarification", "unsupportedOperation", "unsupportedGeometry", "eligible"]
          .includes(editPreflightRaw.status)
        && editPreflightRaw.executionStatus === "notRun"
        && editPreflightRaw.candidateVerified === false
        && typeof editPreflightRaw.reason === "string"
        && (editPreflightRaw.message === undefined || typeof editPreflightRaw.message === "string")
        && typeof editPreflightRaw.sourceSha256 === "string"
        && /^[a-f0-9]{64}$/.test(editPreflightRaw.sourceSha256)
        ? editPreflightRaw : null;
      const sourceTrimRaw = name === "step.edit"
        ? await fs.readFile(path.join(root, "source-trim-error.json"), "utf8")
          .then((text) => JSON.parse(text)).catch(() => null)
        : null;
      const sourceTrim = sourceTrimRaw?.version === "step-source-trim/1"
        && sourceTrimRaw.failure === "SOURCE_TRIM_INCONSISTENT"
        && Array.isArray(sourceTrimRaw.findings) && sourceTrimRaw.findings.length > 0
        ? sourceTrimRaw : null;
      const compoundRaw = name === "step.edit"
        ? await fs.readFile(path.join(root,"compound-failure.json"),"utf8")
          .then(text => text.length<4096 ? JSON.parse(text) : null).catch(()=>null)
        : null;
      const compoundFailure = compoundRaw?.version === "compound-bore-failure/1"
        && compoundRaw.candidateVerified === false
        && typeof compoundRaw.sourceSha256 === "string" && /^[a-f0-9]{64}$/.test(compoundRaw.sourceSha256)
        && Number.isInteger(compoundRaw.targetCount) && compoundRaw.targetCount>=2 && compoundRaw.targetCount<=8
        && Number.isInteger(compoundRaw.completedSteps) && compoundRaw.completedSteps>=0
        && compoundRaw.completedSteps<=compoundRaw.targetCount
        && (compoundRaw.failedStep===null || (Number.isInteger(compoundRaw.failedStep)
          && compoundRaw.failedStep>=1 && compoundRaw.failedStep<=compoundRaw.targetCount))
        && typeof compoundRaw.message==="string" ? compoundRaw : null;
      const stepEdit = name === "step.edit";
      const planFailed = stepEdit && nativeStage === "plan" && !verification
        && !sourcePreflight && !sourceTrim && !missing;
      // An advisory describes an unexecuted plan. It cannot replace a recorded
      // proof failure or an invalid source with a request for clarification.
      const planClarification = planFailed && editPreflight?.status === "needsClarification";
      const clarification = !missing && !sourcePreflight && !sourceTrim && !verification
        && (ambiguity !== null || planClarification);
      const sourceMessage = sourcePreflight?.failure === "STEP_SOURCE_SOLID_COUNT"
        ? `Source STEP contains ${sourcePreflight.solidCount} solids; editing requires one solid.`
        : "Source STEP contains one solid, but the CAD kernel reports an invalid B-rep; no edit was attempted.";
      const message = sourcePreflight
        ? sourceMessage
        : sourceTrim
        ? "Source STEP has inconsistent trimming at a protected perpendicular bore; no edit was delivered."
        : missing
        ? (packed ? "Install native STEP dependencies (build123d==0.10.0 and compatible cadquery-ocp<8) and set AGENTSCAD_CAD_PYTHON to that environment’s python."
          : "Install the Python dependencies in README or set AGENTSCAD_CAD_PYTHON.")
        : clarification
          ? ambiguity?.conflicts.join(" · ") || editPreflight?.message ||
            "No unambiguous target selected."
          : verification
            ? `${verification.status}: ${verification.reason}`
            : dimensional
              ? "STEP_DIMENSION_" + dimensional.status + ": " + dimensional.reason
              : String(error).trim().split("\n").at(-1)?.slice(0, 500) ||
                "CAD import failed.";
      // Preserve the public error category and expose a stable, bounded reason
      // for host agents; never promote arbitrary renderer text into a code.
      const drawingFailure = drawing && scad
        ? /^ValueError: (?:EXPORT_FAILED: )?(STEP_(?:NO_SOLID|NO_SHELL|NESTED_SHELL_UNSUPPORTED|SOLID_COUNT_MISMATCH|INVALID_BREP|OPEN_SHELL|PREVIEW_FAILED|UNMESHED_FACE|TOPOLOGY_UNKNOWN)|COMPILE_FAILED|RENDER_FAILED|RENDER_TIMEOUT|EXPORT_FAILED):/.exec(message)?.[1]
        : undefined;
      return {
        result: null,
        llmCalls: await callCount(),
        status: clarification
          ? ("CLARIFICATION_REQUIRED" as const)
          : ("FAILED" as const),
        errors: [
          {
            code: missing
              ? ("MISSING_DEPENDENCY" as const)
              : clarification
                ? ("CLARIFICATION_REQUIRED" as const)
                : planFailed ? ("PLAN_FAILED" as const) : ("VERIFICATION_FAILED" as const),
            stage: packed && missing ? ("runtime" as const)
              : sourcePreflight || sourceTrim || (stepEdit && nativeStage === "import") ? ("input" as const)
              : !stepEdit ? ("drawing" as const)
                : verification ? ("verify" as const)
                  : compoundFailure ? ("verify" as const)
                  : planFailed || clarification ? ("plan" as const) : ("runtime" as const),
            details: {
              ...(opts.compoundReview ? (reviewFailure?.reasonClass === "TARGET_BINDING_UNRESOLVED"
                ? {reasonClass: "TARGET_BINDING_UNRESOLVED", binderCode: reviewFailure.binderCode}
                : {reasonClass: "REVIEW_EXECUTION_FAILED"}) : {}),
              ...(nativeStage ? { nativeStage } : {}),
              ...(editPreflight ? { stepEditPreflight: editPreflight } : {}),
              ...(compoundFailure ? { compoundFailure } : {}),
              ...(sourcePreflight ? { sourcePreflight }
              : sourceTrim ? { sourceTrim }
              : clarification && ambiguity?.candidates ? {
                candidates: ambiguity.candidates,
                ...(ambiguity.boreRelations?.version === "step-bore-relations/1"
                  ? { boreRelations: ambiguity.boreRelations } : {}),
              }
              : verification ? { verificationStatus: verification.status }
              : meshPreflight ? {
                drawingFailure: meshPreflight.failure,
                measurementStage: "pre_step_export",
                stepPreflight: meshPreflight,
              } : dimensional ? {
                drawingFailure: "STEP_DIMENSION_" + dimensional.status,
                measurementStage: "step_readback",
                dimensionalAcceptance: dimensional,
              } : drawingFailure ? { drawingFailure } : {}),
            },
            message,
            ...(editPreflight ? { suggestions: ["STEP preflight: " + (
              typeof editPreflight.message === "string" ? editPreflight.message : editPreflight.reason
            )] }
              : drawing && !scad ? { suggestions: ["Supply source or sourcePath (--source part.scad) to build locally without a provider."] } : {}),
            recoverable: true,
          },
        ],
      };
    }
    const result = JSON.parse(
      await fs.readFile(path.join(root, "summary.json"), "utf8"),
    );
    if (opts.compoundReview) {
      // The inspector measured a private snapshot. Refuse a stale match if the
      // workspace original was replaced while the worker was running.
      cadSignal?.throwIfAborted();
      if (result.typedPlanAgreement === "MATCH") {
        const current = await resolveWorkspacePath(ctx,input.path,{mustExist:true});
        if (current !== source || (await fs.stat(current)).size !== stat.size ||
            sha256Of(await fs.readFile(current)) !== result.sourceSha256) {
          throw new AgentScadError({code:"CONFLICT",stage:"verify",
            message:"Original STEP changed during review; inspect again.",details:{reasonClass:"STALE_SOURCE"},recoverable:true});
        }
      } else {
        return {result,llmCalls:0,status:"CLARIFICATION_REQUIRED" as const,
          errors:[{code:"CLARIFICATION_REQUIRED" as const,stage:"verify" as const,
            message:result.reason ?? "No semantic agreement.",recoverable:true}]};
      }
      return { result, llmCalls:0 };
    }
    const llmCalls = await callCount();
    const previewUnavailable = !drawing
      && result.diagnostics?.stepReadbackGate?.previewMeshing?.status === "unavailable";
    const nativeWarnings: unknown = result.diagnostics?.warnings;
    const volumeAdvisory = name === "step.edit" && Array.isArray(nativeWarnings)
      && nativeWarnings.some((entry) => entry?.code === "WHOLE_VOLUME_DRIFT");
    const relocationDrift = name === "step.edit" && Array.isArray(nativeWarnings)
      ? nativeWarnings.find((entry) => entry?.code === "RELOCATION_WHOLE_VOLUME_DRIFT")
      : undefined;
    const warnings = [
      ...(name === "step.edit" && Array.isArray(nativeWarnings)
        ? nativeWarnings.filter((entry) =>
          (entry?.code === "SOURCE_DIMENSION_MISMATCH_UNIQUE_MATCH"
            || entry?.code === "BORE_PAIR_SOURCE_MISMATCH_UNIQUE_MATCH")
          && typeof entry.message === "string").map((entry) => entry.message)
        : []),
      ...(relocationDrift ? [
        "Bore relocation verified by oriented trims and directed material; whole-volume residual "
        + String(relocationDrift.signedResidualMm3) + " mm³ exceeds "
        + String(relocationDrift.strictLimitMm3) + " mm³. See summary.json.",
      ] : []),
      ...(volumeAdvisory ? [
        "STEP geometry verified; whole-volume residual is within the no-edit allowance. See summary.json.",
      ] : []),
      ...(result.reviewRequired ? ["Review the detected constraints and conflicts in summary.json."] : []),
      ...(previewUnavailable ? ["STEP verified, but the optional STL preview is unavailable. See summary.json."] : []),
    ];
    if (!destination) return { result, llmCalls, warnings };
    const names = [
      "model.step",
      ...(drawing || (opts.preview !== false && !previewUnavailable) ? ["model.stl"] : []),
      "summary.json",
      ...(drawing ? ["model.scad"] : []),
    ];
    await fs.mkdir(path.dirname(destination), { recursive: true });
    stage = await fs.mkdtemp(destination + ".tmp-");
    for (const file of names)
      await fs.copyFile(path.join(root, file), path.join(stage, file));
    throwIfAborted(ctx);
    await fs.rename(stage, destination);
    stage = undefined;
    const artifacts = await Promise.all(
      names.map((file) =>
        artifactRefFor(
          ctx,
          path.extname(file).slice(1),
          path.join(destination, file),
        ),
      ),
    );
    return {
      result: {
        ...result,
        outputDirectory: await workspaceRelative(ctx, destination),
      },
      artifacts,
      llmCalls,
      warnings,
    };
  } finally {
    if (stage) await fs.rm(stage, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
}
