import fs from "node:fs/promises";
import { AgentScadError, type OperationContext, type OperationInput } from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { resolveWorkspacePath } from "@/lib/core/workspace/paths";
import { MAX_STL_BYTES } from "./common";
import { analyzeStlBuffer, type ShellSummary } from "./mesh-data";

export interface InspectResult {
  bounds?: { min: number[]; max: number[]; size: number[]; unit: "mm" };
  triangles?: {
    count: number;
    vertices: number;
    edges: number;
    droppedDegenerate: number;
    weldToleranceMm: number;
  };
  topology?: {
    watertight: boolean;
    volume: boolean;
    eulerCharacteristic: number;
    genus: number;
    closedShells: number;
    openShells: number;
    boundaryEdges: number;
    nonManifoldEdges: number;
    /** Enclosed volume in mm3; null when the mesh is not a closed solid. */
    volumeMm3: number | null;
  };
  components?: { count: number; shells: ShellSummary[]; truncated: boolean };
}

const DEFAULT_MAX_COMPONENTS = 50;

/**
 * Measure an STL. This returns measurements only: no evidence entry is emitted,
 * because a measurement is not a requirement verdict.
 */
export async function inspectHandler(
  input: OperationInput<"inspect">,
  ctx: OperationContext,
): Promise<OperationOutcome<InspectResult>> {
  const stlPath = await resolveWorkspacePath(ctx, input.stlPath, { mustExist: true });
  const stat = await fs.stat(stlPath);
  if (stat.size > MAX_STL_BYTES) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "inspect",
      message: "STL is " + stat.size + " bytes; the limit is " + MAX_STL_BYTES + ".",
      recoverable: true,
    });
  }

  const analysis = analyzeStlBuffer(await fs.readFile(stlPath));
  const include = new Set(input.include ?? ["bounds", "topology", "components", "triangles"]);
  const result: InspectResult = {};

  if (include.has("bounds")) {
    result.bounds = { ...analysis.bounds, unit: "mm" };
  }
  if (include.has("triangles")) {
    result.triangles = {
      count: analysis.welded.triangleCount,
      vertices: analysis.welded.vertexCount,
      edges: analysis.topology.edgeCount,
      droppedDegenerate: analysis.welded.droppedDegenerate,
      weldToleranceMm: analysis.welded.toleranceMm,
    };
  }
  if (include.has("topology")) {
    result.topology = {
      watertight: analysis.raw.isWatertight,
      volume: analysis.raw.isVolume,
      eulerCharacteristic: analysis.raw.eulerCharacteristic,
      genus: analysis.raw.genus,
      closedShells: analysis.topology.closedShellCount,
      openShells: analysis.topology.openShellCount,
      boundaryEdges: analysis.topology.boundaryEdgeCount,
      nonManifoldEdges: analysis.topology.nonManifoldEdgeCount,
      volumeMm3: analysis.raw.volume ?? null,
    };
  }
  if (include.has("components")) {
    const maxComponents = input.maxComponents ?? DEFAULT_MAX_COMPONENTS;
    result.components = {
      count: analysis.shells.length,
      shells: analysis.shells.slice(0, maxComponents),
      truncated: analysis.shells.length > maxComponents,
    };
  }

  return { result, warnings: analysis.warnings, backend: "none" };
}
