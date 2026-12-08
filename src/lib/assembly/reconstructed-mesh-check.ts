import { createHash } from "crypto";
import { readBinaryStl, type Vec3 } from "../geometry/stl-mesh";
import { comparePlanarSurfaceCoverage } from "./planar-surface-coverage";

const CELL_LIMIT = 60_000;
const CELL_BIAS = 65_536;
const CELL_STRIDE = 131_072;

function gridCellKey(cx: number, cy: number, cz: number): number | string {
  if (
    cx >= -CELL_LIMIT &&
    cx <= CELL_LIMIT &&
    cy >= -CELL_LIMIT &&
    cy <= CELL_LIMIT &&
    cz >= -CELL_LIMIT &&
    cz <= CELL_LIMIT
  ) {
    return ((cx + CELL_BIAS) * CELL_STRIDE + (cy + CELL_BIAS)) * CELL_STRIDE + (cz + CELL_BIAS);
  }
  return `${cx},${cy},${cz}`;
}

function toTriangleList(coords: Float64Array): Vec3[][] {
  const list: Vec3[][] = new Array(coords.length / 9);
  for (let t = 0, i = 0; i < coords.length; i += 9, t++) {
    list[t] = [
      [coords[i], coords[i + 1], coords[i + 2]],
      [coords[i + 3], coords[i + 4], coords[i + 5]],
      [coords[i + 6], coords[i + 7], coords[i + 8]],
    ];
  }
  return list;
}

function transformFlatCoordinates(coords: Float64Array, m: readonly number[]): Float64Array {
  const out = new Float64Array(coords.length);
  const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3];
  const m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
  const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11];
  for (let i = 0; i < coords.length; i += 3) {
    const x = coords[i];
    const y = coords[i + 1];
    const z = coords[i + 2];
    out[i] = m0 * x + m1 * y + m2 * z + m3;
    out[i + 1] = m4 * x + m5 * y + m6 * z + m7;
    out[i + 2] = m8 * x + m9 * y + m10 * z + m11;
  }
  return out;
}

function flatBounds(coords: Float64Array): [number, number, number, number, number, number] {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < coords.length; i += 3) {
    const x = coords[i];
    const y = coords[i + 1];
    const z = coords[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return [minX, minY, minZ, maxX, maxY, maxZ];
}

function matchPermutedTriangle(
  ax0: number, ay0: number, az0: number,
  ax1: number, ay1: number, az1: number,
  ax2: number, ay2: number, az2: number,
  bx0: number, by0: number, bz0: number,
  bx1: number, by1: number, bz1: number,
  bx2: number, by2: number, bz2: number,
  tolerance: number,
): number {
  let d0: number;
  let d1: number;
  let d2: number;

  // [0, 1, 2]
  d0 = Math.hypot(ax0 - bx0, ay0 - by0, az0 - bz0);
  if (d0 <= tolerance) {
    d1 = Math.hypot(ax1 - bx1, ay1 - by1, az1 - bz1);
    if (d1 <= tolerance) {
      d2 = Math.hypot(ax2 - bx2, ay2 - by2, az2 - bz2);
      if (d2 <= tolerance) return Math.max(d0, d1, d2);
    }
  }
  // [0, 2, 1]
  if (d0 <= tolerance) {
    d1 = Math.hypot(ax1 - bx2, ay1 - by2, az1 - bz2);
    if (d1 <= tolerance) {
      d2 = Math.hypot(ax2 - bx1, ay2 - by1, az2 - bz1);
      if (d2 <= tolerance) return Math.max(d0, d1, d2);
    }
  }
  // [1, 0, 2]
  d0 = Math.hypot(ax0 - bx1, ay0 - by1, az0 - bz1);
  if (d0 <= tolerance) {
    d1 = Math.hypot(ax1 - bx0, ay1 - by0, az1 - bz0);
    if (d1 <= tolerance) {
      d2 = Math.hypot(ax2 - bx2, ay2 - by2, az2 - bz2);
      if (d2 <= tolerance) return Math.max(d0, d1, d2);
    }
  }
  // [1, 2, 0]
  if (d0 <= tolerance) {
    d1 = Math.hypot(ax1 - bx2, ay1 - by2, az1 - bz2);
    if (d1 <= tolerance) {
      d2 = Math.hypot(ax2 - bx0, ay2 - by0, az2 - bz0);
      if (d2 <= tolerance) return Math.max(d0, d1, d2);
    }
  }
  // [2, 0, 1]
  d0 = Math.hypot(ax0 - bx2, ay0 - by2, az0 - bz2);
  if (d0 <= tolerance) {
    d1 = Math.hypot(ax1 - bx0, ay1 - by0, az1 - bz0);
    if (d1 <= tolerance) {
      d2 = Math.hypot(ax2 - bx1, ay2 - by1, az2 - bz1);
      if (d2 <= tolerance) return Math.max(d0, d1, d2);
    }
  }
  // [2, 1, 0]
  if (d0 <= tolerance) {
    d1 = Math.hypot(ax1 - bx1, ay1 - by1, az1 - bz1);
    if (d1 <= tolerance) {
      d2 = Math.hypot(ax2 - bx0, ay2 - by0, az2 - bz0);
      if (d2 <= tolerance) return Math.max(d0, d1, d2);
    }
  }
  return -1;
}

/** Conservative per-pose tessellated surface comparison.
 * Identical triangles get fast exact correspondence; re-triangulated planar
 * faces require independent bidirectional area coverage to earn PASS.
 * Missing evidence never becomes PASS. No volume/topology/motion claims.
 */
export function checkReconstructedMesh(input: { local: Buffer; posed: Buffer; transform: number[]; toleranceMm?: number; surfaceComparison?: "triangles" | "bounded-cover" }) {
  const strict = input.surfaceComparison === "triangles";
  const tolerance = input.toleranceMm ?? 1e-4;
  const m = [...input.transform];
  if (!(tolerance >= 1e-6 && tolerance <= 0.1) || m.length !== 16 || m.some(x => !Number.isFinite(x))) throw new Error("Invalid reconstruction transform/tolerance");
  if (m.slice(12).some((x, i) => Math.abs(x - (i === 3 ? 1 : 0)) > 1e-8)) throw new Error("Expected homogeneous transform");
  for (let a = 0; a < 3; a++) for (let b = a; b < 3; b++) {
    const dot = m[a] * m[b] + m[4+a] * m[4+b] + m[8+a] * m[8+b];
    if (Math.abs(dot - (a === b ? 1 : 0)) > 1e-6) throw new Error("Expected rigid transform");
  }
  const det = m[0]*(m[5]*m[10]-m[6]*m[9])-m[1]*(m[4]*m[10]-m[6]*m[8])+m[2]*(m[4]*m[9]-m[5]*m[8]);
  if (Math.abs(det - 1) > 1e-6) throw new Error("Expected right-handed transform");
  const local = readBinaryStl(input.local), posed = readBinaryStl(input.posed);
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const base = { method: "bijective-triangle-vertex-correspondence/v1", localSha256: sha(input.local), posedSha256: sha(input.posed), transform: m, toleranceMm: tolerance,
    coverage: "Unoriented triangulated surfaces at one pose; no watertightness, semantic identity, motion or manufacturing claim." };
  if (local.triangleCount > 50_000 || posed.triangleCount > 50_000) return { ...base, status: "NOT_RUN", reason: "Triangle budget exceeded" };

  const aCoords = transformFlatCoordinates(local.coordinates, m);
  const bCoords = posed.coordinates;
  const aCount = local.triangleCount;
  const bCount = posed.triangleCount;

  const ab = flatBounds(aCoords);
  const bb = flatBounds(bCoords);
  const bboxErrorMm = Math.max(
    Math.abs(ab[0] - bb[0]),
    Math.abs(ab[1] - bb[1]),
    Math.abs(ab[2] - bb[2]),
    Math.abs(ab[3] - bb[3]),
    Math.abs(ab[4] - bb[4]),
    Math.abs(ab[5] - bb[5]),
  );
  if (bboxErrorMm > tolerance) return { ...base, status: "FAIL", reason: "Placed export and rendered pose have different bounds", bboxErrorMm };

  const planarFallback = (strictReason: string) => {
    if (strict) return { ...base, status: "NOT_RUN" as const, reason: strictReason, bboxErrorMm };
    const coverage = comparePlanarSurfaceCoverage(toTriangleList(aCoords), toTriangleList(bCoords), tolerance);
    return {
      ...base,
      method: coverage.method,
      status: coverage.status,
      reason: coverage.status === "PASS"
        ? "Re-triangulated surfaces have matching bidirectional planar area coverage within tolerance"
        : strictReason + " " + coverage.reason,
      bboxErrorMm, testedPairs: coverage.testedPairs,
      trianglesChecked: coverage.trianglesChecked,
      maximumAreaMismatchMm2: coverage.maximumAreaMismatchMm2,
      maximumAreaBudgetMm2: coverage.maximumAreaBudgetMm2,
      coverage: coverage.coverage,
    };
  };
  if (aCount !== bCount) return planarFallback("Triangulations differ.");

  const grid = new Map<number | string, number[]>();
  for (let i = 0; i < bCount; i++) {
    const off = i * 9;
    const cx = Math.floor((bCoords[off] + bCoords[off + 3] + bCoords[off + 6]) / 3 / tolerance);
    const cy = Math.floor((bCoords[off + 1] + bCoords[off + 4] + bCoords[off + 7]) / 3 / tolerance);
    const cz = Math.floor((bCoords[off + 2] + bCoords[off + 5] + bCoords[off + 8]) / 3 / tolerance);
    const key = gridCellKey(cx, cy, cz);
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }

  const used = new Uint8Array(bCount);
  let matchedTriangles = 0;
  let comparisons = 0;
  let maxVertexErrorMm = 0;

  for (let t = 0; t < aCount; t++) {
    const aOff = t * 9;
    const ax0 = aCoords[aOff], ay0 = aCoords[aOff + 1], az0 = aCoords[aOff + 2];
    const ax1 = aCoords[aOff + 3], ay1 = aCoords[aOff + 4], az1 = aCoords[aOff + 5];
    const ax2 = aCoords[aOff + 6], ay2 = aCoords[aOff + 7], az2 = aCoords[aOff + 8];
    const cx = Math.floor((ax0 + ax1 + ax2) / 3 / tolerance);
    const cy = Math.floor((ay0 + ay1 + ay2) / 3 / tolerance);
    const cz = Math.floor((az0 + az1 + az2) / 3 / tolerance);
    let match = -1;
    let error = Infinity;

    outer: for (let x = -1; x <= 1; x++) {
      for (let y = -1; y <= 1; y++) {
        for (let z = -1; z <= 1; z++) {
          const bucket = grid.get(gridCellKey(cx + x, cy + y, cz + z));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const i = bucket[k];
            if (used[i]) continue;
            if (++comparisons > 1_000_000) return { ...base, status: "NOT_RUN", reason: "Correspondence budget exceeded" };
            const bOff = i * 9;
            const e = matchPermutedTriangle(
              ax0, ay0, az0, ax1, ay1, az1, ax2, ay2, az2,
              bCoords[bOff], bCoords[bOff + 1], bCoords[bOff + 2],
              bCoords[bOff + 3], bCoords[bOff + 4], bCoords[bOff + 5],
              bCoords[bOff + 6], bCoords[bOff + 7], bCoords[bOff + 8],
              tolerance,
            );
            if (e >= 0) {
              match = i;
              error = e;
              break outer;
            }
          }
        }
      }
    }
    if (match < 0) return planarFallback("No triangle correspondence.");
    used[match] = 1;
    matchedTriangles++;
    if (error > maxVertexErrorMm) maxVertexErrorMm = error;
  }
  return {
    ...base,
    status: "PASS",
    reason: "Every transformed exported triangle matches one rendered-pose triangle within tolerance",
    matchedTriangles,
    maxVertexErrorMm,
    bboxErrorMm,
  };
}
