import { NextRequest, NextResponse } from "next/server";
import { canonicalJson, sha256Hex } from "@/lib/canonical-json";
import {
  CIRCULAR_FEATURE_CHECKER_VERSION, CircularFeatureDatum,
} from "@/lib/geometry/circular-feature-protocol";
import { observeCircularFeature } from "@/lib/geometry/circular-feature-observation";
import {
  AssemblyExportRejection, JobExecutionConflict, JobExecutionStopped, lockAssemblyExport,
} from "@/lib/pipeline/assembly-export-guard";
import { renderAssemblyParts } from "@/lib/tools/assembly-part-renderer";
import { usesOpenScadWasm } from "@/lib/tools/openscad-backend";

export const maxDuration = 300;
type Context = { params: Promise<{ id: string }> };

/** On-demand observation of generated geometry from one current part instance. */
export async function GET(request: NextRequest, { params }: Context) {
  const { id } = await params;
  const query = new URL(request.url).searchParams;
  const sourceSha256 = query.get("sourceSha256");
  const specSha256 = query.get("specSha256");
  const instanceId = query.get("instanceId");
  const datumJson = query.get("datum");
  if (!sourceSha256 || !/^[a-f0-9]{64}$/.test(sourceSha256) ||
      !specSha256 || !/^[a-f0-9]{64}$/.test(specSha256) ||
      !instanceId || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(instanceId) || !datumJson) {
    return NextResponse.json({ error: "Expected sourceSha256, specSha256, instanceId and a JSON datum." }, { status: 400 });
  }
  if (Buffer.byteLength(datumJson) > 4096) {
    return NextResponse.json({ error: "Datum exceeds the 4 KiB limit." }, { status: 413 });
  }
  let datumInput: unknown;
  try { datumInput = JSON.parse(datumJson); }
  catch { return NextResponse.json({ error: "Invalid datum JSON." }, { status: 400 }); }
  const datum = CircularFeatureDatum.safeParse(datumInput);
  if (!datum.success) {
    return NextResponse.json({ error: "Invalid part-local datum.", issues: datum.error.issues }, { status: 422 });
  }

  let lease: Awaited<ReturnType<typeof lockAssemblyExport>> | undefined;
  try {
    lease = await lockAssemblyExport({ request, jobId: id, sourceSha256, specSha256, purpose: "verification" });
    const source = lease.job.scadSource;
    if (!source) throw new AssemblyExportRejection(409, "Job has no current CAD source.");
    const instance = lease.spec.instances.find(candidate => candidate.id === instanceId);
    const part = instance && lease.spec.parts.find(candidate => candidate.id === instance.partId);
    if (!part || part.source !== "generated") {
      return NextResponse.json({ error: "Generated part instance not found." }, { status: 404 });
    }
    if (Buffer.byteLength(source) > 256 * 1024) {
      return NextResponse.json({ error: "Source exceeds the 256 KiB observation limit." }, { status: 422 });
    }
    const rendererBackend = usesOpenScadWasm() ? "wasm" : "native";
    const [mesh] = await renderAssemblyParts({
      scadSource: source,
      parts: [{ partId: part.id, selector: part.selector }],
      parameters: { agentscad_pose: false },
      options: { signal: lease.signal },
      // A request-scoped render stays observable under its lease; it never reuses an earlier result.
      cache: false,
    });
    const observation = observeCircularFeature(mesh.stl, datum.data);
    const binding = {
      jobId: id, sourceSha256, specSha256, instanceId, partId: part.id, selector: part.selector,
      contractSha256: lease.requirements.contractSha256,
      confirmedContractSha256: lease.requirements.confirmedContractSha256,
      confirmedRequirementCurrent: lease.requirements.evidenceCurrent,
      contractRevision: lease.requirements.revision,
      checkerVersion: CIRCULAR_FEATURE_CHECKER_VERSION,
      rendererBackend,
      meshSha256: mesh.sha256,
      datum: datum.data,
    };
    await lease.verifyUnchanged();
    return NextResponse.json({
      schemaVersion: 1,
      binding,
      bindingSha256: sha256Hex(canonicalJson(binding)),
      observation,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AssemblyExportRejection) return NextResponse.json({ error: error.message }, { status: error.status });
    if (lease?.signal.aborted || error instanceof JobExecutionConflict || error instanceof JobExecutionStopped) {
      return NextResponse.json({ error: "Job changed or is processing." }, { status: 409 });
    }
    console.error("Circular feature observation failed", error);
    return NextResponse.json({ error: "Circular feature observation failed." }, { status: 500 });
  } finally {
    if (lease) await lease.stop();
  }
}
