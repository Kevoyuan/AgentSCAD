import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { loadJobVisualReviewPacket } from "@/lib/repair/load-visual-review-packet";

export const maxDuration = 60;

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * Read-only current-STL visual review sheet. This route makes no model call and
 * does not mutate the job. Hash headers let the browser bind the image to the
 * evidence already stored in a visual-repair report.
 */
export async function GET(request: Request, { params }: RouteParams) {
  const access = await getJobAccessScope(request);
  if (!access) {
    return NextResponse.json({ error: "Browser session required" }, { status: 401 });
  }
  const { id } = await params;
  const job = await db.job.findFirst({ where: { id, ...jobAccessFilter(access) } });
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }

  try {
    const packet = await loadJobVisualReviewPacket(job);
    return new Response(new Uint8Array(packet.png), {
      headers: {
        "Content-Type": "image/png",
        "Content-Disposition": `inline; filename="visual-review-${packet.evidence.sheetSha256.slice(0, 12)}.png"`,
        "Content-Length": String(packet.png.length),
        "Cache-Control": "private, no-store",
        "X-AgentSCAD-Source-SHA256": packet.evidence.sourceSha256,
        "X-AgentSCAD-STL-SHA256": packet.evidence.stlSha256,
        "X-AgentSCAD-Sheet-SHA256": packet.evidence.sheetSha256,
        "X-AgentSCAD-Evidence-SHA256": packet.evidence.evidenceSha256,
        "X-AgentSCAD-Review-Layout": packet.evidence.quadrants.join(","),
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Current STL cannot produce a bounded four-view visual review" },
      { status: 409 },
    );
  }
}
