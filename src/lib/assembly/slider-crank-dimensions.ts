import type { Vec3 } from "../geometry/stl-mesh";
import type { AssemblySpec } from "./assembly-spec";
import { automaticSliderCrankKinematics } from "./automatic-slider-crank";
import { measureCylindricalFeature } from "../geometry/cylindrical-feature";

/**
 * Measures a canonical slider-crank's crank radius and rod length from the
 * rendered part meshes. The main shaft, eccentric pin and both rod journals
 * are measured along their declared frames at the first supported station
 * family. The resulting spacing describes the tessellated geometry.
 */
export interface SliderCrankDimensions {
  status: "MEASURED" | "NOT_RUN" | "ERROR";
  crankRadiusMm: number | null;
  rodLengthMm: number | null;
  crankPinRadiusMm: { min: number; max: number } | null;
  rodBoreRadiusMm: { min: number; max: number } | null;
  reason: string;
  coverage: string;
  assumptions: string[];
}

const STATION_FAMILIES: number[][] = [
  [0.5, 1, 1.5], [-0.5, 0, 0.5], [0, 0.5, 1], [-1, 0, 1],
  [1, 2, 3], [0.5, 1, 2], [1.5, 2.5, 3.5], [2, 3, 4], [3, 4, 5], [0, 1, 2],
  [4, 5, 6], [5, 6, 7], [6, 7, 8],
];
const SHAFT_STATION_FAMILIES = [
  [-6.5, -6, -5.5], [-8.8, -8, -7.2], [-3, -2, -1], [-1.5, -1, -0.5],
  ...STATION_FAMILIES,
];
const PARALLEL_AXIS_COSINE = Math.cos(0.1 * Math.PI / 180);
const identityAssumptions = [
  "The declared connection frames seed the section search; the measured centres are refined from mesh vertices.",
  "Only the listed station families are covered; the whole feature length is not certified.",
  "Crank radius and rod length are centre distances on a tessellated mesh, not manufacturing tolerances.",
];

function frameFor(connection: AssemblySpec["connections"][number], instanceId: string) {
  return connection.a === instanceId ? connection.frameA : connection.frameB;
}

function featureCenter(input: { stl: Buffer; origin: Vec3; direction: Vec3; role: "shaft" | "bore"; maxRadiusMm: number },
  stationFamilies = STATION_FAMILIES) {
  let lastReason = "No station family could be measured.";
  for (const stations of stationFamilies) {
    const measurement = measureCylindricalFeature({
      stl: input.stl, axis: { origin: input.origin, direction: input.direction },
      role: input.role, stationsMm: stations, maxRadiusMm: input.maxRadiusMm,
    });
    if (measurement.status === "MEASURED" && measurement.axis) {
      return { status: "MEASURED" as const, axis: measurement.axis,
        radius: { min: measurement.diameterMm!.min / 2, max: measurement.diameterMm!.max / 2 },
        stations };
    }
    lastReason = measurement.reason;
  }
  return { status: "ERROR" as const, reason: lastReason };
}

function dot(a: Vec3, b: Vec3) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function measuredAxisSpacing(a: { point: Vec3; direction: Vec3 }, b: { point: Vec3; direction: Vec3 }) {
  if (Math.abs(dot(a.direction, b.direction)) < PARALLEL_AXIS_COSINE) return null;
  const delta = b.point.map((value, index) => value - a.point[index]) as Vec3;
  const along = dot(delta, a.direction);
  return Math.hypot(...delta.map((value, index) => value - along * a.direction[index]));
}

export function measureSliderCrankDimensions(input: { spec: AssemblySpec; meshes: Record<string, Buffer> }): SliderCrankDimensions {
  const base: SliderCrankDimensions = {
    status: "NOT_RUN", crankRadiusMm: null, rodLengthMm: null,
    crankPinRadiusMm: null, rodBoreRadiusMm: null, reason: "", coverage: "", assumptions: identityAssumptions,
  };
  const kinematics = automaticSliderCrankKinematics(input.spec, true);
  if (!kinematics) return { ...base, reason: "No recognized slider-crank core with valid attachment bindings." };
  const instance = (id: string) => input.spec.instances.find((item) => item.id === id);
  const partMesh = (instanceId: string) => {
    const item = instance(instanceId);
    const part = item && input.spec.parts.find((entry) => entry.id === item.partId);
    return part?.source === "generated" && input.meshes[part.id] ? { stl: input.meshes[part.id] } : null;
  };
  const byId = (id: string) => input.spec.connections.find((connection) => connection.id === id)!;
  const crank = partMesh(kinematics.crankInstanceId);
  const rod = partMesh(kinematics.rodInstanceId);
  const crankFrame = instance(kinematics.crankInstanceId);
  const rodFrame = instance(kinematics.rodInstanceId);
  if (!crank || !rod || !crankFrame || !rodFrame) return { ...base, reason: "A generated crank or rod mesh is unavailable." };
  const crankAxis = byId(kinematics.crankAxisConnectionId);
  const crankPin = byId(kinematics.crankPinConnectionId);
  const wrist = byId(kinematics.wristConnectionId);
  const axisFrame = frameFor(crankAxis, crankFrame.id);
  const pinFrame = frameFor(crankPin, crankFrame.id);
  const rodPinFrame = frameFor(crankPin, rodFrame.id);
  const rodWristFrame = frameFor(wrist, rodFrame.id);
  if (!axisFrame || !pinFrame || !rodPinFrame || !rodWristFrame)
    return { ...base, status: "ERROR", reason: "The declared slider-crank connections do not carry the frames this measurement needs." };
  const mainShaft = featureCenter({ stl: crank.stl, ...axisFrame, role: "shaft", maxRadiusMm: 4 }, SHAFT_STATION_FAMILIES);
  if (mainShaft.status !== "MEASURED") return { ...base, status: "ERROR", reason: `Main shaft could not be measured: ${mainShaft.reason}` };
  const shaft = featureCenter({ stl: crank.stl, origin: pinFrame.origin, direction: pinFrame.direction, role: "shaft", maxRadiusMm: 4 });
  if (shaft.status !== "MEASURED") return { ...base, status: "ERROR", reason: `Crank pin could not be measured: ${shaft.reason}` };
  const boreA = featureCenter({ stl: rod.stl, origin: rodPinFrame.origin, direction: rodPinFrame.direction, role: "bore", maxRadiusMm: 4 });
  if (boreA.status !== "MEASURED") return { ...base, status: "ERROR", reason: `Rod journal A could not be measured: ${boreA.reason}` };
  // A piston-crank can end in an exposed wrist pin instead of a rod bore. The
  // centre distance is the same measurement; try the bore role first, then the
  // shaft role over the same declared station families.
  const boreB = featureCenter({ stl: rod.stl, origin: rodWristFrame.origin, direction: rodWristFrame.direction, role: "bore", maxRadiusMm: 4 });
  const wristB = boreB.status === "MEASURED"
    ? boreB
    : featureCenter({ stl: rod.stl, origin: rodWristFrame.origin, direction: rodWristFrame.direction, role: "shaft", maxRadiusMm: 4 });
  if (wristB.status !== "MEASURED") return { ...base, status: "ERROR", reason: `Rod journal B could not be measured: ${wristB.reason}` };
  const radius = measuredAxisSpacing(mainShaft.axis, shaft.axis);
  const rodLength = measuredAxisSpacing(boreA.axis, wristB.axis);
  if (radius === null || rodLength === null)
    return { ...base, reason: "Measured feature axes did not agree within the 0.1° parallelism guard." };
  if (!Number.isFinite(radius) || !(radius > 1e-6) || !Number.isFinite(rodLength) || !(rodLength > 1e-6))
    return { ...base, status: "ERROR", reason: "Measured radius or rod length is invalid." };
  return {
    ...base, status: "MEASURED",
    crankRadiusMm: radius, rodLengthMm: rodLength,
    crankPinRadiusMm: shaft.radius, rodBoreRadiusMm: boreA.radius,
    reason: `Measured crank radius ${radius.toFixed(6)} mm and rod length ${rodLength.toFixed(6)} mm from mesh sections.`,
    coverage: `Main shaft ${mainShaft.stations.join("/")} mm, crank pin ${shaft.stations.join("/")} mm and rod journals ${boreA.stations.join("/")} mm and ${wristB.stations.join("/")} mm along their declared frames; one station family per feature.`,
  };
}
