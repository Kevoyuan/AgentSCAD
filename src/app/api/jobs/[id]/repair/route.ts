import { evaluateDeliveryDecision } from "@/lib/validation/delivery-decision";
import { claimJobExecution, JobExecutionConflict, JobExecutionStopped, type JobExecution } from "@/lib/pipeline/job-execution";
import { NextResponse } from "next/server";
import { appendMotionEvidence } from "@/lib/validation/motion-contract";
import { db } from "@/lib/db";
import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { appendLog } from "@/lib/stores/job-store";
import { runRepair } from "@/lib/repair/repair-controller";
import { readRequirementContract } from "@/lib/requirements/requirement-contract-record";
import { confirmedRequirementContext } from "@/lib/requirements/confirmed-context";
import {
  buildRenderFailureLog,
  renderScadArtifacts,
} from "@/lib/tools/scad-renderer";
import {
  clearValidationCache,
  getCriticalValidationFailures,
  validateRenderedArtifacts,
} from "@/lib/tools/validation-tool";
import { sanitizeGeneratedScadSource } from "@/lib/tools/scad-sanitizer";
import { buildJobQuality } from "@/lib/validation/job-quality";
import { toPublicJob, toPublicJobOrNull } from "@/lib/public-job";
import { recordArtifactVersion } from "@/lib/artifacts/artifact-version";

export const maxDuration = 300;

interface RouteParams {
  params: Promise<{ id: string }>;
}

const REPAIRABLE_STATES = new Set([
  "GEOMETRY_FAILED",
  "RENDER_FAILED",
  "VALIDATION_FAILED",
  "HUMAN_REVIEW",
  "DELIVERED",
]);

export async function POST(
  request: Request,
  { params }: RouteParams
) {
  let execution: JobExecution | undefined;
  try {
    const access = await getJobAccessScope(request);
    if (!access) {
      return NextResponse.json({ error: "Browser session required" }, { status: 401 });
    }
    const { id } = await params;
    const job = await db.job.findFirst({
      where: { id, ...jobAccessFilter(access) },
    });

    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    if (!REPAIRABLE_STATES.has(job.state)) {
      return NextResponse.json({
        job: toPublicJob(job),
        repaired: false,
        recommendation: "none",
        reason: `Job state '${job.state}' is not repairable.`,
      });
    }

    // Need SCAD source to repair
    if (!job.scadSource) {
      return NextResponse.json({
        job: toPublicJob(job),
        repaired: false,
        recommendation: "retry",
        reason: "No SCAD source available to repair. Re-process the job instead.",
      });
    }

    // Parse existing validation results
    let validationResults: Array<{
      rule_id: string; rule_name: string; level: string;
      passed: boolean; is_critical: boolean; message: string;
    }> = [];
    try {
      if (job.validationResults) {
        validationResults = JSON.parse(job.validationResults);
      }
    } catch {
      // continue with empty results
    }

    // Parse CAD intent from stored JSON
    let cadIntent: Record<string, unknown> | undefined;
    try {
      if (job.cadIntentJson) {
        cadIntent = JSON.parse(job.cadIntentJson);
      }
    } catch {
      // continue without intent
    }

    // Claim before any model calls; all later writes must still own the run.
    execution = await claimJobExecution(job, "REPAIRING");
    await execution.update({
      where: { id },
      data: {
        state: "REPAIRING",
        executionLogs: appendLog(job.executionLogs, "REPAIRING", "Starting LLM-driven repair..."),
      },
    });

    // Run repair
    const retryRound = (await execution.update({ data: { retryCount: { increment: 1 } } })).retryCount;
    await execution.assertActive();
    const confirmedRequirements = confirmedRequirementContext(await readRequirementContract(id, job.inputRequest));
    const { generationResult: repaired, repairMeta } = await runRepair({
      originalRequest: job.inputRequest,
      confirmedRequirementsContext: confirmedRequirements?.text,
      partFamily: job.partFamily || "unknown",
      currentScadCode: job.scadSource,
      validationResults: validationResults as Parameters<typeof runRepair>[0]["validationResults"],
      cadIntent: cadIntent as Parameters<typeof runRepair>[0]["cadIntent"],
      requestedModel: job.modelId,
    });

    const sanitized = sanitizeGeneratedScadSource(repaired.scad_source);

    // Try re-rendering
    let renderSucceeded = false;
    let stlPath: string | null = null;
    let pngPath: string | null = null;
    let renderLog: import("@/lib/harness/types").RenderLog | null = null;
    let stlFilePath: string | null = null;
    let pngFilePath: string | null = null;
    let renderedArtifacts: import("@/lib/harness/types").RenderedArtifacts | null = null;

    try {
      const artifacts = await renderScadArtifacts(id, sanitized, undefined, execution.assertActive);
      clearValidationCache();
      renderedArtifacts = artifacts;
      stlPath = artifacts.stlPath;
      pngPath = artifacts.pngPath;
      stlFilePath = artifacts.stlFilePath;
      pngFilePath = artifacts.pngFilePath;
      renderLog = artifacts.renderLog;
      renderSucceeded = true;
    } catch (renderError) {
      if (renderError instanceof JobExecutionStopped) throw renderError;
      const errMsg = renderError instanceof Error ? renderError.message : "Unknown render error";
      const quality = buildJobQuality({
        state: "GEOMETRY_FAILED",
        scadSource: sanitized,
        stlPath: null,
        pngPath: null,
        validationResults: [],
      });
      await execution.update({
        where: { id },
        data: {
          state: "GEOMETRY_FAILED",
          scadSource: sanitized,
          stlPath: null,
          pngPath: null,
          renderLog: JSON.stringify(buildRenderFailureLog(0, [errMsg])),
          repairRound: retryRound,
          qualityScore: quality.qualityScore,
          validationReportJson: quality.validationReportJson,
          executionLogs: appendLog(
            job.executionLogs,
            "GEOMETRY_FAILED",
            `Repair succeeded but re-render failed: ${errMsg}`
          ),
        },
      });
      return NextResponse.json({
        job: toPublicJobOrNull(await db.job.findUnique({ where: { id } })),
        repaired: false,
        recommendation: "retry",
        reason: `Repair generated valid SCAD but OpenSCAD render failed: ${errMsg}`,
      });
    }

    // Re-validate using artifacts from the render above
    let revalidationResults: import("@/lib/mesh-validator").ValidationResult[] = [];
    if (renderSucceeded && stlFilePath) {
      await execution.assertActive();
      revalidationResults = await validateRenderedArtifacts({
        jobId: id,
        inputRequest: job.inputRequest,
        partFamily: job.partFamily,
        scadSource: sanitized,
        stlFilePath,
        previewImagePath: pngFilePath!,
        wallThickness: 2,
        renderLog,
        validationTargets: cadIntent?.validation_targets as Parameters<typeof validateRenderedArtifacts>[0]["validationTargets"],
      });
      appendMotionEvidence(revalidationResults, { inputRequest: job.inputRequest, intentResult: job.intentResult, scadSource: sanitized });
    }

    const criticalFailures = getCriticalValidationFailures(revalidationResults);
    const decision = evaluateDeliveryDecision({
      validationResults: revalidationResults,
      criticalFailuresOverride: criticalFailures,
    });
    const requiresReview = !decision.deliverable;
    const quality = buildJobQuality({
      state: decision.state,
      scadSource: sanitized,
      stlPath,
      pngPath,
      validationResults: revalidationResults,
    });

    // Store repair history
    const repairEntry = {
      round: retryRound,
      timestamp: new Date().toISOString(),
      repair_summary: repairMeta.repair_summary,
      risk: repairMeta.risk,
      assumptions: repairMeta.assumptions,
      revalidation_passed: !requiresReview,
    };

    let repairHistory: unknown[] = [];
    try {
      if (job.repairHistory) {
        repairHistory = JSON.parse(job.repairHistory);
      }
    } catch { /* use empty */ }
    repairHistory.push(repairEntry);

    if (renderSucceeded && renderedArtifacts) {
      await recordArtifactVersion({
        jobId: id,
        scadSource: sanitized,
        artifacts: renderedArtifacts,
        validationResults: revalidationResults,
        instructionFingerprint: repairMeta.instruction_fingerprint ?? null,
        modelExecution: repairMeta.model_execution ?? null,
      });
    }

    if (requiresReview) {
      await execution.update({
        where: { id },
        data: {
          state: "HUMAN_REVIEW",
          scadSource: sanitized,
          parameterSchema: JSON.stringify(repaired.parameters),
          parameterValues: JSON.stringify(
            repaired.parameters.reduce<Record<string, number | boolean>>((acc, p) => {
              acc[p.key] = p.value;
              return acc;
            }, {})
          ),
          stlPath,
          pngPath,
          renderLog: renderLog ? JSON.stringify(renderLog) : null,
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
            instruction_fingerprint: repairMeta.instruction_fingerprint ?? cadIntent?.instruction_fingerprint ?? null,
            model_execution: repairMeta.model_execution ?? cadIntent?.model_execution ?? null,
          }),
          modelingPlanJson: JSON.stringify(repaired.modeling_plan),
          validationTargetsJson: JSON.stringify(repaired.validation_targets),
          repairRound: retryRound,
          repairHistory: JSON.stringify(repairHistory),
          executionLogs: appendLog(
            job.executionLogs,
            "HUMAN_REVIEW",
            decision.criticalFailures.length > 0
              ? `Repair round ${retryRound} completed but still has critical failures: ${decision.criticalFailures.map((r) => `${r.rule_id}`).join(", ")}`
              : `Repair round ${retryRound} completed; assembly verification requires review (${decision.reviewReasons.join(", ")})`
          ),
        },
      });
      return NextResponse.json({
        job: toPublicJobOrNull(await db.job.findUnique({ where: { id } })),
        repaired: false,
        recommendation: "review",
        reason: "Repair results require review of validation failures or unresolved assembly evidence.",
      });
    }

    // Repair succeeded — complete the same end-to-end delivery path as the pipeline.
    await execution.update({
      where: { id },
      data: {
        state: "DELIVERED",
        scadSource: sanitized,
        parameterSchema: JSON.stringify(repaired.parameters),
        parameterValues: JSON.stringify(
          repaired.parameters.reduce<Record<string, number | boolean>>((acc, p) => {
            acc[p.key] = p.value;
            return acc;
          }, {})
        ),
        stlPath,
        pngPath,
        renderLog: renderLog ? JSON.stringify(renderLog) : null,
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
          instruction_fingerprint: repairMeta.instruction_fingerprint ?? cadIntent?.instruction_fingerprint ?? null,
          model_execution: repairMeta.model_execution ?? cadIntent?.model_execution ?? null,
        }),
        modelingPlanJson: JSON.stringify(repaired.modeling_plan),
        validationTargetsJson: JSON.stringify(repaired.validation_targets),
        repairRound: retryRound,
        repairHistory: JSON.stringify(repairHistory),
        completedAt: new Date(),
        executionLogs: appendLog(
          job.executionLogs,
          "DELIVERED",
          `Repair round ${retryRound} successful — rendered, validated, and delivered`
        ),
      },
    });

    return NextResponse.json({
      job: toPublicJobOrNull(await db.job.findUnique({ where: { id } })),
      repaired: true,
      recommendation: "repaired",
      reason: repairMeta.repair_summary,
    });
  } catch (error) {
    if (error instanceof JobExecutionConflict || error instanceof JobExecutionStopped) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (execution) {
      try {
        await execution.update({ data: {
          state: "HUMAN_REVIEW", completedAt: null,
          validationResults: null, validationReportJson: null, qualityScore: null,
          visualRepairReportJson: null,
        } });
      } catch (recoveryError) {
        if (!(recoveryError instanceof JobExecutionStopped)) console.error("Repair recovery failed", recoveryError);
      }
    }
    console.error("Repair error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: `Failed to repair job: ${message}` }, { status: 500 });
  } finally {
    await execution?.release();
  }
}
