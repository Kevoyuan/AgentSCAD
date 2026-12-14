import type { Job } from "@prisma/client";
import { AgentScadError, throwIfAborted, type OperationContext } from "../contracts";
import { hostSource, invalidHost } from "../direct/host-input";

export async function applyHostRevision(
  job: Job,
  input: { source?: string; sourcePath?: string },
  ctx: OperationContext,
) {
  const source = await hostSource(input, ctx);
  if (!source) return;
  throwIfAborted(ctx);
  if (/\b(include|use|import\w*|surface)\b/.test(source.replace(/\/\/[^\n]*/g, ""))) {
    invalidHost("Supply self-contained OpenSCAD without external references.");
  }
  if (job.state === "CANCELLED" || (job.state === "HUMAN_REVIEW" && job.generationPath === "intent_clarification")) {
    throw new AgentScadError({ code:"CONFLICT", stage:"job", message:"Resolve the current job state before applying source.", recoverable:true });
  }
  const { updateJobParameters } = await import("@/lib/pipeline/update-job-parameters");
  return (await updateJobParameters(job, {}, false, source)).job;
}
