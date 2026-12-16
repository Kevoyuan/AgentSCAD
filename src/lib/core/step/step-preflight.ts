import { planStepSolids, shellBounds, type PlannedSolid } from "./cavity-plan";
import { StepInputError, StepWriteError } from "./errors";
import { analyzeShells, type EdgeSample } from "./topology";
import type { WeldedMesh } from "./weld";

type Failure = "STEP_NO_SOLID" | "STEP_OPEN_SHELL" | "STEP_NESTED_SHELL_UNSUPPORTED" | "STEP_SOLID_COUNT_MISMATCH";

export interface StepPreflight {
  version: "step-mesh-preflight/1";
  status: "PASS" | "MISMATCH" | "INCONCLUSIVE";
  failure?: Failure;
  expectedSolidCount: number | null;
  solidCount: number | null;
  voidCount: number | null;
  closedShells: number;
  openShells: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
  weldToleranceMm: number;
  edgeSamples: EdgeSample[];
  shellSamples: {
    shell: number;
    role: "outer" | "void" | "open" | "unresolved";
    triangles: number;
    boundsMm: ReturnType<typeof shellBounds>;
  }[];
  truncated: boolean;
}

/** One topology pass and one cavity plan, both consumed by the STEP writer.
 * Local mesh evidence cannot certify the eventual native B-rep or prove intent.
 */
export function prepareStep(mesh: WeldedMesh, required?: "any" | number) {
  if (typeof required === "number" && (!Number.isSafeInteger(required) || required < 1)) {
    throw new StepInputError("Expected a positive integer number of closed solids.");
  }
  const edgeSamples: EdgeSample[] = [];
  const topology = analyzeShells(mesh, required === undefined ? undefined : edgeSamples);
  if (required === undefined) {
    return { topology, partPlan: planStepSolids(mesh, topology), preflight: undefined };
  }
  const { shells, closedShellCount, openShellCount, boundaryEdgeCount, nonManifoldEdgeCount } = topology;
  function evidence(plan: PlannedSolid[] | null, failure?: Failure): StepPreflight {
    const voids = plan ? new Set(plan.flatMap(solid => solid.voids)) : null;
    // Keep diagnostics bounded, prioritizing the open shells when present.
    const samples = openShellCount ? shells.flatMap((s, i) => s.kind === "open" ? [i] : []).slice(0, 8)
      : shells.slice(0, 8).map((_, i) => i);
    return {
      version: "step-mesh-preflight/1",
      status: !failure ? "PASS" : failure === "STEP_NESTED_SHELL_UNSUPPORTED" ? "INCONCLUSIVE" : "MISMATCH",
      ...(failure ? { failure } : {}),
      expectedSolidCount: required === "any" ? null : required ?? null,
      solidCount: plan?.length ?? null,
      voidCount: voids?.size ?? null,
      closedShells: closedShellCount, openShells: openShellCount,
      boundaryEdges: boundaryEdgeCount, nonManifoldEdges: nonManifoldEdgeCount,
      weldToleranceMm: mesh.toleranceMm, edgeSamples,
      shellSamples: samples.map(i => ({
        shell: i + 1,
        role: shells[i].kind === "open" ? "open" : !voids ? "unresolved" : voids.has(i) ? "void" : "outer",
        triangles: shells[i].triangles.length, boundsMm: shellBounds(mesh, shells[i]),
      })),
      truncated: samples.length < shells.length || edgeSamples.length < boundaryEdgeCount + nonManifoldEdgeCount,
    };
  }
  if (openShellCount || !closedShellCount) {
    const code = closedShellCount ? "STEP_OPEN_SHELL" : "STEP_NO_SOLID";
    throw new StepWriteError(
      `${code}: ${closedShellCount} closed and ${openShellCount} open shells; ${boundaryEdgeCount} boundary and ${nonManifoldEdgeCount} non-manifold or incorrectly wound edges. Inspect the reported edges before rebuilding.`,
      evidence(null, code),
    );
  }
  let partPlan: PlannedSolid[];
  try {
    partPlan = planStepSolids(mesh, topology);
  } catch (error) {
    if (!(error instanceof StepWriteError) || !error.message.startsWith("STEP_NESTED_SHELL_UNSUPPORTED:")) throw error;
    throw new StepWriteError(error.message, evidence(null, "STEP_NESTED_SHELL_UNSUPPORTED"));
  }
  if (required !== "any" && partPlan.length !== required) {
    throw new StepWriteError(
      `STEP_SOLID_COUNT_MISMATCH: expected ${required} solids, measured ${partPlan.length} in the mesh export plan. Check component placement and cuts against the drawing.`,
      evidence(partPlan, "STEP_SOLID_COUNT_MISMATCH"),
    );
  }
  return { topology, partPlan, preflight: evidence(partPlan) };
}
