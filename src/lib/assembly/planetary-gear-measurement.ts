import { measureCylindricalFeature } from "../geometry/cylindrical-feature";
import type { RenderedAssemblyPart } from "../tools/assembly-part-renderer";
import { GEAR_AXIS_ALIGNMENT } from "./gear-pair-binding";
import { checkPlanetaryCoupling, measureGearMarkerAngle, measureGearProfile, type GearProfileMeasurement } from "./gear-marker";
import type { bindFixedRingPlanetary } from "./planetary-gear-binding";
import { translationMatrix } from "./path-and-motion";
import { checkReconstructedMesh } from "./reconstructed-mesh-check";

const ANGLE_TOLERANCE_DEG = 0.5;
const CENTER_TOLERANCE_MM = 0.25;
const RATIO_TOLERANCE = 0.005;
const SURFACE_TOLERANCE_MM = 0.001;
const COVERAGE = "Five source-rendered poses, including both input signs. Ring surface and markers, orbital position and measured gear ratios are sampled. Tooth contact, backlash, loaded reversal and physical function remain unverified.";

type Point = [number, number];
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const angleError = (actual: number, expected: number) =>
  Math.abs(((actual - expected + 180) % 360 + 360) % 360 - 180);
const hasBore = (gear: GearProfileMeasurement) =>
  gear.status === "MEASURED" && gear.axisSource === "bore" && gear.axis && gear.centerMm && gear.marker;

function measureWorldGearMarker(stl: Buffer, gear: GearProfileMeasurement) {
  if (!gear.centerMm || !gear.marker) return null;
  // The cylindrical fit can choose different in-plane bases across poses.
  // Compare all angular witnesses in the same world XY frame.
  return measureGearMarkerAngle({
    stl, center: gear.centerMm, minRadiusMm: gear.marker.bandMm.min,
    maxRadiusMm: gear.marker.bandMm.max, maxAngularDeviationDeg: 25,
  });
}

function rotateAbout(point: Point, center: Point, angleDeg: number): Point {
  const angle = angleDeg * Math.PI / 180;
  const x = point[0] - center[0];
  const y = point[1] - center[1];
  return [center[0] + x * Math.cos(angle) - y * Math.sin(angle),
    center[1] + x * Math.sin(angle) + y * Math.cos(angle)];
}

type Binding = NonNullable<ReturnType<typeof bindFixedRingPlanetary>>;
type PoseMesh = Pick<RenderedAssemblyPart, "partId" | "sha256" | "stl">;

function comparePlanetMeshes(meshes: PoseMesh[]) {
  const identity = translationMatrix([0, 0, 0]);
  return meshes.flatMap((left, index) => meshes.slice(index + 1).map(right => {
    const instanceIds = [left.partId, right.partId];
    if (left.sha256 === right.sha256) return { instanceIds, status: "SAME" as const, method: "identical-stl-sha256" };
    // The same placed geometry can arrive with reordered or retessellated triangles.
    const comparison = checkReconstructedMesh({
      local: left.stl, posed: right.stl, transform: identity, toleranceMm: SURFACE_TOLERANCE_MM,
    });
    const status = comparison.status === "PASS" ? "SAME" : comparison.status === "FAIL" ? "DISTINCT" : "NOT_RUN";
    return { instanceIds, status, method: comparison.method, comparison } as const;
  }));
}

export function measurePlanetaryGearPose(
  binding: Binding, inputDeg: number, localRing: Buffer,
  [ringMesh, sunMesh, carrierMesh, ...planetMeshes]: PoseMesh[], zeroCarrierAngle: number | null,
) {
  const ringSurface = checkReconstructedMesh({
    local: localRing, posed: ringMesh.stl, transform: binding.ringTransform, toleranceMm: SURFACE_TOLERANCE_MM,
  });
  const ringMarker = measureGearMarkerAngle({
    stl: ringMesh.stl, center: binding.center, ...binding.markerBands.ring, maxAngularDeviationDeg: 25,
  });
  const carrierMarker = measureGearMarkerAngle({
    stl: carrierMesh.stl, center: binding.center, ...binding.markerBands.carrier, maxAngularDeviationDeg: 25,
  });
  const carrierBore = measureCylindricalFeature({
    stl: carrierMesh.stl, axis: { origin: [...binding.center, 0], direction: [0, 0, 1] }, role: "bore",
  });
  const phase = carrierMarker.angleDeg === null || zeroCarrierAngle === null
    ? 0 : carrierMarker.angleDeg - zeroCarrierAngle;
  const sun = measureGearProfile({ stl: sunMesh.stl, mode: "external", center: binding.center });
  const ring = measureGearProfile({ stl: ringMesh.stl, mode: "internal", center: binding.center });
  const planetMeshComparisons = comparePlanetMeshes(planetMeshes);
  const planets = binding.planets.map((planet, index) => {
    const mesh = planetMeshes[index];
    const predictedCenter = rotateAbout(planet.center, binding.center, phase);
    const profile = measureGearProfile({ stl: mesh.stl, mode: "external", center: predictedCenter });
    const identityChecks = planetMeshComparisons.filter(check => check.instanceIds.includes(planet.partId));
    return {
      instanceId: planet.partId, profile, marker: measureWorldGearMarker(mesh.stl, profile),
      artifactSha256: mesh.sha256,
      aliasesAnotherInstance: identityChecks.some(check => check.status === "SAME"),
      unresolvedMeshIdentity: identityChecks.some(check => check.status === "NOT_RUN"),
      orbitResidualMm: hasBore(profile) ? distance(profile.centerMm!, predictedCenter) : null,
    };
  });
  const single = planets.length === 1 ? planets[0] : null;
  return {
    inputDeg, ringSurface, ringMarker, carrierMarker, carrierBore, sun, ring, planets, planetMeshComparisons,
    sunMarker: measureWorldGearMarker(sunMesh.stl, sun),
    ...(single && { planet: single.profile, planetMarker: single.marker, planetOrbitResidualMm: single.orbitResidualMm }),
  };
}

const changedTeeth = (current: GearProfileMeasurement, zero: GearProfileMeasurement) =>
  current.status === "MEASURED" && zero.status === "MEASURED" &&
  (current.toothCount !== zero.toothCount ||
    Math.abs(current.pitchRadiusMm! - zero.pitchRadiusMm!) > CENTER_TOLERANCE_MM);

type Sample = ReturnType<typeof measurePlanetaryGearPose>;
function checkPlanet(binding: Binding, samples: Sample[], zero: Sample, index: number) {
  const instanceId = binding.planets[index].partId;
  const reference = zero.planets[index].profile;
  const violation = samples.find(sample => {
    const planet = sample.planets[index];
    if (planet.aliasesAnotherInstance || planet.unresolvedMeshIdentity) return false;
    return (hasBore(planet.profile) && Math.abs(planet.profile.axis!.direction[2]) < GEAR_AXIS_ALIGNMENT) ||
      (planet.orbitResidualMm !== null && planet.orbitResidualMm > CENTER_TOLERANCE_MM) ||
      changedTeeth(planet.profile, reference);
  });
  if (violation) return { instanceId, status: "FAIL" as const, coupling: null,
    reason: `Measured bore, orbit or tooth profile differs at input ${violation.inputDeg}°.` };
  const incomplete = samples.find(sample => {
    const planet = sample.planets[index];
    return planet.aliasesAnotherInstance || planet.unresolvedMeshIdentity ||
      !hasBore(planet.profile) || planet.marker?.angleDeg == null;
  });
  if (incomplete) return { instanceId, status: "NOT_RUN" as const, coupling: null,
    reason: `A distinct mesh, bore and marker could not be confirmed at input ${incomplete.inputDeg}°.` };
  const inputStepDeg = binding.anglesDeg[1] - binding.anglesDeg[0];
  if (inputStepDeg * zero.sun.toothCount! / (2 * reference.toothCount!) >= 90) {
    return { instanceId, status: "NOT_RUN" as const, coupling: null,
      reason: "The measured tooth counts require smaller input steps to resolve the planet rotation." };
  }
  const coupling = checkPlanetaryCoupling({
    sun: zero.sun, planet: reference, ring: zero.ring,
    angleToleranceDeg: ANGLE_TOLERANCE_DEG, ratioTolerance: RATIO_TOLERANCE,
    centerDistanceToleranceMm: CENTER_TOLERANCE_MM,
    poses: samples.map(sample => {
      const planet = sample.planets[index];
      return {
        inputDeg: sample.inputDeg, sunAngleDeg: sample.sunMarker!.angleDeg!,
        carrierAngleDeg: sample.carrierMarker.angleDeg!, planetAngleDeg: planet.marker!.angleDeg!,
        planetCenterMm: [planet.profile.centerMm![0] - binding.center[0], planet.profile.centerMm![1] - binding.center[1]],
      };
    }),
  });
  const planetCarrierFrameRatioMeasured = "planetRatioMeasured" in coupling &&
    coupling.planetRatioMeasured != null && coupling.carrierRatioMeasured != null
    ? coupling.planetRatioMeasured - coupling.carrierRatioMeasured : null;
  return { instanceId, status: coupling.status, reason: coupling.reason,
    coupling: { ...coupling, planetCarrierFrameRatioMeasured } };
}

export function summarizeFixedRingPlanetary(binding: Binding, inputSamples: Sample[], zero: Sample) {
  const samples = [...inputSamples].sort((a, b) => a.inputDeg - b.inputDeg);
  const result = { samples, coverage: COVERAGE };
  const sharedFailure = (status: "FAIL" | "NOT_RUN", reason: string) => ({
    ...result, status, reason, coupling: null,
    planets: binding.planets.map(planet => ({ instanceId: planet.partId, status: "NOT_RUN" as const, reason, coupling: null })),
  });
  const ringFailure = samples.find(sample => sample.ringSurface.status === "FAIL" ||
    (sample.ringMarker.angleDeg !== null && zero.ringMarker.angleDeg !== null &&
     angleError(sample.ringMarker.angleDeg, zero.ringMarker.angleDeg) > ANGLE_TOLERANCE_DEG));
  if (ringFailure) return sharedFailure("FAIL", `Ring geometry or its orientation marker moved at input ${ringFailure.inputDeg}°.`);

  const drift = samples.find(sample => {
    const carrierAxis = sample.carrierBore.axis;
    return (carrierAxis && (Math.abs(carrierAxis.direction[2]) < GEAR_AXIS_ALIGNMENT ||
      distance([carrierAxis.point[0], carrierAxis.point[1]], binding.center) > CENTER_TOLERANCE_MM)) ||
      (hasBore(sample.sun) && (Math.abs(sample.sun.axis!.direction[2]) < GEAR_AXIS_ALIGNMENT ||
        distance(sample.sun.centerMm!, binding.center) > CENTER_TOLERANCE_MM)) ||
      changedTeeth(sample.sun, zero.sun) || changedTeeth(sample.ring, zero.ring);
  });
  if (drift) return sharedFailure("FAIL", `Measured shared bore or tooth profile differs at input ${drift.inputDeg}°.`);

  const incomplete = samples.find(sample =>
    sample.ringSurface.status !== "PASS" || sample.ringMarker.angleDeg === null ||
    sample.carrierMarker.angleDeg === null || sample.carrierBore.status !== "MEASURED" ||
    sample.sunMarker?.angleDeg == null || !hasBore(sample.sun) || sample.ring.status !== "MEASURED");
  if (incomplete) return sharedFailure("NOT_RUN", `Shared ring, carrier or sun evidence could not be confirmed at input ${incomplete.inputDeg}°.`);

  const planets = binding.planets.map((_, index) => checkPlanet(binding, samples, zero, index));
  const firstIssue = planets.find(planet => planet.status === "FAIL") ?? planets.find(planet => planet.status === "NOT_RUN");
  const single = planets.length === 1 ? planets[0] : null;
  return { ...result, planets, status: firstIssue?.status ?? "PASS",
    reason: single?.reason ?? (firstIssue ? `${firstIssue.instanceId}: ${firstIssue.reason}` : "Every declared planet passed the sampled coupling check."),
    coupling: single?.coupling ?? null };
}
