import {
  emitProgress,
  evidenceStatusFromValidation,
  type EvidenceEntry,
  type EvidenceStatus,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import {
  checkDeclaredPoseCollision,
  type DeclaredPoseCollisionResult,
} from "@/lib/assembly/declared-pose-collision";
import {
  checkDisassemblyPath,
  checkMotionRange,
  type DisassemblyPathEvidence,
  type MotionRangeEvidence,
} from "@/lib/assembly/path-and-motion";
import { checkDeclaredPoseDisassembly } from "@/lib/assembly/declared-pose-disassembly";
import { assessFit, measureRevoluteFit } from "@/lib/assembly/fit-measurement";
import { checkMeasuredJointFrames, JOINT_FRAME_CONSISTENCY_LIMITS } from "@/lib/assembly/measured-joint-frame";
import { checkSampledToolAccess, type ToolAccessReport } from "@/lib/assembly/tool-access";
import {
  asRecord,
  bounded,
  evidenceEntry,
  invalidAssemblyInput,
  loadAssemblySpec,
  loadPartMeshes,
  scopeFrom,
  unknownConnection,
} from "./common";

/**
 * Standalone assembly checks. Each one wraps an existing deterministic checker
 * and reports exactly what that checker measured, with its own scope. None of
 * them compiles or renders OpenSCAD, and none of them promotes a state.
 */

export type AssemblyCollisionResult = DeclaredPoseCollisionResult;

export interface AssemblyClearanceFit {
  connectionId: string;
  status: EvidenceStatus;
  /** The checker's own measurement state: MEASURED, ERROR or NOT_RUN. */
  measuredStatus: string;
  reason: string;
  requirement: { diametralClearanceMm: { min: number; max: number } } | null;
  boreInstanceId: string | null;
  shaftInstanceId: string | null;
  diametralClearanceMm: { min: number; max: number } | null;
  /** Inscribed and circumscribed diameter bounds of the tessellated polygon. */
  boreDiameterMm: { min: number; max: number } | null;
  shaftDiameterMm: { min: number; max: number } | null;
  axisOffsetMm: number | null;
  axisAngleDeg: number | null;
  stationsMm: number[];
  stationSource: string;
  nested: {
    boreIdentity: string;
    boreContinuity: string;
    continuousBoreClearance: string;
    jointFrames: string;
  };
  unknowns: string[];
}

export interface AssemblyClearanceResult {
  specSha256: string;
  fits: AssemblyClearanceFit[];
  detail: "summary" | "full";
  measurements?: unknown[];
  jointFrames?: unknown[];
}

export type AssemblyMotionEvidence =
  | MotionRangeEvidence
  | ReturnType<typeof import("@/lib/assembly/prepare-assembly").checkSliderCrankRigidMotion>;

export interface AssemblyMotionResult {
  specSha256: string;
  connectionId: string;
  mode: "joint" | "slider-crank";
  motion: AssemblyMotionEvidence;
}

export interface AssemblyRemovalResult {
  specSha256: string;
  mode: "joint-path" | "declared-sequence";
  connectionId?: string;
  path?: DisassemblyPathEvidence;
  sequence?: unknown;
}

export interface AssemblyToolAccessResult {
  specSha256: string;
  report: ToolAccessReport | null;
  reason?: string;
}

function rawStatus(value: unknown): string {
  const status = asRecord(value)?.status;
  return typeof status === "string" ? status : "NOT_RUN";
}

function stationScope(stations: number[], stationSource: string, unknowns: string[]): string {
  return [
    ...unknowns,
    stations.length > 0
      ? "Measured at " + stations.length + " station(s) (" + stationSource + "): " + stations.join(", ") + " mm."
      : "",
  ].filter((item) => item.length > 0).join(" ");
}

/** Pairwise interference of every declared instance at the declared pose. */
export async function assemblyCollisionHandler(
  input: OperationInput<"assembly.collision">,
  ctx: OperationContext,
): Promise<OperationOutcome<AssemblyCollisionResult>> {
  const loaded = await loadAssemblySpec(ctx, input);
  const parts = await loadPartMeshes(ctx, loaded, input);
  ctx.signal?.throwIfAborted();
  emitProgress(ctx, "assembly.collision", "verify", "Testing every instance pair at the declared pose.");
  const result = checkDeclaredPoseCollision({
    spec: loaded.spec,
    meshes: parts.meshes,
    ...(input.epsilonMm !== undefined ? { epsilonMm: input.epsilonMm } : {}),
    ...(input.maxPairTests !== undefined ? { maxPairTests: input.maxPairTests } : {}),
  });
  const evidence: EvidenceEntry[] = [evidenceEntry({
    id: "collision:declared-pose",
    layer: "collision",
    status: result.status,
    reason: result.reason,
    scope: result.coverage,
    provenance: { checker: result.method, specSha256: loaded.specSha256 },
    details: {
      pairs: result.pairs.length,
      blockedPairs: result.blockedPairs,
      undecidedPairs: result.undecidedPairs,
      testedPairs: result.testedPairs,
    },
  })];
  return { result, evidence, warnings: loaded.warnings, backend: "none" };
}

/**
 * Measure a declared fit at sampled stations. Without acceptance bounds the
 * measurement is reported without a verdict: a measurement is not a
 * requirement. The bore side must be declared, because the mesh alone cannot
 * tell a bore from a shaft.
 */
export async function assemblyClearanceHandler(
  input: OperationInput<"assembly.clearance">,
  ctx: OperationContext,
): Promise<OperationOutcome<AssemblyClearanceResult>> {
  const loaded = await loadAssemblySpec(ctx, input);
  if (input.connectionId !== undefined
    && !loaded.spec.connections.some((connection) => connection.id === input.connectionId)) {
    throw unknownConnection(loaded.spec, input.connectionId);
  }
  const parts = await loadPartMeshes(ctx, loaded, input);
  ctx.signal?.throwIfAborted();
  const connections = input.connectionId !== undefined
    ? loaded.spec.connections.filter((connection) => connection.id === input.connectionId)
    : loaded.spec.connections;
  const bounds = input.minMm !== undefined && input.maxMm !== undefined
    ? { min: input.minMm, max: input.maxMm }
    : null;

  const fits: AssemblyClearanceFit[] = [];
  const measurements: unknown[] = [];
  const jointFrames: unknown[] = [];
  const evidence: EvidenceEntry[] = [];
  for (const connection of connections) {
    emitProgress(ctx, "assembly.clearance", "verify", "Measuring connection " + connection.id + ".");
    const boreInstanceId = input.boreInstanceId ?? connection.boreInstanceId;
    if (boreInstanceId === undefined) {
      throw invalidAssemblyInput(
        "Connection \"" + connection.id + "\" does not declare boreInstanceId. The mesh alone cannot tell a bore from a shaft.",
        { connectionId: connection.id },
        ["Pass boreInstanceId with connectionId, or declare boreInstanceId on the connection."],
      );
    }
    const measurement = measureRevoluteFit({
      spec: loaded.spec,
      connectionId: connection.id,
      meshes: parts.meshes,
      boreInstanceId,
      ...(input.stationsMm !== undefined ? { stationsMm: input.stationsMm } : {}),
    });
    let status: EvidenceStatus;
    let reason: string;
    if (bounds) {
      const assessment = assessFit(measurement, { connectionId: connection.id, diametralClearanceMm: bounds });
      status = assessment.status;
      reason = assessment.reason;
    } else if (measurement.status === "ERROR") {
      status = "ERROR";
      reason = measurement.reason;
    } else if (measurement.status !== "MEASURED") {
      status = "NOT_RUN";
      reason = measurement.reason;
    } else {
      status = "NOT_RUN";
      reason = "No acceptance bounds were supplied; the measured clearance is reported without a verdict.";
    }
    const frames = checkMeasuredJointFrames({
      spec: loaded.spec,
      measurement,
      limits: JOINT_FRAME_CONSISTENCY_LIMITS,
    });
    const stationSource = measurement.stationSource ?? "not-selected";
    const scope = stationScope(measurement.stationsMm, stationSource, measurement.unknowns);
    const provenance = { checker: "revolute-fit-measurement", specSha256: loaded.specSha256 };
    evidence.push(evidenceEntry({
      id: "clearance:" + connection.id,
      layer: "clearance",
      status,
      reason,
      scope,
      measurement: measurement.clearanceMm
        ? { value: [measurement.clearanceMm.min, measurement.clearanceMm.max], unit: "mm", ...(bounds ? { expected: bounds } : {}) }
        : undefined,
      provenance,
    }));
    evidence.push(evidenceEntry({
      id: "clearance:jointFrames:" + connection.id,
      layer: "jointFrames",
      status: frames.status,
      reason: frames.reason,
      scope: frames.coverage,
      provenance: { checker: frames.method, specSha256: loaded.specSha256 },
    }));
    fits.push({
      connectionId: connection.id,
      status,
      measuredStatus: measurement.status,
      reason: bounded(reason),
      requirement: bounds ? { diametralClearanceMm: bounds } : null,
      boreInstanceId: measurement.bore?.instanceId ?? null,
      shaftInstanceId: measurement.shaft?.instanceId ?? null,
      diametralClearanceMm: measurement.clearanceMm,
      boreDiameterMm: measurement.bore?.measurement.diameterMm ?? null,
      shaftDiameterMm: measurement.shaft?.measurement.diameterMm ?? null,
      axisOffsetMm: measurement.axis?.offsetMm ?? null,
      axisAngleDeg: measurement.axis?.angleDeg ?? null,
      stationsMm: measurement.stationsMm,
      stationSource,
      nested: {
        boreIdentity: rawStatus(measurement.boreIdentity),
        boreContinuity: rawStatus(measurement.boreContinuity),
        continuousBoreClearance: rawStatus(measurement.continuousBoreClearance),
        jointFrames: frames.status,
      },
      unknowns: measurement.unknowns,
    });
    measurements.push(measurement);
    jointFrames.push(frames);
  }

  const full = input.detail === "full";
  const result: AssemblyClearanceResult = {
    specSha256: loaded.specSha256,
    fits,
    detail: full ? "full" : "summary",
    ...(full ? { measurements, jointFrames } : {}),
  };
  return { result, evidence, warnings: loaded.warnings, backend: "none" };
}

/** Sampled motion evidence for one connection: a joint rotation range, or rigid slider-crank poses. */
export async function assemblyMotionHandler(
  input: OperationInput<"assembly.motion">,
  ctx: OperationContext,
): Promise<OperationOutcome<AssemblyMotionResult>> {
  const loaded = await loadAssemblySpec(ctx, input);
  if (!loaded.spec.connections.some((connection) => connection.id === input.connectionId)) {
    throw unknownConnection(loaded.spec, input.connectionId);
  }
  const parts = await loadPartMeshes(ctx, loaded, input);
  ctx.signal?.throwIfAborted();
  let mode: "joint" | "slider-crank";
  let motion: AssemblyMotionEvidence;
  let checker: string;
  if (input.sliderCrank === true) {
    mode = "slider-crank";
    checker = "slider-crank-rigid-sampling";
    emitProgress(ctx, "assembly.motion", "verify", "Sampling rigid slider-crank poses.");
    const { checkSliderCrankRigidMotion } = await import("@/lib/assembly/prepare-assembly");
    motion = checkSliderCrankRigidMotion({
      spec: loaded.spec,
      meshes: parts.meshes,
      connectionId: input.connectionId,
      steps: input.motionSteps ?? 9,
    });
  } else {
    mode = "joint";
    checker = "sampled-joint-motion";
    emitProgress(ctx, "assembly.motion", "verify", "Sampling the declared rotation range.");
    motion = checkMotionRange({
      spec: loaded.spec,
      meshes: parts.meshes,
      connectionId: input.connectionId,
      ...(input.motionSteps !== undefined ? { steps: input.motionSteps } : {}),
    });
  }
  const record = asRecord(motion);
  const evidence: EvidenceEntry[] = [evidenceEntry({
    id: "motion:" + input.connectionId,
    layer: "motion",
    status: record?.status,
    reason: typeof record?.reason === "string" ? record.reason : undefined,
    scope: scopeFrom(motion),
    provenance: { checker, specSha256: loaded.specSha256 },
  })];
  return {
    result: { specSha256: loaded.specSha256, connectionId: input.connectionId, mode, motion },
    evidence,
    warnings: loaded.warnings,
    backend: "none",
  };
}

function summarizeSequence(record: Record<string, unknown>): Record<string, unknown> {
  const results = Array.isArray(record.results) ? record.results : [];
  return {
    method: record.method ?? null,
    specificationSha256: record.specificationSha256 ?? null,
    maxPairTestsPerPose: record.maxPairTestsPerPose ?? null,
    offlineEvaluation: record.offlineEvaluation ?? null,
    coverage: record.coverage ?? null,
    status: evidenceStatusFromValidation(record.status),
    reason: typeof record.reason === "string" ? bounded(record.reason) : null,
    budgetMs: record.budgetMs ?? null,
    elapsedMs: record.elapsedMs ?? null,
    trajectoryExpansions: record.trajectoryExpansions ?? [],
    screwExpansions: record.screwExpansions ?? [],
    partHashes: record.partHashes ?? null,
    remainingInstanceIds: record.remainingInstanceIds ?? [],
    results: results.map((item) => {
      const row = asRecord(item);
      return {
        operationId: row?.operationId ?? null,
        instanceId: row?.instanceId ?? null,
        status: evidenceStatusFromValidation(row?.status),
        reason: typeof row?.reason === "string" ? bounded(row.reason) : null,
      };
    }),
  };
}

/**
 * Removal evidence: the axial path of one connection when connectionId is
 * given, otherwise the declared removal sequence of the whole assembly.
 */
export async function assemblyRemovalHandler(
  input: OperationInput<"assembly.removal">,
  ctx: OperationContext,
): Promise<OperationOutcome<AssemblyRemovalResult>> {
  const loaded = await loadAssemblySpec(ctx, input);
  if (input.connectionId !== undefined
    && !loaded.spec.connections.some((connection) => connection.id === input.connectionId)) {
    throw unknownConnection(loaded.spec, input.connectionId);
  }
  const parts = await loadPartMeshes(ctx, loaded, input);
  ctx.signal?.throwIfAborted();

  if (input.connectionId !== undefined) {
    emitProgress(ctx, "assembly.removal", "verify", "Sampling the axial removal path of the connection.");
    const path = checkDisassemblyPath({
      spec: loaded.spec,
      meshes: parts.meshes,
      connectionId: input.connectionId,
      ...(input.pathSteps !== undefined ? { steps: input.pathSteps } : {}),
    });
    const record = asRecord(path);
    const evidence: EvidenceEntry[] = [evidenceEntry({
      id: "removal:" + input.connectionId,
      layer: "removal",
      status: record?.status,
      reason: typeof record?.reason === "string" ? record.reason : undefined,
      scope: scopeFrom(path),
      provenance: { checker: "sampled-joint-disassembly-path", specSha256: loaded.specSha256 },
    })];
    return {
      result: { specSha256: loaded.specSha256, mode: "joint-path", connectionId: input.connectionId, path },
      evidence,
      warnings: loaded.warnings,
      backend: "none",
    };
  }

  emitProgress(ctx, "assembly.removal", "verify", "Evaluating the declared removal sequence.");
  const hasScrewRemoval = loaded.spec.operations.some(
    (operation) => operation.action === "disassemble" && operation.screwTrajectory !== undefined,
  );
  const sequence = checkDeclaredPoseDisassembly({
    spec: loaded.spec,
    meshes: parts.meshes,
    ...(hasScrewRemoval ? { budgetMs: 15_000 } : {}),
  });
  const record = asRecord(sequence) ?? {};
  const evidence: EvidenceEntry[] = [evidenceEntry({
    id: "removal:declared-sequence",
    layer: "removal",
    status: record.status,
    reason: typeof record.reason === "string" ? record.reason : undefined,
    scope: scopeFrom(sequence),
    provenance: {
      checker: typeof record.method === "string" ? record.method : "declared-pose-disassembly",
      specSha256: loaded.specSha256,
    },
  })];
  return {
    result: {
      specSha256: loaded.specSha256,
      mode: "declared-sequence",
      sequence: input.detail === "full" ? sequence : summarizeSequence(record),
    },
    evidence,
    warnings: loaded.warnings,
    backend: "none",
  };
}

/** Sampled cylindrical-tool reachability over the placed instance meshes. */
export async function assemblyToolAccessHandler(
  input: OperationInput<"assembly.toolAccess">,
  ctx: OperationContext,
): Promise<OperationOutcome<AssemblyToolAccessResult>> {
  const loaded = await loadAssemblySpec(ctx, input);
  const parts = await loadPartMeshes(ctx, loaded, input);
  ctx.signal?.throwIfAborted();
  const provenance = { specSha256: loaded.specSha256 };
  const notRun = (reason: string): OperationOutcome<AssemblyToolAccessResult> => ({
    result: { specSha256: loaded.specSha256, report: null, reason },
    evidence: [evidenceEntry({ id: "toolAccess:sampled", layer: "toolAccess", status: "NOT_RUN", reason, provenance })],
    warnings: loaded.warnings,
    backend: "none",
  });

  const declaration = loaded.spec.toolAccess;
  if (!declaration) {
    return notRun("The specification declares no tool access.");
  }
  const unavailable = loaded.spec.instances.filter((instance) => {
    const part = loaded.spec.parts.find((item) => item.id === instance.partId);
    return part?.source !== "generated" || parts.meshes[instance.partId] === undefined;
  });
  if (unavailable.length > 0) {
    return notRun(
      "A declared instance lacks an available generated-part mesh: "
        + unavailable.map((instance) => instance.id).join(", ") + ".",
    );
  }

  emitProgress(ctx, "assembly.toolAccess", "verify", "Sampling declared tool approaches.");
  const report = checkSampledToolAccess({
    declaration,
    instances: loaded.spec.instances.map((instance) => ({
      instanceId: instance.id,
      partId: instance.partId,
      transform: instance.transform,
      stl: parts.meshes[instance.partId],
    })),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  const evidence: EvidenceEntry[] = [evidenceEntry({
    id: "toolAccess:sampled",
    layer: "toolAccess",
    status: report.status,
    reason: report.reason,
    scope: report.coverage,
    provenance: { checker: report.checkerVersion, specSha256: loaded.specSha256 },
  })];
  return {
    result: { specSha256: loaded.specSha256, report },
    evidence,
    warnings: loaded.warnings,
    backend: "none",
  };
}
