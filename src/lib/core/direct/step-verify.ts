import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AgentScadError,
  evidenceStatusFromValidation,
  throwIfAborted,
  type EvidenceEntry,
  type OperationContext,
  type OperationInput,
} from "../contracts";
import { stepVerificationSpec } from "../contracts/operations";
import { sha256Of } from "../workspace/files";
import { resolveWorkspacePath, workspaceRelative } from "../workspace/paths";
import { runCadWorkspace } from "./cad-workspace-runtime";
import { invalidHost, readHostJson } from "./host-input";
import {
  checkRetryLineage,
  guidanceForReason,
  normalizeFailureStage,
  specDigest,
  STEP_CHECKER_VERSION,
  STEP_COMPARE_VERSION,
} from "./step-diagnostics";

const MAX_STEP_BYTES = 32 * 1024 * 1024;
const VALID_STEP_EXTENSIONS = new Set([".step", ".stp"]);

type StepVerifyMode = "step.compare" | "step.verify";

interface WorkerRuntimePaths {
  python: string;
  project: string;
  workerDirectory: string;
}

async function resolveStepFile(ctx: OperationContext, rawPath: string, label: string) {
  const resolved = await resolveWorkspacePath(ctx, rawPath, { mustExist: true });
  const ext = path.extname(resolved).toLowerCase();
  const stat = await fs.stat(resolved);
  if (!VALID_STEP_EXTENSIONS.has(ext) || !stat.isFile() || stat.size === 0 || stat.size > MAX_STEP_BYTES) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: `${label}: expected a non-empty .step or .stp file up to 32 MB.`,
      recoverable: true,
      details: { path: await workspaceRelative(ctx, resolved) },
    });
  }
  const buffer = await fs.readFile(resolved);
  return {
    resolved,
    ext,
    bytes: stat.size,
    sha256: sha256Of(buffer),
    relative: await workspaceRelative(ctx, resolved),
  };
}

function resolveWorkerRuntime(): WorkerRuntimePaths {
  const packed = typeof import.meta.dir === "string" && path.basename(import.meta.dir) === "dist";
  const project = packed
    ? path.dirname(import.meta.dir)
    : typeof import.meta.dir === "string"
      ? path.resolve(import.meta.dir, "../../../..")
      : process.cwd();
  const python =
    process.env.AGENTSCAD_CAD_PYTHON ||
    path.join(
      os.homedir(),
      process.platform === "win32"
        ? ".local/share/agentscad/.agentscad/python/Scripts/python.exe"
        : ".local/share/agentscad/.agentscad/python/bin/python",
    );
  const workerDirectory = path.join(project, packed ? "runtime/step" : "bench/cadgenbench");
  return { python, project, workerDirectory };
}

function mapEvidenceEntry(
  raw: Record<string, unknown>,
  provenanceBase: {
    checkerVersion: string;
    sourceSha256: string;
    candidateSha256: string;
    specSha256?: string;
  },
): EvidenceEntry {
  const status = evidenceStatusFromValidation(raw.status);
  const reason = typeof raw.reason === "string" ? raw.reason : undefined;
  const rawDetails = (raw.details && typeof raw.details === "object" && !Array.isArray(raw.details))
    ? (raw.details as Record<string, unknown>)
    : {};
  const reasonCode = typeof raw.reasonCode === "string"
    ? raw.reasonCode
    : typeof rawDetails.reasonCode === "string"
      ? rawDetails.reasonCode
      : undefined;
  const needsDiagnostic = status === "FAIL" || status === "ERROR" || status === "NOT_RUN";
  const guidanceInfo = needsDiagnostic ? guidanceForReason(reasonCode ?? reason) : undefined;
  const details: Record<string, unknown> = {
    ...rawDetails,
    ...(reasonCode ? { reasonCode } : {}),
    ...(needsDiagnostic && guidanceInfo
      ? {
          failureStage: typeof rawDetails.failureStage === "string"
            ? rawDetails.failureStage
            : normalizeFailureStage(reasonCode ?? reason),
          guidance: typeof rawDetails.guidance === "string" ? rawDetails.guidance : guidanceInfo.guidance,
          retryAllowed: typeof rawDetails.retryAllowed === "boolean"
            ? rawDetails.retryAllowed
            : guidanceInfo.retryAllowed,
        }
      : {}),
  };

  const measurement = (raw.measurement && typeof raw.measurement === "object" && !Array.isArray(raw.measurement))
    ? (raw.measurement as EvidenceEntry["measurement"])
    : undefined;

  return {
    id: typeof raw.id === "string" ? raw.id : "step:check",
    ...(typeof raw.layer === "string" ? { layer: raw.layer } : {}),
    status,
    ...(reason ? { reason } : {}),
    ...(typeof raw.scope === "string" ? { scope: raw.scope } : {}),
    ...(measurement ? { measurement } : {}),
    provenance: {
      checker: typeof raw.checker === "string" ? raw.checker : "step_compare",
      checkerVersion: provenanceBase.checkerVersion,
      backend: "native",
      sourceSha256: provenanceBase.sourceSha256,
      artifactSha256: provenanceBase.candidateSha256,
      ...(provenanceBase.specSha256 ? { specSha256: provenanceBase.specSha256 } : {}),
    },
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

/**
 * Shared handler for standalone read-only `step.compare` and `step.verify`.
 *
 * Neither operation executes arbitrary scripts, modifies source/candidate
 * files, or makes any model calls (`llmCalls: 0`).
 */
export async function stepCompareOrVerify(
  mode: StepVerifyMode,
  input: OperationInput<"step.compare"> | OperationInput<"step.verify">,
  ctx: OperationContext,
) {
  const source = await resolveStepFile(ctx, input.sourcePath, "sourcePath");
  const candidate = await resolveStepFile(ctx, input.candidatePath, "candidatePath");

  const isVerify = mode === "step.verify";
  const verifyInput = isVerify ? (input as OperationInput<"step.verify">) : undefined;

  let spec: ReturnType<typeof stepVerificationSpec.parse> | undefined;
  let actualSpecSha256: string | undefined;
  let retrySummary: Record<string, unknown> | undefined;

  if (isVerify && verifyInput) {
    const rawSpec = verifyInput.spec ?? await readHostJson(verifyInput.specPath!, ctx);
    const parsed = stepVerificationSpec.safeParse(rawSpec);
    if (!parsed.success) {
      invalidHost("Invalid STEP verification spec: " + parsed.error.message.slice(0, 400));
    }
    spec = parsed.data;
    actualSpecSha256 = specDigest(spec);

    // Enforce immutable source binding before spawning Python.
    if (spec.sourceSha256 !== source.sha256) {
      return {
        status: "FAILED" as const,
        result: {
          checkerVersion: STEP_CHECKER_VERSION,
          sourceSha256: source.sha256,
          candidateSha256: candidate.sha256,
          specSha256: actualSpecSha256,
          expectedSourceSha256: spec.sourceSha256,
        },
        llmCalls: 0,
        errors: [{
          code: "CONFLICT" as const,
          stage: "input" as const,
          message: `Source STEP SHA-256 mismatch: spec binds ${spec.sourceSha256}, measured ${source.sha256}.`,
          recoverable: true,
          details: {
            failureStage: "preflight",
            reasonCode: "SOURCE_HASH_MISMATCH",
            expected: spec.sourceSha256,
            observed: source.sha256,
            guidance: "Use the exact original source STEP bound to the confirmed requirement specification.",
            retryAllowed: false,
          },
        }],
      };
    }

    if (spec.candidateSha256 && spec.candidateSha256 !== candidate.sha256) {
      return {
        status: "FAILED" as const,
        result: {
          checkerVersion: STEP_CHECKER_VERSION,
          sourceSha256: source.sha256,
          candidateSha256: candidate.sha256,
          specSha256: actualSpecSha256,
          expectedCandidateSha256: spec.candidateSha256,
        },
        llmCalls: 0,
        errors: [{
          code: "CONFLICT" as const,
          stage: "input" as const,
          message: `Candidate STEP SHA-256 mismatch: spec binds ${spec.candidateSha256}, measured ${candidate.sha256}.`,
          recoverable: true,
          details: {
            failureStage: "preflight",
            reasonCode: "CANDIDATE_HASH_MISMATCH",
            expected: spec.candidateSha256,
            observed: candidate.sha256,
            guidance: "Provide the exact candidate STEP bound to this verification request or omit candidateSha256 when verifying a new candidate revision.",
            retryAllowed: false,
          },
        }],
      };
    }

    const lineage = checkRetryLineage(verifyInput.retryContext, actualSpecSha256, candidate.sha256);
    if (!lineage.ok) {
      return {
        status: "FAILED" as const,
        result: {
          checkerVersion: STEP_CHECKER_VERSION,
          sourceSha256: source.sha256,
          candidateSha256: candidate.sha256,
          specSha256: actualSpecSha256,
          retryLineage: lineage,
        },
        llmCalls: 0,
        errors: [{
          code: lineage.code ?? "CONFLICT",
          stage: "verify" as const,
          message: lineage.reason ?? "Retry lineage check refused.",
          recoverable: false,
          details: {
            failureStage: lineage.specHashMismatch ? "preflight" : "readback_verification",
            reasonCode: lineage.specHashMismatch
              ? "CONFIRMED_SPEC_MUTATED"
              : lineage.duplicateCandidate
                ? "DUPLICATE_CANDIDATE_HASH"
                : "RETRY_BUDGET_EXHAUSTED",
            guidance: lineage.guidance,
            retryAllowed: false,
            attempt: lineage.attempt,
            maxAttempts: lineage.maxAttempts,
          },
        }],
      };
    }

    if (verifyInput.retryContext) {
      retrySummary = {
        attempt: verifyInput.retryContext.attempt,
        maxAttempts: verifyInput.retryContext.maxAttempts,
        parentCandidateSha256: verifyInput.retryContext.parentCandidateSha256,
        confirmedSpecSha256: actualSpecSha256,
        candidateSha256: candidate.sha256,
        hostInferenceCost: "external_to_agentscad",
        agentscadLlmCalls: 0,
      };
    }
  }

  const { python, project, workerDirectory } = resolveWorkerRuntime();
  const script = path.join(workerDirectory, "workspace.py");
  if (!(await fs.access(script).then(() => true, () => false))) {
    throw new AgentScadError({
      code: "MISSING_DEPENDENCY",
      stage: "runtime",
      message: "Offline STEP worker assets are missing. Reinstall the AgentSCAD distribution or restore its source checkout.",
      recoverable: true,
    });
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-step-verify-"));
  const calls = path.join(root, "calls");
  try {
    await fs.mkdir(path.join(root, "input"));
    const sourceCopy = path.join(root, "input", "source" + source.ext);
    const candidateCopy = path.join(root, "input", "candidate" + candidate.ext);
    await fs.copyFile(source.resolved, sourceCopy);
    await fs.copyFile(candidate.resolved, candidateCopy);
    const copiedSourceSha256 = sha256Of(await fs.readFile(sourceCopy));
    const copiedCandidateSha256 = sha256Of(await fs.readFile(candidateCopy));
    if (copiedSourceSha256 !== source.sha256 || copiedCandidateSha256 !== candidate.sha256) {
      return {
        status: "FAILED" as const,
        result: {
          checkerVersion: isVerify ? STEP_CHECKER_VERSION : STEP_COMPARE_VERSION,
          sourceSha256: copiedSourceSha256,
          candidateSha256: copiedCandidateSha256,
          expectedSourceSha256: source.sha256,
          expectedCandidateSha256: candidate.sha256,
        },
        llmCalls: 0,
        errors: [{
          code: "CONFLICT" as const,
          stage: "input" as const,
          message: "Workspace STEP bytes changed between initial read and worker snapshot copy.",
          recoverable: true,
          details: {
            failureStage: "preflight",
            reasonCode: "STALE_FILE",
            guidance: "Wait for file writes to finish and re-run comparison/verification on stable immutable STEP files.",
            retryAllowed: false,
          },
        }],
      };
    }
    await fs.writeFile(
      path.join(root, "settings.json"),
      JSON.stringify({
        compare: !isVerify,
        verify: isVerify,
        sourceFile: "source" + source.ext,
        candidateFile: "candidate" + candidate.ext,
        sourceSha256: source.sha256,
        candidateSha256: candidate.sha256,
        ...(spec ? { spec, specSha256: actualSpecSha256 } : {}),
        checkerVersion: isVerify ? STEP_CHECKER_VERSION : STEP_COMPARE_VERSION,
      }),
    );

    throwIfAborted(ctx);

    try {
      await runCadWorkspace({
        python,
        project,
        workerDirectory,
        root,
        callLog: calls,
        signal: ctx.signal,
        isolationKey: ctx.workspace,
        offlineStep: false,
      });
    } catch (error) {
      throwIfAborted(ctx);
      const missing =
        (error as NodeJS.ErrnoException).code === "ENOENT" ||
        String(error).includes("ModuleNotFoundError");
      const message = missing
        ? "Install build123d==0.10.0 and compatible cadquery-ocp<8 and set AGENTSCAD_CAD_PYTHON to that environment's python."
        : String(error).trim().split("\n").at(-1)?.slice(0, 500) || "STEP verification worker failed.";
      return {
        status: "FAILED" as const,
        result: null,
        llmCalls: 0,
        backend: "native" as const,
        errors: [{
          code: missing ? ("MISSING_DEPENDENCY" as const) : ("CHECKER_FAILED" as const),
          stage: "runtime" as const,
          message,
          recoverable: true,
          details: {
            failureStage: "tool_runtime",
            reasonCode: missing ? "MISSING_CAD_PYTHON" : "CHECKER_WORKER_FAILED",
            guidance: missing
              ? "Configure AGENTSCAD_CAD_PYTHON to a Python environment with build123d and OCP installed."
              : "Inspect the worker diagnostic message; treat this as a checker error, not a geometry pass or measured mismatch.",
            retryAllowed: false,
          },
        }],
      };
    }

    const summaryRaw = JSON.parse(await fs.readFile(path.join(root, "summary.json"), "utf8")) as Record<string, unknown>;
    const rawEvidence = Array.isArray(summaryRaw.evidence) ? summaryRaw.evidence : [];
    const provenanceBase = {
      checkerVersion: isVerify ? STEP_CHECKER_VERSION : STEP_COMPARE_VERSION,
      sourceSha256: source.sha256,
      candidateSha256: candidate.sha256,
      ...(actualSpecSha256 ? { specSha256: actualSpecSha256 } : {}),
    };
    const evidence: EvidenceEntry[] = rawEvidence
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map((entry) => mapEvidenceEntry(entry, provenanceBase));

    const clarificationRequired = Boolean(summaryRaw.clarificationRequired)
      || evidence.some((entry) => entry.details?.reasonCode === "AMBIGUOUS_TARGET");
    const warnings = Array.isArray(summaryRaw.warnings)
      ? summaryRaw.warnings.filter((entry): entry is string => typeof entry === "string")
      : [];

    const result: Record<string, unknown> = {
      ...summaryRaw,
      sourcePath: source.relative,
      candidatePath: candidate.relative,
      sourceSha256: source.sha256,
      candidateSha256: candidate.sha256,
      ...(actualSpecSha256 ? { specSha256: actualSpecSha256 } : {}),
      checkerVersion: provenanceBase.checkerVersion,
      llmCalls: 0,
      ...(retrySummary ? { retryLineage: retrySummary } : {}),
    };
    delete result.evidence;
    delete result.warnings;

    if (clarificationRequired) {
      const ambiguous = evidence.find((entry) => entry.details?.reasonCode === "AMBIGUOUS_TARGET");
      return {
        status: "CLARIFICATION_REQUIRED" as const,
        result,
        evidence,
        warnings,
        llmCalls: 0,
        backend: "native" as const,
        errors: [{
          code: "CLARIFICATION_REQUIRED" as const,
          stage: "verify" as const,
          message: ambiguous?.reason ?? "Multiple candidate features matched a target selector; disambiguation required.",
          recoverable: true,
          details: {
            failureStage: "intent_selection",
            reasonCode: "AMBIGUOUS_TARGET",
            ...(ambiguous?.details ? ambiguous.details : {}),
          },
        }],
      };
    }

    return {
      status: "COMPLETED" as const,
      result,
      evidence,
      warnings,
      llmCalls: 0,
      backend: "native" as const,
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function stepCompareHandler(input: OperationInput<"step.compare">, ctx: OperationContext) {
  return stepCompareOrVerify("step.compare", input, ctx);
}

export async function stepVerifyHandler(input: OperationInput<"step.verify">, ctx: OperationContext) {
  return stepCompareOrVerify("step.verify", input, ctx);
}
