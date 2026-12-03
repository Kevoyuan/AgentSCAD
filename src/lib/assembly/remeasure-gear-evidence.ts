import type { AssemblySpec } from "./assembly-spec";
import { gearMeshPath, type GearEvidence } from "./gear-evidence";
import { bindExternalGearPair, GEAR_PAIR_CHECKER_VERSION } from "./gear-pair-binding";
import { measureExternalGearPose, summarizeExternalGearPair } from "./gear-pair-measurement";
import { bindFixedRingPlanetary, PLANETARY_GEAR_CHECKER_VERSION } from "./planetary-gear-binding";
import { measurePlanetaryGearPose, summarizeFixedRingPlanetary } from "./planetary-gear-measurement";

export class GearRemeasurementMismatch extends Error {
  constructor(readonly field: string) {
    super("Recomputed gear evidence differs at " + field);
  }
}

type Remeasurement = {
  status: "NOT_RUN";
  reason: string;
} | {
  status: "PASS";
  mode: GearEvidence["mode"];
  checkerVersion: string;
  measurementStatus: GearEvidence["report"]["status"];
  inputDeg: number[];
  meshCount: number;
  ratios: Array<{
    instanceId: string;
    status: GearEvidence["report"]["status"];
    assemblyFrameRatio: number | null;
    carrierFrameRatio?: number | null;
    carrierRatio?: number | null;
  }>;
};

function firstDifference(expected: unknown, measured: unknown, field: string, ignoreProse = false): string | null {
  if (expected === measured) return null;
  if (typeof expected === "number" && typeof measured === "number") {
    if (Number.isInteger(expected) && Number.isInteger(measured)) return field;
    // Cross-runtime floating differences are much smaller than measurement tolerances.
    const tolerance = 1e-8 + 1e-12 * Math.max(Math.abs(expected), Math.abs(measured));
    return Math.abs(expected - measured) <= tolerance ? null : field;
  }
  if (Array.isArray(expected) && Array.isArray(measured)) {
    if (expected.length !== measured.length) return field + ".length";
    for (let index = 0; index < expected.length; index++) {
      const mismatch = firstDifference(expected[index], measured[index], field + "[" + index + "]", ignoreProse);
      if (mismatch) return mismatch;
    }
    return null;
  }
  if (expected === null || measured === null || typeof expected !== "object" ||
      typeof measured !== "object" || Array.isArray(expected) || Array.isArray(measured)) return field;
  const left = expected as Record<string, unknown>;
  const right = measured as Record<string, unknown>;
  // Prose rounding and diagnostics can vary independently of the recorded result.
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (ignoreProse && (key === "reason" || key === "coverage")) continue;
    const mismatch = firstDifference(left[key], right[key], field + "." + key, ignoreProse);
    if (mismatch) return mismatch;
  }
  return null;
}

export function resolveGearReplayBinding(evidence: GearEvidence | null, spec: AssemblySpec) {
  if (!evidence) return { status: "NOT_RUN" as const, reason: "The archive has no saved gear evidence." };
  if (evidence.meshRetention !== "COMPLETE") {
    return { status: "NOT_RUN" as const, reason: "The measured STL bytes exceeded the retention limit." };
  }
  const { mode, checkerVersion } = evidence;
  const planetary = mode === "fixed-ring-planetary";
  if (checkerVersion !== (planetary ? PLANETARY_GEAR_CHECKER_VERSION : GEAR_PAIR_CHECKER_VERSION)) {
    return { status: "NOT_RUN" as const, reason: "This verifier does not implement the recorded gear checker version." };
  }

  const binding = planetary ? bindFixedRingPlanetary(spec) : bindExternalGearPair(spec);
  const bindingMismatch = firstDifference(evidence.binding, binding, "binding");
  if (!binding || bindingMismatch) throw new GearRemeasurementMismatch(bindingMismatch ?? "binding");
  return { status: "READY" as const, binding, evidence };
}

/** The caller must first verify the archive, declaration, report and all mesh digests. */
export function remeasureVerifiedGearEvidence(
  savedEvidence: GearEvidence | null,
  spec: AssemblySpec,
  files: Readonly<Record<string, Uint8Array>>,
): Remeasurement {
  const replay = resolveGearReplayBinding(savedEvidence, spec);
  if (replay.status === "NOT_RUN") return replay;
  const { evidence, binding } = replay;
  const { mode, checkerVersion, report: storedReport } = evidence;
  const byPath = new Map(evidence.meshes.map(mesh => [gearMeshPath(evidence.binding, mesh), mesh]));
  const load = (inputDeg: number | null, partId: string) => {
    const path = gearMeshPath(evidence.binding, { inputDeg, instanceId: partId });
    const descriptor = byPath.get(path);
    if (!descriptor || !files[path]) throw new GearRemeasurementMismatch(path);
    return { partId, sha256: descriptor.stlSha256, stl: Buffer.from(files[path]) };
  };
  const loadPose = (index: number) => binding.parts.map(part => load(evidence.binding.anglesDeg[index], part.partId));
  const summary = {
    status: "PASS" as const, mode, checkerVersion, inputDeg: binding.anglesDeg, meshCount: evidence.meshes.length,
  };

  function verifyReport(report: unknown) {
    const mismatch = firstDifference(storedReport, JSON.parse(JSON.stringify(report)), "report", true);
    if (mismatch) throw new GearRemeasurementMismatch(mismatch);
  }
  if ("markerBands" in binding) {
    const ring = load(null, binding.parts[0].partId).stl;
    const zeroIndex = binding.anglesDeg.indexOf(0);
    const zero = measurePlanetaryGearPose(binding, 0, ring, loadPose(zeroIndex), null);
    const samples = binding.anglesDeg.map((angle, index) => index === zeroIndex ? zero :
      measurePlanetaryGearPose(binding, angle, ring, loadPose(index), zero.carrierMarker.angleDeg));
    const measured = summarizeFixedRingPlanetary(binding, samples, zero);
    verifyReport(measured);
    return { ...summary, measurementStatus: measured.status,
      ratios: measured.planets.map(planet => ({
        instanceId: planet.instanceId, status: planet.status,
        assemblyFrameRatio: planet.coupling && "planetRatioMeasured" in planet.coupling
          ? planet.coupling.planetRatioMeasured ?? null : null,
        carrierRatio: planet.coupling && "carrierRatioMeasured" in planet.coupling
          ? planet.coupling.carrierRatioMeasured ?? null : null,
        carrierFrameRatio: planet.coupling?.planetCarrierFrameRatioMeasured ?? null,
      })) };
  }
  const samples = binding.anglesDeg.map((angle, index) =>
    measureExternalGearPose(binding, angle, loadPose(index).map(mesh => mesh.stl)));
  const measured = summarizeExternalGearPair(binding, samples);
  verifyReport(measured);
  return { ...summary, measurementStatus: measured.status, ratios: [{
    instanceId: binding.parts[1].partId, status: measured.status,
    assemblyFrameRatio: measured.coupling?.measuredRatio ?? null,
  }] };
}
