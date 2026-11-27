/**
 * Measures a declared revolute joint against the actual part meshes.
 *
 * This is deliberately split into measurement and assessment. Measurement
 * reports what the geometry is; assessment compares it with a frozen
 * requirement. Neither one proves that the parts are the intended parts, that
 * the joint can be assembled, or that it works when printed.
 */
import { validateAssemblySpec } from "./assembly-spec";
import { measureCylindricalFeature, type CylindricalFeatureMeasurement } from "../geometry/cylindrical-feature";
import { extentAlongAxis, normalize, planeBasis, readBinaryStl, type Vec3 } from "../geometry/stl-mesh";
import { observeSectionFeatureRole, type SectionRoleEvidence } from "../geometry/section-feature-role";
import { measureCircularSections } from "../geometry/circular-section";
import { buildBvh, classifyClosedSolidPoint, placeBvh } from "../geometry/mesh-collision";
import { checkPartConnectivity } from "./part-connectivity";

export interface FitSide {
  instanceId: string;
  partId: string;
  role: "bore" | "shaft";
  measurement: CylindricalFeatureMeasurement;
  /** Compatibility field for the newer product readers; null when not measured. */
  roleCheck?: SectionRoleEvidence | null;
  /** Measured axis in assembly coordinates. */
  axisInAssembly: { point: Vec3; direction: Vec3 } | null;
  /** Largest distance between the declared axis and the measured feature centre. */
  seedOffsetMm: number | null;
}

export interface SampledRadialEnclosure {
  method: string;
  status: "OBSERVED" | "NOT_RUN";
  reason: string;
  stations: Array<{ stationMm: number; centerOffsetMm: number; conservativeMarginMm: number }>;
  minimumMarginMm: number | null;
  maximumCenterOffsetMm: number | null;
  safetyReserveMm: number;
  coverage: string;
}

export interface BoreIdentityEvidence {
  method: "declared-axis-circular-void-binding/v1";
  status: "BOUND" | "AMBIGUOUS" | "NOT_RUN";
  reason: string;
  targetToleranceMm: number | null;
  stationsRequested: number;
  stationsBound: number;
  candidateCounts: number[];
  candidateOffsetsMm: number[][];
  omittedCandidatesPerStation: number[];
  maximumCenterOffsetMm: number | null;
  nearestOutsideOffsetMm: number | null;
  minimumOutsideMarginMm: number | null;
  classificationGuardMm: number;
  centerClusterToleranceMm: number;
  coverage: string;
}

export interface BoreContinuityEvidence {
  method: "axis-interval-polar-sampling/v2";
  status: "PASS" | "FAIL" | "NOT_RUN";
  reason: string;
  maxGapMm: number | null;
  measuredStationCount: number;
  probeCount: number;
  maxProbes: number;
  maximumProbeSpacingMm: number | null;
  radialSamples: number;
  sampledRadiiMm: number[];
  maximumSampledRadiusMm: number | null;
  interruptedAtMm: Vec3 | null;
  interruptedRingRadiusMm: number | null;
  coverage: string;
}

export interface ContinuousBoreClearanceEvidence {
  method: "triangle-cylinder-channel-certificate/v1";
  status: "PASS" | "FAIL" | "NOT_RUN";
  reason: string;
  radiusFactor: number | null;
  measuredInscribedRadiusMm: number | null;
  guardRadiusMm: number | null;
  numericalGuardMm: number | null;
  intervalsRequested: number;
  intervalsCertified: number;
  triangleSlicesTested: number;
  triangleSliceBudget: number;
  intersection: null | {
    fromStationMm: number;
    toStationMm: number;
    triangleIndex: number;
  };
  coverage: string;
}

export interface RevoluteFitMeasurement {
  status: "MEASURED" | "ERROR" | "NOT_RUN";
  reason: string;
  connectionId: string;
  bore: FitSide | null;
  shaft: FitSide | null;
  /** Diametral clearance interval implied by the tessellated polygons. */
  clearanceMm: { min: number; max: number } | null;
  /** Compatibility field for the newer product readers; null when not measured. */
  radialEnclosure?: SampledRadialEnclosure | null;
  /** Independently scanned circular-void candidates around the declared bore axis. */
  boreIdentity: BoreIdentityEvidence;
  /** Sampled solid/void state along the declared axis between measured stations. */
  boreContinuity: BoreContinuityEvidence;
  /** Conservative triangle-vs-cylinder certificate for a fraction of the bore radius. */
  continuousBoreClearance: ContinuousBoreClearanceEvidence;
  /** Alignment of the two measured axes in the assembly frame. */
  axis: { offsetMm: number; angleDeg: number } | null;
  stationsMm: number[];
  /** Absent in older archived reports. Declaration scope is untrusted input. */
  stationSource?: "not-selected" | "caller" | "declaration" | "overlap-default";
  /** Declared part-local reference for station offsets, separate from measured axes. */
  stationFrame?: { instanceId: string; origin: Vec3; direction: Vec3 };
  unknowns: string[];
}

export interface FitRequirement {
  connectionId: string;
  diametralClearanceMm: { min: number; max: number };
  /** Explicit local tolerance for binding the declared bore axis to a unique void contour. */
  boreIdentityToleranceMm?: number;
  /** Maximum axial centre-sample spacing between declared measurement stations. */
  boreContinuityMaxGapMm?: number;
  /** Angular samples on interior bore rings; zero means centre-line only. */
  boreContinuityRadialSamples?: number;
  /** Fraction of the measured inscribed radius to certify as continuously empty. */
  boreContinuousClearanceRadiusFactor?: number;
  /** Optional alignment limits. Omitted limits are not asserted, not assumed satisfied. */
  maxAxisOffsetMm?: number;
  maxAxisAngleDeg?: number;
}

export interface FitAssessment {
  status: "PASS" | "FAIL" | "NOT_RUN" | "ERROR";
  reason: string;
  measured: RevoluteFitMeasurement | null;
}

const MAX_MESH_BYTES = 64 * 1024 * 1024;
const IDENTITY_CENTER_CLUSTER_MM = 1e-3;
const MAX_CONTINUITY_PROBES = 4096;
const MAX_TRIANGLE_CYLINDER_SLICES = 2_000_000;

function applyPoint(matrix: number[], point: Vec3): Vec3 {
  return [
    matrix[0] * point[0] + matrix[1] * point[1] + matrix[2] * point[2] + matrix[3],
    matrix[4] * point[0] + matrix[5] * point[1] + matrix[6] * point[2] + matrix[7],
    matrix[8] * point[0] + matrix[9] * point[1] + matrix[10] * point[2] + matrix[11],
  ];
}

function applyDirection(matrix: number[], direction: Vec3): Vec3 {
  return normalize([
    matrix[0] * direction[0] + matrix[1] * direction[1] + matrix[2] * direction[2],
    matrix[4] * direction[0] + matrix[5] * direction[1] + matrix[6] * direction[2],
    matrix[8] * direction[0] + matrix[9] * direction[1] + matrix[10] * direction[2],
  ]);
}

function lateralDistanceToAxis(point: Vec3, origin: Vec3, direction: Vec3): number {
  const delta = [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
  const along = delta[0] * direction[0] + delta[1] * direction[1] + delta[2] * direction[2];
  return Math.hypot(
    delta[0] - direction[0] * along,
    delta[1] - direction[1] * along,
    delta[2] - direction[2] * along,
  );
}

function bindBoreIdentity(input: {
  stl: Buffer;
  axis: { origin: Vec3; direction: Vec3 };
  stationsMm: number[];
  targetToleranceMm: number;
  maxRadiusMm: number;
}): BoreIdentityEvidence {
  const classificationGuardMm = Math.max(1e-6, input.targetToleranceMm * 1e-4);
  const base: BoreIdentityEvidence = {
    method: "declared-axis-circular-void-binding/v1",
    status: "NOT_RUN",
    reason: "",
    targetToleranceMm: input.targetToleranceMm,
    stationsRequested: input.stationsMm.length,
    stationsBound: 0,
    candidateCounts: [],
    candidateOffsetsMm: [],
    omittedCandidatesPerStation: [],
    maximumCenterOffsetMm: null,
    nearestOutsideOffsetMm: null,
    minimumOutsideMarginMm: null,
    classificationGuardMm,
    centerClusterToleranceMm: IDENTITY_CENTER_CLUSTER_MM,
    coverage: "Closed circular void contours in the sampled planes. The declared frame supplies the target; contour identity is not inferred from names, colours or generation rationale.",
  };
  if (!Number.isFinite(input.targetToleranceMm) || input.targetToleranceMm <= 0 || input.targetToleranceMm > 5) {
    return { ...base, reason: "The bore identity tolerance must be greater than 0 and at most 5 mm." };
  }
  try {
    const mesh = readBinaryStl(input.stl);
    const solid = placeBvh(buildBvh(mesh));
    const direction = normalize(input.axis.direction);
    let maximumCenterOffsetMm: number | null = null;
    let nearestOutsideOffsetMm: number | null = null;
    let minimumOutsideMarginMm: number | null = null;
    for (let index = 0; index < input.stationsMm.length; index++) {
      const station = input.stationsMm[index];
      const planeOrigin: Vec3 = [
        input.axis.origin[0] + direction[0] * station,
        input.axis.origin[1] + direction[1] * station,
        input.axis.origin[2] + direction[2] * station,
      ];
      const section = measureCircularSections({
        stl: input.stl,
        origin: planeOrigin,
        normal: direction,
        radiusMm: { min: 1e-4, max: input.maxRadiusMm },
      });
      const voidCenters: Vec3[] = [];
      for (const circle of section.circles) {
        if (classifyClosedSolidPoint(circle.center, solid) !== "OUTSIDE") continue;
        if (voidCenters.some(center => Math.hypot(
          center[0] - circle.center[0],
          center[1] - circle.center[1],
          center[2] - circle.center[2],
        ) <= IDENTITY_CENTER_CLUSTER_MM)) continue;
        voidCenters.push(circle.center);
      }
      const offsets = voidCenters.map(center => lateralDistanceToAxis(center, input.axis.origin, direction));
      const matching = offsets.filter(offset => offset <= input.targetToleranceMm).sort((a, b) => a - b);
      const outside = offsets.filter(offset => offset > input.targetToleranceMm).sort((a, b) => a - b);
      if (outside.length > 0) {
        nearestOutsideOffsetMm = nearestOutsideOffsetMm === null
          ? outside[0]
          : Math.min(nearestOutsideOffsetMm, outside[0]);
        const margin = outside[0] - input.targetToleranceMm;
        minimumOutsideMarginMm = minimumOutsideMarginMm === null
          ? margin
          : Math.min(minimumOutsideMarginMm, margin);
      }
      base.candidateCounts.push(matching.length);
      base.candidateOffsetsMm.push(matching.slice(0, 8));
      base.omittedCandidatesPerStation.push(Math.max(0, matching.length - 8));
      if (matching.length > 1) {
        return {
          ...base,
          status: "AMBIGUOUS",
          nearestOutsideOffsetMm,
          minimumOutsideMarginMm,
          reason: `Station ${station.toFixed(3)} mm contains ${matching.length} circular void candidates within the ${input.targetToleranceMm} mm target tolerance.`,
        };
      }
      if (matching.length === 1 && outside.length > 0 &&
          outside[0] <= input.targetToleranceMm + classificationGuardMm) {
        return {
          ...base,
          status: "AMBIGUOUS",
          nearestOutsideOffsetMm,
          minimumOutsideMarginMm,
          reason: `Station ${station.toFixed(3)} mm has a second circular void ${outside[0].toFixed(6)} mm from the target, within the ${classificationGuardMm.toFixed(6)} mm classification guard outside the ${input.targetToleranceMm} mm tolerance.`,
        };
      }
      if (matching.length === 0) {
        return {
          ...base,
          reason: `Station ${station.toFixed(3)} mm contains no circular void candidate within the ${input.targetToleranceMm} mm target tolerance.`,
        };
      }
      base.stationsBound++;
      maximumCenterOffsetMm = maximumCenterOffsetMm === null
        ? matching[0]
        : Math.max(maximumCenterOffsetMm, matching[0]);
    }
    return {
      ...base,
      status: "BOUND",
      maximumCenterOffsetMm,
      nearestOutsideOffsetMm,
      minimumOutsideMarginMm,
      reason: `Exactly one circular void centre was independently found within ${input.targetToleranceMm} mm of the declared bore axis at every sampled station.`,
    };
  } catch (error) {
    return { ...base, reason: error instanceof Error ? error.message : "Circular bore identity could not be measured." };
  }
}

function sampleBoreContinuity(input: {
  stl: Buffer;
  axis: { origin: Vec3; direction: Vec3 };
  stationsMm: number[];
  maxGapMm: number;
  boreRadiusMm: number;
  radialSamples: number;
}): BoreContinuityEvidence {
  const radialSamples = input.radialSamples;
  const sampledRadiiMm = radialSamples > 0
    ? [0, input.boreRadiusMm * 0.5, input.boreRadiusMm * 0.9]
    : [0];
  const base: BoreContinuityEvidence = {
    method: "axis-interval-polar-sampling/v2",
    status: "NOT_RUN",
    reason: "",
    maxGapMm: input.maxGapMm,
    measuredStationCount: input.stationsMm.length,
    probeCount: 0,
    maxProbes: MAX_CONTINUITY_PROBES,
    maximumProbeSpacingMm: null,
    radialSamples,
    sampledRadiiMm,
    maximumSampledRadiusMm: radialSamples > 0 ? input.boreRadiusMm * 0.9 : null,
    interruptedAtMm: null,
    interruptedRingRadiusMm: null,
    coverage: radialSamples > 0
      ? `Solid/void classification at each axial subinterval midpoint at the centre and two rings at 50% and 90% of the measured inscribed bore radius, using ${radialSamples} angular samples per ring. A PASS covers only these discrete polar probes and does not prove continuous full-diameter clearance.`
      : "Solid/void classification at bounded centre-line probes inside each declared axial interval. A PASS covers only those probes; it does not prove continuous full-diameter clearance between them.",
  };
  if (!Number.isFinite(input.maxGapMm) || input.maxGapMm <= 0 || input.maxGapMm > 5) {
    return { ...base, reason: "The bore continuity gap must be greater than 0 and at most 5 mm." };
  }
  if (input.stationsMm.length < 2 || input.stationsMm.some((value, index) =>
    !Number.isFinite(value) || (index > 0 && value <= input.stationsMm[index - 1]))) {
    return { ...base, reason: "At least two finite, strictly increasing measurement stations are required." };
  }
  if (!Number.isInteger(radialSamples) || radialSamples < 0 || radialSamples > 64 ||
      !Number.isFinite(input.boreRadiusMm) || input.boreRadiusMm <= 0) {
    return { ...base, reason: "Radial continuity sampling requires an integer 0–64 angular count and a positive measured bore radius." };
  }
  try {
    const mesh = readBinaryStl(input.stl);
    const solid = placeBvh(buildBvh(mesh));
    const direction = normalize(input.axis.direction);
    const { u, v } = planeBasis(direction);
    const pointsPerAxialProbe = 1 + 2 * radialSamples;
    let maximumProbeSpacingMm = 0;
    let plannedProbes = 0;
    for (let interval = 0; interval < input.stationsMm.length - 1; interval++) {
      const intervalLength = input.stationsMm[interval + 1] - input.stationsMm[interval];
      plannedProbes += Math.max(1, Math.ceil(intervalLength / input.maxGapMm)) * pointsPerAxialProbe;
      if (plannedProbes > MAX_CONTINUITY_PROBES) {
        return {
          ...base,
          reason: `Bore continuity requires ${plannedProbes} centre probes, exceeding the ${MAX_CONTINUITY_PROBES}-probe budget.`,
        };
      }
    }
    for (let interval = 0; interval < input.stationsMm.length - 1; interval++) {
      const start = input.stationsMm[interval];
      const end = input.stationsMm[interval + 1];
      const intervalLength = end - start;
      const subdivisions = Math.max(1, Math.ceil(intervalLength / input.maxGapMm));
      maximumProbeSpacingMm = Math.max(maximumProbeSpacingMm, intervalLength / subdivisions);
      for (let sample = 0; sample < subdivisions; sample++) {
        const fraction = (sample + 0.5) / subdivisions;
        const station = start + intervalLength * fraction;
        const centre: Vec3 = [
          input.axis.origin[0] + direction[0] * station,
          input.axis.origin[1] + direction[1] * station,
          input.axis.origin[2] + direction[2] * station,
        ];
        const points: Array<{ point: Vec3; radiusMm: number }> = [{ point: centre, radiusMm: 0 }];
        for (const radiusMm of sampledRadiiMm.slice(1)) {
          for (let sample = 0; sample < radialSamples; sample++) {
            const angle = 2 * Math.PI * (sample + 0.371) / radialSamples;
            points.push({
              radiusMm,
              point: [
                centre[0] + (u[0] * Math.cos(angle) + v[0] * Math.sin(angle)) * radiusMm,
                centre[1] + (u[1] * Math.cos(angle) + v[1] * Math.sin(angle)) * radiusMm,
                centre[2] + (u[2] * Math.cos(angle) + v[2] * Math.sin(angle)) * radiusMm,
              ],
            });
          }
        }
        for (const candidate of points) {
          base.probeCount++;
          const state = classifyClosedSolidPoint(candidate.point, solid);
          if (state === "AMBIGUOUS") {
            return {
              ...base,
              maximumProbeSpacingMm,
              interruptedAtMm: candidate.point,
              interruptedRingRadiusMm: candidate.radiusMm,
              reason: `The bore-volume probe at ${station.toFixed(3)} mm is on an ambiguous surface or mesh boundary.`,
            };
          }
          if (state === "INSIDE") {
            return {
              ...base,
              status: "FAIL",
              maximumProbeSpacingMm,
              interruptedAtMm: candidate.point,
              interruptedRingRadiusMm: candidate.radiusMm,
              reason: candidate.radiusMm === 0
                ? `The declared bore axis enters solid material at ${station.toFixed(3)} mm between measured stations.`
                : `A radial bore probe at ${station.toFixed(3)} mm and ${candidate.radiusMm.toFixed(3)} mm from the axis enters solid material.`,
            };
          }
        }
      }
    }
    return {
      ...base,
      status: "PASS",
      maximumProbeSpacingMm,
      reason: `Every ${base.probeCount} interval probe was outside solid material with maximum axial spacing ${maximumProbeSpacingMm.toFixed(3)} mm.`,
    };
  } catch (error) {
    return { ...base, reason: error instanceof Error ? error.message : "Bore continuity could not be sampled." };
  }
}

type AxisPoint = { s: number; u: number; v: number };

function clipAxisPolygon(points: AxisPoint[], bound: number, keepGreater: boolean): AxisPoint[] {
  if (!points.length) return [];
  const inside = (point: AxisPoint) => keepGreater ? point.s >= bound - 1e-9 : point.s <= bound + 1e-9;
  const output: AxisPoint[] = [];
  for (let index = 0; index < points.length; index++) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    const currentInside = inside(current);
    const nextInside = inside(next);
    if (currentInside) output.push(current);
    if (currentInside === nextInside) continue;
    const denominator = next.s - current.s;
    if (Math.abs(denominator) <= 1e-12) continue;
    const fraction = (bound - current.s) / denominator;
    output.push({
      s: bound,
      u: current.u + (next.u - current.u) * fraction,
      v: current.v + (next.v - current.v) * fraction,
    });
  }
  return output;
}

function convexPolygonIntersectsDisk(points: AxisPoint[], radiusMm: number): boolean {
  if (points.length < 3) return false;
  const radiusSquared = radiusMm * radiusMm;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const point of points) {
    minU = Math.min(minU, point.u); maxU = Math.max(maxU, point.u);
    minV = Math.min(minV, point.v); maxV = Math.max(maxV, point.v);
    if (point.u * point.u + point.v * point.v <= radiusSquared) return true;
  }
  if (minU > radiusMm || maxU < -radiusMm || minV > radiusMm || maxV < -radiusMm) return false;

  let positive = false, negative = false;
  for (let index = 0; index < points.length; index++) {
    const a = points[index], b = points[(index + 1) % points.length];
    const edgeU = b.u - a.u, edgeV = b.v - a.v;
    const side = edgeU * (-a.v) - edgeV * (-a.u);
    if (side > 1e-10) positive = true;
    if (side < -1e-10) negative = true;
    if (positive && negative) break;
  }
  if (!(positive && negative)) return true;

  for (let index = 0; index < points.length; index++) {
    const a = points[index], b = points[(index + 1) % points.length];
    const edgeU = b.u - a.u, edgeV = b.v - a.v;
    const lengthSquared = edgeU * edgeU + edgeV * edgeV;
    const fraction = lengthSquared > 0
      ? Math.max(0, Math.min(1, -(a.u * edgeU + a.v * edgeV) / lengthSquared))
      : 0;
    const closestU = a.u + edgeU * fraction;
    const closestV = a.v + edgeV * fraction;
    if (closestU * closestU + closestV * closestV <= radiusSquared) return true;
  }
  return false;
}

function certifyContinuousBoreClearance(input: {
  stl: Buffer;
  axis: { origin: Vec3; direction: Vec3 };
  stationsMm: number[];
  inscribedRadiusMm: number;
  radiusFactor: number;
}): ContinuousBoreClearanceEvidence {
  const guardMm = Math.max(1e-5, input.inscribedRadiusMm * input.radiusFactor * 1e-4);
  const guardRadiusMm = input.inscribedRadiusMm * input.radiusFactor - guardMm;
  const base: ContinuousBoreClearanceEvidence = {
    method: "triangle-cylinder-channel-certificate/v1",
    status: "NOT_RUN",
    reason: "",
    radiusFactor: input.radiusFactor,
    measuredInscribedRadiusMm: input.inscribedRadiusMm,
    guardRadiusMm: guardRadiusMm > 0 ? guardRadiusMm : null,
    numericalGuardMm: guardMm,
    intervalsRequested: Math.max(0, input.stationsMm.length - 1),
    intervalsCertified: 0,
    triangleSlicesTested: 0,
    triangleSliceBudget: MAX_TRIANGLE_CYLINDER_SLICES,
    intersection: null,
    coverage: "Every actual STL triangle is clipped to each finite axial interval and tested against the projected circular disk at a guarded fraction of the measured inscribed bore radius. A PASS proves only this triangulated cylindrical channel at the declared radius; the outer numerical annulus, source semantics, manufacture and physical fit remain outside scope.",
  };
  if (!Number.isFinite(input.radiusFactor) || input.radiusFactor < 0.1 || input.radiusFactor > 0.98) {
    return { ...base, reason: "The continuous bore radius factor must be between 0.1 and 0.98." };
  }
  if (!Number.isFinite(input.inscribedRadiusMm) || input.inscribedRadiusMm <= 0 || guardRadiusMm <= 0) {
    return { ...base, reason: "A positive measured inscribed bore radius is required after the numerical guard." };
  }
  if (input.stationsMm.length < 2 || input.stationsMm.some((value, index) =>
    !Number.isFinite(value) || (index > 0 && value <= input.stationsMm[index - 1]))) {
    return { ...base, reason: "At least two finite, strictly increasing measurement stations are required." };
  }
  try {
    const mesh = readBinaryStl(input.stl);
    const direction = normalize(input.axis.direction);
    const { u, v } = planeBasis(direction);
    const solid = placeBvh(buildBvh(mesh));
    const toAxisPoint = (x: number, y: number, z: number): AxisPoint => {
      const dx = x - input.axis.origin[0];
      const dy = y - input.axis.origin[1];
      const dz = z - input.axis.origin[2];
      return {
        s: dx * direction[0] + dy * direction[1] + dz * direction[2],
        u: dx * u[0] + dy * u[1] + dz * u[2],
        v: dx * v[0] + dy * v[1] + dz * v[2],
      };
    };

    for (let interval = 0; interval < input.stationsMm.length - 1; interval++) {
      const fromStationMm = input.stationsMm[interval];
      const toStationMm = input.stationsMm[interval + 1];
      for (let triangleIndex = 0; triangleIndex < mesh.triangleCount; triangleIndex++) {
        const offset = triangleIndex * 9;
        const triangle = [0, 1, 2].map(vertex => toAxisPoint(
          mesh.coordinates[offset + vertex * 3],
          mesh.coordinates[offset + vertex * 3 + 1],
          mesh.coordinates[offset + vertex * 3 + 2],
        ));
        const minS = Math.min(...triangle.map(point => point.s));
        const maxS = Math.max(...triangle.map(point => point.s));
        if (maxS < fromStationMm - 1e-9 || minS > toStationMm + 1e-9) continue;
        base.triangleSlicesTested++;
        if (base.triangleSlicesTested > MAX_TRIANGLE_CYLINDER_SLICES) {
          return {
            ...base,
            reason: `Continuous bore clearance exceeded the ${MAX_TRIANGLE_CYLINDER_SLICES}-triangle-slice budget.`,
          };
        }
        let clipped = clipAxisPolygon(triangle, fromStationMm, true);
        clipped = clipAxisPolygon(clipped, toStationMm, false);
        if (!convexPolygonIntersectsDisk(clipped, guardRadiusMm)) continue;
        return {
          ...base,
          status: "FAIL",
          intersection: { fromStationMm, toStationMm, triangleIndex },
          reason: `Triangle ${triangleIndex} enters the guarded ${guardRadiusMm.toFixed(6)} mm cylindrical channel between ${fromStationMm.toFixed(3)} and ${toStationMm.toFixed(3)} mm.`,
        };
      }

      const midpoint = (fromStationMm + toStationMm) / 2;
      const midpointWorld: Vec3 = [
        input.axis.origin[0] + direction[0] * midpoint,
        input.axis.origin[1] + direction[1] * midpoint,
        input.axis.origin[2] + direction[2] * midpoint,
      ];
      const state = classifyClosedSolidPoint(midpointWorld, solid);
      if (state !== "OUTSIDE") {
        return {
          ...base,
          ...(state === "INSIDE" ? { status: "FAIL" as const } : {}),
          intersection: { fromStationMm, toStationMm, triangleIndex: -1 },
          reason: `The interval midpoint at ${midpoint.toFixed(3)} mm is ${state}, so the channel cannot be certified as void.`,
        };
      }
      base.intervalsCertified++;
    }

    const connectivity = checkPartConnectivity(input.stl);
    if (connectivity.status !== "PASS") {
      return {
        ...base,
        reason: `No triangle enters the guarded channel, but closed-solid topology is not certified: ${connectivity.reason}`,
      };
    }
    return {
      ...base,
      status: "PASS",
      reason: `Every triangle is outside the guarded ${guardRadiusMm.toFixed(6)} mm cylindrical channel across ${base.intervalsCertified} interval(s), and the part has one closed edge-connected surface.`,
    };
  } catch (error) {
    return { ...base, reason: error instanceof Error ? error.message : "Continuous bore clearance could not be evaluated." };
  }
}

/**
 * `boreInstanceId` must be supplied: the mesh alone cannot tell a bore from a
 * shaft, and inferring the role from the larger diameter would make every
 * clearance positive by construction.
 */
export function measureRevoluteFit(input: {
  spec: unknown;
  connectionId: string;
  /** Part meshes in part-local coordinates, keyed by part ID. */
  meshes: Record<string, Buffer>;
  boreInstanceId: string;
  boreIdentityToleranceMm?: number;
  boreContinuityMaxGapMm?: number;
  boreContinuityRadialSamples?: number;
  boreContinuousClearanceRadiusFactor?: number;
  stationsMm?: number[];
  rays?: number;
  maxRadiusMm?: number;
}): RevoluteFitMeasurement {
  const unknowns = [
    "The caller selects the feature role; sampled centres are checked against closed-solid material, not semantic part identity.",
    "Circular-void identity covers only the explicitly declared lateral tolerance and sampled planes.",
    "Only the sampled axial stations are measured; other stations are not covered.",
    "Radial clearance is measured, not assembly, motion or physical function.",
  ];
  const parsed = validateAssemblySpec(input.spec);
  const declaredIdentityToleranceMm = input.boreIdentityToleranceMm
    ?? (parsed.success ? parsed.data.connections.find(item => item.id === input.connectionId)?.boreIdentityToleranceMm : undefined);
  const declaredContinuityMaxGapMm = input.boreContinuityMaxGapMm
    ?? (parsed.success ? parsed.data.connections.find(item => item.id === input.connectionId)?.boreContinuityMaxGapMm : undefined);
  const declaredContinuityRadialSamples = input.boreContinuityRadialSamples
    ?? (parsed.success ? parsed.data.connections.find(item => item.id === input.connectionId)?.boreContinuityRadialSamples : undefined)
    ?? 0;
  const declaredContinuousClearanceRadiusFactor = input.boreContinuousClearanceRadiusFactor
    ?? (parsed.success ? parsed.data.connections.find(item => item.id === input.connectionId)?.boreContinuousClearanceRadiusFactor : undefined);
  const identityBase: BoreIdentityEvidence = {
    method: "declared-axis-circular-void-binding/v1",
    status: "NOT_RUN",
    reason: "No explicit bore identity tolerance was declared, so the intended circular void remains unbound.",
    targetToleranceMm: declaredIdentityToleranceMm ?? null,
    stationsRequested: 0,
    stationsBound: 0,
    candidateCounts: [],
    candidateOffsetsMm: [],
    omittedCandidatesPerStation: [],
    maximumCenterOffsetMm: null,
    nearestOutsideOffsetMm: null,
    minimumOutsideMarginMm: null,
    classificationGuardMm: Math.max(1e-6, (declaredIdentityToleranceMm ?? 0) * 1e-4),
    centerClusterToleranceMm: IDENTITY_CENTER_CLUSTER_MM,
    coverage: "Not measured. A numerical or visual label alone is not independent feature identity.",
  };
  const continuityBase: BoreContinuityEvidence = {
    method: "axis-interval-polar-sampling/v2",
    status: "NOT_RUN",
    reason: "No explicit axial continuity gap was declared, so material between measured stations remains unbound.",
    maxGapMm: declaredContinuityMaxGapMm ?? null,
    measuredStationCount: 0,
    probeCount: 0,
    maxProbes: MAX_CONTINUITY_PROBES,
    maximumProbeSpacingMm: null,
    radialSamples: declaredContinuityRadialSamples,
    sampledRadiiMm: [0],
    maximumSampledRadiusMm: null,
    interruptedAtMm: null,
    interruptedRingRadiusMm: null,
    coverage: "Not measured. Finite endpoint sections alone do not establish a through-hole.",
  };
  const continuousClearanceBase: ContinuousBoreClearanceEvidence = {
    method: "triangle-cylinder-channel-certificate/v1",
    status: "NOT_RUN",
    reason: "No explicit continuous-radius certificate was requested.",
    radiusFactor: declaredContinuousClearanceRadiusFactor ?? null,
    measuredInscribedRadiusMm: null,
    guardRadiusMm: null,
    numericalGuardMm: null,
    intervalsRequested: 0,
    intervalsCertified: 0,
    triangleSlicesTested: 0,
    triangleSliceBudget: MAX_TRIANGLE_CYLINDER_SLICES,
    intersection: null,
    coverage: "Not measured. Section points and axial probes alone do not certify a continuous cylindrical channel.",
  };
  const base: RevoluteFitMeasurement = {
    status: "NOT_RUN",
    reason: "",
    connectionId: input.connectionId,
    bore: null,
    shaft: null,
    clearanceMm: null,
    axis: null,
    boreIdentity: identityBase,
    boreContinuity: continuityBase,
    continuousBoreClearance: continuousClearanceBase,
    stationsMm: [],
    stationSource: "not-selected",
    unknowns,
  };
  if (!parsed.success) return { ...base, status: "ERROR", reason: "Invalid assembly specification." };
  const spec = parsed.data;
  const connection = spec.connections.find((item) => item.id === input.connectionId);
  if (!connection) return { ...base, status: "ERROR", reason: "Unknown connection." };
  // A cylindrical prismatic pair (piston in a bore) is measured with the same
  // bore/shaft section method; block guides have no boreInstanceId and are
  // rejected by the caller before this point.
  if (connection.type !== "revolute" && connection.type !== "prismatic")
    return { ...base, status: "NOT_RUN", reason: `Connection type "${connection.type}" is not measured by this check.` };
  if (!connection.frameA || !connection.frameB) return { ...base, status: "ERROR", reason: "A revolute joint needs a frame on both instances." };
  if (input.boreInstanceId !== connection.a && input.boreInstanceId !== connection.b) {
    return { ...base, status: "ERROR", reason: "The bore instance must be one of the connection's two instances." };
  }

  const instanceA = spec.instances.find((item) => item.id === connection.a);
  const instanceB = spec.instances.find((item) => item.id === connection.b);
  if (!instanceA || !instanceB) return { ...base, status: "ERROR", reason: "Connection refers to a missing instance." };
  const partA = spec.parts.find((item) => item.id === instanceA.partId);
  const partB = spec.parts.find((item) => item.id === instanceB.partId);
  if (!partA || !partB) return { ...base, status: "ERROR", reason: "Instance refers to a missing part." };
  if (partA.source !== "generated" || partB.source !== "generated") {
    return { ...base, status: "NOT_RUN", reason: "A purchased part has no mesh to measure." };
  }
  const meshA = input.meshes[partA.id];
  const meshB = input.meshes[partB.id];
  if (!meshA || !meshB) return { ...base, status: "NOT_RUN", reason: "A part mesh is missing." };
  if (meshA.length > MAX_MESH_BYTES || meshB.length > MAX_MESH_BYTES) return { ...base, status: "ERROR", reason: "A part mesh exceeds the measurement budget." };

  let extentA: { min: number; max: number };
  let extentB: { min: number; max: number };
  let directionA: Vec3;
  let directionB: Vec3;
  let originA: Vec3;
  let originB: Vec3;
  try {
    directionA = applyDirection(instanceA.transform, connection.frameA.direction);
    directionB = applyDirection(instanceB.transform, connection.frameB.direction);
    originA = applyPoint(instanceA.transform, connection.frameA.origin);
    originB = applyPoint(instanceB.transform, connection.frameB.origin);
    extentA = extentAlongAxis(readBinaryStl(meshA), connection.frameA.origin, connection.frameA.direction);
    extentB = extentAlongAxis(readBinaryStl(meshB), connection.frameB.origin, connection.frameB.direction);
  } catch (error) {
    return { ...base, status: "ERROR", reason: error instanceof Error ? error.message : "Invalid part mesh." };
  }

  // The two frames may have different origins, so their local offsets are not
  // comparable. Work in one axis parameter: s along A's assembly direction,
  // starting at A's origin. A point at s has B-local offset c + k*s.
  const parallel = directionA[0] * directionB[0] + directionA[1] * directionB[1] + directionA[2] * directionB[2];
  if (Math.abs(parallel) < Math.cos((10 * Math.PI) / 180)) {
    return { ...base, status: "ERROR", reason: "The declared joint frames differ by more than 10°, so they do not describe one axis." };
  }
  const k = parallel;
  const delta = [originA[0] - originB[0], originA[1] - originB[1], originA[2] - originB[2]];
  const c = delta[0] * directionB[0] + delta[1] * directionB[1] + delta[2] * directionB[2];

  const mappedB=[(extentB.min-c)/k,(extentB.max-c)/k];
  const overlapMin = Math.max(extentA.min, Math.min(...mappedB));
  const overlapMax = Math.min(extentA.max, Math.max(...mappedB));
  if (!(overlapMax > overlapMin)) {
    return { ...base, status: "ERROR", reason: "The two features do not overlap along the declared axis, so they cannot form a joint." };
  }
  const stations = input.stationsMm ?? connection.fitStationsMm
    ?? [0.2, 0.5, 0.8].map((fraction) => overlapMin + (overlapMax - overlapMin) * fraction);
  base.stationSource = input.stationsMm !== undefined ? "caller"
    : connection.fitStationsMm !== undefined ? "declaration" : "overlap-default";
  base.stationFrame = { instanceId: connection.a, ...connection.frameA };
  if (stations.some((value) => !Number.isFinite(value) || value < overlapMin || value > overlapMax)) {
    return { ...base, status: "ERROR", reason: "Every station must lie inside the axial overlap of the two features." };
  }
  const stationsA = stations;
  const stationsB = stations.map((value) => c + k * value).sort((a,b)=>a-b);

  const measure = (side: typeof instanceA, partId: string, stl: Buffer, frame: { origin: Vec3; direction: Vec3 }, role: "bore" | "shaft", localStations: number[]): FitSide => {
    const measurement = measureCylindricalFeature({ stl, axis: frame, role, stationsMm: localStations, rays: input.rays, maxRadiusMm: input.maxRadiusMm });
    let axisInAssembly: { point: Vec3; direction: Vec3 } | null = null;
    let seedOffsetMm: number | null = null;
    if (measurement.status === "MEASURED" && measurement.axis) {
      axisInAssembly = {
        point: applyPoint(side.transform, measurement.axis.point),
        direction: applyDirection(side.transform, measurement.axis.direction),
      };
      seedOffsetMm = Math.max(...measurement.stations.map((station) => Math.hypot(station.center[0], station.center[1])));
    }
    const roleCheck = measurement.status === "MEASURED"
      ? observeSectionFeatureRole({
          stl,
          axis: frame,
          stationsMm: localStations,
          centers: measurement.stations.map(station => station.center),
        })
      : null;
    return { instanceId: side.id, partId, role, measurement, roleCheck, axisInAssembly, seedOffsetMm };
  };

  const boreInstance = input.boreInstanceId === instanceA.id ? instanceA : instanceB;
  const shaftInstance = input.boreInstanceId === instanceA.id ? instanceB : instanceA;
  const boreFrame = input.boreInstanceId === instanceA.id ? connection.frameA : connection.frameB;
  const shaftFrame = input.boreInstanceId === instanceA.id ? connection.frameB : connection.frameA;
  const borePart = input.boreInstanceId === instanceA.id ? partA : partB;
  const shaftPart = input.boreInstanceId === instanceA.id ? partB : partA;
  const boreMesh = input.boreInstanceId === instanceA.id ? meshA : meshB;
  const shaftMesh = input.boreInstanceId === instanceA.id ? meshB : meshA;

  const boreStations = input.boreInstanceId === instanceA.id ? stationsA : stationsB;
  const shaftStations = input.boreInstanceId === instanceA.id ? stationsB : stationsA;
  const bore = measure(boreInstance, borePart.id, boreMesh, boreFrame, "bore", boreStations);
  const shaft = measure(shaftInstance, shaftPart.id, shaftMesh, shaftFrame, "shaft", shaftStations);
  if (bore.measurement.status !== "MEASURED") return { ...base, bore, shaft, stationsMm: stations, status: "ERROR", reason: `The bore could not be measured: ${bore.measurement.reason}` };
  if (shaft.measurement.status !== "MEASURED") return { ...base, bore, shaft, stationsMm: stations, status: "ERROR", reason: `The shaft could not be measured: ${shaft.measurement.reason}` };
  const boreIdentity = declaredIdentityToleranceMm === undefined
    ? base.boreIdentity
    : bindBoreIdentity({
        stl: boreMesh,
        axis: boreFrame,
        stationsMm: boreStations,
        targetToleranceMm: declaredIdentityToleranceMm,
        maxRadiusMm: input.maxRadiusMm ?? 50,
      });
  const boreContinuity = declaredContinuityMaxGapMm === undefined
    ? base.boreContinuity
    : sampleBoreContinuity({
        stl: boreMesh,
        axis: boreFrame,
        stationsMm: boreStations,
        maxGapMm: declaredContinuityMaxGapMm,
        boreRadiusMm: bore.measurement.diameterMm!.min / 2,
        radialSamples: declaredContinuityRadialSamples,
      });
  const continuousBoreClearance = declaredContinuousClearanceRadiusFactor === undefined
    ? base.continuousBoreClearance
    : certifyContinuousBoreClearance({
        stl: boreMesh,
        axis: boreFrame,
        stationsMm: boreStations,
        inscribedRadiusMm: bore.measurement.diameterMm!.min / 2,
        radiusFactor: declaredContinuousClearanceRadiusFactor,
      });

  const boreDiameter = bore.measurement.diameterMm!;
  const shaftDiameter = shaft.measurement.diameterMm!;
  const clearanceMm = { min: boreDiameter.min - shaftDiameter.max, max: boreDiameter.max - shaftDiameter.min };

  let axis: RevoluteFitMeasurement["axis"] = null;
  if (bore.axisInAssembly && shaft.axisInAssembly) {
    const dot = Math.abs(
      bore.axisInAssembly.direction[0] * shaft.axisInAssembly.direction[0] +
      bore.axisInAssembly.direction[1] * shaft.axisInAssembly.direction[1] +
      bore.axisInAssembly.direction[2] * shaft.axisInAssembly.direction[2],
    );
    const angleDeg = (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI;
    const delta: Vec3 = [
      bore.axisInAssembly.point[0] - shaft.axisInAssembly.point[0],
      bore.axisInAssembly.point[1] - shaft.axisInAssembly.point[1],
      bore.axisInAssembly.point[2] - shaft.axisInAssembly.point[2],
    ];
    const direction = bore.axisInAssembly.direction;
    const along = delta[0] * direction[0] + delta[1] * direction[1] + delta[2] * direction[2];
    const offsetMm = Math.hypot(delta[0] - direction[0] * along, delta[1] - direction[1] * along, delta[2] - direction[2] * along);
    axis = { offsetMm, angleDeg };
  }

  return {
    status: "MEASURED",
    reason: `Measured ${stations.length} station(s) on each side; clearance is the interval implied by the tessellated polygons.`,
    connectionId: connection.id,
    bore,
    shaft,
    clearanceMm,
    boreIdentity,
    boreContinuity,
    continuousBoreClearance,
    radialEnclosure: {
      method: "sampled-mesh-radial-enclosure/v1",
      status: "NOT_RUN",
      reason: "The phase compatibility layer does not compute radial enclosure.",
      stations: [], minimumMarginMm: null, maximumCenterOffsetMm: null, safetyReserveMm: 0, coverage: "Not measured.",
    },
    axis,
    stationsMm: stations,
    stationSource: base.stationSource,
    stationFrame: base.stationFrame,
    unknowns,
  };
}

/** Compares a measurement with a frozen requirement. A missing measurement never passes. */
export function assessFit(measurement: RevoluteFitMeasurement | null, requirement: FitRequirement): FitAssessment {
  if (!requirement || typeof requirement.connectionId !== "string") return { status: "ERROR", reason: "The fit requirement is malformed.", measured: measurement };
  const bounds = requirement.diametralClearanceMm;
  if (!bounds || !Number.isFinite(bounds.min) || !Number.isFinite(bounds.max) || bounds.min > bounds.max) {
    return { status: "ERROR", reason: "The frozen clearance bounds are invalid.", measured: measurement };
  }
  if (!measurement || measurement.status !== "MEASURED" || !measurement.clearanceMm) {
    return { status: measurement?.status === "ERROR" ? "ERROR" : "NOT_RUN", reason: measurement?.reason || "No fit measurement was supplied.", measured: measurement };
  }
  if (measurement.connectionId !== requirement.connectionId) {
    return { status: "ERROR", reason: "The measurement belongs to a different connection.", measured: measurement };
  }
  const { min, max } = measurement.clearanceMm;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { status: "ERROR", reason: "The measured clearance is not finite.", measured: measurement };
  if (max < bounds.min || min > bounds.max) {
    return { status: "FAIL", reason: `The measured diametral clearance ${min.toFixed(3)}–${max.toFixed(3)} mm is outside the frozen ${bounds.min}–${bounds.max} mm band.`, measured: measurement };
  }
  if (min < bounds.min || max > bounds.max) {
    return { status: "ERROR", reason: `The measured diametral clearance ${min.toFixed(3)}–${max.toFixed(3)} mm straddles the frozen ${bounds.min}–${bounds.max} mm band, so the geometry does not decide it.`, measured: measurement };
  }
  if (requirement.maxAxisOffsetMm !== undefined) {
    if (!measurement.axis) return { status: "NOT_RUN", reason: "Axis alignment was required but not measured.", measured: measurement };
    if (!Number.isFinite(requirement.maxAxisOffsetMm) || requirement.maxAxisOffsetMm < 0) return { status: "ERROR", reason: "The axis offset limit is invalid.", measured: measurement };
    if (measurement.axis.offsetMm > requirement.maxAxisOffsetMm) {
      return { status: "FAIL", reason: `The measured axis offset ${measurement.axis.offsetMm.toFixed(3)} mm exceeds the frozen ${requirement.maxAxisOffsetMm} mm limit.`, measured: measurement };
    }
  }
  if (requirement.maxAxisAngleDeg !== undefined) {
    if (!measurement.axis) return { status: "NOT_RUN", reason: "Axis alignment was required but not measured.", measured: measurement };
    if (!Number.isFinite(requirement.maxAxisAngleDeg) || requirement.maxAxisAngleDeg < 0) return { status: "ERROR", reason: "The axis angle limit is invalid.", measured: measurement };
    if (measurement.axis.angleDeg > requirement.maxAxisAngleDeg) {
      return { status: "FAIL", reason: `The measured axis angle ${measurement.axis.angleDeg.toFixed(3)}° exceeds the frozen ${requirement.maxAxisAngleDeg}° limit.`, measured: measurement };
    }
  }
  return {
    status: "PASS",
    reason: `The measured diametral clearance ${min.toFixed(3)}–${max.toFixed(3)} mm is inside the frozen ${bounds.min}–${bounds.max} mm band at the sampled stations. This is a fit result, not an assembly, motion or physical result.`,
    measured: measurement,
  };
}
