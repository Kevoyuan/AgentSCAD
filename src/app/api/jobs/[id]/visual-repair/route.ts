import { NextResponse } from "next/server";

import { db } from "@/lib/db";
import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { isModelMultimodal } from "@/lib/workspace-models";
import { JobExecutionConflict } from "@/lib/pipeline/job-execution";
import { JobServiceError, visualRepairJob } from "@/lib/pipeline/job-agent-services";
import { toPublicJobOrNull } from "@/lib/public-job";

export const maxDuration = 300;

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/jobs/[id]/visual-repair
 *
 * User-triggered visual repair: reviews one four-view contact sheet rendered
 * from the exact STL, escalates once to the four independent views when the
 * finding is not localized, then repairs and re-renders only when the evidence
 * is eligible for repair.
 *
 * The run itself lives in src/lib/pipeline/job-agent-services.ts, which the
 * headless core shares; this route keeps the HTTP concerns: authorization, the
 * vision-capability pre-check (its model catalog is an HTTP-layer module) and
 * the response shape. The service owns the call-count scope.
 */
export async function POST(request: Request, { params }: RouteParams) {
  try {
    const access = await getJobAccessScope(request);
    if (!access) {
      return NextResponse.json({ error: "Browser session required" }, { status: 401 });
    }

    const { id } = await params;
    const job = await db.job.findFirst({
      where: { id, ...jobAccessFilter(access) },
      select: { id: true, modelId: true },
    });
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    // Check if the job's model supports vision
    if (job.modelId && !isModelMultimodal(job.modelId)) {
      return NextResponse.json(
        {
          error: `Model "${job.modelId}" does not support vision. Switch to a vision-capable model (e.g. mimo-v2.5, gpt-5.6, claude-sonnet-5) in job settings before running visual repair.`,
        },
        { status: 400 },
      );
    }

    const outcome = await visualRepairJob(id, jobAccessFilter(access));

    if (outcome.renderFailed) {
      return NextResponse.json({
        job: toPublicJobOrNull(outcome.job),
        repaired: false,
        visualReport: outcome.visualReport,
        error: outcome.reason,
      });
    }

    return NextResponse.json({
      job: toPublicJobOrNull(outcome.job),
      repaired: outcome.repaired,
      visualReport: outcome.visualReport,
      repairSummary: outcome.repairSummary,
    });
  } catch (error) {
    if (error instanceof JobServiceError) {
      const status = error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
      return NextResponse.json({ error: error.message }, { status });
    }
    if (error instanceof JobExecutionConflict) {
      return NextResponse.json(
        { error: "This job is processing. Retry after its current operation finishes." },
        { status: 409 },
      );
    }
    console.error("Visual repair failed", {
      name: error instanceof Error ? error.name : "UnknownError",
    });
    return NextResponse.json(
      { error: "Visual repair unavailable; retry or review the job manually" },
      { status: 500 },
    );
  }
}
