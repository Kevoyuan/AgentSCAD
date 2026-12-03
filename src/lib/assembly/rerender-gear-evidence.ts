import { compareSurfaceCover, findSurfaceDifference } from "../geometry/surface-cover";
import { prepareScadForWasm, renderScadToStlWasm } from "../tools/openscad-wasm-runtime";
import { gearMeshPath, type GearMesh } from "./gear-evidence";
import { translationMatrix } from "./path-and-motion";
import { checkReconstructedMesh } from "./reconstructed-mesh-check";
import { resolveGearReplayBinding } from "./remeasure-gear-evidence";
import { runSourcePoseWithinBudget, SourcePoseDeadlineExceeded } from "./source-pose-budget";
import type { readVerifiedAssemblyBundle } from "./verify-assembly-bundle";

const SURFACE_TOLERANCE_MM = 0.001;
const SAME_COORDINATES = translationMatrix([0, 0, 0]);
const MAX_DIFFERENCE_TESTS = 1_000_000;
type RenderGearPose = (
  source: string, definitions: Record<string, number | string | boolean>, signal?: AbortSignal,
) => Promise<Buffer>;

const renderNativeGearMesh: RenderGearPose = async (source, definitions, signal) => {
  const { renderAssemblyParts } = await import("../tools/assembly-part-renderer");
  const { renderNativeStl } = await import("../tools/scad-renderer");
  const { agentscad_part: selector, ...parameters } = definitions;
  if (typeof selector !== "string") throw new Error("The pose is missing its source selector.");
  const [mesh] = await renderAssemblyParts({
    scadSource: source, parts: [{ partId: "pose", selector }],
    parameters,
    options: { signal }, render: renderNativeStl,
  });
  return mesh.stl;
};

function compareArchivedPose(local: Buffer, posed: Buffer) {
  const input = { local, posed, transform: SAME_COORDINATES, toleranceMm: SURFACE_TOLERANCE_MM };
  const reconstruction = checkReconstructedMesh(input);
  if (reconstruction.status !== "NOT_RUN") {
    return { status: reconstruction.status === "PASS" ? "PASS" as const : "FAIL" as const,
      method: reconstruction.method, renderedSha256: reconstruction.posedSha256, reason: reconstruction.reason,
      reconstruction };
  }

  const cover = compareSurfaceCover({ ...input, refineResiduals: true });
  if (cover.status === "PASS") return { status: cover.status, method: cover.method, renderedSha256: cover.posedSha256,
    reason: cover.reason, cover };
  const witness = findSurfaceDifference({ ...input, maxDistanceTests: MAX_DIFFERENCE_TESTS });
  if (witness.status === "DIFFERENT") return { status: "FAIL" as const, method: witness.method,
    renderedSha256: witness.posedSha256, reason: witness.reason, witness };
  return { status: "NOT_RUN" as const, method: cover.method, renderedSha256: cover.posedSha256,
    reason: cover.reason, reconstruction, cover, witness };
}

/** Coordinates are compared as archived. In particular, the planetary ring reference stays local. */
export async function rerenderVerifiedGearEvidence(archive: ReturnType<typeof readVerifiedAssemblyBundle>, options: {
  signal?: AbortSignal;
  backend?: "wasm" | "native";
  render?: RenderGearPose;
} = {}) {
  const replay = resolveGearReplayBinding(archive.gearEvidence, archive.spec);
  if (replay.status === "NOT_RUN") return replay;
  const { binding, evidence } = replay;
  const rendererBackend = options.backend ?? "wasm";
  const render = options.render ?? (rendererBackend === "native" ? renderNativeGearMesh : renderScadToStlWasm);
  const comparisons: Array<ReturnType<typeof compareArchivedPose> & {
    inputDeg: GearMesh["inputDeg"];
    instanceId: string;
    selector: string;
    archivePath: string;
    archivedSha256: string;
  }> = [];
  let currentMesh: GearMesh | undefined;
  let interruption: string | undefined;
  try {
    await runSourcePoseWithinBudget(options.signal ?? new AbortController().signal, async signal => {
      const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(archive.files["model.scad"]);
      if (await prepareScadForWasm(source) !== source) {
        throw new Error("Source replay requires a self-contained SCAD source. The local OpenSCAD library is outside the archive.");
      }
      const byInstance = new Map(binding.parts.map(part => [part.partId, part.selector] as const));
      for (const mesh of evidence.meshes) {
        currentMesh = mesh;
        signal.throwIfAborted();
        const selector = mesh.inputDeg === null && "ringLocalSelector" in binding
          ? binding.ringLocalSelector : byInstance.get(mesh.instanceId);
        if (!selector) throw new Error("The archived mesh has no corresponding selector.");
        const archivePath = gearMeshPath(evidence.binding, mesh);
        const rendered = await render(source, {
          [binding.sourceParameter]: mesh.inputDeg ?? 0, agentscad_pose: mesh.inputDeg !== null, agentscad_part: selector,
        }, signal);
        signal.throwIfAborted();
        const compared = compareArchivedPose(Buffer.from(archive.files[archivePath]), rendered);
        signal.throwIfAborted();
        comparisons.push({ inputDeg: mesh.inputDeg, instanceId: mesh.instanceId, selector, archivePath,
          archivedSha256: mesh.stlSha256, ...compared });
      }
    });
  } catch (error) {
    interruption = error instanceof SourcePoseDeadlineExceeded ? "Gear source replay exceeded its 180-second execution budget."
      : error instanceof Error ? error.message : "Unknown gear source replay error.";
    if (currentMesh) interruption = gearMeshPath(evidence.binding, currentMesh) + ": " + interruption;
  }
  const matches = comparisons.filter(comparison => comparison.status === "PASS").length;
  const differences = comparisons.filter(comparison => comparison.status === "FAIL").length;
  const unresolved = evidence.meshes.length - matches - differences;
  const status = differences ? "FAIL" : interruption || unresolved ? "NOT_RUN" : "PASS";
  return {
    status, rendererBackend, recordedRendererBackend: evidence.rendererBackend, toleranceMm: SURFACE_TOLERANCE_MM,
    meshCount: evidence.meshes.length, matches, differences, unresolved, comparisons,
    ...(interruption ? { reason: interruption } : {}),
  };
}
