import { certifiedQuad, triangleDigest, triangleKey } from "../planar-pairs";
import { expect, test } from "bun:test";
import { boxStl } from "@/lib/geometry/__tests__/solids";
import { compareStepToMesh, parseStep, parseStl, weldMesh, writeStepFromStl, writeStepFromWelded } from "../index";

const opts = { compactPlanarPairs: true, timestamp: "2026-01-01T00:00:00" };
const cube = boxStl([11, -7, 3], [21, 13, 33]);

test("consolidates exact convex pairs without dropping vertices or changing topology or mass", () => {
  const mesh = weldMesh(parseStl(cube));
  const baseline = writeStepFromWelded(mesh);
  const compact = writeStepFromWelded(mesh, opts);
  expect(baseline.faceCount).toBe(12);
  expect(compact.faceCount).toBe(6);
  expect(compact.triangleCount).toBe(12);
  expect(compact.vertexCount).toBe(8);
  expect(compact.step).toBe(writeStepFromWelded(mesh, opts).step);
  const parsed = parseStep(compact.step);
  expect(parsed.shells[0].signedVolumeMm3).toBeCloseTo(6000, 7);
  expect(parsed.shells[0].orientation).toBe("outward");
  expect(compareStepToMesh(parsed, mesh)).toEqual([]);
  // Same bounding box and triangle count, different mesh: must not verify.
  mesh.vertices[0] += 0.1;
  expect(compareStepToMesh(parsed, mesh)).not.toEqual([]);
});

test("inward shell is re-oriented before pairing", () => {
  const mesh = weldMesh(parseStl(cube));
  for (let i=0; i<mesh.triangles.length; i+=3)
    [mesh.triangles[i], mesh.triangles[i+1]] = [mesh.triangles[i+1], mesh.triangles[i]];
  const compact = writeStepFromWelded(mesh, opts);
  expect(compact.faceCount).toBe(6);
  const parsed = parseStep(compact.step);
  expect(parsed.shells[0].orientation).toBe("outward");
  expect(compareStepToMesh(parsed, mesh)).toEqual([]);
});

test("a warped corner remains on its original triangular faces", () => {
  const mesh = weldMesh(parseStl(cube));
  mesh.vertices[0] += 1e-8;
  const compact = writeStepFromWelded(mesh, opts);
  expect(compact.faceCount).toBeGreaterThan(6);
  expect(compact.faceCount).toBeLessThan(12);
  expect(compareStepToMesh(parseStep(compact.step), mesh)).toEqual([]);
});

test("open components never participate in consolidation", () => {
  const two = Buffer.from(cube.subarray(0, 184));
  two.writeUInt32LE(2, 80);
  const open = writeStepFromStl(two, opts);
  expect(open.openShellCount).toBeGreaterThan(0);
  expect(open.faceCount).toBe(2);
});

test("reject ambiguous boundaries instead of absorbing bends, crossings, or tiny corners", () => {
  expect(certifiedQuad([[0,0,0],[2,0,0],[0.2,0.2,0],[0,2,0]])).toBe(false); // concave
  expect(certifiedQuad([[0,0,0],[2,2,0],[2,0,0],[0,2,0]])).toBe(false); // crossing
  expect(certifiedQuad([[0,0,0],[1,0,0],[2,1e-14,0],[0,2,0]])).toBe(false); // unsafe turn
  expect(certifiedQuad([[0,0,0],[1,0,0],[1,1,1e-15],[0,1,0]])).toBe(false); // exact, not epsilon
  expect(certifiedQuad([[0,0,0],[1,1,2],[1,1,3],[0,0,1]])).toBe(true); // prism wall
  expect(certifiedQuad([[0,0,0],[1,1,2],[2,0,2],[1,-1,0]])).toBe(false); // unsupported plane
});

test("disjoint shells keep their components; no consolidation crosses boundaries", () => {
  const b = boxStl([40, 0, 0], [41, 1, 1]);
  const input = Buffer.concat([cube, b.subarray(84)]);
  input.writeUInt32LE(24, 80);
  const mesh = weldMesh(parseStl(input));
  const result = writeStepFromWelded(mesh, opts);
  expect(result.closedShellCount).toBe(2);
  expect(result.faceCount).toBe(12);
  const parsed = parseStep(result.step);
  expect(parsed.shells.map(shell => shell.signedVolumeMm3).sort((a,b) => Number(a)-Number(b))).toEqual([
    expect.closeTo(1, 7), expect.closeTo(6000, 7)
  ]);
  expect(compareStepToMesh(parsed, mesh)).toEqual([]);
});

test("the fan proof is winding-sensitive and does not erase duplicate triangles", () => {
  const a: [number,number,number] = [1,0,0];
  const b: [number,number,number] = [0,1,0];
  const c: [number,number,number] = [0,0,1];
  expect(triangleKey(a,b,c)).toBe(triangleKey(c,a,b));
  expect(triangleKey(a,b,c)).not.toBe(triangleKey(a,c,b));
  const key = triangleKey(a,b,c);
  expect(triangleDigest([key])).not.toBe(triangleDigest([key,key]));
});
