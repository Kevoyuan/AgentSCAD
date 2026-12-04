import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  AssemblyExportRejection,
  lockAssemblyExport,
} from "@/lib/pipeline/assembly-export-guard";
import { JobExecutionConflict, JobExecutionStopped } from "@/lib/pipeline/job-execution";
import { renderAssemblyParts } from "@/lib/tools/assembly-part-renderer";
import { checkSampledToolAccess } from "@/lib/assembly/tool-access";

import { db } from "@/lib/db";
import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { readAssemblySpecification } from "@/lib/pipeline/assembly-spec-record";
import { readRequirementContract } from "@/lib/requirements/requirement-contract-record";
import { fingerprintRequirementState } from "@/lib/assembly/evidence-snapshot-record";
import {
  appendToolAccessEvidence, createToolAccessEvidence, readToolAccessEvidenceHistory,
} from "@/lib/assembly/tool-access-record";

export const maxDuration = 180;
const SHA = z.string().regex(/^[a-f0-9]{64}$/);
const Body = z.object({
  sourceSha256: SHA,
  specSha256: SHA,
  confirmedDeclaration: z.literal(true),
}).strict();
const MAX_BODY_BYTES = 2 * 1024;
const TOOL_ACCESS_BUDGET_MS = 120_000;

type Context = { params: Promise<{ id: string }> };

class ToolAccessBudgetExceeded extends Error {}

async function boundedJson(request: NextRequest) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    throw new AssemblyExportRejection(413, "Tool-access request exceeds the 2 KiB limit.");
  }
  if (!request.body) throw new AssemblyExportRejection(400, "JSON request body is required.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        throw new AssemblyExportRejection(413, "Tool-access request exceeds the 2 KiB limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new AssemblyExportRejection(400, "Tool-access request must be valid UTF-8 JSON.");
  }
}

async function withinDeadline<T>(
  leaseSignal: AbortSignal,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (leaseSignal.aborted) throw new JobExecutionStopped();
  const controller = new AbortController();
  let timedOut = false;
  const started = performance.now();
  const onLeaseAbort = () => controller.abort(leaseSignal.reason);
  leaseSignal.addEventListener("abort", onLeaseAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new ToolAccessBudgetExceeded());
  }, TOOL_ACCESS_BUDGET_MS);
  try {
    const result = await task(controller.signal);
    if (leaseSignal.aborted) throw new JobExecutionStopped();
    if (timedOut || performance.now() - started >= TOOL_ACCESS_BUDGET_MS) {
      throw new ToolAccessBudgetExceeded();
    }
    return result;
  } catch (error) {
    if (leaseSignal.aborted) throw new JobExecutionStopped();
    if (timedOut || performance.now() - started >= TOOL_ACCESS_BUDGET_MS) {
      throw new ToolAccessBudgetExceeded();
    }
    throw error;
  } finally {
    clearTimeout(timer);
    leaseSignal.removeEventListener("abort", onLeaseAbort);
  }
}

export async function GET(request: NextRequest, { params }: Context) {
  try {
    const access = await getJobAccessScope(request);
    if (!access) return NextResponse.json({ error: "Browser session required" }, { status: 401 });
    const { id } = await params;
    const job = await db.job.findFirst({
      where: { id, ...jobAccessFilter(access) },
      select: { state: true, scadSource: true, inputRequest: true },
    });
    if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
    const current = await readAssemblySpecification(id, job.scadSource);
    const requirements = await readRequirementContract(id, job.inputRequest);
    const entries = await readToolAccessEvidenceHistory(id, {
      sourceSha256: current.currentSourceSha256,
      specSha256: current.stale ? null : current.specSha256,
      contractSha256: requirements.contractSha256,
      requirementFingerprint: fingerprintRequirementState(requirements),
      isDelivered: job.state === "DELIVERED",
    });
    return NextResponse.json({ entries }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Error reading tool-access history", error);
    return NextResponse.json({ error: "Tool-access history could not be read." }, { status: 500 });
  }
}

/**
 * Explicitly runs the current declaration's sampled cylindrical-tool probes.
 * This is a geometric reachability observation, not continuous motion, force,
 * tool-access calibration or physical approval.
 */
export async function POST(request: NextRequest, { params }: Context) {
  const { id } = await params;
  let lease: Awaited<ReturnType<typeof lockAssemblyExport>> | undefined;
  try {
    const parsedBody = Body.safeParse(await boundedJson(request));
    if (!parsedBody.success) {
      return NextResponse.json(
        { error: "Current source/specification hashes and explicit declaration confirmation are required." },
        { status: 422 },
      );
    }
    const { sourceSha256, specSha256 } = parsedBody.data;
    lease = await lockAssemblyExport({
      request,
      jobId: id,
      sourceSha256,
      specSha256,
      purpose: "verification",
    });
    const declaration = lease.spec.toolAccess;
    if (!declaration) {
      return NextResponse.json(
        { error: "This assembly declaration has no tool-access contract." },
        { status: 422 },
      );
    }
    if (!lease.job.scadSource) throw new AssemblyExportRejection(409, "Delivered CAD source is missing.");
    const placedPartIds = new Set(lease.spec.instances.map(instance => instance.partId));
    const generated = lease.spec.parts.filter(part =>
      part.source === "generated" && placedPartIds.has(part.id)
    );
    const generatedIds = new Set(generated.map(part => part.id));
    if (lease.spec.instances.length < 2 || lease.spec.instances.length > 20 ||
        lease.spec.instances.some(instance => !generatedIds.has(instance.partId))) {
      return NextResponse.json(
        { error: "Tool access requires 2–20 complete generated instances and no unmodeled purchased instance." },
        { status: 422 },
      );
    }
    const { report, measuredParts, rendered } = await withinDeadline(lease.signal, async signal => {
      const rendered = await renderAssemblyParts({
        scadSource: lease!.job.scadSource!,
        parameters: { agentscad_pose: false },
        parts: generated.map(part => ({ partId: part.id, selector: part.selector })),
        options: { signal },
        // A request-scoped render stays observable under its lease; it never reuses an earlier result.
        cache: false,
      });
      const byPart = new Map(rendered.map(part => [part.partId, part.stl]));
      const instances = lease!.spec.instances.map(instance => {
        const stl = byPart.get(instance.partId);
        if (!stl) throw new Error(`Generated mesh is missing for instance ${instance.id}.`);
        return {
          instanceId: instance.id,
          partId: instance.partId,
          transform: instance.transform,
          stl,
        };
      });
      return {
        report: checkSampledToolAccess({ declaration, instances, signal }),
        rendered,
        measuredParts: rendered.map(({ partId, sha256 }) => ({ partId, stlSha256: sha256 })),
      };
    });
    const limitations = "Only the declared finite cylindrical-tool samples were tested against the current generated meshes. The result does not prove a continuous path, hand or tool clearance, approach force, reachable torque, manufacturing tolerance, physical assembly or user acceptance.";
    const evidence = createToolAccessEvidence({
      report, measuredParts, sourceSha256, specSha256, requirements: lease.requirements, limitations,
    });
    await lease.verifyUnchanged();
    const saved = await appendToolAccessEvidence(id, evidence, rendered);
    await lease.verifyUnchanged();
    return NextResponse.json({
      ...report,
      evidenceSha256: evidence.evidenceSha256,
      savedAt: saved.createdAt.toISOString(),
      sourceSha256,
      specSha256,
      contractSha256: lease.requirements.contractSha256,
      confirmedRequirementCurrent: lease.requirements.evidenceCurrent,
      productMotionApproval: "NOT_RUN",
      physicalFunctionApproval: "NOT_RUN",
      limitations,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof ToolAccessBudgetExceeded) {
      return NextResponse.json(
        { error: "The sampled tool-access check exceeded its 120-second execution budget. No result was approved." },
        { status: 503, headers: { "Retry-After": "30" } },
      );
    }
    if (error instanceof AssemblyExportRejection) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof JobExecutionConflict || error instanceof JobExecutionStopped) {
      return NextResponse.json({ error: "Job changed or is processing" }, { status: 409 });
    }
    console.error("Tool-access inspection failed", error);
    return NextResponse.json(
      { error: "Sampled tool-access inspection could not be completed." },
      { status: 500 },
    );
  } finally {
    if (lease) await lease.stop();
  }
}
