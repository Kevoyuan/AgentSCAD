import { analyzeClosedManifoldTopology } from "../geometry/closed-manifold-topology";
import { readBinaryStl } from "../geometry/stl-mesh";

/** Exact STL edge connectivity; never merge near vertices or infer cavity solids. */
export function checkPartConnectivity(stl: Buffer) {
  const base = {
    method: "exact-edge-components-and-separating-plane/v1",
    coverage:
      "Stored Float32 mesh coordinates only. A single closed edge-connected surface is not proof of no self-intersections, positive wall thickness, manufacture or function.",
  };
  const result = (
    status: "PASS" | "FAIL" | "ERROR" | "NOT_RUN",
    reason: string,
    components: Array<{ min: number[]; max: number[] }> = [],
    separator: null | { axis: number; lower: number; upper: number } = null,
    edgeDefects: null | {
      count: number;
      examples: Array<{ endpointsMm: number[][]; incidentTriangles: number; orientationBalance: number }>;
    } = null,
  ) => ({ ...base, status, reason, components, separator, edgeDefects });

  if (stl.length >= 84 && stl.readUInt32LE(80) > 50000) {
    return result("NOT_RUN", "Connectivity exceeds the 50000 triangle budget");
  }
  let mesh;
  try {
    mesh = readBinaryStl(stl);
  } catch (e) {
    return result("ERROR", String(e));
  }

  const topo = analyzeClosedManifoldTopology(mesh);
  if (!topo.ok) {
    if (topo.kind === "edge_defects") {
      return result("NOT_RUN", topo.reason, [], null, topo.edgeDefects);
    }
    return result("ERROR", topo.reason);
  }

  const components = topo.components.map(comp => ({ min: [...comp.min], max: [...comp.max] }));
  if (components.length === 1) {
    return result(
      "PASS",
      "One closed edge-connected surface; solid validity and minimum connection thickness remain unverified",
      components,
    );
  }
  for (let axis = 0; axis < 3; axis++) {
    const sorted = [...components].sort((a, b) => a.min[axis] - b.min[axis]);
    let upper = sorted[0].max[axis];
    for (const box of sorted.slice(1)) {
      if (box.min[axis] - upper > 1e-6) {
        return result(
          "FAIL",
          "An empty axis-aligned slab separates this declared part into disconnected pieces",
          components,
          { axis, lower: upper, upper: box.min[axis] },
        );
      }
      upper = Math.max(upper, box.max[axis]);
    }
  }
  return result(
    "NOT_RUN",
    "Multiple closed surfaces without a certified separating slab: cavities, touching or overlapping shells require further solid analysis",
    components,
  );
}
