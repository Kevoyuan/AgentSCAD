import { expect, test } from "bun:test";
import { analyzeClosedManifoldTopology } from "./closed-manifold-topology";
import type { TriangleMesh, Vec3 } from "./stl-mesh";

function makeMesh(triangles: Vec3[][]): TriangleMesh {
  const coordinates = new Float64Array(triangles.length * 9);
  for (let i = 0; i < triangles.length; i++) {
    for (let v = 0; v < 3; v++) {
      coordinates.set(triangles[i][v], i * 9 + v * 3);
    }
  }
  return { coordinates, triangleCount: triangles.length };
}

function tetra(size = 1, offset: Vec3 = [0, 0, 0]): Vec3[][] {
  const p: Vec3[] = [
    [0, 0, 0],
    [size, 0, 0],
    [0, size, 0],
    [0, 0, size],
  ].map(v => [v[0] + offset[0], v[1] + offset[1], v[2] + offset[2]]);
  return [
    [0, 2, 1],
    [0, 1, 3],
    [0, 3, 2],
    [1, 2, 3],
  ].map(t => t.map(idx => p[idx]));
}

test("accepts a closed tetrahedron with a seam-collapsed triangle on an existing edge", () => {
  const base = tetra();
  const collapsedOnEdge: Vec3[] = [
    [0, 0, 0],
    [0, 0, 0],
    [1, 0, 0],
  ];
  const topo = analyzeClosedManifoldTopology(makeMesh([...base, collapsedOnEdge]));
  expect(topo.ok).toBe(true);
  if (!topo.ok) return;
  expect(topo.nonDegenerateCount).toBe(4);
  expect(topo.collapsedEdgeCount).toBe(1);
  expect(topo.components).toHaveLength(1);
  expect(topo.componentOfTriangle[4]).toBe(0);
});

test("accepts a closed T-junction mesh stitched by a collinear three-vertex bridge triangle", () => {
  const base = tetra(2);
  // Split edge (0,0,0) -> (2,0,0) at midpoint (1,0,0) on face [0,2,1] -> [0,0,0],[0,2,0],[2,0,0]
  const split = [
    [[0, 0, 0], [0, 2, 0], [1, 0, 0]] as Vec3[],
    [[1, 0, 0], [0, 2, 0], [2, 0, 0]] as Vec3[],
    // Collinear stitch bridging (0,0,0) -> (1,0,0) -> (2,0,0) -> (0,0,0)
    [[0, 0, 0], [1, 0, 0], [2, 0, 0]] as Vec3[],
    ...base.slice(1),
  ];
  const topo = analyzeClosedManifoldTopology(makeMesh(split));
  expect(topo.ok).toBe(true);
  if (!topo.ok) return;
  expect(topo.collinearBridgeCount).toBe(1);
  expect(topo.nonDegenerateCount).toBe(5);
  expect(topo.components).toHaveLength(1);
});

test("rejects a detached collapsed-edge sliver not lying on any non-degenerate edge", () => {
  const base = tetra();
  const detachedSliver: Vec3[] = [
    [5, 5, 5],
    [5, 5, 5],
    [6, 5, 5],
  ];
  const topo = analyzeClosedManifoldTopology(makeMesh([...base, detachedSliver]));
  expect(topo.ok).toBe(false);
  if (topo.ok) return;
  expect(topo.kind).toBe("error");
});

test("rejects triple-collapsed point triangles and all-degenerate meshes", () => {
  const base = tetra();
  const pointTri: Vec3[] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const withPoint = analyzeClosedManifoldTopology(makeMesh([...base, pointTri]));
  expect(withPoint).toEqual({ ok: false, kind: "error", reason: "Degenerate triangle vertices" });

  const allDegenerate = analyzeClosedManifoldTopology(
    makeMesh([
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
    ]),
  );
  expect(allDegenerate).toEqual({ ok: false, kind: "error", reason: "Zero-area triangle" });
});

test("reports edge defects on an open tetrahedron even with a valid collapsed edge", () => {
  const openBase = tetra().slice(1);
  const collapsedOnValidEdge: Vec3[] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 1],
  ];
  const topo = analyzeClosedManifoldTopology(makeMesh([...openBase, collapsedOnValidEdge]));
  expect(topo.ok).toBe(false);
  if (topo.ok) return;
  expect(topo.kind).toBe("edge_defects");
  if (topo.kind === "edge_defects") {
    expect(topo.edgeDefects.count).toBe(3);
  }
});
