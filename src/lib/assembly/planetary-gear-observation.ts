import { renderAssemblyParts } from "../tools/assembly-part-renderer";
import type { bindFixedRingPlanetary } from "./planetary-gear-binding";
import type { GearMeshObserver } from "./gear-evidence";
import { measurePlanetaryGearPose, summarizeFixedRingPlanetary } from "./planetary-gear-measurement";

type Binding = NonNullable<ReturnType<typeof bindFixedRingPlanetary>>;
export async function observeFixedRingPlanetary(source: string, binding: Binding, signal: AbortSignal, onMesh?: GearMeshObserver) {
  const [localRing] = await renderAssemblyParts({
    scadSource: source, parts: [{ partId: binding.parts[0].partId, selector: binding.ringLocalSelector }],
    parameters: { [binding.sourceParameter]: 0, agentscad_pose: false }, options: { signal }, cache: false,
  });
  onMesh?.(null, localRing);
  const measurePose = async (inputDeg: number, zeroCarrierAngle: number | null) => {
    const meshes = await renderAssemblyParts({
      scadSource: source, parts: binding.parts,
      parameters: { [binding.sourceParameter]: inputDeg, agentscad_pose: true }, options: { signal }, cache: false,
    });
    signal.throwIfAborted();
    for (const mesh of meshes) onMesh?.(inputDeg, mesh);
    return measurePlanetaryGearPose(binding, inputDeg, localRing.stl, meshes, zeroCarrierAngle);
  };
  const zero = await measurePose(0, null);
  const samples = [zero];
  for (const angle of binding.anglesDeg.filter(angle => angle !== 0)) {
    samples.push(await measurePose(angle, zero.carrierMarker.angleDeg));
  }
  return summarizeFixedRingPlanetary(binding, samples, zero);
}
