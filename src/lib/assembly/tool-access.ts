import type { AssemblySpec } from "./assembly-spec";
import { validateRigidTransform } from "./assembly-spec";
import {
  bvhIntersects,
  buildBvh,
  placeBvh,
  transformPoint,
  type Bvh,
  type Mat4,
} from "../geometry/mesh-collision";
import { readBinaryStl, type TriangleMesh, type Vec3 } from "../geometry/stl-mesh";
import { toolCylinderMesh } from "../geometry/tool-mesh";

export const TOOL_ACCESS_CHECKER_VERSION = "tool-access-sampled-cylinder/v1";
const DEFAULT_SAMPLES = 12;
const DEFAULT_TOLERANCE_MM = 0.5;
const DEFAULT_SEGMENTS = 16;
const DEFAULT_TOTAL_PAIR_TESTS = 2_000_000;
const MAX_PAIR_TESTS_PER_QUERY = 200_000;

export type ToolAccessDeclaration = NonNullable<AssemblySpec["toolAccess"]>;

export type ToolAccessMeshInstance = {
  instanceId: string;
  partId: string;
  transform: number[];
  stl: Uint8Array;
};

export type ToolAccessApproachResult = {
  id: string;
  instanceId: string;
  status: "PASS" | "FAIL" | "NOT_RUN";
  direction: [number, number, number];
  sampled: number;
  testedPairs: number;
  gapMm: number;
  firstFailure: string | null;
};

export type ToolAccessReport = {
  schemaVersion: 1;
  checkerVersion: typeof TOOL_ACCESS_CHECKER_VERSION;
  status: "PASS" | "FAIL" | "NOT_RUN" | "ERROR";
  reason: string;
  method: string;
  toolRadiusMm: number;
  toolLengthMm: number;
  segments: number;
  fromMm: number;
  contactMm: number;
  contactToleranceMm: number;
  samples: number;
  sampled: number;
  testedPairs: number;
  pairBudget: number;
  approaches: ToolAccessApproachResult[];
  coverage: string;
};

function normalizedDirection(direction: readonly number[]): [number, number, number] | null {
  const length = Math.hypot(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0);
  if (!(length > 1e-9)) return null;
  return [direction[0] / length, direction[1] / length, direction[2] / length];
}

function baseReport(declaration: ToolAccessDeclaration, budget: number): ToolAccessReport {
  return {
    schemaVersion: 1,
    checkerVersion: TOOL_ACCESS_CHECKER_VERSION,
    status: "NOT_RUN",
    reason: "The sampled tool-access check did not complete.",
    method: "A closed polygonal cylinder is sampled from a declared outside distance toward each target's face extreme. Every other complete generated instance is an obstacle. The final tool surface must remain separated from the target.",
    toolRadiusMm: declaration.toolRadiusMm,
    toolLengthMm: declaration.toolLengthMm,
    segments: declaration.segments ?? DEFAULT_SEGMENTS,
    fromMm: declaration.fromMm,
    contactMm: declaration.contactMm,
    contactToleranceMm: declaration.contactToleranceMm ?? DEFAULT_TOLERANCE_MM,
    samples: declaration.samples ?? DEFAULT_SAMPLES,
    sampled: 0,
    testedPairs: 0,
    pairBudget: budget,
    approaches: [],
    coverage: "Finite sampled tool positions only. This is not a continuous sweep, hand clearance, tool force, collision calibrated against hardware, manufacturing tolerance or physical function.",
  };
}

/**
 * Deterministic sampled cylindrical-tool reachability over already-rendered
 * instance meshes. A pair-budget exhaustion or ambiguous mesh remains NOT_RUN.
 */
export function checkSampledToolAccess(input: {
  declaration: ToolAccessDeclaration;
  instances: ToolAccessMeshInstance[];
  maxPairTests?: number;
  signal?: AbortSignal;
}): ToolAccessReport {
  const budget = input.maxPairTests ?? DEFAULT_TOTAL_PAIR_TESTS;
  const report = baseReport(input.declaration, budget);
  if (!Number.isSafeInteger(budget) || budget < 1) {
    return { ...report, status: "ERROR", reason: "Tool-access pair budget must be a positive integer." };
  }
  if (!Array.isArray(input.instances) || input.instances.length < 2 || input.instances.length > 20) {
    return { ...report, status: "ERROR", reason: "Tool access requires 2–20 complete generated instances." };
  }
  const instanceIds = new Set(input.instances.map(item => item.instanceId));
  if (instanceIds.size !== input.instances.length ||
      input.declaration.approaches.some(item => !instanceIds.has(item.instanceId))) {
    return { ...report, status: "ERROR", reason: "Tool-access approaches reference duplicate or unknown instances." };
  }

  const placed = new Map<string, { mesh: TriangleMesh; bvh: Bvh; placed: ReturnType<typeof placeBvh>; matrix: Mat4 }>();
  try {
    for (const instance of input.instances) {
      const transform = validateRigidTransform(instance.transform);
      if (!transform.success) return { ...report, status: "ERROR", reason: `Instance ${instance.instanceId} has a non-rigid transform.` };
      const mesh = readBinaryStl(Buffer.from(instance.stl));
      if (mesh.triangleCount < 1 || mesh.triangleCount > 500_000) {
        return { ...report, status: "ERROR", reason: `Instance ${instance.instanceId} has an invalid or oversized mesh.` };
      }
      const bvh = buildBvh(mesh);
      const matrix = Array.from(transform.data);
      placed.set(instance.instanceId, { mesh, bvh, placed: placeBvh(bvh, matrix), matrix });
    }
  } catch (error) {
    return { ...report, status: "ERROR", reason: error instanceof Error ? error.message : "Tool-access meshes could not be prepared." };
  }

  let totalSampled = 0;
  let totalPairs = 0;
  let anyFailure = false;
  let anyUnknown = false;
  const approaches: ToolAccessApproachResult[] = [];
  for (const approach of input.declaration.approaches) {
    if (input.signal?.aborted) return { ...report, status: "NOT_RUN", reason: "Tool-access measurement was cancelled.", approaches };
    const direction = normalizedDirection(approach.direction);
    if (!direction) {
      approaches.push({
        id: approach.id, instanceId: approach.instanceId, status: "NOT_RUN",
        direction: [0, 0, 0], sampled: 0, testedPairs: 0, gapMm: input.declaration.contactMm,
        firstFailure: "Approach direction is invalid.",
      });
      anyUnknown = true;
      continue;
    }
    const target = placed.get(approach.instanceId)!;
    let maxProjection = -Infinity;
    const center: Vec3 = [0, 0, 0];
    const vertexCount = target.mesh.triangleCount * 3;
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      const base = vertex * 3;
      const world = transformPoint(target.matrix, [
        target.mesh.coordinates[base],
        target.mesh.coordinates[base + 1],
        target.mesh.coordinates[base + 2],
      ]);
      const projection = world[0] * direction[0] + world[1] * direction[1] + world[2] * direction[2];
      maxProjection = Math.max(maxProjection, projection);
      center[0] += world[0] / vertexCount;
      center[1] += world[1] / vertexCount;
      center[2] += world[2] / vertexCount;
    }
    const centerProjection = center[0] * direction[0] + center[1] * direction[1] + center[2] * direction[2];
    const samples = input.declaration.samples ?? DEFAULT_SAMPLES;
    let observedFailure: string | null = null;
    let inconclusive: string | null = null;
    let targetSampled = 0;
    let approachPairs = 0;
    for (let step = 0; step <= samples; step += 1) {
      if (input.signal?.aborted) {
        return { ...report, status: "NOT_RUN", reason: "Tool-access measurement was cancelled.", sampled: totalSampled, testedPairs: totalPairs, approaches };
      }
      const contactOffset = input.declaration.fromMm -
        (input.declaration.fromMm - input.declaration.contactMm) * (step / samples);
      const tipOffset = maxProjection + contactOffset - centerProjection;
      const tip: Vec3 = [
        center[0] + direction[0] * tipOffset,
        center[1] + direction[1] * tipOffset,
        center[2] + direction[2] * tipOffset,
      ];
      const toolMesh = toolCylinderMesh(
        tip,
        direction,
        input.declaration.toolRadiusMm,
        input.declaration.toolLengthMm,
        input.declaration.segments ?? DEFAULT_SEGMENTS,
      );
      const tool = placeBvh(buildBvh(toolMesh));
      for (const instance of input.instances) {
        if (instance.instanceId === approach.instanceId) continue;
        targetSampled++;
        const remaining = budget - totalPairs;
        if (remaining < 1) {
          inconclusive = `Pair budget exhausted before step ${step}/${samples}.`;
          break;
        }
        const result = bvhIntersects(tool, placed.get(instance.instanceId)!.placed, {
          maxPairTests: Math.min(MAX_PAIR_TESTS_PER_QUERY, remaining),
        });
        totalPairs += result.testedPairs;
        approachPairs += result.testedPairs;
        if (result.status === "UNKNOWN") {
          inconclusive = `step ${step}/${samples}: ${instance.instanceId} was inconclusive (${result.reason}).`;
        } else if ((result.status === "INTERSECT" || result.status === "CONTAINED") && !observedFailure) {
          observedFailure = `step ${step}/${samples}: tool intersects ${instance.instanceId} (${result.status}).`;
        }
      }
      if (!inconclusive && step === samples) {
        const remaining = budget - totalPairs;
        if (remaining < 1) {
          inconclusive = "Pair budget exhausted before the final target-contact query.";
        } else {
          const result = bvhIntersects(tool, target.placed, {
            maxPairTests: Math.min(MAX_PAIR_TESTS_PER_QUERY, remaining),
          });
          totalPairs += result.testedPairs;
          approachPairs += result.testedPairs;
          if (result.status === "UNKNOWN") {
            inconclusive = `final target query was inconclusive (${result.reason}).`;
          } else if (result.status !== "SEPARATED" && !observedFailure) {
            observedFailure = `final tool position intersects the target (${result.status}).`;
          }
        }
      }
      if (observedFailure || inconclusive) break;
    }
    totalSampled += targetSampled;
    if (observedFailure === null && inconclusive === null &&
        input.declaration.contactMm > (input.declaration.contactToleranceMm ?? DEFAULT_TOLERANCE_MM)) {
      observedFailure = `final tip gap ${input.declaration.contactMm.toFixed(3)} mm exceeds the contact tolerance ${(input.declaration.contactToleranceMm ?? DEFAULT_TOLERANCE_MM).toFixed(3)} mm.`;
    }
    const status = observedFailure ? "FAIL" : inconclusive ? "NOT_RUN" : "PASS";
    if (observedFailure) anyFailure = true;
    if (inconclusive) anyUnknown = true;
    approaches.push({
      id: approach.id,
      instanceId: approach.instanceId,
      status,
      direction,
      sampled: targetSampled,
      testedPairs: approachPairs,
      gapMm: input.declaration.contactMm,
      firstFailure: observedFailure ?? inconclusive,
    });
  }

  const status = anyFailure ? "FAIL" : anyUnknown ? "NOT_RUN" : "PASS";
  const reason = anyFailure
    ? "At least one sampled tool approach is blocked or outside its declared contact tolerance."
    : anyUnknown
      ? "At least one sampled tool approach is inconclusive or exhausted its pair budget."
      : "Every sampled tool position is separated from other instances and the final tool surface is separated from its target.";
  return { ...report, status, reason, sampled: totalSampled, testedPairs: totalPairs, approaches };
}
