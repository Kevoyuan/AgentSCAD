import { renderAssemblyParts } from "../tools/assembly-part-renderer";
import type { bindExternalGearPair } from "./gear-pair-binding";
import type { GearMeshObserver } from "./gear-evidence";
import { measureExternalGearPose, summarizeExternalGearPair } from "./gear-pair-measurement";

export async function observeExternalGearPair(
  scadSource: string, binding: NonNullable<ReturnType<typeof bindExternalGearPair>>, signal: AbortSignal,
  onMesh?: GearMeshObserver,
) {
  const samples: ReturnType<typeof measureExternalGearPose>[] = [];
  for (const inputDeg of binding.anglesDeg) {
    signal.throwIfAborted();
    const meshes = await renderAssemblyParts({
      scadSource, parts: binding.parts,
      parameters: { [binding.sourceParameter]: inputDeg, agentscad_pose: true },
      options: { signal },
      // A request-scoped measurement always renders; it never reuses an earlier result.
      cache: false,
    });
    for (const mesh of meshes) onMesh?.(inputDeg, mesh);
    samples.push(measureExternalGearPose(binding, inputDeg, meshes.map(mesh => mesh.stl)));
  }
  return summarizeExternalGearPair(binding, samples);
}
