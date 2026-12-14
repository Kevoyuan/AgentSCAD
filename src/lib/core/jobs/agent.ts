/**
 * job.clarify, job.repair and job.visualRepair.
 *
 * These handlers only translate the operation envelope: the behaviour lives in
 * src/lib/pipeline/job-agent-services.ts, which the HTTP routes and these
 * handlers share.
 */
import {
  AgentScadError,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { headlessOwner, loadDb, requireJob } from "./access";
import type { JobSummary } from "./index";

function summarizeJob(job: {
  id: string; state: string; inputRequest: string; modelId: string | null; partFamily: string | null;
  retryCount: number; maxRetries: number; repairRound: number; llmCallCount: number;
  scadSource: string | null; stlPath: string | null; pngPath: string | null;
  createdAt: Date; updatedAt: Date; completedAt: Date | null;
}): JobSummary {
  return {
    id: job.id,
    state: job.state,
    inputRequest: job.inputRequest,
    modelId: job.modelId,
    partFamily: job.partFamily,
    retryCount: job.retryCount,
    maxRetries: job.maxRetries,
    repairRound: job.repairRound,
    llmCallCount: job.llmCallCount,
    hasScadSource: Boolean(job.scadSource),
    stlPath: job.stlPath,
    pngPath: job.pngPath,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    completedAt: job.completedAt ? job.completedAt.toISOString() : null,
  };
}

function mapServiceError(error: unknown): never {
  const candidate = error as { name?: string; code?: string; message?: string; details?: Record<string, unknown> };
  if (candidate?.name === "JobServiceError") {
    throw new AgentScadError({
      code: candidate.code === "CONFLICT" ? "CONFLICT" : "INVALID_INPUT",
      stage: "job",
      message: candidate.message ?? "The job operation failed.",
      recoverable: true,
      ...(candidate.details ? { details: candidate.details } : {}),
    });
  }
  throw error;
}

export interface JobClarifyResult {
  job: JobSummary;
  selected: { id: string; label: string };
  note: string;
}

export async function jobClarifyHandler(
  input: OperationInput<"job.clarify">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobClarifyResult>> {
  const db = await loadDb();
  await requireJob(db, ctx, input.jobId, "job");
  const { resolveJobClarification } = await import("@/lib/pipeline/job-agent-services");
  try {
    const outcome = await resolveJobClarification(input.jobId, input.answer, {
      browserSessionId: headlessOwner(ctx),
    });
    return {
      result: {
        job: summarizeJob(outcome.job),
        selected: { id: outcome.selected.id, label: outcome.selected.label },
        note: "The clarification is resolved and the job is back in NEW; run job.process to continue.",
      },
      backend: "none",
    };
  } catch (error) {
    return mapServiceError(error);
  }
}

export interface JobRepairResult {
  job: JobSummary;
  repaired: boolean;
  recommendation: string;
  reason: string;
  round: number | null;
}

export async function jobRepairHandler(
  input: OperationInput<"job.repair">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobRepairResult>> {
  const db = await loadDb();
  const current = await requireJob(db, ctx, input.jobId, "job");
  if (input.source || input.sourcePath) {
    const { applyHostRevision } = await import("./host");
    const updated = await applyHostRevision(current, input, ctx);
    if (updated) return {
      result: {
        job: summarizeJob(updated), repaired: updated.state === "DELIVERED",
        reason: "Host-supplied source rebuilt with local checks.", recommendation: "Review the rebuilt artifacts", round: null,
      },
      llmCalls: 0, warnings: ["No independent visual assessment was run. Review the rebuilt preview."],
    };
  }
  const { repairJob } = await import("@/lib/pipeline/job-agent-services");
  try {
    const outcome = await repairJob(input.jobId, { browserSessionId: headlessOwner(ctx) }, {
      ...(input.maxRepairs === undefined ? {} : { maxRepairs: input.maxRepairs }),
    });
    return {
      result: {
        job: summarizeJob(outcome.job),
        repaired: outcome.repaired,
        recommendation: outcome.recommendation,
        reason: outcome.reason,
        round: outcome.round,
      },
      backend: "none",
      ...(outcome.repaired ? {} : { warnings: ["The repair did not reach DELIVERED; the job needs review or another attempt."] }),
    };
  } catch (error) {
    return mapServiceError(error);
  }
}

export interface JobVisualRepairResult {
  job: JobSummary;
  repaired: boolean;
  repairSummary: string;
  reason: string;
  visualReport: unknown;
}

export async function jobVisualRepairHandler(
  input: OperationInput<"job.visualRepair">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobVisualRepairResult>> {
  const db = await loadDb();
  const current = await requireJob(db, ctx, input.jobId, "job");
  if (input.source || input.sourcePath) {
    const { applyHostRevision } = await import("./host");
    const updated = await applyHostRevision(current, input, ctx);
    if (updated) return {
      result: {
        job: summarizeJob(updated), repaired: updated.state === "DELIVERED",
        reason: "Host-supplied source rebuilt with local checks.", repairSummary: "Host revision", visualReport: null,
      },
      llmCalls: 0, warnings: ["No independent visual assessment was run. Review the rebuilt preview."],
    };
  }
  const { visualRepairJob } = await import("@/lib/pipeline/job-agent-services");
  try {
    const outcome = await visualRepairJob(input.jobId, { browserSessionId: headlessOwner(ctx) });
    return {
      result: {
        job: summarizeJob(outcome.job),
        repaired: outcome.repaired,
        repairSummary: outcome.repairSummary,
        reason: outcome.reason,
        visualReport: outcome.visualReport,
      },
      backend: "none",
    };
  } catch (error) {
    return mapServiceError(error);
  }
}
