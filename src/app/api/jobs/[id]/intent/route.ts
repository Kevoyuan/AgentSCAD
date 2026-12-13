import { NextRequest, NextResponse } from "next/server";

import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { toPublicJob } from "@/lib/public-job";
import { JobServiceError, resolveJobClarification } from "@/lib/pipeline/job-agent-services";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/jobs/[id]/intent
 * Resolve a deterministic intake ambiguity without changing the user's original request.
 *
 * Authorization stays in the HTTP layer: the caller is resolved to a job access
 * scope and handed to the shared service, which filters every read and write
 * with it. The behaviour lives in src/lib/pipeline/job-agent-services.ts.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const access = await getJobAccessScope(request);
    if (!access) {
      return NextResponse.json({ error: "Browser session required" }, { status: 401 });
    }

    const { id } = await params;
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const selectedInterpretationId = body?.selectedInterpretationId;

    const { job } = await resolveJobClarification(
      id,
      typeof selectedInterpretationId === "string" ? selectedInterpretationId : "",
      jobAccessFilter(access),
    );

    return NextResponse.json({ job: toPublicJob(job) });
  } catch (error) {
    if (error instanceof JobServiceError) {
      const status = error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
      return NextResponse.json({ error: error.message }, { status });
    }
    console.error("Error resolving job intent:", error);
    return NextResponse.json({ error: "Failed to resolve job intent" }, { status: 500 });
  }
}
