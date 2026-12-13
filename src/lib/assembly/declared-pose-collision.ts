import { validateAssemblySpec } from "./assembly-spec";
import { assemblySpecificationHash } from "./spec-hash";
import { evaluatePose, loadMeshes } from "./path-and-motion";
import type { Mat4 } from "../geometry/mesh-collision";

/**
 * Pairwise interference of every declared instance at the declared assembly
 * pose. It reuses the pose evaluator of the path and motion checks, so the
 * policy is identical: a textual contact claim never authorises penetration and
 * leaves an intersection undecided, containment always blocks, and an
 * undecided query is never reported as clear.
 */

export const DECLARED_POSE_COLLISION_DEFAULTS = Object.freeze({
  epsilonMm: 1e-6,
  maxPairTests: 200_000,
});

export interface DeclaredPoseCollisionPair {
  a: string;
  b: string;
  status: string;
  blocked: boolean;
  testedPairs: number;
  reason: string;
  contactClaimed: boolean;
  worst: "CLEAR" | "BLOCKED" | "UNDECIDED";
}

export interface DeclaredPoseCollisionResult {
  method: "declared-pose-pairwise-bvh/v1";
  specificationSha256: string;
  status: "PASS" | "FAIL" | "NOT_RUN" | "ERROR";
  reason: string;
  epsilonMm: number;
  maxPairTests: number;
  pairs: DeclaredPoseCollisionPair[];
  blockedPairs: number;
  undecidedPairs: number;
  testedPairs: number;
  coverage: string;
}

const COVERAGE =
  "Every distinct pair of declared instances at the declared assembly pose, tested with triangle-level intersection and per-triangle bounds pruning. No motion, clearance, tolerance, contact region, force or physical claim. A textual contact claim leaves an intersection undecided (NOT_RUN); it is never tolerated.";

function base(input: { epsilonMm: number; maxPairTests: number }): DeclaredPoseCollisionResult {
  return {
    method: "declared-pose-pairwise-bvh/v1",
    specificationSha256: "",
    status: "NOT_RUN",
    reason: "",
    epsilonMm: input.epsilonMm,
    maxPairTests: input.maxPairTests,
    pairs: [],
    blockedPairs: 0,
    undecidedPairs: 0,
    testedPairs: 0,
    coverage: COVERAGE,
  };
}

function label(pair: DeclaredPoseCollisionPair): string {
  return pair.a + " x " + pair.b + " (" + pair.status + ")";
}

export function checkDeclaredPoseCollision(input: {
  spec: unknown;
  /** Part meshes in part-local coordinates, keyed by part ID. */
  meshes: Record<string, Buffer>;
  epsilonMm?: number;
  /** Triangle-pair budget for each pair query. */
  maxPairTests?: number;
}): DeclaredPoseCollisionResult {
  const epsilonMm = input.epsilonMm ?? DECLARED_POSE_COLLISION_DEFAULTS.epsilonMm;
  const maxPairTests = input.maxPairTests ?? DECLARED_POSE_COLLISION_DEFAULTS.maxPairTests;
  const result = base({ epsilonMm, maxPairTests });

  if (!Number.isFinite(epsilonMm) || epsilonMm <= 0 || epsilonMm > 0.1
    || !Number.isInteger(maxPairTests) || maxPairTests < 1 || maxPairTests > 2_000_000) {
    return { ...result, status: "ERROR", reason: "Invalid sampling bounds" };
  }
  const parsed = validateAssemblySpec(input.spec);
  if (!parsed.success) {
    return { ...result, status: "ERROR", reason: "Invalid assembly specification." };
  }
  const spec = parsed.data;
  const specificationSha256 = assemblySpecificationHash(spec);
  const instanceIds = spec.instances.map((instance) => instance.id);
  if (instanceIds.length < 2) {
    return { ...result, specificationSha256, status: "NOT_RUN", reason: "A single instance has no pair to test." };
  }
  const loaded = loadMeshes(spec, input.meshes, instanceIds);
  if ("error" in loaded) {
    return { ...result, specificationSha256, status: "NOT_RUN", reason: loaded.error };
  }

  const matrices = new Map<string, Mat4>(spec.instances.map((instance) => [instance.id, instance.transform]));
  const pairs: DeclaredPoseCollisionPair[] = [];
  let testedPairs = 0;
  for (let first = 0; first < instanceIds.length; first += 1) {
    for (let second = first + 1; second < instanceIds.length; second += 1) {
      const a = instanceIds[first];
      const b = instanceIds[second];
      const allowedContact = spec.connections
        .filter((connection) => (connection.a === a && connection.b === b) || (connection.a === b && connection.b === a))
        .flatMap((connection) => connection.allowedContact);
      const verdict = evaluatePose({
        spec,
        meshes: loaded.meshes,
        movingInstanceIds: [a],
        otherInstanceIds: [b],
        matrices,
        allowedContact,
        epsilonMm,
        maxPairTests,
      });
      testedPairs += verdict.tests;
      const pair = verdict.pairs[0];
      pairs.push({
        a,
        b,
        status: pair?.status ?? "UNKNOWN",
        blocked: pair?.blocked ?? false,
        testedPairs: pair?.testedPairs ?? 0,
        reason: pair?.reason ?? "No pair result was produced.",
        contactClaimed: pair?.contactClaimed ?? false,
        worst: verdict.worst,
      });
    }
  }

  const blocked = pairs.filter((pair) => pair.worst === "BLOCKED");
  const undecided = pairs.filter((pair) => pair.worst === "UNDECIDED");
  const status = blocked.length > 0 ? "FAIL" : undecided.length > 0 ? "NOT_RUN" : "PASS";
  const reason = blocked.length > 0
    ? "Interference at the declared pose: " + blocked.map(label).join(", ") + "."
    : undecided.length > 0
      ? "At least one pair could not be decided: " + undecided.map(label).join(", ") + "."
      : "Every one of " + pairs.length + " instance pair(s) is separated at the declared pose.";
  return {
    ...result,
    specificationSha256,
    status,
    reason,
    pairs,
    blockedPairs: blocked.length,
    undecidedPairs: undecided.length,
    testedPairs,
  };
}
