import { expect, test } from "bun:test";
import { compareSurfaceCover, findSurfaceDifference } from "./surface-cover";
import { boxTriangles, boxStl, mergeStl, translation } from "./__tests__/solids";

function stl(triangles: number[][][]) {
  const buffer = Buffer.alloc(84 + 50 * triangles.length);
  buffer.writeUInt32LE(triangles.length, 80);
  triangles.forEach((triangle, i) => triangle.flat().forEach((value, k) => buffer.writeFloatLE(value, 96 + i * 50 + k * 4)));
  return buffer;
}

const identity = translation(0, 0, 0);
const triangles = boxTriangles([0, 0, 0], [2, 3, 4]);
const original = stl(triangles);

test("boundary residuals need complete convex subdivision without dropping area", () => {
  const a = [0,0,0], b = [1,0,0], c = [0,1,0], center = [1/3,1/3,0];
  const refined = [[a,b,center], [b,c,center], [c,a,center]]
    .map(face => face.map(([x,y,z]) => [x+0.00009,y,z]));
  const result = compareSurfaceCover({ local: stl([[a,b,c]]), posed: stl(refined), transform: identity });
  expect(result.status).toBe("PASS");
  expect(result.maxCertifiedFragmentDistanceMm).toBeLessThanOrEqual(1e-4);
});

test("subdividing clipped remnants resolves long, retessellated seams within tolerance", () => {
  // Opposite diagonals, with every corner displaced by less than 0.001 mm.
  const a = [0, 0, 0], b = [70, 0, 0], c = [102, 17.44, 0], d = [32, 17.44, 0];
  const e = [-0.00061, -0.00014, 0.000009], f = [69.99926, -0.00029, 0.000002];
  const g = [102.00041, 17.43972, 0], h = [31.99975, 17.44009, 0.000006];
  const input = { local: stl([[a, b, c], [a, c, d]]), posed: stl([[e, f, h], [f, g, h]]),
    transform: identity, toleranceMm: 0.001, maxClipTests: 6000 };
  expect(compareSurfaceCover(input).status).toBe("NOT_RUN");
  const refined = compareSurfaceCover({ ...input, refineResiduals: true });
  expect(refined).toMatchObject({ status: "PASS", method: "bidirectional-convex-triangle-cover/v3" });
  expect(refined.maxCertifiedFragmentDistanceMm).toBeLessThanOrEqual(input.toleranceMm);
  expect(compareSurfaceCover({ ...input, refineResiduals: true, maxClipTests: 1 }).status).toBe("NOT_RUN");
});

test("bidirectional convex cover accepts alternate face diagonals and refinement", () => {
  const flipped: number[][][] = [];
  for (let i = 0; i < triangles.length; i += 2) {
    const [a, b, c] = triangles[i], d = triangles[i + 1][2];
    flipped.push([a, b, d], [b, c, d]);
  }
  const refined = triangles.flatMap(([a, b, c]) => {
    const center = a.map((value, k) => (value + b[k] + c[k]) / 3);
    return [[a, b, center], [b, c, center], [c, a, center]];
  });
  for (const posed of [stl(flipped), stl(refined), stl(flipped.map(triangle => [...triangle].reverse()))]) {
    const result = compareSurfaceCover({ local: original, posed, transform: identity });
    expect(result.status).toBe("PASS");
    expect(result.maxCertifiedFragmentDistanceMm).toBeLessThanOrEqual(1e-4);
  }
});

test("matching bounds and vertices cannot hide missing faces or extra interior surfaces", () => {
  const missing = stl(triangles.slice(2));
  const extra = mergeStl(original, boxStl([0.3, 0.3, 0.3], [0.6, 0.6, 0.6]));
  for (const posed of [missing, extra]) {
    expect(compareSurfaceCover({ local: original, posed, transform: identity }).status).toBe("NOT_RUN");
  }
  expect(compareSurfaceCover({ local: missing, posed: original, transform: identity }).status).toBe("NOT_RUN");
});

test("equal boundary vertices do not certify different nonplanar interiors", () => {
  const a = [0,0,0], b = [2,0,0], c = [2,2,1], d = [0,2,0];
  const first = stl([[a,b,c], [a,c,d]]);
  const second = stl([[a,b,d], [b,c,d]]);
  expect(compareSurfaceCover({ local: first, posed: second, transform: identity }).status).toBe("NOT_RUN");
  expect(compareSurfaceCover({ local: first, posed: second, transform: identity, refineResiduals: true }).status).toBe("NOT_RUN");
  const witness = findSurfaceDifference({ local: first, posed: second, transform: identity });
  expect(witness.status).toBe("DIFFERENT");
  expect(findSurfaceDifference({ local: first, posed: first, transform: identity }).status).toBe("NOT_RUN");
});

test("an uncovered interior hole remains uncertified even with identical outer boundaries", () => {
  const quad = (x0: number, y0: number, x1: number, y1: number) => [
    [[x0,y0,0], [x1,y0,0], [x1,y1,0]], [[x0,y0,0], [x1,y1,0], [x0,y1,0]]
  ];
  const full = stl(quad(0,0,2,2));
  const ring = stl([...quad(0,0,2,.9), ...quad(0,1.1,2,2), ...quad(0,.9,.9,1.1), ...quad(1.1,.9,2,1.1)]);
  expect(compareSurfaceCover({ local: full, posed: ring, transform: identity }).status).toBe("NOT_RUN");
  expect(compareSurfaceCover({ local: ring, posed: full, transform: identity }).status).toBe("NOT_RUN");
  expect(compareSurfaceCover({ local: full, posed: ring, transform: identity, refineResiduals: true }).status).toBe("NOT_RUN");
});

test("guarded cover preserves distance tolerances and deterministic resource limits", () => {
  const moved = stl(triangles.map(triangle => triangle.map(([x, y, z]) => [x + 4, y + 5, z + 6])));
  expect(compareSurfaceCover({ local: original, posed: moved, transform: translation(4, 5, 6) }).status).toBe("PASS");
  expect(compareSurfaceCover({ local: original, posed: moved, transform: translation(4, 5, 6.01) }).status).toBe("NOT_RUN");
  expect(compareSurfaceCover({ local: original, posed: moved, transform: translation(4, 5, 6), maxClipTests: 1 }).status).toBe("NOT_RUN");
  expect(() => compareSurfaceCover({ local: original, posed: moved, transform: identity, toleranceMm: NaN })).toThrow();
  expect(compareSurfaceCover({ local: original, posed: stl([[...triangles[0]].fill([0,0,0])]), transform: identity }).status).toBe("NOT_RUN");
});

test("seam-collapsed edge triangles pass surface cover only when on target surface and are caught when displaced", () => {
  const onEdge = stl([...triangles, [[0, 0, 0], [0, 0, 0], [2, 0, 0]]]);
  expect(compareSurfaceCover({ local: onEdge, posed: original, transform: identity }).status).toBe("PASS");
  const strayDegenerate = stl([...triangles, [[5, 5, 5], [5, 5, 5], [6, 5, 5]]]);
  expect(compareSurfaceCover({ local: strayDegenerate, posed: original, transform: identity }).status).toBe("NOT_RUN");
  const witness = findSurfaceDifference({ local: strayDegenerate, posed: original, transform: identity });
  expect(witness.status).toBe("DIFFERENT");
});

test("findSurfaceDifference preserves exact distanceTests accounting and witness distance", () => {
  const exhausted = findSurfaceDifference({
    local: original,
    posed: original,
    transform: identity,
    maxDistanceTests: 5,
  });
  expect(exhausted.status).toBe("NOT_RUN");
  expect(exhausted.reason).toContain("Point-distance budget exceeded");
  expect(exhausted.distanceTests).toBe(6);

  const shifted = stl(triangles.map(tri => tri.map(([x, y, z]) => [x + 2, y, z])));
  const diff = findSurfaceDifference({
    local: original,
    posed: shifted,
    transform: identity,
    toleranceMm: 1e-4,
    maxDistanceTests: 1000,
  });
  expect(diff.status).toBe("DIFFERENT");
  if (diff.status !== "DIFFERENT") throw new Error("Expected DIFFERENT");
  expect(diff.minimumDistanceMm).toBeCloseTo(2, 5);
});
