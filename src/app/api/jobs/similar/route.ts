import { NextRequest, NextResponse } from "next/server";
import { caseFilter } from "./case-filter";
import { db } from "@/lib/db";
import { getJobAccessScope } from "@/lib/job-session";

/**
 * GET /api/jobs/similar
 * Search DELIVERED jobs for similar inputRequests using keyword matching.
 * Query params: recent=1 or q (search query), partFamily (optional filter)
 * Returns top 5 similar jobs with their parameters and part family.
 */
export async function GET(request: NextRequest) {
  try {
    const access = await getJobAccessScope(request);
    if (!access) {
      return NextResponse.json({ error: "Browser session required" }, { status: 401 });
    }
    const { searchParams } = new URL(request.url);
    const where = caseFilter(access, searchParams);
    if (!where) return NextResponse.json({ similar: [] });

    const similarJobs = await db.job.findMany({
      where,
      select: {
        id: true,
        inputRequest: true,
        partFamily: true,
        pngPath: true,
        parameterSchema: true,
        parameterValues: true,
        state: true,
        createdAt: true,
        completedAt: true,
        builderName: true,
        generationPath: true,
      },
      orderBy: [{ createdAt: "desc" }],
      take: 5,
    });

    return NextResponse.json({
      similar: similarJobs.map(({ pngPath, ...job }) => ({ ...job, hasPreview: Boolean(pngPath) })),
    });
  } catch (error) {
    console.error("Error searching similar jobs:", error);
    return NextResponse.json(
      { error: "Failed to search similar jobs" },
      { status: 500 }
    );
  }
}
