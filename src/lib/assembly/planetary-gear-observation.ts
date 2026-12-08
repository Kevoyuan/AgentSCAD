import { defaultNativeRenderConcurrency, renderAssemblyParts } from "../tools/assembly-part-renderer";
import { usesOpenScadWasm } from "../tools/openscad-backend";
import { resolveWasmConcurrency } from "../tools/openscad-wasm-runtime";
import type { bindFixedRingPlanetary } from "./planetary-gear-binding";
import type { GearMeshObserver } from "./gear-evidence";
import { measurePlanetaryGearPose, summarizeFixedRingPlanetary } from "./planetary-gear-measurement";

type Binding = NonNullable<ReturnType<typeof bindFixedRingPlanetary>>;

function resolveRenderBudget(): number {
  if (usesOpenScadWasm()) return resolveWasmConcurrency();
  const configured = Number(process.env.AGENTSCAD_RENDER_CONCURRENCY);
  return Number.isFinite(configured) && configured >= 1
    ? Math.floor(configured)
    : defaultNativeRenderConcurrency();
}

export async function observeFixedRingPlanetary(source: string, binding: Binding, signal: AbortSignal, onMesh?: GearMeshObserver) {
  const [localRing] = await renderAssemblyParts({
    scadSource: source, parts: [{ partId: binding.parts[0].partId, selector: binding.ringLocalSelector }],
    parameters: { [binding.sourceParameter]: 0, agentscad_pose: false }, options: { signal }, cache: false,
  });
  onMesh?.(null, localRing);

  const measurePose = async (
    inputDeg: number,
    zeroCarrierAngle: number | null,
    maxConcurrency?: number,
    deferObserver = false,
  ) => {
    const meshes = await renderAssemblyParts({
      scadSource: source, parts: binding.parts,
      parameters: { [binding.sourceParameter]: inputDeg, agentscad_pose: true }, options: { signal }, cache: false,
      ...(maxConcurrency ? { maxConcurrency } : {}),
    });
    signal.throwIfAborted();
    if (!deferObserver) {
      for (const mesh of meshes) onMesh?.(inputDeg, mesh);
    }
    const sample = measurePlanetaryGearPose(binding, inputDeg, localRing.stl, meshes, zeroCarrierAngle);
    return { meshes, sample };
  };

  const zeroOutcome = await measurePose(0, null);
  const zero = zeroOutcome.sample;
  const samples = [zero];
  const remainingAngles = binding.anglesDeg.filter(angle => angle !== 0);

  if (remainingAngles.length > 0) {
    const totalBudget = resolveRenderBudget();
    const poseConcurrency = Math.max(1, Math.min(remainingAngles.length, totalBudget));
    const perPoseConcurrency = Math.max(1, Math.floor(totalBudget / poseConcurrency));
    const outcomes: Array<Awaited<ReturnType<typeof measurePose>>> = new Array(remainingAngles.length);
    let nextIndex = 0;

    const worker = async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= remainingAngles.length) return;
        outcomes[index] = await measurePose(
          remainingAngles[index],
          zero.carrierMarker.angleDeg,
          perPoseConcurrency,
          true,
        );
      }
    };

    await Promise.all(Array.from({ length: poseConcurrency }, () => worker()));
    signal.throwIfAborted();

    for (let i = 0; i < remainingAngles.length; i++) {
      const angle = remainingAngles[i];
      const { meshes, sample } = outcomes[i];
      for (const mesh of meshes) onMesh?.(angle, mesh);
      samples.push(sample);
    }
  }

  return summarizeFixedRingPlanetary(binding, samples, zero);
}
