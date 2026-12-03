import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { readAssemblySpecification } from "@/lib/pipeline/assembly-spec-record";
import { readRequirementContract } from "@/lib/requirements/requirement-contract-record";
import { AssemblyIdentityError, buildAssemblyBundle } from "@/lib/assembly/assembly-bundle";
import { summarizeAssemblyEvidence } from "@/lib/assembly/assembly-evidence-report";
import { parseAssemblyEvidenceMode, requiresContinuousTranslation } from "@/lib/assembly/evidence-mode";
import {
  assemblyEvidenceCheckerVersion,
  evidenceSnapshotStanding,
  MAX_EVIDENCE_REPLAY_ARCHIVE_BYTES,
  appendEvidenceSnapshot, createEvidenceSnapshot, fingerprintRequirementState, InvalidEvidenceCursor,
  readEvidenceReplayArchive, readEvidenceSnapshot, readEvidenceSnapshots,
} from "@/lib/assembly/evidence-snapshot-record";
import { AssemblyExportRejection, lockAssemblyExport } from "@/lib/pipeline/assembly-export-guard";
import { JobExecutionConflict, JobExecutionStopped } from "@/lib/pipeline/job-execution";

export const maxDuration = 300;
type Context = { params: Promise<{ id: string }> };
const SHA = /^[0-9a-f]{64}$/;

/** Serve the original bytes for an explicit replay without recording a part export. */
async function replaySnapshot(request: NextRequest, jobId: string, id: string, query: URLSearchParams) {
  const sourceSha256 = query.get("sourceSha256");
  const specSha256 = query.get("specSha256");
  if (id.length > 200 || !sourceSha256 || !SHA.test(sourceSha256) || !specSha256 || !SHA.test(specSha256)) {
    return NextResponse.json({ error: "Valid snapshot, source and specification required" }, { status: 400 });
  }
  const lease = await lockAssemblyExport({ request, jobId, sourceSha256, specSha256 });
  try {
    const snapshot = await readEvidenceSnapshot(jobId, id);
    if (!snapshot || !evidenceSnapshotStanding(snapshot, {
      sourceSha256, specificationSha256: specSha256,
      checkerVersion: [
        assemblyEvidenceCheckerVersion("sampled"),
        assemblyEvidenceCheckerVersion("continuous-translation"),
      ],
      requirementFingerprint: fingerprintRequirementState(lease.requirements),
      isDelivered: true,
    }).bindingCurrent) return NextResponse.json({ error: "Collision evidence changed" }, { status: 409 });
    const archive = await readEvidenceReplayArchive(jobId, id, snapshot);
    if (!archive) return NextResponse.json({ error: "Original replay archive is unavailable" }, { status: 404 });
    await lease.verifyUnchanged();
    return new NextResponse(new Uint8Array(archive), { headers: {
      "Content-Type": "application/zip", "Cache-Control": "no-store",
      "X-AgentSCAD-Bundle-SHA256": snapshot.report.archiveSha256,
    } });
  } finally {
    await lease.stop();
  }
}

/** Read only bounded saved history; never rerender implicitly or reuse an old PASS. */
export async function GET(request: NextRequest, { params }: Context) {
  try {
    const search = new URL(request.url).searchParams;
    const replayId = search.get("replaySnapshotId");
    if (replayId) return await replaySnapshot(request, (await params).id, replayId, search);
    const access = await getJobAccessScope(request);
    if (!access) return NextResponse.json({ error: "Browser session required" }, { status: 401 });
    const { id } = await params;
    const job = await db.job.findFirst({ where: { id, ...jobAccessFilter(access) }, select: { scadSource: true, inputRequest: true, state: true } });
    if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
    const current = await readAssemblySpecification(id, job.scadSource);
    const requirements = await readRequirementContract(id, job.inputRequest);
    const requestedLimit = Number(search.get("limit") ?? "10");
    const beforeId = search.get("cursor") ?? undefined;
    if (beforeId && beforeId.length > 200) return NextResponse.json({ error: "Invalid evidence history cursor" }, { status: 400 });
    const page = await readEvidenceSnapshots(id, {
      sourceSha256: current.currentSourceSha256,
      specificationSha256: current.specSha256,
      requirementFingerprint: fingerprintRequirementState(requirements),
      checkerVersion: [
        assemblyEvidenceCheckerVersion("sampled"),
        assemblyEvidenceCheckerVersion("continuous-translation"),
      ],
      isDelivered: job.state === "DELIVERED",
    }, requestedLimit, beforeId);
    return NextResponse.json(page, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AssemblyExportRejection) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof JobExecutionConflict || error instanceof JobExecutionStopped) return NextResponse.json({ error: "Job changed or is processing" }, { status: 409 });
    if (error instanceof InvalidEvidenceCursor) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("Error reading assembly evidence history", error);
    return NextResponse.json({ error: "Assembly evidence history could not be read" }, { status: 500 });
  }
}

/**
 * An explicit request re-measures server-side and appends a *new immutable*
 * historical row. Never accept a client-submitted PASS/report. The same
 * export lease prevents edits to code, spec or requirements during rendering.
 */
export async function POST(request: NextRequest, { params }: Context) {
  const { id } = await params;
  const query = new URL(request.url).searchParams;
  const sourceSha256 = query.get("sourceSha256");
  const specSha256 = query.get("specSha256");
  const evidenceMode = parseAssemblyEvidenceMode(query.get("evidenceMode"));
  if (!sourceSha256 || !SHA.test(sourceSha256) || !specSha256 || !SHA.test(specSha256)) {
    return NextResponse.json({ error: "Valid source and specification hashes required" }, { status: 400 });
  }
  if (!evidenceMode) {
    return NextResponse.json({ error: "Unknown assembly evidence mode" }, { status: 400 });
  }
  let lease: Awaited<ReturnType<typeof lockAssemblyExport>> | undefined;
  try {
    lease = await lockAssemblyExport({ request, jobId: id, sourceSha256, specSha256 });
    const source = lease.job.scadSource;
    if (!source) throw new AssemblyExportRejection(409, "Job is not in a delivered state");
    if (!lease.spec.parts.some(part => part.source === "generated")) {
      return NextResponse.json({ error: "No generated part meshes are available for inspection" }, { status: 422 });
    }
    let bundle: Awaited<ReturnType<typeof buildAssemblyBundle>>;
    try {
      bundle = await buildAssemblyBundle({
        scadSource: source,
        spec: lease.spec,
        options: { signal: lease.signal },
        modifiedAt: lease.job.updatedAt,
        contractSnapshot: { contract: lease.requirements.contract, request: lease.job.inputRequest },
        contractGate: { evidenceCurrent: lease.requirements.evidenceCurrent, reason: lease.requirements.reason },
        requireContinuousTranslation: requiresContinuousTranslation(evidenceMode),
      });
    } catch (error) {
      if (error instanceof AssemblyIdentityError) {
        return NextResponse.json({ error: error.message }, { status: 422 });
      }
      throw error;
    }
    const report = summarizeAssemblyEvidence(bundle, source);
    const retainReplay = lease.requirements.evidenceCurrent &&
      bundle.zip.length <= MAX_EVIDENCE_REPLAY_ARCHIVE_BYTES &&
      report.disassembly.operations.some(operation => operation.measuredStatus === "FAIL" && operation.path?.blockedAt?.replayFrame);
    const snapshot = createEvidenceSnapshot(report, lease.requirements, undefined, retainReplay);
    await lease.verifyUnchanged();
    const saved = await appendEvidenceSnapshot(id, snapshot, retainReplay ? bundle.zip : undefined);
    // A concurrent edit after the write can only make the appended record
    // historical. Never claim the row is current on a failed final check.
    await lease.verifyUnchanged();
    return NextResponse.json({
      id: saved.id,
      savedAt: saved.createdAt.toISOString(),
      integrity: "PASS",
      bindingCurrent: true,
      snapshot,
    }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AssemblyExportRejection) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof JobExecutionConflict || error instanceof JobExecutionStopped) return NextResponse.json({ error: "Job changed or is processing" }, { status: 409 });
    console.error("Error recording assembly evidence snapshot", error);
    return NextResponse.json({ error: "Assembly evidence snapshot could not be recorded" }, { status: 500 });
  } finally {
    if (lease) await lease.stop();
  }
}
