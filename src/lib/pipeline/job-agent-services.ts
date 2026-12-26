/**
 * Shared managed-job services for the HTTP routes and the headless core.
 *
 * One implementation per capability: job.clarify, job.repair and
 * job.visualRepair are executed here, and the SDK, CLI and MCP reach them
 * through the core handlers in src/lib/core/jobs/agent.ts.
 */
import { db } from "@/lib/db";
import { appendLog } from "@/lib/stores/job-store";
import { claimJobExecution, JobExecutionConflict, JobExecutionStopped } from "@/lib/pipeline/job-execution";
import { approvePersistedCadRequestInterpretation } from "@/lib/intake/request-approval";
import { runRepair } from "@/lib/repair/repair-controller";
import { readRequirementContract } from "@/lib/requirements/requirement-contract-record";
import { confirmedRequirementContext } from "@/lib/requirements/confirmed-context";
import { buildRenderFailureLog, renderScadArtifacts } from "@/lib/tools/scad-renderer";
import { getCriticalValidationFailures, invalidateValidationCacheEntry, validateRenderedArtifacts } from "@/lib/tools/validation-tool";
import { sanitizeGeneratedScadSource } from "@/lib/tools/scad-sanitizer";
import { buildJobQuality } from "@/lib/validation/job-quality";
import { evaluateDeliveryDecision } from "@/lib/validation/delivery-decision";
import { appendMotionEvidence } from "@/lib/validation/motion-contract";
import { recordArtifactVersion } from "@/lib/artifacts/artifact-version";
import { claimAssemblyExport } from "@/lib/pipeline/assembly-export-lock";
import { buildScadParameterPersistence } from "@/lib/tools/scad-parameter-persistence";
import { loadJobVisualReviewPacket } from "@/lib/repair/load-visual-review-packet";
import { buildVisualReviewPacket } from "@/lib/repair/visual-review-packet";
import { withLlmCallMeter, llmCallsThisRun } from "@/lib/model-runtime";
import {
  runVisualAnalysisWithEscalation,
  runVisualRepair,
  resolvePostRepairOutcome,
  visualRepairReportToValidationResult,
} from "@/lib/repair/visual-repair-controller";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

export class JobServiceError extends Error {
  constructor(readonly code: "NOT_FOUND" | "CONFLICT" | "INVALID_INPUT", message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "JobServiceError";
  }
}

/** Ownership filter: a headless caller passes its own browserSessionId. */
export type JobScope = Prisma.JobWhereInput;

const REPAIRABLE_STATES = new Set(["GEOMETRY_FAILED", "RENDER_FAILED", "VALIDATION_FAILED", "HUMAN_REVIEW", "DELIVERED"]);

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// --------------------------------------------------------------- job.clarify

export async function resolveJobClarification(jobId: string, selection: string, scope: JobScope) {
  const job = await db.job.findFirst({ where: { ...scope, id: jobId } });
  if (!job) throw new JobServiceError("NOT_FOUND", "Job not found with id: " + jobId);
  if (job.state !== "HUMAN_REVIEW" || job.generationPath !== "intent_clarification") {
    throw new JobServiceError("CONFLICT", "This job is not waiting for intent clarification", { state: job.state });
  }
  if (typeof selection !== "string" || !selection.trim()) {
    throw new JobServiceError("INVALID_INPUT", "selectedInterpretationId is required");
  }

  const stored = parseJson<{ interpretations?: Array<{ id: string; label: string }> }>(job.intentResult, {});
  const options = stored.interpretations ?? [];
  const wanted = selection.trim();
  const match = options.find(
    (option) => option.id === wanted || option.label.trim().toLowerCase() === wanted.toLowerCase(),
  );
  if (!match) {
    throw new JobServiceError("INVALID_INPUT", "No interpretation matches '" + wanted + "'.", {
      options: options.map((option) => ({ id: option.id, label: option.label })),
    });
  }

  let approved;
  try {
    approved = approvePersistedCadRequestInterpretation(job.inputRequest, job.intentResult, match.id);
  } catch (error) {
    throw new JobServiceError("INVALID_INPUT", error instanceof Error ? error.message : "Invalid interpretation");
  }

  const transition = await db.job.updateMany({
    where: { id: jobId, ...scope, state: "HUMAN_REVIEW", generationPath: "intent_clarification" },
    data: {
      state: "NEW",
      generationPath: "intent_approved",
      intentResult: JSON.stringify(approved),
      cadIntentJson: JSON.stringify({ request_intelligence: approved }),
      completedAt: null,
      executionLogs: appendLog(
        job.executionLogs,
        "INTENT_APPROVED",
        "User approved interpretation: " + approved.interpretations[0].label + " (" + approved.interpretations[0].id + ")",
      ),
    },
  });
  if (transition.count !== 1) {
    throw new JobServiceError("CONFLICT", "This clarification was already resolved or the job state changed");
  }
  // The final read stays scope-filtered: an unscoped read would hand the caller
  // a job row it is not allowed to see if ownership changed during the transition.
  const updated = await db.job.findFirst({ where: { ...scope, id: jobId } });
  if (!updated) throw new JobServiceError("NOT_FOUND", "Job not found with id: " + jobId);
  return { job: updated, selected: approved.interpretations[0] };
}

// ---------------------------------------------------------------- job.repair

export async function repairJob(
  jobId: string,
  scope: JobScope,
  options: { maxRepairs?: number; enforceBudget?: boolean } = {},
) {
  const job = await db.job.findFirst({ where: { ...scope, id: jobId } });
  if (!job) throw new JobServiceError("NOT_FOUND", "Job not found");

  if (!REPAIRABLE_STATES.has(job.state)) {
    return { job, repaired: false, recommendation: "none" as const, reason: "Job state '" + job.state + "' is not repairable.", round: null };
  }
  if (!job.scadSource) {
    return { job, repaired: false, recommendation: "retry" as const, reason: "No SCAD source available to repair. Re-process the job instead.", round: null };
  }

  // The budget refusal is a headless-core guard. The HTTP route never refused on
  // budget, so it opts out explicitly instead of inheriting a behaviour change.
  if (options.enforceBudget ?? true) {
    const limit = options.maxRepairs ?? job.maxRetries;
    if (job.retryCount >= limit) {
      throw new JobServiceError(
        "CONFLICT",
        "The repair budget is exhausted: " + job.retryCount + " of " + limit + " round(s) used.",
        { retryCount: job.retryCount, maxRepairs: limit },
      );
    }
  }

  const validationResults = parseJson<Parameters<typeof runRepair>[0]["validationResults"]>(job.validationResults, []);
  const cadIntent = parseJson<Parameters<typeof runRepair>[0]["cadIntent"] | undefined>(job.cadIntentJson, undefined);

  const execution = await claimJobExecution(job, "REPAIRING");
  try {
    await execution.update({
      where: { id: jobId },
      data: {
        state: "REPAIRING",
        executionLogs: appendLog(job.executionLogs, "REPAIRING", "Starting LLM-driven repair..."),
      },
    });
    const retryRound = (await execution.update({ data: { retryCount: { increment: 1 } } })).retryCount;
    await execution.assertActive();
    const confirmedRequirements = confirmedRequirementContext(await readRequirementContract(jobId, job.inputRequest));
    const { generationResult: repaired, repairMeta } = await runRepair({
      originalRequest: job.inputRequest,
      confirmedRequirementsContext: confirmedRequirements?.text,
      partFamily: job.partFamily || "unknown",
      currentScadCode: job.scadSource,
      validationResults,
      cadIntent,
      requestedModel: job.modelId,
    });

    const sanitized = sanitizeGeneratedScadSource(repaired.scad_source);
    let artifacts;
    try {
      artifacts = await renderScadArtifacts(jobId, sanitized, undefined, execution.assertActive);
      invalidateValidationCacheEntry(artifacts.stlFilePath, jobId);
    } catch (renderError) {
      if (renderError instanceof JobExecutionStopped) throw renderError;
      const errMsg = renderError instanceof Error ? renderError.message : "Unknown render error";
      const quality = buildJobQuality({ state: "GEOMETRY_FAILED", scadSource: sanitized, stlPath: null, pngPath: null, validationResults: [] });
      await execution.update({
        where: { id: jobId },
        data: {
          state: "GEOMETRY_FAILED",
          scadSource: sanitized,
          stlPath: null,
          pngPath: null,
          renderLog: JSON.stringify(buildRenderFailureLog(0, [errMsg])),
          repairRound: retryRound,
          qualityScore: quality.qualityScore,
          validationReportJson: quality.validationReportJson,
          executionLogs: appendLog(job.executionLogs, "GEOMETRY_FAILED", "Repair succeeded but re-render failed: " + errMsg),
        },
      });
      return {
        job: await db.job.findUniqueOrThrow({ where: { ...scope, id: jobId } }),
        repaired: false,
        recommendation: "retry" as const,
        reason: "Repair generated valid SCAD but OpenSCAD render failed: " + errMsg,
        round: retryRound,
      };
    }

    await execution.assertActive();
    const revalidationResults = await validateRenderedArtifacts({
      jobId,
      inputRequest: job.inputRequest,
      partFamily: job.partFamily,
      scadSource: sanitized,
      stlFilePath: artifacts.stlFilePath,
      previewImagePath: artifacts.pngFilePath,
      wallThickness: 2,
      renderLog: artifacts.renderLog,
      validationTargets: cadIntent?.validation_targets,
    });
    appendMotionEvidence(revalidationResults, { inputRequest: job.inputRequest, intentResult: job.intentResult, scadSource: sanitized });

    const criticalFailures = getCriticalValidationFailures(revalidationResults);
    const decision = evaluateDeliveryDecision({ validationResults: revalidationResults, criticalFailuresOverride: criticalFailures });
    const requiresReview = !decision.deliverable;
    const quality = buildJobQuality({
      state: decision.state,
      scadSource: sanitized,
      stlPath: artifacts.stlPath,
      pngPath: artifacts.pngPath,
      validationResults: revalidationResults,
    });

    const repairHistory = parseJson<unknown[]>(job.repairHistory, []);
    repairHistory.push({
      round: retryRound,
      timestamp: new Date().toISOString(),
      repair_summary: repairMeta.repair_summary,
      risk: repairMeta.risk,
      assumptions: repairMeta.assumptions,
      revalidation_passed: !requiresReview,
    });

    await recordArtifactVersion({
      jobId,
      scadSource: sanitized,
      artifacts,
      validationResults: revalidationResults,
      instructionFingerprint: repairMeta.instruction_fingerprint ?? null,
      modelExecution: repairMeta.model_execution ?? null,
    });

    const nextState = requiresReview ? "HUMAN_REVIEW" : "DELIVERED";
    await execution.update({
      where: { id: jobId },
      data: {
        state: nextState,
        scadSource: sanitized,
        parameterSchema: JSON.stringify(repaired.parameters),
        parameterValues: JSON.stringify(
          repaired.parameters.reduce<Record<string, number | boolean>>((acc, p) => {
            acc[p.key] = p.value;
            return acc;
          }, {}),
        ),
        stlPath: artifacts.stlPath,
        pngPath: artifacts.pngPath,
        renderLog: JSON.stringify(artifacts.renderLog),
        validationResults: JSON.stringify(revalidationResults),
        qualityScore: quality.qualityScore,
        validationReportJson: quality.validationReportJson,
        cadIntentJson: JSON.stringify({
          ...(cadIntent ?? {}),
          part_type: repaired.part_type,
          summary: repaired.summary,
          features: repaired.features,
          constraints: repaired.constraints,
          design_rationale: repaired.design_rationale,
          instruction_fingerprint: repairMeta.instruction_fingerprint
            ?? (cadIntent as Record<string, unknown> | undefined)?.instruction_fingerprint
            ?? null,
          model_execution: repairMeta.model_execution
            ?? (cadIntent as Record<string, unknown> | undefined)?.model_execution
            ?? null,
        }),
        modelingPlanJson: JSON.stringify(repaired.modeling_plan),
        validationTargetsJson: JSON.stringify(repaired.validation_targets),
        repairRound: retryRound,
        repairHistory: JSON.stringify(repairHistory),
        ...(requiresReview ? {} : { completedAt: new Date() }),
        executionLogs: appendLog(
          job.executionLogs,
          nextState,
          requiresReview
            ? decision.criticalFailures.length > 0
              ? "Repair round " + retryRound + " completed but still has critical failures: " + decision.criticalFailures.map((rule) => rule.rule_id).join(", ")
              : "Repair round " + retryRound + " completed; assembly verification requires review (" + decision.reviewReasons.join(", ") + ")"
            : "Repair round " + retryRound + " successful — rendered, validated, and delivered",
        ),
      },
    });

    return {
      job: await db.job.findUniqueOrThrow({ where: { ...scope, id: jobId } }),
      repaired: !requiresReview,
      recommendation: requiresReview ? ("review" as const) : ("repaired" as const),
      reason: requiresReview
        ? "Repair results require review of validation failures or unresolved assembly evidence."
        : repairMeta.repair_summary,
      round: retryRound,
    };
  } catch (error) {
    // A superseded or cancelled execution must never write; anything else is
    // recovered to HUMAN_REVIEW so a failed repair cannot park the job in REPAIRING.
    if (!(error instanceof JobExecutionConflict || error instanceof JobExecutionStopped)) {
      try {
        await execution.update({
          data: {
            state: "HUMAN_REVIEW",
            completedAt: null,
            validationResults: null,
            validationReportJson: null,
            qualityScore: null,
            visualRepairReportJson: null,
          },
        });
      } catch (recoveryError) {
        if (!(recoveryError instanceof JobExecutionStopped)) console.error("Repair recovery failed", recoveryError);
      }
    }
    throw error;
  } finally {
    await execution.release();
  }
}

// --------------------------------------------------------- job.visualRepair

export async function visualRepairJob(jobId: string, scope: JobScope) {
  return withLlmCallMeter(async () => {
    const job = await db.job.findFirst({ where: { ...scope, id: jobId } });
    if (!job) throw new JobServiceError("NOT_FOUND", "Job not found");
    if (!job.scadSource) throw new JobServiceError("INVALID_INPUT", "No SCAD source to repair");

    const execution = await claimAssemblyExport(job);
    // The export mutex lease expires; keep it alive for the whole paid run.
    const heartbeat = setInterval(() => {
      void execution.heartbeat().catch(() => undefined);
    }, 20_000);
    let claimed = false;
    let claimLog: string | null = null;
    try {
      // Build the bounded review packet before claiming or making any paid call.
      let reviewPacket;
      try {
        reviewPacket = await loadJobVisualReviewPacket(job);
      } catch {
        throw new JobServiceError(
          "CONFLICT",
          "Rendered STL cannot produce a bounded four-view visual review",
        );
      }
      // The claim log carries a unique token: every later write and the failure
      // recovery match it, so an older run can never clobber a newer claim.
      claimLog = appendLog(job.executionLogs, "VISUAL_REPAIRING",
        "User triggered visual repair [" + randomUUID() + "]");
      await execution.heartbeat();
      const claim = await db.job.updateMany({
        where: { id: jobId, ...scope, updatedAt: job.updatedAt, state: { in: ["HUMAN_REVIEW", "DELIVERED"] } },
        data: { state: "REPAIRING", executionLogs: claimLog },
      });
      if (claim.count !== 1) {
        throw new JobServiceError("CONFLICT", "Visual repair is already running or the job state changed");
      }
      claimed = true;

      const confirmedRequirements = confirmedRequirementContext(await readRequirementContract(jobId, job.inputRequest));
      const { repairedScad, visualReport, repairSummary } = await runVisualRepair({
        originalRequest: job.inputRequest,
        confirmedRequirementsContext: confirmedRequirements?.text,
        partFamily: job.partFamily,
        scadSource: job.scadSource,
        reviewPacket,
        requestedModel: job.modelId,
        signal: AbortSignal.timeout(120_000),
      });
      const persistence = buildScadParameterPersistence(repairedScad);

      let artifacts;
      try {
        artifacts = await renderScadArtifacts(jobId, repairedScad);
        invalidateValidationCacheEntry(artifacts.stlFilePath, jobId);
      } catch (renderError) {
        console.error("Visual repair SCAD failed to render", {
          name: renderError instanceof Error ? renderError.name : "UnknownError",
        });
        const errMsg = "Visual repair SCAD failed to render";
        const quality = buildJobQuality({
          state: "GEOMETRY_FAILED",
          scadSource: repairedScad,
          stlPath: null,
          pngPath: null,
          validationResults: [visualRepairReportToValidationResult(visualReport)],
        });
        await db.job.updateMany({
          where: { id: jobId, state: "REPAIRING", executionLogs: claimLog },
          data: {
            state: "GEOMETRY_FAILED",
            scadSource: repairedScad,
            parameterSchema: persistence.parameterSchema,
            parameterValues: persistence.parameterValues,
            stlPath: null,
            pngPath: null,
            renderLog: JSON.stringify(buildRenderFailureLog(0, [errMsg])),
            visualRepairReportJson: JSON.stringify(visualReport),
            qualityScore: quality.qualityScore,
            validationReportJson: quality.validationReportJson,
            executionLogs: appendLog(job.executionLogs, "GEOMETRY_FAILED", "Visual repair SCAD failed to render: " + errMsg),
          },
        });
        return {
          job: await db.job.findUniqueOrThrow({ where: { ...scope, id: jobId } }),
          repaired: false,
          visualReport,
          repairSummary,
          reason: errMsg,
          renderFailed: true,
        };
      }

      let finalReport = visualReport;
      let visualValidationResult;
      if (visualReport.visual_issues.length > 0) {
        try {
          const repairedPacket = await buildVisualReviewPacket({
            scadSource: repairedScad,
            stl: await readFile(artifacts.stlFilePath),
          });
          finalReport = (await runVisualAnalysisWithEscalation({
            originalRequest: job.inputRequest,
            partFamily: job.partFamily,
            reviewPacket: repairedPacket,
            reviewTransport: visualReport.review_transport === "independent_views" ? "independent_views" : "contact_sheet",
            requestedModel: job.modelId,
            signal: AbortSignal.timeout(45_000),
          })).visualReport;
          visualValidationResult = visualRepairReportToValidationResult(finalReport);
        } catch {
          visualValidationResult = {
            rule_id: "V001",
            rule_name: "Visual Design Intent Match",
            level: "SEMANTIC",
            passed: false,
            status: "ERROR" as const,
            is_critical: true,
            message: "Post-repair visual evaluation unavailable",
          };
        }
      } else {
        visualValidationResult = visualRepairReportToValidationResult(finalReport);
      }

      const validationResults = await validateRenderedArtifacts({
        jobId,
        inputRequest: job.inputRequest,
        partFamily: job.partFamily,
        scadSource: repairedScad,
        stlFilePath: artifacts.stlFilePath,
        previewImagePath: artifacts.pngFilePath,
        wallThickness: 2,
        renderLog: artifacts.renderLog,
        skipVisual: true,
      });
      appendMotionEvidence(validationResults, { inputRequest: job.inputRequest, intentResult: job.intentResult, scadSource: repairedScad });
      validationResults.push(visualValidationResult);

      const criticalFailures = getCriticalValidationFailures(validationResults);
      const decision = evaluateDeliveryDecision({
        validationResults,
        criticalFailuresOverride: criticalFailures,
        visualStatus: visualValidationResult.status,
      });
      const { nextState, repaired, reviewReasons } = resolvePostRepairOutcome(
        decision.criticalFailures.map((rule) => rule.rule_id),
        visualValidationResult.status,
        decision.unresolvedAssembly,
      );
      const quality = buildJobQuality({
        state: nextState,
        scadSource: repairedScad,
        stlPath: artifacts.stlPath,
        pngPath: artifacts.pngPath,
        validationResults,
      });

      await execution.heartbeat();
      const committed = await db.job.updateMany({
        where: { id: jobId, state: "REPAIRING", executionLogs: claimLog },
        data: {
          state: nextState,
          scadSource: repairedScad,
          parameterSchema: persistence.parameterSchema,
          parameterValues: persistence.parameterValues,
          stlPath: artifacts.stlPath,
          pngPath: artifacts.pngPath,
          renderLog: JSON.stringify(artifacts.renderLog),
          validationResults: JSON.stringify(validationResults),
          visualRepairReportJson: JSON.stringify(finalReport),
          qualityScore: quality.qualityScore,
          validationReportJson: quality.validationReportJson,
          completedAt: nextState === "DELIVERED" ? new Date() : null,
          executionLogs: appendLog(
            job.executionLogs,
            nextState === "DELIVERED" ? "DELIVERED" : "HUMAN_REVIEW",
            nextState === "DELIVERED"
              ? "Visual repair complete and delivered: " + repairSummary
                + " (post-repair match: " + ((finalReport as { overall_visual_match?: number }).overall_visual_match! * 100).toFixed(0) + "%)"
              : "Visual repair rendered but still needs review: " + reviewReasons.join(", "),
          ),
        },
      });
      if (committed.count !== 1) {
        throw new JobServiceError("CONFLICT", "Visual repair result was superseded by a newer job state");
      }
      return {
        job: await db.job.findUniqueOrThrow({ where: { ...scope, id: jobId } }),
        repaired,
        visualReport: finalReport,
        repairSummary,
        reason: repaired ? repairSummary : reviewReasons.join(", "),
      };
    } catch (error) {
      if (claimed) {
        try {
          // Recovery is claim-scoped: it only ever restores the run that owns
          // this claim log, never a newer repair that already replaced it.
          await db.job.updateMany({
            where: { id: jobId, state: "REPAIRING", executionLogs: claimLog },
            data: {
              state: "HUMAN_REVIEW",
              completedAt: null,
              executionLogs: appendLog(job.executionLogs, "HUMAN_REVIEW", "Visual repair was interrupted or unavailable; manual review is required"),
            },
          });
        } catch {
          // Preserve the original failure.
        }
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
      const calls = llmCallsThisRun();
      // Calls are only billable to a run that actually claimed the job.
      if (claimed && calls > 0) {
        try {
          await db.job.updateMany({ where: { id: jobId }, data: { llmCallCount: { increment: calls } } });
        } catch {
          // Accounting must never mask the repair result.
        }
      }
      await execution.release();
    }
  });
}

export { JobExecutionConflict };
