import { NextResponse } from "next/server";

import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { JobExecutionConflict, JobExecutionStopped } from "@/lib/pipeline/job-execution";
import { JobServiceError, repairJob } from "@/lib/pipeline/job-agent-services";
import { toPublicJobOrNull } from "@/lib/public-job";

export const maxDuration = 300;

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/jobs/[id]/repair
 *
 * One LLM-driven repair round. Authorization stays in the HTTP layer and is
 * handed to the shared service as a job access scope; the behaviour lives in
 * src/lib/pipeline/job-agent-services.ts, which the headless core shares.
 */
export async function POST(request: Request, { params }: RouteParams) {
  try {
    const access = await getJobAccessScope(request);
    if (!access) {
      return NextResponse.json({ error: "Browser session required" }, { status: 401 });
    }

    const { id } = await params;
    // The budget refusal is a headless-core guard; this route never refused on
    // budget, so it opts out rather than changing existing web behaviour.
    const outcome = await repairJob(id, jobAccessFilter(access), { enforceBudget: false });

    return NextResponse.json({
      job: toPublicJobOrNull(outcome.job),
      repaired: outcome.repaired,
      recommendation: outcome.recommendation,
      reason: outcome.reason,
    });
  } catch (error) {
    if (error instanceof JobServiceError) {
      const status = error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
      return NextResponse.json({ error: error.message }, { status });
    }
    if (error instanceof JobExecutionConflict || error instanceof JobExecutionStopped) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error("Repair error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: `Failed to repair job: ${message}` }, { status: 500 });
  }
}
