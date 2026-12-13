import { analyzeShells, parseStl, weldMesh, type ShellTopology, type WeldedMesh } from "@/lib/core/step";
import type { RawMeshData } from "@/lib/validation/validation-types";

/**
 * Mesh measurements computed in TypeScript from the STL that was actually
 * produced. They describe the mesh: they do not prove that the mesh is the
 * intended part, and they do not transfer to a manufactured object.
 */

export interface ShellSummary {
  index: number;
  triangles: number;
  kind: "closed" | "open";
  orientation: "outward" | "inward" | "not_applicable";
  signedVolumeMm3: number | null;
  boundaryEdges: number;
  nonManifoldEdges: number;
  bounds: { min: number[]; max: number[] };
}

export interface MeshAnalysis {
  /** The shape the shared validation checkers consume. */
  raw: RawMeshData;
  bounds: { min: number[]; max: number[]; size: number[] };
  topology: ShellTopology;
  welded: WeldedMesh;
  shells: ShellSummary[];
  warnings: string[];
}

function shellBounds(welded: WeldedMesh, triangles: readonly number[]): { min: number[]; max: number[] } {
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const triangle of triangles) {
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = welded.triangles[triangle * 3 + corner] * 3;
      for (let axis = 0; axis < 3; axis += 1) {
        const value = welded.vertices[vertex + axis];
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
    }
  }
  return { min, max };
}

export function analyzeStlBuffer(buffer: Buffer): MeshAnalysis {
  const mesh = parseStl(buffer);
  const welded = weldMesh(mesh);
  const topology = analyzeShells(welded);
  const warnings: string[] = [];

  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (let index = 0; index < welded.vertices.length; index += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = welded.vertices[index + axis];
      if (value < min[axis]) min[axis] = value;
      if (value > max[axis]) max[axis] = value;
    }
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];

  const shells: ShellSummary[] = topology.shells.map((shell, index) => ({
    index,
    triangles: shell.triangles.length,
    kind: shell.kind,
    orientation: shell.orientation,
    signedVolumeMm3: shell.signedVolumeMm3,
    boundaryEdges: shell.boundaryEdges,
    nonManifoldEdges: shell.nonManifoldEdges,
    bounds: shellBounds(welded, shell.triangles),
  }));

  const isWatertight =
    topology.shells.length > 0 &&
    topology.openShellCount === 0 &&
    topology.boundaryEdgeCount === 0 &&
    topology.nonManifoldEdgeCount === 0;
  const signedVolume = topology.shells.reduce(
    (total, shell) => total + (shell.signedVolumeMm3 ?? 0),
    0,
  );
  const isVolume = isWatertight && signedVolume > 0;

  const vertices = welded.vertexCount;
  const faces = welded.triangleCount;
  const edges = topology.edgeCount;
  const eulerCharacteristic = vertices - edges + faces;
  const componentCount = topology.shells.length;

  let genus = 0;
  if (isWatertight) {
    const raw = (2 * componentCount - eulerCharacteristic) / 2;
    if (Number.isInteger(raw) && raw >= 0) {
      genus = raw;
    } else {
      warnings.push(
        "Euler characteristic " +
          eulerCharacteristic +
          " is not consistent with closed orientable shells; genus is reported as 0.",
      );
    }
  }

  if (topology.openShellCount > 0) {
    warnings.push(
      topology.openShellCount +
        " open shell(s) with " +
        topology.boundaryEdgeCount +
        " boundary edge(s); the mesh is not a closed solid.",
    );
  }
  if (topology.nonManifoldEdgeCount > 0) {
    warnings.push(topology.nonManifoldEdgeCount + " non-manifold edge(s) detected.");
  }
  if (welded.droppedDegenerate > 0) {
    warnings.push(welded.droppedDegenerate + " degenerate triangle(s) were dropped while welding.");
  }
  const inward = shells.filter((shell) => shell.orientation === "inward").length;
  if (inward > 0) {
    warnings.push(
      inward + " closed shell(s) are wound inward; signed volume counts them as cavities.",
    );
  }

  const raw: RawMeshData = {
    bbox: { length: size[0], width: size[1], height: size[2], unit: "mm" },
    vertices,
    faces,
    edges,
    isWatertight,
    isVolume,
    componentCount,
    eulerCharacteristic,
    genus,
    volume: isWatertight ? signedVolume : null,
    // Rotation-independent per-shell extents need an oriented bounding box,
    // which only the Python validator computes. B002 stays SKIP without it.
  };

  return { raw, bounds: { min, max, size }, topology, welded, shells, warnings };
}
