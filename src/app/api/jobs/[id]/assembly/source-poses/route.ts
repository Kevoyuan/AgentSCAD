import { bindExternalGearPair, GEAR_PAIR_CHECKER_VERSION } from "@/lib/assembly/gear-pair-binding";
import { observeExternalGearPair } from "@/lib/assembly/gear-pair-observation";
import { bindFixedRingPlanetary, PLANETARY_GEAR_CHECKER_VERSION } from "@/lib/assembly/planetary-gear-binding";
import { observeFixedRingPlanetary } from "@/lib/assembly/planetary-gear-observation";
import { NextRequest, NextResponse } from "next/server";
import { strToU8, zipSync, type Zippable } from "fflate";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "@/lib/canonical-json";
import { observeSourcePoses } from "@/lib/assembly/source-pose-observer";
import { SOURCE_POSE_CHECKER_VERSION } from "@/lib/assembly/source-pose-version";
import { usesOpenScadWasm } from "@/lib/tools/openscad-backend";
import { runSourcePoseWithinBudget, SourcePoseDeadlineExceeded, SourcePoseLeaseAborted } from "@/lib/assembly/source-pose-budget";
import {
  bindSliderCrankSourcePoseJobRequest,
  bindSourcePoseJobRequest,
  InvalidSourcePoseJobRequest,
  MAX_SLIDER_CRANK_EVIDENCE_BYTES,
  MAX_SLIDER_CRANK_REPLAY_BYTES,
  SLIDER_CRANK_EVIDENCE_ID,
  SLIDER_CRANK_PENDING_FIELD,
  SLIDER_CRANK_PENDING_REPLAY_FIELD,
  SLIDER_CRANK_EVIDENCE_FIELD,
  SLIDER_CRANK_EVIDENCE_REPLAY_FIELD,
  SLIDER_CRANK_PENDING_ID,
  parseSliderCrankEvidence,
  sliderCrankBindingSha256,
  sliderCrankDeclarationSha256,
  sliderCrankEvidenceStanding,
  type SliderCrankEvidence,
  type SliderCrankEvidenceContext,
} from "@/lib/assembly/source-pose-job-request";
import type { AssemblySpec } from "@/lib/assembly/assembly-spec";
import { AssemblyIdentityError } from "@/lib/assembly/assembly-bundle";
import { AssemblyExportRejection, lockAssemblyExport } from "@/lib/pipeline/assembly-export-guard";
import { JobExecutionConflict, JobExecutionStopped } from "@/lib/pipeline/job-execution";
import { verifySourcePoses, type SourcePoseArtifact } from "@/lib/tools/source-pose-verification";
import { db } from "@/lib/db";
import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { readAssemblySpecification } from "@/lib/pipeline/assembly-spec-record";
import { readRequirementContract } from "@/lib/requirements/requirement-contract-record";
import { fingerprintRequirementState } from "@/lib/assembly/evidence-snapshot-record";
import { appendGearEvidence, collectGearMeshes, readGearEvidenceHistory, summarizeGearEvidence } from "@/lib/assembly/gear-evidence-record";

export const maxDuration = 300;
type Context = { params: Promise<{ id: string }> };
const MAX_REQUEST_BYTES = 4096;
const MAX_REPLAY_MESH_BYTES = 8 * 1024 * 1024;

/**
 * Scoped `JobVersion` records for the nine-pose slider-crank result.
 *
 * A run writes at most one *pending* draft per job (never listed as saved
 * history). Saving copies that server-measured draft into an immutable saved
 * row. The browser only ever names a server-generated identifier plus the
 * current source/specification hashes; it never submits report bytes.
 */
const SLIDER_CRANK_PAGE_SIZE = 10;
const MAX_STORED_REPLAY_BASE64 = Math.ceil(MAX_SLIDER_CRANK_REPLAY_BYTES / 3) * 4 + 1024;
const NO_STORE = { "Cache-Control": "no-store" };
const SLIDER_CRANK_LIMITATIONS = "Nine declared source inputs compare independently rendered part surfaces with analytic slider-crank rigid poses at one discrete angle each. The protocol does not prove continuous source behavior, joint clearance, load capacity, manufacturing tolerance or physical function. The declared source-input semantics remain independently unverified.";

function sliderCrankStandingContext(input: {
  sourceSha256: string | null;
  specSha256: string | null;
  contractSha256: string;
  requirementFingerprint: string;
  declarationSha256: string | null;
  isDelivered: boolean;
}): SliderCrankEvidenceContext {
  return {
    ...input,
    checkerVersion: SOURCE_POSE_CHECKER_VERSION,
    rendererBackend: usesOpenScadWasm() ? "wasm" : "native",
  };
}

/** Re-derives the declaration from the current source/spec; null when it no longer binds. */
function currentSliderCrankDeclaration(
  spec: AssemblySpec | null, scadSource: string | null, sourceSha256: string | null, specSha256: string | null,
) {
  if (!spec || !scadSource || !sourceSha256 || !specSha256) return null;
  try {
    return sliderCrankDeclarationSha256(bindSliderCrankSourcePoseJobRequest({
      raw: { kind: "slider-crank", sourceSha256, specSha256, sampleCount: 9, confirmedBinding: true },
      spec, scadSource,
    }).binding);
  } catch {
    return null;
  }
}

function parseStoredSliderCrankRecord(row: { id: string; createdAt: Date; newValue: string | null } | null) {
  if (!row?.newValue || row.newValue.length > MAX_SLIDER_CRANK_EVIDENCE_BYTES) return null;
  try { return parseSliderCrankEvidence(JSON.parse(row.newValue)); } catch { return null; }
}

async function readSliderCrankReplay(jobId: string, id: string, field: string, evidence: SliderCrankEvidence) {
  if (!evidence.replayArchive) return null;
  const row = await db.jobVersion.findFirst({ where: { id: id + ":replay", jobId, field }, select: { newValue: true } });
  if (!row?.newValue || row.newValue.length > MAX_STORED_REPLAY_BASE64) return null;
  const archive = Buffer.from(row.newValue, "base64");
  return archive.length === evidence.replayArchive.byteLength &&
    createHash("sha256").update(archive).digest("hex") === evidence.replayArchive.sha256 ? archive : null;
}

async function writeSliderCrankPending(jobId: string, evidence: SliderCrankEvidence, archive: Buffer | null) {
  const id = "slider-crank-pending:" + randomUUID();
  await db.$transaction(async tx => {
    // At most one current draft per job; a draft is never readable as history.
    await tx.jobVersion.deleteMany({
      where: { jobId, field: { in: [SLIDER_CRANK_PENDING_FIELD, SLIDER_CRANK_PENDING_REPLAY_FIELD] } },
    });
    await tx.jobVersion.create({
      data: { id, jobId, field: SLIDER_CRANK_PENDING_FIELD, changedBy: "system", newValue: JSON.stringify(evidence) },
    });
    if (archive) await tx.jobVersion.create({
      data: { id: id + ":replay", jobId, field: SLIDER_CRANK_PENDING_REPLAY_FIELD, changedBy: "system", newValue: archive.toString("base64") },
    });
  });
  return id;
}

async function saveSliderCrankPending(jobId: string, evidence: SliderCrankEvidence, archive: Buffer | null) {
  const id = "slider-crank-evidence:" + randomUUID();
  const row = await db.$transaction(async tx => {
    await tx.jobVersion.deleteMany({
      where: { jobId, field: { in: [SLIDER_CRANK_PENDING_FIELD, SLIDER_CRANK_PENDING_REPLAY_FIELD] } },
    });
    const created = await tx.jobVersion.create({
      data: { id, jobId, field: SLIDER_CRANK_EVIDENCE_FIELD, changedBy: "system", newValue: JSON.stringify(evidence) },
      select: { id: true, createdAt: true },
    });
    if (archive) await tx.jobVersion.create({
      data: { id: id + ":replay", jobId, field: SLIDER_CRANK_EVIDENCE_REPLAY_FIELD, changedBy: "system", newValue: archive.toString("base64") },
    });
    return created;
  });
  return { id: row.id, savedAt: row.createdAt.toISOString() };
}

/** One shape for a freshly measured run and for a reopened saved result. */
function sliderCrankResultView(evidence: SliderCrankEvidence, archive: Buffer | null) {
  return {
    schemaVersion: 2 as const,
    mode: "slider-crank" as const,
    sourceSha256: evidence.sourceSha256,
    specSha256: evidence.specSha256,
    contractSha256: evidence.contractSha256,
    checkerVersion: evidence.checkerVersion,
    rendererBackend: evidence.rendererBackend,
    confirmedRequirementCurrent: evidence.confirmedRequirementCurrent,
    bindingSha256: evidence.bindingSha256,
    declarationSha256: evidence.declarationSha256,
    evidenceSha256: evidence.evidenceSha256,
    replayArchive: archive && evidence.replayArchive
      ? { sha256: evidence.replayArchive.sha256, base64: archive.toString("base64") }
      : null,
    binding: evidence.binding,
    report: evidence.report,
    productMotionApproval: "NOT_RUN" as const,
    physicalFunctionApproval: "NOT_RUN" as const,
    limitations: evidence.limitations,
  };
}

async function readSliderCrankSaved(
  request: NextRequest,
  jobId: string,
  job: { state: string; scadSource: string | null; inputRequest: string },
  assembly: Awaited<ReturnType<typeof readAssemblySpecification>>,
  requirements: Awaited<ReturnType<typeof readRequirementContract>>,
) {
  const context = sliderCrankStandingContext({
    sourceSha256: assembly.currentSourceSha256,
    specSha256: assembly.stale ? null : assembly.specSha256,
    contractSha256: requirements.contractSha256,
    requirementFingerprint: fingerprintRequirementState(requirements),
    declarationSha256: assembly.stale ? null : currentSliderCrankDeclaration(
      assembly.spec, job.scadSource, assembly.currentSourceSha256, assembly.specSha256,
    ),
    isDelivered: job.state === "DELIVERED",
  });
  const entryId = request.nextUrl.searchParams.get("entry");
  if (entryId !== null) {
    if (!SLIDER_CRANK_EVIDENCE_ID.test(entryId)) {
      return NextResponse.json({ error: "Invalid saved slider-crank result identifier" }, { status: 400 });
    }
    const row = await db.jobVersion.findFirst({
      where: { id: entryId, jobId, field: SLIDER_CRANK_EVIDENCE_FIELD },
      select: { id: true, createdAt: true, newValue: true },
    });
    if (!row) return NextResponse.json({ error: "Saved slider-crank result not found" }, { status: 404 });
    const evidence = parseStoredSliderCrankRecord(row);
    if (!evidence) {
      return NextResponse.json({
        id: row.id, savedAt: row.createdAt.toISOString(), integrity: "ERROR",
        bindingCurrent: false, reasons: ["Stored slider-crank result failed integrity validation"],
        result: null, replayAvailable: false,
      }, { headers: NO_STORE });
    }
    const archive = await readSliderCrankReplay(jobId, row.id, SLIDER_CRANK_EVIDENCE_REPLAY_FIELD, evidence);
    return NextResponse.json({
      id: row.id, savedAt: row.createdAt.toISOString(), integrity: "PASS",
      ...sliderCrankEvidenceStanding(evidence, context),
      result: sliderCrankResultView(evidence, archive),
      replayAvailable: Boolean(archive),
    }, { headers: NO_STORE });
  }
  const cursor = request.nextUrl.searchParams.get("cursor");
  if (cursor && !SLIDER_CRANK_EVIDENCE_ID.test(cursor)) {
    return NextResponse.json({ error: "Invalid saved slider-crank result cursor" }, { status: 400 });
  }
  const where = { jobId, field: SLIDER_CRANK_EVIDENCE_FIELD };
  if (cursor && !await db.jobVersion.findFirst({ where: { ...where, id: cursor }, select: { id: true } })) {
    return NextResponse.json({ error: "Invalid saved slider-crank result cursor" }, { status: 400 });
  }
  const rows = await db.jobVersion.findMany({
    where, orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    take: SLIDER_CRANK_PAGE_SIZE + 1,
    select: { id: true, createdAt: true, newValue: true },
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const entries = rows.slice(0, SLIDER_CRANK_PAGE_SIZE).map(row => {
    const evidence = parseStoredSliderCrankRecord(row);
    if (!evidence) {
      return {
        id: row.id, savedAt: row.createdAt.toISOString(), integrity: "ERROR" as const,
        bindingCurrent: false, reasons: ["Stored slider-crank result failed integrity validation"], summary: null,
      };
    }
    return {
      id: row.id, savedAt: row.createdAt.toISOString(), integrity: "PASS" as const,
      ...sliderCrankEvidenceStanding(evidence, context),
      summary: {
        status: evidence.report.status, checkedAt: evidence.checkedAt,
        protocolSha256: evidence.protocolSha256, bindingSha256: evidence.bindingSha256,
        evidenceSha256: evidence.evidenceSha256, checkerVersion: evidence.checkerVersion,
        rendererBackend: evidence.rendererBackend, sourceSha256: evidence.sourceSha256,
        specSha256: evidence.specSha256, contractSha256: evidence.contractSha256,
        anglesDeg: evidence.binding.anglesDeg, replayAvailable: evidence.replayArchive !== null,
      },
    };
  });
  return NextResponse.json({
    entries, nextCursor: rows.length > SLIDER_CRANK_PAGE_SIZE ? entries.at(-1)!.id : null,
  }, { headers: NO_STORE });
}

/** Read at most 4 KiB, including when Content-Length is missing or misleading. */
async function boundedBody(request: NextRequest): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && Number(declaredLength) > MAX_REQUEST_BYTES) {
    throw new InvalidSourcePoseJobRequest("Source-pose request exceeds the 4 KiB limit.");
  }
  if (!request.body) throw new InvalidSourcePoseJobRequest("JSON request body required.");
  const reader = request.body.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {});
        throw new InvalidSourcePoseJobRequest("Source-pose request exceeds the 4 KiB limit.");
      }
      chunks.push(part.value);
    }
    const buffer = new Uint8Array(length);
    let position = 0;
    for (const chunk of chunks) { buffer.set(chunk, position); position += chunk.length; }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)); }
    catch { throw new InvalidSourcePoseJobRequest("A valid UTF-8 JSON request is required."); }
  } finally { reader.releaseLock(); }
}

export async function GET(request: NextRequest, { params }: Context) {
  const access = await getJobAccessScope(request);
  if (!access) return NextResponse.json({ error: "Browser session required" }, { status: 401 });
  const { id } = await params;
  try {
    const job = await db.job.findFirst({
      where: { id, ...jobAccessFilter(access) },
      select: { state: true, scadSource: true, inputRequest: true },
    });
    if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
    const [assembly, requirements] = await Promise.all([
      readAssemblySpecification(id, job.scadSource), readRequirementContract(id, job.inputRequest),
    ]);
    if (request.nextUrl.searchParams.get("mode") === "slider-crank") {
      try {
        return await readSliderCrankSaved(request, id, job, assembly, requirements);
      } catch (error) {
        console.error("Error reading saved slider-crank results", error);
        return NextResponse.json({ error: "Saved slider-crank results could not be read." }, { status: 500 });
      }
    }
    const cursor = request.nextUrl.searchParams.get("cursor");
    if (cursor && !/^gear-evidence:[a-f0-9-]{36}$/.test(cursor)) {
      return NextResponse.json({ error: "Invalid gear evidence history cursor" }, { status: 400 });
    }
    const page = await readGearEvidenceHistory(id, {
      sourceSha256: assembly.currentSourceSha256, specSha256: assembly.stale ? null : assembly.specSha256,
      contractSha256: requirements.contractSha256, requirementFingerprint: fingerprintRequirementState(requirements),
      isDelivered: job.state === "DELIVERED",
    }, cursor);
    if (!page) return NextResponse.json({ error: "Invalid gear evidence history cursor" }, { status: 400 });
    const entries = page.entries.map(({ evidence, ...entry }) => ({
      ...entry, evidence: evidence && summarizeGearEvidence(evidence),
    }));
    return NextResponse.json({ entries, nextCursor: page.nextCursor }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Error reading gear evidence history", error);
    return NextResponse.json({ error: "Gear evidence history could not be read." }, { status: 500 });
  }
}

/**
 * Explicit source/pose observation. Completed gear checks append evidence.
 * - session + source/spec/requirements are protected by the existing export lease
 * - raw source parameter binding is user-confirmed, not independently semantic
 * - all world poses are GENERATED SERVER-SIDE from the declared grounded joint
 * - no background evaluation, JobOutcome, export record, or acceptance writes
 * - the measured PASS does NOT promote product motion or physical validation
 */
export async function POST(request: NextRequest, { params }: Context) {
  const { id } = await params;
  let lease: Awaited<ReturnType<typeof lockAssemblyExport>> | undefined;
  try {
    const raw = await boundedBody(request);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new InvalidSourcePoseJobRequest("Expected an object describing a confirmed source-parameter binding.");
    }
    const fields = raw as Record<string, unknown>;
    if (typeof fields.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(fields.sourceSha256) ||
        typeof fields.specSha256 !== "string" || !/^[a-f0-9]{64}$/.test(fields.specSha256)) {
      throw new InvalidSourcePoseJobRequest("Current source and specification hashes are required.");
    }
    lease = await lockAssemblyExport({
      request, jobId: id, sourceSha256: fields.sourceSha256, specSha256: fields.specSha256,
    });
    const source = lease.job.scadSource;
    if (!source) throw new AssemblyExportRejection(409, "Job has no delivered CAD source.");
    const currentSpec = lease.spec;
    if (fields.kind === "external-gear-pair" || fields.kind === "fixed-ring-planetary") {
      const planetary = fields.kind === "fixed-ring-planetary";
      const binding = planetary ? bindFixedRingPlanetary(currentSpec) : bindExternalGearPair(currentSpec);
      if (fields.confirmedBinding !== true || Object.keys(fields).length !== 4 ||
          !binding || Buffer.byteLength(source) > 256 * 1024 ||
          !new RegExp("^[ \t]*" + binding.sourceParameter + "[ \t]*=", "m").test(source)) {
        throw new InvalidSourcePoseJobRequest("A current, explicitly confirmed supported gear declaration and source parameter are required.");
      }
      const collected = collectGearMeshes();
      const report = await runSourcePoseWithinBudget(lease.signal, async signal => {
        const report = "markerBands" in binding
          ? await observeFixedRingPlanetary(source, binding, signal, collected.observe)
          : await observeExternalGearPair(source, binding, signal, collected.observe);
        await lease!.verifyUnchanged();
        return report;
      });
      const evidenceBinding = {
        sourceSha256: fields.sourceSha256, specSha256: fields.specSha256,
        contractSha256: lease.requirements.contractSha256, binding,
        checkerVersion: planetary ? PLANETARY_GEAR_CHECKER_VERSION : GEAR_PAIR_CHECKER_VERSION,
        rendererBackend: usesOpenScadWasm() ? "wasm" as const : "native" as const,
      };
      const bindingSha256 = createHash("sha256").update(canonicalJson(evidenceBinding)).digest("hex");
      const { bytes, meshes, meshRetention } = collected.finish();
      const savedEvidence = await appendGearEvidence(id, {
        schemaVersion: 1, mode: fields.kind, ...evidenceBinding, bindingSha256, report,
        meshes, meshRetention, checkedAt: new Date().toISOString(),
        requirementFingerprint: fingerprintRequirementState(lease.requirements),
        confirmedRequirementCurrent: lease.requirements.evidenceCurrent,
      }, bytes);
      await lease.verifyUnchanged();
      return NextResponse.json({
        mode: fields.kind, schemaVersion: 1, ...evidenceBinding, bindingSha256, report, savedEvidence,
        productMotionApproval: "NOT_RUN", physicalFunctionApproval: "NOT_RUN",
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (fields.kind === "slider-crank" && fields.action === "save") {
      // The browser may name a server-generated measurement and the current
      // hashes. It may not submit a report, poses, transforms or archive bytes.
      // Session, current source/spec, requirement fingerprint and the execution
      // lease were already established above for this request.
      if (Object.keys(fields).length !== 5 || typeof fields.pendingId !== "string" ||
          !SLIDER_CRANK_PENDING_ID.test(fields.pendingId)) {
        throw new InvalidSourcePoseJobRequest("Saving accepts only the server-generated measurement identifier and the current source and specification hashes.");
      }
      const row = await db.jobVersion.findFirst({
        where: { id: fields.pendingId, jobId: id, field: SLIDER_CRANK_PENDING_FIELD },
        select: { id: true, createdAt: true, newValue: true },
      });
      const evidence = parseStoredSliderCrankRecord(row);
      if (!row || !evidence) {
        throw new AssemblyExportRejection(404, "That measurement is no longer pending; run the nine-pose check again.");
      }
      const standing = sliderCrankEvidenceStanding(evidence, sliderCrankStandingContext({
        sourceSha256: fields.sourceSha256,
        specSha256: fields.specSha256,
        contractSha256: lease.requirements.contractSha256,
        requirementFingerprint: fingerprintRequirementState(lease.requirements),
        declarationSha256: currentSliderCrankDeclaration(currentSpec, source, fields.sourceSha256, fields.specSha256),
        isDelivered: lease.job.state === "DELIVERED",
      }));
      if (!standing.bindingCurrent) {
        throw new AssemblyExportRejection(409, "The measured result no longer matches this job: " + standing.reasons.join("; "));
      }
      const archive = await readSliderCrankReplay(id, row.id, SLIDER_CRANK_PENDING_REPLAY_FIELD, evidence);
      if (evidence.replayArchive && !archive) {
        throw new AssemblyExportRejection(409, "The stored replay meshes failed integrity validation.");
      }
      const saved = await saveSliderCrankPending(id, evidence, archive);
      await lease.verifyUnchanged();
      return NextResponse.json({
        saved: {
          id: saved.id, savedAt: saved.savedAt, evidenceSha256: evidence.evidenceSha256,
          bindingSha256: evidence.bindingSha256, replayAvailable: Boolean(archive),
        },
      }, { headers: NO_STORE });
    }
    if ((raw as Record<string, unknown>).kind === "slider-crank") {
      const { binding, request: sliderRequest } = bindSliderCrankSourcePoseJobRequest({ raw, spec: currentSpec, scadSource: source });
      const retained = new Map<string, SourcePoseArtifact>();
      let retainedBytes = 0;
      const { report, replayBuffer } = await runSourcePoseWithinBudget(lease.signal, async (signal) => {
        const measured = await verifySourcePoses({
          ...binding.protocol,
          scadSource: source,
          spec: currentSpec,
          options: { signal },
          onArtifact(artifact) {
            if (artifact.phase !== "manufacturing") return;
            retainedBytes += artifact.stl.length;
            if (retainedBytes > MAX_REPLAY_MESH_BYTES) {
              retained.clear();
              return;
            }
            retained.set(artifact.partId, artifact);
          },
        });
        let replayBuffer: Buffer | null = null;
        if (retained.size === currentSpec.parts.length) {
          const files: Zippable = {};
          const parts = currentSpec.parts.map(part => {
            const fileName = part.id + ".stl";
            const { stl, sha256 } = retained.get(part.id)!;
            files[fileName] = stl;
            return { id: part.id, fileName, artifactSha256: sha256, triangleCount: stl.readUInt32LE(80) };
          });
          files["specification.json"] = strToU8(canonicalJson(currentSpec));
          files["manifest.json"] = strToU8(JSON.stringify({
            sourceSha256: fields.sourceSha256, specificationSha256: fields.specSha256, parts,
          }));
          const archive = Buffer.from(zipSync(files, { level: 0 }));
          // An oversized replay is dropped rather than stored or returned.
          if (archive.length <= MAX_SLIDER_CRANK_REPLAY_BYTES) replayBuffer = archive;
        }
        await lease!.verifyUnchanged();
        return { report: measured, replayBuffer };
      });
      const rendererBackend = usesOpenScadWasm() ? "wasm" as const : "native" as const;
      const replayArchiveSha256 = replayBuffer ? createHash("sha256").update(replayBuffer).digest("hex") : null;
      const bindingSha256 = sliderCrankBindingSha256({
        sourceSha256: fields.sourceSha256,
        specSha256: fields.specSha256,
        contractSha256: lease.requirements.contractSha256,
        checkerVersion: SOURCE_POSE_CHECKER_VERSION,
        rendererBackend,
        connectionId: binding.connectionId,
        sourceParameter: binding.sourceParameter,
        sampleCount: binding.sampleCount,
        anglesDeg: binding.anglesDeg,
        roles: binding.roles,
        crankRadiusMm: binding.crankRadiusMm,
        rodLengthMm: binding.rodLengthMm,
        method: report.method,
        protocolSha256: report.protocolSha256,
        replayArchiveSha256,
      });
      const evidenceData = {
        schemaVersion: 1 as const,
        mode: "slider-crank" as const,
        checkedAt: new Date().toISOString(),
        sourceSha256: fields.sourceSha256,
        specSha256: fields.specSha256,
        contractSha256: lease.requirements.contractSha256,
        requirementFingerprint: fingerprintRequirementState(lease.requirements),
        confirmedRequirementCurrent: lease.requirements.evidenceCurrent,
        checkerVersion: SOURCE_POSE_CHECKER_VERSION,
        rendererBackend,
        bindingSha256,
        declarationSha256: sliderCrankDeclarationSha256(binding),
        method: report.method,
        protocolSha256: report.protocolSha256,
        binding: {
          connectionId: binding.connectionId,
          sourceParameter: binding.sourceParameter,
          sampleCount: 9 as const,
          anglesDeg: binding.anglesDeg,
          motionRange: binding.motionRange,
          roles: binding.roles,
          crankRadiusMm: binding.crankRadiusMm,
          rodLengthMm: binding.rodLengthMm,
          poses: binding.protocol.cases.map((pose, index) => {
            const result = report.results.find(item => item.id === pose.id);
            return {
              id: pose.id,
              angleDeg: binding.anglesDeg[index],
              status: result?.status ?? "NOT_RUN",
              reason: result?.reason ?? "No result was recorded for this pose.",
              transforms: pose.transforms,
            };
          }),
          userConfirmed: true as const,
          independentParameterSemanticsVerified: false as const,
        },
        report: {
          sourceSha256: report.sourceSha256,
          status: report.status,
          protocolSha256: report.protocolSha256,
          method: report.method,
          results: report.results.map(result => ({ id: result.id, status: result.status, reason: result.reason })),
        },
        replayArchive: replayBuffer && replayArchiveSha256
          ? { sha256: replayArchiveSha256, byteLength: replayBuffer.length }
          : null,
        productMotionApproval: "NOT_RUN" as const,
        physicalFunctionApproval: "NOT_RUN" as const,
        limitations: SLIDER_CRANK_LIMITATIONS,
      };
      const evidence = parseSliderCrankEvidence({
        ...evidenceData,
        evidenceSha256: createHash("sha256").update(canonicalJson(evidenceData)).digest("hex"),
      });
      if (!evidence) throw new Error("The measured slider-crank result failed its own integrity validation.");
      // Bounded server-measured draft, written under the same lease.
      const pendingId = sliderRequest.retainForSave ? await writeSliderCrankPending(id, evidence, replayBuffer) : undefined;
      await lease.verifyUnchanged();
      return NextResponse.json({
        ...sliderCrankResultView(evidence, replayBuffer),
        // The freshly measured report keeps every diagnostic the existing UI reads.
        report,
        pendingId,
      }, { headers: NO_STORE });
    }
    const { binding } = bindSourcePoseJobRequest({ raw, spec: lease.spec, scadSource: source });
    const report = await runSourcePoseWithinBudget(lease.signal, async (signal) => {
      const measured = await observeSourcePoses({
        scadSource: source, spec: lease!.spec,
        referenceSelector: "all", samples: binding.samples,
        analyticSweep: {
          movingInstanceId: binding.movingInstanceId,
          axis: binding.axis,
          anglesDeg: binding.samples.map(sample => sample.parameters[binding.sourceParameter]),
        },
        // Narrowed after the strict SHA validation above; these are immutable
        // string values even across the asynchronous observer callback.
        expectedSourceSha256: fields.sourceSha256 as string,
        expectedSpecificationSha256: fields.specSha256 as string,
        options: { signal },
      });
      // The final source/spec/requirements check is part of the same deadline,
      // and a late result cannot be elevated to a completed observation.
      await lease!.verifyUnchanged();
      return measured;
    });
    const bindingSha256 = createHash("sha256").update(canonicalJson({
      sourceSha256: fields.sourceSha256,
      specSha256: fields.specSha256,
      contractSha256: lease.requirements.contractSha256,
      checkerVersion: SOURCE_POSE_CHECKER_VERSION,
      rendererBackend: usesOpenScadWasm() ? "wasm" : "native",
      connectionId: binding.connectionId,
      sourceParameter: binding.sourceParameter,
      movingInstanceId: binding.movingInstanceId,
      rotationDeg: binding.rotationDeg,
      sampleCount: binding.sampleCount,
      samples: binding.samples,
    })).digest("hex");
    return NextResponse.json({
      schemaVersion: 1,
      sourceSha256: fields.sourceSha256, specSha256: fields.specSha256,
      contractSha256: lease.requirements.contractSha256,
      checkerVersion: SOURCE_POSE_CHECKER_VERSION,
      rendererBackend: usesOpenScadWasm() ? "wasm" : "native",
      confirmedRequirementCurrent: lease.requirements.evidenceCurrent,
      bindingSha256,
      binding: {
        connectionId: binding.connectionId,
        sourceParameter: binding.sourceParameter,
        movingInstanceId: binding.movingInstanceId,
        groundedInstanceId: binding.groundedInstanceId,
        rotationDeg: binding.rotationDeg,
        sampleCount: binding.sampleCount,
        maximumSampleAngleGapDeg: binding.maximumSampleAngleGapDeg,
        axis: binding.axis,
        userConfirmed: true,
        independentParameterSemanticsVerified: false,
      },
      report,
      productMotionApproval: "NOT_RUN",
      physicalFunctionApproval: "NOT_RUN",
      limitations: "Only 3–9 independent source-pose surface observations. The optional interval checker certifies or rejects only analytic declared rigid-part motion, not the actual source-variable behavior between rendered frames. The selected source parameter is not independently linked to intended mechanism semantics. Product motion, forces, physical fit and manufacturing approval remain NOT_RUN.",
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof InvalidSourcePoseJobRequest) {
      return NextResponse.json({ error: error.message }, { status: error.message.includes("4 KiB") ? 413 : 422 });
    }
    if (error instanceof AssemblyExportRejection) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof JobExecutionConflict || error instanceof JobExecutionStopped) {
      return NextResponse.json({ error: "Job changed or is processing" }, { status: 409 });
    }
    if (error instanceof AssemblyIdentityError) return NextResponse.json({ error: error.message }, { status: 422 });
    if (error instanceof SourcePoseLeaseAborted) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof SourcePoseDeadlineExceeded) return NextResponse.json({ error: error.message }, { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "30" } });
    console.error("Could not independently inspect source poses", error);
    return NextResponse.json({ error: "Source-pose inspection failed; no motion approval was recorded" }, { status: 500 });
  } finally {
    if (lease) await lease.stop();
  }
}
