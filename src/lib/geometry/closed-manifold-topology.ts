import type { TriangleMesh } from "./stl-mesh";

export const DEGENERATE_CROSS_EPSILON = 1e-12;

export const TRIANGLE_KIND_NON_DEGENERATE = 0;
export const TRIANGLE_KIND_COLLINEAR_BRIDGE = 1;
export const TRIANGLE_KIND_COLLAPSED_EDGE = 2;

export interface EdgeDefectExample {
  endpointsMm: number[][];
  incidentTriangles: number;
  orientationBalance: number;
}

export interface ClosedManifoldComponent {
  min: [number, number, number];
  max: [number, number, number];
  nonDegenerateCount: number;
  sampleTriangles: number[];
}

export type ClosedManifoldTopology =
  | {
      ok: true;
      nonDegenerateCount: number;
      collinearBridgeCount: number;
      collapsedEdgeCount: number;
      kinds: Uint8Array;
      componentOfTriangle: Int32Array;
      components: ClosedManifoldComponent[];
    }
  | {
      ok: false;
      kind: "error";
      reason: string;
    }
  | {
      ok: false;
      kind: "edge_defects";
      reason: string;
      edgeDefects: {
        count: number;
        examples: EdgeDefectExample[];
      };
    };

/**
 * Analyzes closed 2-manifold boundary topology on stored STL coordinates.
 *
 * Float32 binary STL quantization from Manifold can emit two harmless seam
 * artifacts along valid watertight boundaries:
 * 1. Collinear T-junction stitch triangles (`uniq === 3`, cross <= 1e-12) whose
 *    three distinct half-edges balance the adjacent split edges.
 * 2. Collapsed-edge slivers (`uniq === 2`, e.g. `(p, p, q)`) sitting directly
 *    on an existing edge `{p, q}` of at least one non-degenerate face.
 *
 * Detached slivers, single-point triangles (`uniq === 1`), all-degenerate
 * meshes, degenerate-only shells, and open/non-manifold edges fail closed.
 */
export function analyzeClosedManifoldTopology(mesh: TriangleMesh): ClosedManifoldTopology {
  const count = mesh.triangleCount;
  const c = mesh.coordinates;
  if (!Number.isInteger(count) || count <= 0 || c.length !== count * 9) {
    return { ok: false, kind: "error", reason: "Mesh contains no triangles" };
  }

  const kinds = new Uint8Array(count);
  const parents = Int32Array.from({ length: count }, (_, i) => i);
  const find = (initial: number): number => {
    let i = initial;
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]];
      i = parents[i];
    }
    return i;
  };

  const edges = new Map<string, { triangle: number; count: number; orientation: number; hasNonDegenerate: boolean }>();
  const collapsedEdges: Array<{ triangle: number; edgeKey: string }> = [];
  let nonDegenerateCount = 0;
  let collinearBridgeCount = 0;

  for (let i = 0; i < count; i++) {
    const base = i * 9;
    for (let k = 0; k < 9; k++) {
      if (!Number.isFinite(c[base + k])) {
        return { ok: false, kind: "error", reason: "Non-finite triangle coordinate" };
      }
    }

    const v0 = `${c[base]},${c[base + 1]},${c[base + 2]}`;
    const v1 = `${c[base + 3]},${c[base + 4]},${c[base + 5]}`;
    const v2 = `${c[base + 6]},${c[base + 7]},${c[base + 8]}`;

    if (v0 === v1 && v1 === v2) {
      return { ok: false, kind: "error", reason: "Degenerate triangle vertices" };
    }

    if (v0 === v1 || v1 === v2 || v2 === v0) {
      const p = v0;
      const q = v1 !== v0 ? v1 : v2;
      const edgeKey = p < q ? `${p}|${q}` : `${q}|${p}`;
      kinds[i] = TRIANGLE_KIND_COLLAPSED_EDGE;
      collapsedEdges.push({ triangle: i, edgeKey });
      continue;
    }

    const ux = c[base + 3] - c[base];
    const uy = c[base + 4] - c[base + 1];
    const uz = c[base + 5] - c[base + 2];
    const vx = c[base + 6] - c[base];
    const vy = c[base + 7] - c[base + 1];
    const vz = c[base + 8] - c[base + 2];
    const crossMag = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);

    const isNonDegenerate = crossMag > DEGENERATE_CROSS_EPSILON;
    if (isNonDegenerate) {
      kinds[i] = TRIANGLE_KIND_NON_DEGENERATE;
      nonDegenerateCount++;
    } else {
      kinds[i] = TRIANGLE_KIND_COLLINEAR_BRIDGE;
      collinearBridgeCount++;
    }

    const verts = [v0, v1, v2];
    for (let j = 0; j < 3; j++) {
      const a = verts[j];
      const b = verts[(j + 1) % 3];
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      const sign = a < b ? 1 : -1;
      const existing = edges.get(key);
      if (existing) {
        parents[find(i)] = find(existing.triangle);
        existing.count++;
        existing.orientation += sign;
        if (isNonDegenerate) existing.hasNonDegenerate = true;
      } else {
        edges.set(key, { triangle: i, count: 1, orientation: sign, hasNonDegenerate: isNonDegenerate });
      }
    }
  }

  if (nonDegenerateCount === 0) {
    return { ok: false, kind: "error", reason: "Zero-area triangle" };
  }

  // Adversarial guard: a collapsed sliver is admissible only if its non-zero
  // segment lies directly on an edge shared with a non-degenerate face.
  for (const sliver of collapsedEdges) {
    const host = edges.get(sliver.edgeKey);
    if (!host || !host.hasNonDegenerate) {
      return { ok: false, kind: "error", reason: "Zero-area triangle" };
    }
  }

  const badEdges = [...edges.entries()].filter(([, edge]) => edge.count !== 2 || edge.orientation !== 0);
  if (badEdges.length > 0) {
    const examples: EdgeDefectExample[] = badEdges.slice(0, 4).map(([key, edge]) => ({
      endpointsMm: key.split("|").map(vertex => vertex.split(",").map(Number)),
      incidentTriangles: edge.count,
      orientationBalance: edge.orientation,
    }));
    const detail = examples
      .map(
        edge =>
          `edge ${edge.endpointsMm.map(v => `[${v.join(", ")}]`).join(" to ")} mm: ${edge.incidentTriangles} incident triangles, orientation balance ${edge.orientationBalance}`,
      )
      .join("; ");
    return {
      ok: false,
      kind: "edge_defects",
      reason: `Open, inconsistently oriented or non-manifold edges prevent closed-surface connectivity certification. ${badEdges.length} defective edges; ${detail}.`,
      edgeDefects: { count: badEdges.length, examples },
    };
  }

  const rootToComponent = new Map<number, number>();
  const components: ClosedManifoldComponent[] = [];
  const componentOfTriangle = new Int32Array(count);

  for (let i = 0; i < count; i++) {
    if (kinds[i] === TRIANGLE_KIND_COLLAPSED_EDGE) continue;
    const root = find(i);
    let compIdx = rootToComponent.get(root);
    if (compIdx === undefined) {
      compIdx = components.length;
      rootToComponent.set(root, compIdx);
      components.push({
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity],
        nonDegenerateCount: 0,
        sampleTriangles: [],
      });
    }
    componentOfTriangle[i] = compIdx;
    const comp = components[compIdx];
    const base = i * 9;
    for (let v = 0; v < 3; v++) {
      for (let axis = 0; axis < 3; axis++) {
        const val = c[base + v * 3 + axis];
        if (val < comp.min[axis]) comp.min[axis] = val;
        if (val > comp.max[axis]) comp.max[axis] = val;
      }
    }
    if (kinds[i] === TRIANGLE_KIND_NON_DEGENERATE) {
      comp.nonDegenerateCount++;
      if (
        comp.sampleTriangles.length < 4 &&
        !comp.sampleTriangles.some(prev => {
          const a = prev * 9;
          return c[a] === c[base] && c[a + 1] === c[base + 1] && c[a + 2] === c[base + 2];
        })
      ) {
        comp.sampleTriangles.push(i);
      }
    }
  }

  if (components.some(comp => comp.nonDegenerateCount === 0)) {
    return { ok: false, kind: "error", reason: "Zero-area triangle" };
  }

  for (const sliver of collapsedEdges) {
    const host = edges.get(sliver.edgeKey)!;
    componentOfTriangle[sliver.triangle] = componentOfTriangle[host.triangle];
  }

  return {
    ok: true,
    nonDegenerateCount,
    collinearBridgeCount,
    collapsedEdgeCount: collapsedEdges.length,
    kinds,
    componentOfTriangle,
    components,
  };
}
