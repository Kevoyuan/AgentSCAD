import fs from "node:fs/promises";
import { emitProgress, type OperationContext, type OperationInput } from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { workspaceRelative } from "@/lib/core/workspace/paths";
import { bounded, loadAssemblySpec, resolvePartPaths } from "./common";

export interface AssemblyMeshInfo {
  path: string | null;
  exists: boolean;
  bytes: number | null;
  reason?: string;
}

export interface AssemblyInspectResult {
  specSha256: string;
  units: string;
  coordinateSystem: string;
  groundedInstanceId: string | null;
  counts: {
    parts: number;
    instances: number;
    subassemblies: number;
    connections: number;
    motions: number;
    operations: number;
  };
  parts: Array<{
    id: string;
    name: string;
    source: string;
    selector: string;
    material: string | null;
    quantity: number;
    mesh: AssemblyMeshInfo | null;
  }>;
  instances: Array<{ id: string; partId: string; subassemblyId: string | null; translationMm: number[] }>;
  subassemblies: Array<{ id: string; name: string; parentId: string | null }>;
  connections: Array<{
    id: string;
    type: string;
    a: string;
    b: string;
    boreInstanceId: string | null;
    range: unknown;
    hasFrames: boolean;
    fitStationsMm: number[] | null;
    allowedContact: string[];
  }>;
  motions: Array<{ id: string; inputConnectionId: string; range: unknown; hasSourceInput: boolean }>;
  operations: Array<{
    id: string;
    action: string;
    instanceId: string;
    waypoints: number;
    hasScrewTrajectory: boolean;
    hasRigidTrajectory: boolean;
    tools: string[];
  }>;
  translationProbes: Array<{ id: string; instanceId: string; samples: number; expected: string }>;
  toolAccess: {
    toolRadiusMm: number;
    toolLengthMm: number;
    fromMm: number;
    contactMm: number;
    samples: number | null;
    approaches: Array<{ id: string; instanceId: string; direction: number[] }>;
  } | null;
  manufacturing: unknown;
  assumptions: string[];
  unknowns: string[];
  /** What a verification would still need from the caller. */
  requirements: {
    generatedPartIds: string[];
    missingPartIds: string[];
    measurableConnectionIds: string[];
    connectionsWithoutBore: string[];
    disassemblyOperations: number;
    assemblyOperations: number;
    hasToolAccess: boolean;
  };
}

/**
 * Validate a specification and summarise what it declares. This reports
 * declarations and file availability only: no geometry is measured, so no
 * evidence entry is emitted.
 */
export async function assemblyInspectHandler(
  input: OperationInput<"assembly.inspect">,
  ctx: OperationContext,
): Promise<OperationOutcome<AssemblyInspectResult>> {
  const loaded = await loadAssemblySpec(ctx, input);
  emitProgress(ctx, "assembly.inspect", "verify", "Summarising the declared specification.");
  const spec = loaded.spec;
  const resolution = await resolvePartPaths(ctx, loaded, input, { allowMissing: true });
  const meshInfo: Record<string, AssemblyMeshInfo> = {};
  for (const [partId, filePath] of Object.entries(resolution.paths)) {
    const stat = await fs.stat(filePath);
    meshInfo[partId] = { path: await workspaceRelative(ctx, filePath), exists: true, bytes: stat.size };
  }
  for (const item of resolution.missing) {
    meshInfo[item.partId] = { path: null, exists: false, bytes: null, reason: bounded(item.reason) };
  }

  const generatedPartIds = spec.parts.filter((part) => part.source === "generated").map((part) => part.id);
  const measurable = spec.connections.filter(
    (connection) => connection.type === "revolute" || connection.type === "prismatic",
  );
  const result: AssemblyInspectResult = {
    specSha256: loaded.specSha256,
    units: spec.units,
    coordinateSystem: spec.coordinateSystem,
    groundedInstanceId: spec.groundedInstanceId,
    counts: {
      parts: spec.parts.length,
      instances: spec.instances.length,
      subassemblies: spec.subassemblies.length,
      connections: spec.connections.length,
      motions: spec.motions.length,
      operations: spec.operations.length,
    },
    parts: spec.parts.map((part) => ({
      id: part.id,
      name: part.name,
      source: part.source,
      selector: part.selector,
      material: part.material,
      quantity: spec.instances.filter((instance) => instance.partId === part.id).length,
      mesh: part.source === "generated" ? meshInfo[part.id] ?? null : null,
    })),
    instances: spec.instances.map((instance) => ({
      id: instance.id,
      partId: instance.partId,
      subassemblyId: instance.subassemblyId,
      translationMm: [instance.transform[3], instance.transform[7], instance.transform[11]],
    })),
    subassemblies: spec.subassemblies.map((subassembly) => ({
      id: subassembly.id,
      name: subassembly.name,
      parentId: subassembly.parentId,
    })),
    connections: spec.connections.map((connection) => ({
      id: connection.id,
      type: connection.type,
      a: connection.a,
      b: connection.b,
      boreInstanceId: connection.boreInstanceId ?? null,
      range: connection.range,
      hasFrames: connection.frameA !== null && connection.frameB !== null,
      fitStationsMm: connection.fitStationsMm ?? null,
      allowedContact: connection.allowedContact,
    })),
    motions: spec.motions.map((motion) => ({
      id: motion.id,
      inputConnectionId: motion.inputConnectionId,
      range: motion.range,
      hasSourceInput: motion.sourceInput !== undefined,
    })),
    operations: spec.operations.map((operation) => ({
      id: operation.id,
      action: operation.action,
      instanceId: operation.instanceId,
      waypoints: operation.waypoints.length,
      hasScrewTrajectory: operation.screwTrajectory !== undefined,
      hasRigidTrajectory: operation.rigidTrajectory !== undefined,
      tools: operation.tools,
    })),
    translationProbes: (spec.translationProbes ?? []).map((probe) => ({
      id: probe.id,
      instanceId: probe.instanceId,
      samples: probe.samples,
      expected: probe.expected,
    })),
    toolAccess: spec.toolAccess
      ? {
          toolRadiusMm: spec.toolAccess.toolRadiusMm,
          toolLengthMm: spec.toolAccess.toolLengthMm,
          fromMm: spec.toolAccess.fromMm,
          contactMm: spec.toolAccess.contactMm,
          samples: spec.toolAccess.samples ?? null,
          approaches: spec.toolAccess.approaches.map((approach) => ({
            id: approach.id,
            instanceId: approach.instanceId,
            direction: [...approach.direction],
          })),
        }
      : null,
    manufacturing: spec.manufacturing,
    assumptions: spec.assumptions,
    unknowns: spec.unknowns,
    requirements: {
      generatedPartIds,
      missingPartIds: resolution.missing.map((item) => item.partId),
      measurableConnectionIds: measurable.map((connection) => connection.id),
      connectionsWithoutBore: measurable
        .filter((connection) => connection.boreInstanceId === undefined)
        .map((connection) => connection.id),
      disassemblyOperations: spec.operations.filter((operation) => operation.action === "disassemble").length,
      assemblyOperations: spec.operations.filter((operation) => operation.action === "assemble").length,
      hasToolAccess: spec.toolAccess !== undefined,
    },
  };
  return { result, warnings: loaded.warnings, backend: "none" };
}
