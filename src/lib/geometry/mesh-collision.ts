/**
 * Triangle-level collision between two tessellated meshes.
 *
 * Everything here is original and deliberately conservative:
 *
 * - A bounding-box overlap is never reported as a collision. The BVH only
 *   prunes; a verdict requires an actual triangle pair to intersect.
 * - "Separated" is only returned when every overlapping node pair was examined.
 *   If a traversal budget runs out first, the answer is `UNKNOWN`, because a
 *   budget is not evidence.
 * - Touching surfaces count as intersecting. The test cannot distinguish
 *   "resting in contact" from "penetrating by a micron", so a caller that wants
 *   contact tolerance has to declare it rather than have it silently assumed.
 * - Containment treats a multi-shell mesh as the UNION of its closed shells.
 *   Overlapping shell bounds are decidable; open or non-manifold meshes are not.
 *   Nested shells are read as solid, not as cavities (conservative: it blocks).
 *
 * The BVH is built once per mesh in local coordinates. A pose only transforms
 * the node bounds (conservatively: the box of the transformed box) and the
 * triangle vertices of the few candidate pairs, so sampling many poses does not
 * rebuild the tree.
 */
import type { TriangleMesh, Vec3 } from "./stl-mesh";
import { analyzeClosedManifoldTopology } from "./closed-manifold-topology";

/** Row-major 4x4; translation lives in entries 3, 7 and 11. */
export type Mat4 = number[] | Float64Array;

const IDENTITY: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const DEFAULT_LEAF_SIZE = 8;
const DEFAULT_EPSILON_MM = 1e-6;
/** Deterministic upper bound: sampling must not hang on a pathological input. */
const DEFAULT_MAX_PAIR_TESTS = 200_000;

export interface Bvh {
  mesh: TriangleMesh;
  /** Six values per node: minX, minY, minZ, maxX, maxY, maxZ. */
  bounds: Float64Array;
  /** Leaf: first index into `order`. Interior: left child index. */
  start: Int32Array;
  /** Leaf: triangle count (> 0). Interior: 0. */
  count: Int32Array;
  /** Interior: right child index. Leaf: -1. */
  right: Int32Array;
  /** Triangle indices grouped by leaf. */
  order: Int32Array;
  nodeCount: number;
  /** Triangles whose area is zero; they are never treated as colliding surfaces. */
  degenerateTriangles: number;
}

interface BvhInternals {
  triangleBoxes: Float64Array;
  degenerate: Uint8Array;
  localNormals: Float64Array | null;
}

interface PlacedMeta {
  kind: "identity" | "translation" | "general";
  tx: number;
  ty: number;
  tz: number;
}

const bvhInternalsMap = new WeakMap<Bvh, BvhInternals>();
const placedMetaMap = new WeakMap<PlacedBvh, PlacedMeta>();

// Single-threaded scratch buffer for up to 6 deduplicated segment-plane crossings.
const intervalCrossings = new Float64Array(18);

export function transformPoint(m: Mat4, p: Vec3): Vec3 {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

function isDegenerate(coordinates: Float64Array, triangle: number): boolean {
  const base = triangle * 9;
  const ax = coordinates[base], ay = coordinates[base + 1], az = coordinates[base + 2];
  const ux = coordinates[base + 3] - ax, uy = coordinates[base + 4] - ay, uz = coordinates[base + 5] - az;
  const vx = coordinates[base + 6] - ax, vy = coordinates[base + 7] - ay, vz = coordinates[base + 8] - az;
  const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
  return Math.hypot(cx, cy, cz) <= 1e-12;
}

function getBvhInternals(bvh: Bvh): BvhInternals {
  const cached = bvhInternalsMap.get(bvh);
  if (cached) return cached;
  const { mesh } = bvh;
  const count = mesh.triangleCount;
  const coords = mesh.coordinates;
  const triangleBoxes = new Float64Array(count * 6);
  const degenerate = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const b = i * 9;
    const x0 = coords[b], y0 = coords[b + 1], z0 = coords[b + 2];
    const x1 = coords[b + 3], y1 = coords[b + 4], z1 = coords[b + 5];
    const x2 = coords[b + 6], y2 = coords[b + 7], z2 = coords[b + 8];
    const o = i * 6;
    triangleBoxes[o] = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
    triangleBoxes[o + 1] = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    triangleBoxes[o + 2] = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
    triangleBoxes[o + 3] = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    triangleBoxes[o + 4] = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    triangleBoxes[o + 5] = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
    const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (Math.hypot(cx, cy, cz) <= 1e-12) degenerate[i] = 1;
  }
  const internals: BvhInternals = { triangleBoxes, degenerate, localNormals: null };
  bvhInternalsMap.set(bvh, internals);
  return internals;
}

function getLocalNormals(bvh: Bvh, internals: BvhInternals): Float64Array {
  if (internals.localNormals) return internals.localNormals;
  const coords = bvh.mesh.coordinates;
  const count = bvh.mesh.triangleCount;
  const normals = new Float64Array(count * 3);
  const { degenerate } = internals;
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    if (degenerate[i]) {
      normals[o] = NaN;
      normals[o + 1] = NaN;
      normals[o + 2] = NaN;
      continue;
    }
    const b = i * 9;
    const ux = coords[b + 3] - coords[b];
    const uy = coords[b + 4] - coords[b + 1];
    const uz = coords[b + 5] - coords[b + 2];
    const vx = coords[b + 6] - coords[b];
    const vy = coords[b + 7] - coords[b + 1];
    const vz = coords[b + 8] - coords[b + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 1e-12)) {
      normals[o] = NaN;
      normals[o + 1] = NaN;
      normals[o + 2] = NaN;
      continue;
    }
    normals[o] = nx / length;
    normals[o + 1] = ny / length;
    normals[o + 2] = nz / length;
  }
  internals.localNormals = normals;
  return normals;
}

function lessCentroid(centroids: Float64Array, axis: number, left: number, right: number): boolean {
  const dl = centroids[left * 3 + axis];
  const dr = centroids[right * 3 + axis];
  return dl !== dr ? dl < dr : left < right;
}

function insertionSortRange(order: Int32Array, centroids: Float64Array, axis: number, from: number, to: number): void {
  for (let i = from + 1; i < to; i++) {
    const item = order[i];
    const itemCoord = centroids[item * 3 + axis];
    let j = i - 1;
    while (j >= from) {
      const cand = order[j];
      const candCoord = centroids[cand * 3 + axis];
      if (candCoord < itemCoord || (candCoord === itemCoord && cand <= item)) break;
      order[j + 1] = cand;
      j--;
    }
    order[j + 1] = item;
  }
}

/** Deterministic in-place nth-element split placing all elements `< pivot` in `[from, target)` and `>= pivot` in `[target, to)`. */
function selectMedian(order: Int32Array, centroids: Float64Array, axis: number, from: number, to: number, target: number): void {
  let lo = from;
  let hi = to - 1;
  while (hi - lo > 16) {
    const mid = (lo + hi) >>> 1;
    // Median-of-three pivot into order[lo + 1]
    if (lessCentroid(centroids, axis, order[mid], order[lo])) {
      const t = order[mid]; order[mid] = order[lo]; order[lo] = t;
    }
    if (lessCentroid(centroids, axis, order[hi], order[lo])) {
      const t = order[hi]; order[hi] = order[lo]; order[lo] = t;
    }
    if (lessCentroid(centroids, axis, order[hi], order[mid])) {
      const t = order[hi]; order[hi] = order[mid]; order[mid] = t;
    }
    const pivotPos = lo + 1;
    const pivot = order[mid];
    order[mid] = order[pivotPos];
    order[pivotPos] = pivot;
    const pivotCoord = centroids[pivot * 3 + axis];

    let i = pivotPos;
    let j = hi;
    while (true) {
      do {
        i++;
      } while (
        centroids[order[i] * 3 + axis] < pivotCoord ||
        (centroids[order[i] * 3 + axis] === pivotCoord && order[i] < pivot)
      );
      do {
        j--;
      } while (
        centroids[order[j] * 3 + axis] > pivotCoord ||
        (centroids[order[j] * 3 + axis] === pivotCoord && order[j] > pivot)
      );
      if (i > j) break;
      const t = order[i]; order[i] = order[j]; order[j] = t;
    }
    order[pivotPos] = order[j];
    order[j] = pivot;
    if (j >= target) hi = j - 1;
    if (j <= target) lo = j + 1;
  }
  if (hi > lo) insertionSortRange(order, centroids, axis, lo, hi + 1);
}

/**
 * Median-split BVH over triangle centroids. Splits on the longest axis of the
 * node bounds, ties broken by triangle index, so the same mesh always yields the
 * same tree.
 */
export function buildBvh(mesh: TriangleMesh, leafSize = DEFAULT_LEAF_SIZE): Bvh {
  if (!Number.isInteger(mesh.triangleCount) || mesh.triangleCount < 0) throw new Error("Invalid triangle count");
  if (mesh.coordinates.length !== mesh.triangleCount * 9) throw new Error("Triangle table does not match its count");
  const size = Math.max(1, Math.trunc(leafSize));
  const count = mesh.triangleCount;
  const coords = mesh.coordinates;
  const triangleBoxes = new Float64Array(count * 6);
  const centroids = new Float64Array(count * 3);
  const degenerate = new Uint8Array(count);
  let degenerateTriangles = 0;

  for (let i = 0; i < count; i++) {
    const b = i * 9;
    const x0 = coords[b], y0 = coords[b + 1], z0 = coords[b + 2];
    const x1 = coords[b + 3], y1 = coords[b + 4], z1 = coords[b + 5];
    const x2 = coords[b + 6], y2 = coords[b + 7], z2 = coords[b + 8];
    const minX = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
    const minY = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    const minZ = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
    const maxX = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    const maxY = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    const maxZ = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
    const o = i * 6;
    triangleBoxes[o] = minX; triangleBoxes[o + 1] = minY; triangleBoxes[o + 2] = minZ;
    triangleBoxes[o + 3] = maxX; triangleBoxes[o + 4] = maxY; triangleBoxes[o + 5] = maxZ;
    centroids[i * 3] = (minX + maxX) / 2;
    centroids[i * 3 + 1] = (minY + maxY) / 2;
    centroids[i * 3 + 2] = (minZ + maxZ) / 2;

    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
    const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (Math.hypot(cx, cy, cz) <= 1e-12) {
      degenerate[i] = 1;
      degenerateTriangles++;
    }
  }

  const order = new Int32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;

  const maxNodes = Math.max(1, 2 * count);
  const bounds = new Float64Array(maxNodes * 6);
  const starts = new Int32Array(maxNodes);
  const counts = new Int32Array(maxNodes);
  const rights = new Int32Array(maxNodes);
  let nodeCount = 0;

  const build = (from: number, to: number): number => {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = from; i < to; i++) {
      const t = order[i] * 6;
      if (triangleBoxes[t] < minX) minX = triangleBoxes[t];
      if (triangleBoxes[t + 1] < minY) minY = triangleBoxes[t + 1];
      if (triangleBoxes[t + 2] < minZ) minZ = triangleBoxes[t + 2];
      if (triangleBoxes[t + 3] > maxX) maxX = triangleBoxes[t + 3];
      if (triangleBoxes[t + 4] > maxY) maxY = triangleBoxes[t + 4];
      if (triangleBoxes[t + 5] > maxZ) maxZ = triangleBoxes[t + 5];
    }
    const index = nodeCount++;
    const bo = index * 6;
    bounds[bo] = minX; bounds[bo + 1] = minY; bounds[bo + 2] = minZ;
    bounds[bo + 3] = maxX; bounds[bo + 4] = maxY; bounds[bo + 5] = maxZ;
    starts[index] = from;
    rights[index] = -1;
    if (to - from <= size) {
      counts[index] = to - from;
      return index;
    }
    counts[index] = 0;
    const extX = maxX - minX, extY = maxY - minY, extZ = maxZ - minZ;
    const axis = extX >= extY && extX >= extZ ? 0 : extY >= extZ ? 1 : 2;
    const mid = (from + to) >>> 1;
    selectMedian(order, centroids, axis, from, to, mid);
    starts[index] = build(from, mid);
    rights[index] = build(mid, to);
    return index;
  };

  if (count > 0) {
    build(0, count);
  } else {
    nodeCount = 1;
    starts[0] = 0; counts[0] = 0; rights[0] = -1;
    bounds[0] = Infinity; bounds[1] = Infinity; bounds[2] = Infinity;
    bounds[3] = -Infinity; bounds[4] = -Infinity; bounds[5] = -Infinity;
  }

  const bvh: Bvh = {
    mesh,
    bounds: bounds.slice(0, nodeCount * 6),
    start: starts.slice(0, nodeCount),
    count: counts.slice(0, nodeCount),
    right: rights.slice(0, nodeCount),
    order,
    nodeCount,
    degenerateTriangles,
  };
  bvhInternalsMap.set(bvh, { triangleBoxes, degenerate, localNormals: null });
  return bvh;
}

export interface PlacedBvh {
  bvh: Bvh;
  matrix: Mat4;
  /** Node bounds transformed into the query space; conservative, never tighter. */
  worldBounds: Float64Array;
}

function getPlacedMeta(placed: PlacedBvh): PlacedMeta {
  const cached = placedMetaMap.get(placed);
  if (cached) return cached;
  const m = placed.matrix;
  const rotIsIdentity =
    m[0] === 1 && m[1] === 0 && m[2] === 0 &&
    m[4] === 0 && m[5] === 1 && m[6] === 0 &&
    m[8] === 0 && m[9] === 0 && m[10] === 1 &&
    m[12] === 0 && m[13] === 0 && m[14] === 0 && m[15] === 1;
  const tx = m[3], ty = m[7], tz = m[11];
  const meta: PlacedMeta = rotIsIdentity
    ? (tx === 0 && ty === 0 && tz === 0
      ? { kind: "identity", tx: 0, ty: 0, tz: 0 }
      : { kind: "translation", tx, ty, tz })
    : { kind: "general", tx, ty, tz };
  placedMetaMap.set(placed, meta);
  return meta;
}

/** Transforms node bounds only. The box of a transformed box is a superset of the transformed geometry. */
export function placeBvh(bvh: Bvh, matrix: Mat4 = IDENTITY): PlacedBvh {
  if (matrix.length !== 16) throw new Error("A finite 4x4 matrix is required");
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(matrix[i])) throw new Error("A finite 4x4 matrix is required");
  }
  const rotIsIdentity =
    matrix[0] === 1 && matrix[1] === 0 && matrix[2] === 0 &&
    matrix[4] === 0 && matrix[5] === 1 && matrix[6] === 0 &&
    matrix[8] === 0 && matrix[9] === 0 && matrix[10] === 1 &&
    matrix[12] === 0 && matrix[13] === 0 && matrix[14] === 0 && matrix[15] === 1;
  const tx = matrix[3], ty = matrix[7], tz = matrix[11];
  let worldBounds: Float64Array;
  let meta: PlacedMeta;

  if (rotIsIdentity && tx === 0 && ty === 0 && tz === 0) {
    worldBounds = new Float64Array(bvh.bounds);
    meta = { kind: "identity", tx: 0, ty: 0, tz: 0 };
  } else if (rotIsIdentity) {
    worldBounds = new Float64Array(bvh.nodeCount * 6);
    const src = bvh.bounds;
    for (let o = 0; o < bvh.nodeCount * 6; o += 6) {
      worldBounds[o] = src[o] + tx;
      worldBounds[o + 1] = src[o + 1] + ty;
      worldBounds[o + 2] = src[o + 2] + tz;
      worldBounds[o + 3] = src[o + 3] + tx;
      worldBounds[o + 4] = src[o + 4] + ty;
      worldBounds[o + 5] = src[o + 5] + tz;
    }
    meta = { kind: "translation", tx, ty, tz };
  } else {
    worldBounds = new Float64Array(bvh.nodeCount * 6);
    const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
    const m4 = matrix[4], m5 = matrix[5], m6 = matrix[6];
    const m8 = matrix[8], m9 = matrix[9], m10 = matrix[10];
    for (let node = 0; node < bvh.nodeCount; node++) {
      const o = node * 6;
      const bx0 = bvh.bounds[o], by0 = bvh.bounds[o + 1], bz0 = bvh.bounds[o + 2];
      const bx1 = bvh.bounds[o + 3], by1 = bvh.bounds[o + 4], bz1 = bvh.bounds[o + 5];
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let corner = 0; corner < 8; corner++) {
        const x = (corner & 1) ? bx1 : bx0;
        const y = (corner & 2) ? by1 : by0;
        const z = (corner & 4) ? bz1 : bz0;
        const px = m0 * x + m1 * y + m2 * z + tx;
        const py = m4 * x + m5 * y + m6 * z + ty;
        const pz = m8 * x + m9 * y + m10 * z + tz;
        if (px < minX) minX = px; if (px > maxX) maxX = px;
        if (py < minY) minY = py; if (py > maxY) maxY = py;
        if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz;
      }
      worldBounds[o] = minX; worldBounds[o + 1] = minY; worldBounds[o + 2] = minZ;
      worldBounds[o + 3] = maxX; worldBounds[o + 4] = maxY; worldBounds[o + 5] = maxZ;
    }
    meta = { kind: "general", tx, ty, tz };
  }

  const placed: PlacedBvh = { bvh, matrix, worldBounds };
  placedMetaMap.set(placed, meta);
  return placed;
}

function boxesOverlap(a: Float64Array, ai: number, b: Float64Array, bi: number, epsilon: number): boolean {
  return a[ai] <= b[bi + 3] + epsilon && b[bi] <= a[ai + 3] + epsilon
    && a[ai + 1] <= b[bi + 4] + epsilon && b[bi + 1] <= a[ai + 4] + epsilon
    && a[ai + 2] <= b[bi + 5] + epsilon && b[bi + 2] <= a[ai + 5] + epsilon;
}

function edgeAxisSeparates(
  pu: number, pv: number, qu: number, qv: number,
  au0: number, av0: number, au1: number, av1: number, au2: number, av2: number,
  bu0: number, bv0: number, bu1: number, bv1: number, bu2: number, bv2: number,
  epsilon: number,
): boolean {
  const nx = -(qv - pv);
  const ny = qu - pu;
  const length = Math.hypot(nx, ny);
  if (!(length > 1e-12)) return false;
  const ux = nx / length;
  const uy = ny / length;
  const va0 = au0 * ux + av0 * uy;
  const va1 = au1 * ux + av1 * uy;
  const va2 = au2 * ux + av2 * uy;
  const minA = va0 < va1 ? (va0 < va2 ? va0 : va2) : (va1 < va2 ? va1 : va2);
  const maxA = va0 > va1 ? (va0 > va2 ? va0 : va2) : (va1 > va2 ? va1 : va2);
  const vb0 = bu0 * ux + bv0 * uy;
  const vb1 = bu1 * ux + bv1 * uy;
  const vb2 = bu2 * ux + bv2 * uy;
  const minB = vb0 < vb1 ? (vb0 < vb2 ? vb0 : vb2) : (vb1 < vb2 ? vb1 : vb2);
  const maxB = vb0 > vb1 ? (vb0 > vb2 ? vb0 : vb2) : (vb1 > vb2 ? vb1 : vb2);
  return maxA < minB - epsilon || maxB < minA - epsilon;
}

/**
 * Coplanar case: separating-axis test on the six edge normals. Exact for two
 * triangles, which are convex.
 */
function coplanarTrianglesOverlapScalar(
  a0x: number, a0y: number, a0z: number,
  a1x: number, a1y: number, a1z: number,
  a2x: number, a2y: number, a2z: number,
  b0x: number, b0y: number, b0z: number,
  b1x: number, b1y: number, b1z: number,
  b2x: number, b2y: number, b2z: number,
  nx: number, ny: number, nz: number,
  epsilon: number,
): boolean {
  // Drop the dominant axis so the projection keeps the most area.
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  let au0: number, av0: number, au1: number, av1: number, au2: number, av2: number;
  let bu0: number, bv0: number, bu1: number, bv1: number, bu2: number, bv2: number;
  if (ax >= ay && ax >= az) {
    au0 = a0y; av0 = a0z; au1 = a1y; av1 = a1z; au2 = a2y; av2 = a2z;
    bu0 = b0y; bv0 = b0z; bu1 = b1y; bv1 = b1z; bu2 = b2y; bv2 = b2z;
  } else if (ay >= az) {
    au0 = a0x; av0 = a0z; au1 = a1x; av1 = a1z; au2 = a2x; av2 = a2z;
    bu0 = b0x; bv0 = b0z; bu1 = b1x; bv1 = b1z; bu2 = b2x; bv2 = b2z;
  } else {
    au0 = a0x; av0 = a0y; au1 = a1x; av1 = a1y; au2 = a2x; av2 = a2y;
    bu0 = b0x; bv0 = b0y; bu1 = b1x; bv1 = b1y; bu2 = b2x; bv2 = b2y;
  }
  if (edgeAxisSeparates(au0, av0, au1, av1, au0, av0, au1, av1, au2, av2, bu0, bv0, bu1, bv1, bu2, bv2, epsilon)) return false;
  if (edgeAxisSeparates(au1, av1, au2, av2, au0, av0, au1, av1, au2, av2, bu0, bv0, bu1, bv1, bu2, bv2, epsilon)) return false;
  if (edgeAxisSeparates(au2, av2, au0, av0, au0, av0, au1, av1, au2, av2, bu0, bv0, bu1, bv1, bu2, bv2, epsilon)) return false;
  if (edgeAxisSeparates(bu0, bv0, bu1, bv1, au0, av0, au1, av1, au2, av2, bu0, bv0, bu1, bv1, bu2, bv2, epsilon)) return false;
  if (edgeAxisSeparates(bu1, bv1, bu2, bv2, au0, av0, au1, av1, au2, av2, bu0, bv0, bu1, bv1, bu2, bv2, epsilon)) return false;
  if (edgeAxisSeparates(bu2, bv2, bu0, bv0, au0, av0, au1, av1, au2, av2, bu0, bv0, bu1, bv1, bu2, bv2, epsilon)) return false;
  return true;
}

function pushCrossing(count: number, x: number, y: number, z: number, epsilon: number): number {
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    if (Math.hypot(intervalCrossings[o] - x, intervalCrossings[o + 1] - y, intervalCrossings[o + 2] - z) <= epsilon) {
      return count;
    }
  }
  const o = count * 3;
  intervalCrossings[o] = x;
  intervalCrossings[o + 1] = y;
  intervalCrossings[o + 2] = z;
  return count + 1;
}

function triangleLineInterval(
  x0: number, y0: number, z0: number, d0: number,
  x1: number, y1: number, z1: number, d1: number,
  x2: number, y2: number, z2: number, d2: number,
  axisX: number, axisY: number, axisZ: number,
  epsilon: number,
): number {
  let count = 0;
  if (Math.abs(d0) <= epsilon) count = pushCrossing(count, x0, y0, z0, epsilon);
  if (d0 * d1 < 0) {
    const t = d0 / (d0 - d1);
    count = pushCrossing(count, x0 + t * (x1 - x0), y0 + t * (y1 - y0), z0 + t * (z1 - z0), epsilon);
  }
  if (Math.abs(d1) <= epsilon) count = pushCrossing(count, x1, y1, z1, epsilon);
  if (d1 * d2 < 0) {
    const t = d1 / (d1 - d2);
    count = pushCrossing(count, x1 + t * (x2 - x1), y1 + t * (y2 - y1), z1 + t * (z2 - z1), epsilon);
  }
  if (Math.abs(d2) <= epsilon) count = pushCrossing(count, x2, y2, z2, epsilon);
  if (d2 * d0 < 0) {
    const t = d2 / (d2 - d0);
    count = pushCrossing(count, x2 + t * (x0 - x2), y2 + t * (y0 - y2), z2 + t * (z0 - z2), epsilon);
  }
  if (count === 0) return 0;
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    const value = intervalCrossings[o] * axisX + intervalCrossings[o + 1] * axisY + intervalCrossings[o + 2] * axisZ;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  intervalCrossings[0] = min;
  intervalCrossings[1] = max;
  return count;
}

function intersectTrianglesScalar(
  a0x: number, a0y: number, a0z: number,
  a1x: number, a1y: number, a1z: number,
  a2x: number, a2y: number, a2z: number,
  b0x: number, b0y: number, b0z: number,
  b1x: number, b1y: number, b1z: number,
  b2x: number, b2y: number, b2z: number,
  nAx: number, nAy: number, nAz: number,
  nBx: number, nBy: number, nBz: number,
  epsilon: number,
): boolean {
  const planeB = nBx * b0x + nBy * b0y + nBz * b0z;
  const d0 = nBx * a0x + nBy * a0y + nBz * a0z - planeB;
  const d1 = nBx * a1x + nBy * a1y + nBz * a1z - planeB;
  const d2 = nBx * a2x + nBy * a2y + nBz * a2z - planeB;
  if ((d0 > epsilon && d1 > epsilon && d2 > epsilon) || (d0 < -epsilon && d1 < -epsilon && d2 < -epsilon)) return false;

  const planeA = nAx * a0x + nAy * a0y + nAz * a0z;
  const e0 = nAx * b0x + nAy * b0y + nAz * b0z - planeA;
  const e1 = nAx * b1x + nAy * b1y + nAz * b1z - planeA;
  const e2 = nAx * b2x + nAy * b2y + nAz * b2z - planeA;
  if ((e0 > epsilon && e1 > epsilon && e2 > epsilon) || (e0 < -epsilon && e1 < -epsilon && e2 < -epsilon)) return false;

  const aOnPlane = Math.abs(d0) <= epsilon && Math.abs(d1) <= epsilon && Math.abs(d2) <= epsilon;
  const bOnPlane = Math.abs(e0) <= epsilon && Math.abs(e1) <= epsilon && Math.abs(e2) <= epsilon;
  if (aOnPlane || bOnPlane) {
    return coplanarTrianglesOverlapScalar(
      a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z,
      b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z,
      nBx, nBy, nBz, epsilon,
    );
  }

  const dirX = nAy * nBz - nAz * nBy;
  const dirY = nAz * nBx - nAx * nBz;
  const dirZ = nAx * nBy - nAy * nBx;
  const length = Math.hypot(dirX, dirY, dirZ);
  // Parallel planes that are not coplanar cannot meet; the sign tests above
  // already ruled out a straddling triangle.
  if (!(length > 1e-12)) return false;
  const axisX = dirX / length;
  const axisY = dirY / length;
  const axisZ = dirZ / length;

  if (triangleLineInterval(a0x, a0y, a0z, d0, a1x, a1y, a1z, d1, a2x, a2y, a2z, d2, axisX, axisY, axisZ, epsilon) === 0) {
    return false;
  }
  const minA = intervalCrossings[0];
  const maxA = intervalCrossings[1];
  if (triangleLineInterval(b0x, b0y, b0z, e0, b1x, b1y, b1z, e1, b2x, b2y, b2z, e2, axisX, axisY, axisZ, epsilon) === 0) {
    return false;
  }
  const minB = intervalCrossings[0];
  const maxB = intervalCrossings[1];
  return (minA > minB ? minA : minB) <= (maxA < maxB ? maxA : maxB) + epsilon;
}

/**
 * Triangle-triangle intersection after the interval-overlap formulation: each
 * triangle is cut by the other's plane and the two cut segments must overlap on
 * the planes' intersection line.
 */
export function trianglesIntersect(a0: Vec3, a1: Vec3, a2: Vec3, b0: Vec3, b1: Vec3, b2: Vec3, epsilon = DEFAULT_EPSILON_MM): boolean {
  const aux = a1[0] - a0[0], auy = a1[1] - a0[1], auz = a1[2] - a0[2];
  const avx = a2[0] - a0[0], avy = a2[1] - a0[1], avz = a2[2] - a0[2];
  const anx = auy * avz - auz * avy, any = auz * avx - aux * avz, anz = aux * avy - auy * avx;
  const alen = Math.hypot(anx, any, anz);
  if (!(alen > 1e-12)) return false;

  const bux = b1[0] - b0[0], buy = b1[1] - b0[1], buz = b1[2] - b0[2];
  const bvx = b2[0] - b0[0], bvy = b2[1] - b0[1], bvz = b2[2] - b0[2];
  const bnx = buy * bvz - buz * bvy, bny = buz * bvx - bux * bvz, bnz = bux * bvy - buy * bvx;
  const blen = Math.hypot(bnx, bny, bnz);
  if (!(blen > 1e-12)) return false;

  return intersectTrianglesScalar(
    a0[0], a0[1], a0[2], a1[0], a1[1], a1[2], a2[0], a2[1], a2[2],
    b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], b2[0], b2[1], b2[2],
    anx / alen, any / alen, anz / alen,
    bnx / blen, bny / blen, bnz / blen,
    epsilon,
  );
}

export type CollisionStatus = "INTERSECT" | "CONTAINED" | "SEPARATED" | "UNKNOWN";

export interface CollisionResult {
  status: CollisionStatus;
  /** True when the meshes interfere. `UNKNOWN` is never treated as clear. */
  blocked: boolean;
  /** First intersecting triangle pair, for diagnosis. Indices are into each mesh. */
  pair: { a: number; b: number } | null;
  /** A point inside the intersection, useful for reporting where it happened. */
  point: Vec3 | null;
  testedPairs: number;
  /** True when the traversal budget ran out before the question was answered. */
  budgetExhausted: boolean;
  /** Zero-area triangles are skipped; their presence is reported, not hidden. */
  degenerateTriangles: { a: number; b: number };
  reason: string;
}

/**
 * Möller–Trumbore. Returns the ray parameter, or null when the ray misses.
 * `t <= 0` is a miss so a point on the surface is not counted as a crossing.
 */
function rayTriangleHitScalar(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  minT: number,
): number | null {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  const px = dy * e2z - dz * e2y;
  const py = dz * e2x - dx * e2z;
  const pz = dx * e2y - dy * e2x;
  const determinant = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(determinant) < 1e-12) return null;
  const inverse = 1 / determinant;
  const tx = ox - ax, ty = oy - ay, tz = oz - az;
  const u = (tx * px + ty * py + tz * pz) * inverse;
  if (u < 0 || u > 1) return null;
  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * inverse;
  if (v < 0 || u + v > 1) return null;
  const t = (e2x * qx + e2y * qy + e2z * qz) * inverse;
  return t > minT ? t : null;
}

/** Slab test; a ray starting inside counts as hitting. */
function rayHitsBoxScalar(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  bounds: Float64Array, offset: number,
): boolean {
  let near = -Infinity, far = Infinity;
  const l0 = bounds[offset], h0 = bounds[offset + 3];
  if (Math.abs(dx) < 1e-12) {
    if (ox < l0 || ox > h0) return false;
  } else {
    const t1 = (l0 - ox) / dx, t2 = (h0 - ox) / dx;
    const minT = t1 < t2 ? t1 : t2, maxT = t1 > t2 ? t1 : t2;
    if (minT > near) near = minT;
    if (maxT < far) far = maxT;
    if (near > far) return false;
  }
  const l1 = bounds[offset + 1], h1 = bounds[offset + 4];
  if (Math.abs(dy) < 1e-12) {
    if (oy < l1 || oy > h1) return false;
  } else {
    const t1 = (l1 - oy) / dy, t2 = (h1 - oy) / dy;
    const minT = t1 < t2 ? t1 : t2, maxT = t1 > t2 ? t1 : t2;
    if (minT > near) near = minT;
    if (maxT < far) far = maxT;
    if (near > far) return false;
  }
  const l2 = bounds[offset + 2], h2 = bounds[offset + 5];
  if (Math.abs(dz) < 1e-12) {
    if (oz < l2 || oz > h2) return false;
  } else {
    const t1 = (l2 - oz) / dz, t2 = (h2 - oz) / dz;
    const minT = t1 < t2 ? t1 : t2, maxT = t1 > t2 ? t1 : t2;
    if (minT > near) near = minT;
    if (maxT < far) far = maxT;
    if (near > far) return false;
  }
  return far > 0;
}

/** Returns entry distance along ray `[near, maxDist)`, or `Infinity` when missed or `<= minT`. */
function rayBoxEntryScalar(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  bounds: Float64Array, offset: number,
  minT: number, maxDist: number,
): number {
  let near = -Infinity, far = Infinity;
  const l0 = bounds[offset], h0 = bounds[offset + 3];
  if (Math.abs(dx) < 1e-12) {
    if (ox < l0 || ox > h0) return Infinity;
  } else {
    const t1 = (l0 - ox) / dx, t2 = (h0 - ox) / dx;
    const lo = t1 < t2 ? t1 : t2, hi = t1 > t2 ? t1 : t2;
    if (lo > near) near = lo;
    if (hi < far) far = hi;
    if (near > far) return Infinity;
  }
  const l1 = bounds[offset + 1], h1 = bounds[offset + 4];
  if (Math.abs(dy) < 1e-12) {
    if (oy < l1 || oy > h1) return Infinity;
  } else {
    const t1 = (l1 - oy) / dy, t2 = (h1 - oy) / dy;
    const lo = t1 < t2 ? t1 : t2, hi = t1 > t2 ? t1 : t2;
    if (lo > near) near = lo;
    if (hi < far) far = hi;
    if (near > far) return Infinity;
  }
  const l2 = bounds[offset + 2], h2 = bounds[offset + 5];
  if (Math.abs(dz) < 1e-12) {
    if (oz < l2 || oz > h2) return Infinity;
  } else {
    const t1 = (l2 - oz) / dz, t2 = (h2 - oz) / dz;
    const lo = t1 < t2 ? t1 : t2, hi = t1 > t2 ? t1 : t2;
    if (lo > near) near = lo;
    if (hi < far) far = hi;
    if (near > far) return Infinity;
  }
  if (far <= minT || near >= maxDist) return Infinity;
  return near;
}

/**
 * Nearest positive two-sided ray/triangle distance for a BVH-indexed local mesh,
 * matching `bench/geometry.ts:nearestTriangleHit` in O(log T) average time.
 */
export function nearestBvhRayHit(bvh: Bvh, origin: Vec3, direction: Vec3, maxDistance: number): number | null {
  if (bvh.mesh.triangleCount === 0 || !(maxDistance > 1e-6)) return null;
  const ox = origin[0], oy = origin[1], oz = origin[2];
  const dx = direction[0], dy = direction[1], dz = direction[2];
  const { bounds, start, count, right, order, mesh } = bvh;
  const coords = mesh.coordinates;
  let best = maxDistance;
  if (rayBoxEntryScalar(ox, oy, oz, dx, dy, dz, bounds, 0, 1e-6, best) === Infinity) return null;

  const nodeStack: number[] = [0];
  const distStack: number[] = [0];
  while (nodeStack.length > 0) {
    const node = nodeStack.pop()!;
    const entry = distStack.pop()!;
    if (entry >= best) continue;
    const cnt = count[node];
    if (cnt === 0) {
      const l = start[node], r = right[node];
      const tl = rayBoxEntryScalar(ox, oy, oz, dx, dy, dz, bounds, l * 6, 1e-6, best);
      const tr = rayBoxEntryScalar(ox, oy, oz, dx, dy, dz, bounds, r * 6, 1e-6, best);
      if (tl < tr) {
        if (tr < best) { nodeStack.push(r); distStack.push(tr); }
        if (tl < best) { nodeStack.push(l); distStack.push(tl); }
      } else {
        if (tl < best) { nodeStack.push(l); distStack.push(tl); }
        if (tr < best) { nodeStack.push(r); distStack.push(tr); }
      }
      continue;
    }
    const from = start[node];
    for (let i = 0; i < cnt; i++) {
      const b = order[from + i] * 9;
      const hit = rayTriangleHitScalar(
        ox, oy, oz, dx, dy, dz,
        coords[b], coords[b + 1], coords[b + 2],
        coords[b + 3], coords[b + 4], coords[b + 5],
        coords[b + 6], coords[b + 7], coords[b + 8],
        1e-6,
      );
      if (hit !== null && hit < best) best = hit;
    }
  }
  return best < maxDistance ? best : null;
}

/**
 * Number of times a ray from `point` crosses the surface of `placed`.
 * When `shells` is provided, accumulates crossing parity per shell into `parityOut`.
 */
function traverseRayCrossings(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  placed: PlacedBvh,
  shells: ShellDecomposition | null,
  parityOut: Uint8Array | null,
): number {
  const { bvh, worldBounds, matrix } = placed;
  if (bvh.mesh.triangleCount === 0) return 0;
  const { degenerate } = getBvhInternals(bvh);
  const meta = getPlacedMeta(placed);
  const coords = bvh.mesh.coordinates;
  const { start, count, right, order } = bvh;
  let crossings = 0;
  const stack: number[] = [0];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!rayHitsBoxScalar(ox, oy, oz, dx, dy, dz, worldBounds, node * 6)) continue;
    const cnt = count[node];
    if (cnt === 0) {
      stack.push(start[node], right[node]);
      continue;
    }
    const from = start[node];
    if (meta.kind === "general") {
      const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2], m3 = matrix[3];
      const m4 = matrix[4], m5 = matrix[5], m6 = matrix[6], m7 = matrix[7];
      const m8 = matrix[8], m9 = matrix[9], m10 = matrix[10], m11 = matrix[11];
      for (let i = 0; i < cnt; i++) {
        const triangle = order[from + i];
        if (degenerate[triangle]) continue;
        const b = triangle * 9;
        const x0 = coords[b], y0 = coords[b + 1], z0 = coords[b + 2];
        const x1 = coords[b + 3], y1 = coords[b + 4], z1 = coords[b + 5];
        const x2 = coords[b + 6], y2 = coords[b + 7], z2 = coords[b + 8];
        const hit = rayTriangleHitScalar(
          ox, oy, oz, dx, dy, dz,
          m0 * x0 + m1 * y0 + m2 * z0 + m3, m4 * x0 + m5 * y0 + m6 * z0 + m7, m8 * x0 + m9 * y0 + m10 * z0 + m11,
          m0 * x1 + m1 * y1 + m2 * z1 + m3, m4 * x1 + m5 * y1 + m6 * z1 + m7, m8 * x1 + m9 * y1 + m10 * z1 + m11,
          m0 * x2 + m1 * y2 + m2 * z2 + m3, m4 * x2 + m5 * y2 + m6 * z2 + m7, m8 * x2 + m9 * y2 + m10 * z2 + m11,
          1e-9,
        );
        if (hit !== null) {
          crossings++;
          if (shells && parityOut) parityOut[shells.shellOf[triangle]] ^= 1;
        }
      }
    } else {
      const tx = meta.tx, ty = meta.ty, tz = meta.tz;
      for (let i = 0; i < cnt; i++) {
        const triangle = order[from + i];
        if (degenerate[triangle]) continue;
        const b = triangle * 9;
        const hit = rayTriangleHitScalar(
          ox, oy, oz, dx, dy, dz,
          coords[b] + tx, coords[b + 1] + ty, coords[b + 2] + tz,
          coords[b + 3] + tx, coords[b + 4] + ty, coords[b + 5] + tz,
          coords[b + 6] + tx, coords[b + 7] + ty, coords[b + 8] + tz,
          1e-9,
        );
        if (hit !== null) {
          crossings++;
          if (shells && parityOut) parityOut[shells.shellOf[triangle]] ^= 1;
        }
      }
    }
  }
  return crossings;
}

/**
 * Deliberately non-axis-aligned directions with no shared coordinate ratios, so
 * a ray is unlikely to graze a mesh edge. A single direction can still graze
 * one, so a disagreement is reported as ambiguous rather than resolved by
 * picking a winner.
 */
const PROBE_DIRECTIONS: Vec3[] = [
  [0.8541825636, 0.3098710412, 0.4185106621],
  [0.2421875031, 0.8653522471, 0.4387125053],
  [0.5362117721, 0.1974523109, 0.8204913411],
  [0.3314620715, 0.6102834109, 0.7194813027],
  [0.6904132217, 0.7021356043, 0.1739107731],
];

/**
 * Whole-mesh even-odd parity against every triangle. This is a low-level ray
 * probe, not a solid-membership test: two overlapping closed shells cancel and
 * their intersection reads OUTSIDE. Solid membership for containment is
 * answered by `classifyPointInSolid` below.
 */
export function classifyPoint(point: Vec3, placed: PlacedBvh): "INSIDE" | "OUTSIDE" | "AMBIGUOUS" {
  let allInside = true;
  let allOutside = true;
  for (let d = 0; d < PROBE_DIRECTIONS.length; d++) {
    const dir = PROBE_DIRECTIONS[d];
    const inside = (traverseRayCrossings(point[0], point[1], point[2], dir[0], dir[1], dir[2], placed, null, null) & 1) === 1;
    if (inside) allOutside = false; else allInside = false;
    if (!allInside && !allOutside) return "AMBIGUOUS";
  }
  return allInside ? "INSIDE" : "OUTSIDE";
}

/**
 * Union-of-shells solid membership. A point is inside the compound solid when
 * it is inside ANY closed shell. Compared with whole-mesh parity this can only
 * turn an apparent exterior into an interior, never the reverse, so it cannot
 * manufacture clearance: it is strictly the more conservative verdict.
 *
 * A cavity represented by a nested, inward-wound shell is therefore treated as
 * solid rather than as a void. That is conservative (it blocks) and must be
 * modelled explicitly if hole semantics are required.
 */
function classifyPointInSolid(
  ox: number, oy: number, oz: number,
  placed: PlacedBvh, shells: ShellDecomposition, parity: Uint8Array,
): "INSIDE" | "OUTSIDE" | "AMBIGUOUS" {
  let allInside = true;
  let allOutside = true;
  const nShells = parity.length;
  for (let d = 0; d < PROBE_DIRECTIONS.length; d++) {
    const dir = PROBE_DIRECTIONS[d];
    parity.fill(0);
    traverseRayCrossings(ox, oy, oz, dir[0], dir[1], dir[2], placed, shells, parity);
    let inAny = false;
    for (let s = 0; s < nShells; s++) {
      if (parity[s] === 1) { inAny = true; break; }
    }
    if (inAny) allOutside = false; else allInside = false;
    if (!allInside && !allOutside) return "AMBIGUOUS";
  }
  return allInside ? "INSIDE" : "OUTSIDE";
}

/**
 * Reduces a set of probes to one verdict. A grazing ray is not evidence either
 * way, so ambiguous probes are discarded — but a verdict needs at least two
 * clear probes, and any disagreement between clear probes is reported as such
 * instead of being outvoted.
 */
function reduceProbes(verdicts: Array<"INSIDE" | "OUTSIDE" | "AMBIGUOUS">): "ALL_INSIDE" | "ALL_OUTSIDE" | "MIXED" | "UNCLEAR" {
  let clearCount = 0;
  let hasInside = false;
  let hasOutside = false;
  for (let i = 0; i < verdicts.length; i++) {
    const v = verdicts[i];
    if (v === "AMBIGUOUS") continue;
    clearCount++;
    if (v === "INSIDE") hasInside = true;
    else hasOutside = true;
  }
  if (clearCount < 2) return "UNCLEAR";
  if (hasInside && hasOutside) return "MIXED";
  return hasInside ? "ALL_INSIDE" : "ALL_OUTSIDE";
}

interface ShellDecomposition {
  /** Up to four spatially distinct vertex-bearing triangles per shell, used as probe points. */
  samples: number[][];
  /** Index of the edge-connected shell owning each triangle, in original triangle order. */
  shellOf: Int32Array;
}

/** Cache of edge-connected closed shells. A multi-shell STL needs probes on
 * every shell: whole-mesh sampling can miss an embedded small component.
 * Exact STL vertex equality is intentional; gaps are not silently welded.
 *
 * Overlapping shell bounds are NO LONGER rejected. Each shell is classified on
 * its own (see `traverseRayCrossings`), so bounds overlap does not make a compound
 * solid ambiguous. Open, non-manifold or degenerate triangle soup is still
 * rejected, and the 128-shell ceiling still bounds the work. */
const shellCache = new WeakMap<Bvh, ShellDecomposition | null>();
function closedShells(bvh: Bvh): ShellDecomposition | null {
  if (shellCache.has(bvh)) return shellCache.get(bvh)!;
  const topo = analyzeClosedManifoldTopology(bvh.mesh);
  if (!topo.ok || topo.components.length > 128) {
    shellCache.set(bvh, null);
    return null;
  }
  const samples = topo.components.map(comp => [...comp.sampleTriangles]);
  if (samples.some(group => group.length === 0)) {
    shellCache.set(bvh, null);
    return null;
  }
  const result = { samples, shellOf: topo.componentOfTriangle };
  shellCache.set(bvh, result);
  return result;
}

/** Closed edge-manifold shells interpreted as a union of solids. Invalid
 * topology withholds membership. Nested shells are filled conservatively.
 * Closure alone does not check self-intersection or establish feature identity.
 */
export function classifyClosedSolidPoint(point: Vec3, placed: PlacedBvh): "INSIDE" | "OUTSIDE" | "AMBIGUOUS" {
  if (!point.every(Number.isFinite)) throw new Error("Point coordinates must be finite");
  const shells = closedShells(placed.bvh);
  if (!shells) return "AMBIGUOUS";
  const parity = new Uint8Array(shells.samples.length);
  return classifyPointInSolid(point[0], point[1], point[2], placed, shells, parity);
}

/** For each closed surface shell, classify vertices against the other mesh.
 * Clear inside evidence blocks; ambiguity cannot establish clearance. Each
 * shell must be a closed edge-manifold boundary: shell self-intersection is
 * still not tested, and multi-shell solids use union semantics. */
function classifyContainment(a: PlacedBvh, b: PlacedBvh): { status: CollisionStatus; reason: string; blocked: boolean } {
  const shellsA = closedShells(a.bvh), shellsB = closedShells(b.bvh);
  if (!shellsA || !shellsB) return { status: "UNKNOWN", blocked: true, reason: "A mesh has open or non-manifold edges or exceeds the 128-shell budget; containment cannot establish separation." };
  const check = (samples: number[][], source: PlacedBvh, other: PlacedBvh, otherShells: ShellDecomposition) => {
    const coords = source.bvh.mesh.coordinates;
    const m = source.matrix;
    const meta = getPlacedMeta(source);
    const parity = new Uint8Array(otherShells.samples.length);
    return samples.map(shell => reduceProbes(shell.map(i => {
      const n = i * 9;
      const x = coords[n], y = coords[n + 1], z = coords[n + 2];
      if (meta.kind === "general") {
        return classifyPointInSolid(
          m[0] * x + m[1] * y + m[2] * z + m[3],
          m[4] * x + m[5] * y + m[6] * z + m[7],
          m[8] * x + m[9] * y + m[10] * z + m[11],
          other, otherShells, parity,
        );
      }
      return classifyPointInSolid(x + meta.tx, y + meta.ty, z + meta.tz, other, otherShells, parity);
    })));
  };
  const resultsA = check(shellsA.samples, a, b, shellsB);
  const resultsB = check(shellsB.samples, b, a, shellsA);
  for (const v of resultsA) if (v === "ALL_INSIDE") return { status: "CONTAINED", blocked: true, reason: "A closed shell lies inside the other mesh: the solids interfere." };
  for (const v of resultsB) if (v === "ALL_INSIDE") return { status: "CONTAINED", blocked: true, reason: "A closed shell lies inside the other mesh: the solids interfere." };
  for (const v of resultsA) if (v !== "ALL_OUTSIDE") return { status: "UNKNOWN", blocked: true, reason: "Containment probes disagree or are inconclusive; separation is not proven." };
  for (const v of resultsB) if (v !== "ALL_OUTSIDE") return { status: "UNKNOWN", blocked: true, reason: "Containment probes disagree or are inconclusive; separation is not proven." };
  return { status: "SEPARATED", blocked: false, reason: "" };
}

interface PlacedTriangles {
  bounds: Float64Array;
  nodeBounds: Float64Array;
  coords: Float64Array | null;
  normals: Float64Array | null;
}

const MAX_CACHED_FACETS = 50_000;
const placedTriangles = new WeakMap<PlacedBvh, PlacedTriangles>();

function trianglesInQuerySpace(placed: PlacedBvh): PlacedTriangles {
  const cached = placedTriangles.get(placed);
  if (cached) return cached;
  const { bvh, matrix } = placed;
  const { mesh } = bvh;
  const count = mesh.triangleCount;
  const internals = getBvhInternals(bvh);
  const bounds = new Float64Array(count * 6);
  const cacheFacets = count <= MAX_CACHED_FACETS;
  // Larger inputs retain bounds only to cap vertex and normal storage.
  const worldCoords = cacheFacets ? new Float64Array(count * 9) : null;
  const normals = cacheFacets ? new Float64Array(count * 3) : null;

  const src = mesh.coordinates;
  const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2], m3 = matrix[3];
  const m4 = matrix[4], m5 = matrix[5], m6 = matrix[6], m7 = matrix[7];
  const m8 = matrix[8], m9 = matrix[9], m10 = matrix[10], m11 = matrix[11];

  for (let triangle = 0; triangle < count; triangle++) {
    const sb = triangle * 9;
    const x0 = src[sb], y0 = src[sb + 1], z0 = src[sb + 2];
    const x1 = src[sb + 3], y1 = src[sb + 4], z1 = src[sb + 5];
    const x2 = src[sb + 6], y2 = src[sb + 7], z2 = src[sb + 8];
    const ax = m0 * x0 + m1 * y0 + m2 * z0 + m3;
    const ay = m4 * x0 + m5 * y0 + m6 * z0 + m7;
    const az = m8 * x0 + m9 * y0 + m10 * z0 + m11;
    const bx = m0 * x1 + m1 * y1 + m2 * z1 + m3;
    const by = m4 * x1 + m5 * y1 + m6 * z1 + m7;
    const bz = m8 * x1 + m9 * y1 + m10 * z1 + m11;
    const cx = m0 * x2 + m1 * y2 + m2 * z2 + m3;
    const cy = m4 * x2 + m5 * y2 + m6 * z2 + m7;
    const cz = m8 * x2 + m9 * y2 + m10 * z2 + m11;

    const bo = triangle * 6;
    bounds[bo] = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
    bounds[bo + 1] = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
    bounds[bo + 2] = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz);
    bounds[bo + 3] = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
    bounds[bo + 4] = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
    bounds[bo + 5] = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);

    if (worldCoords && normals) {
      worldCoords[sb] = ax; worldCoords[sb + 1] = ay; worldCoords[sb + 2] = az;
      worldCoords[sb + 3] = bx; worldCoords[sb + 4] = by; worldCoords[sb + 5] = bz;
      worldCoords[sb + 6] = cx; worldCoords[sb + 7] = cy; worldCoords[sb + 8] = cz;
      const no = triangle * 3;
      if (internals.degenerate[triangle]) {
        normals[no] = NaN; normals[no + 1] = NaN; normals[no + 2] = NaN;
      } else {
        const ux = bx - ax, uy = by - ay, uz = bz - az;
        const vx = cx - ax, vy = cy - ay, vz = cz - az;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz);
        if (!(len > 1e-12)) {
          normals[no] = NaN; normals[no + 1] = NaN; normals[no + 2] = NaN;
        } else {
          normals[no] = nx / len; normals[no + 1] = ny / len; normals[no + 2] = nz / len;
        }
      }
    }
  }

  const nodeBounds = new Float64Array(bvh.nodeCount * 6);
  // Children follow their parents in the flat BVH. Refit from actual world
  // vertices so rotated leaf boxes do not retain the empty corners of local boxes.
  for (let node = bvh.nodeCount - 1; node >= 0; node--) {
    const offset = node * 6;
    const nodeCnt = bvh.count[node];
    for (let axis = 0; axis < 3; axis++) {
      let low = Infinity, high = -Infinity;
      if (nodeCnt) {
        const startIdx = bvh.start[node];
        for (let i = 0; i < nodeCnt; i++) {
          const triOffset = bvh.order[startIdx + i] * 6;
          const vLo = bounds[triOffset + axis];
          const vHi = bounds[triOffset + axis + 3];
          if (vLo < low) low = vLo;
          if (vHi > high) high = vHi;
        }
      } else {
        const left = bvh.start[node] * 6, right = bvh.right[node] * 6;
        const lLo = nodeBounds[left + axis], rLo = nodeBounds[right + axis];
        const lHi = nodeBounds[left + axis + 3], rHi = nodeBounds[right + axis + 3];
        low = lLo < rLo ? lLo : rLo;
        high = lHi > rHi ? lHi : rHi;
      }
      nodeBounds[offset + axis] = low;
      nodeBounds[offset + axis + 3] = high;
    }
  }
  const prepared: PlacedTriangles = { bounds, nodeBounds, coords: worldCoords, normals };
  placedTriangles.set(placed, prepared);
  return prepared;
}

interface QueryMeshSource {
  nodeBounds: Float64Array;
  triBounds: Float64Array;
  boxShiftX: number;
  boxShiftY: number;
  boxShiftZ: number;
  coords: Float64Array;
  normals: Float64Array | null;
  degenerate: Uint8Array;
  /** True when `coords` must be transformed using `placed.matrix` (general large mesh without facet cache). */
  needsMatrix: boolean;
  /** True when `coords` need `+tx, +ty, +tz` offset (`translation` fast path). */
  tx: number;
  ty: number;
  tz: number;
}

function resolveQueryMeshSource(placed: PlacedBvh, prune: boolean): QueryMeshSource {
  const { bvh } = placed;
  const internals = getBvhInternals(bvh);
  const meta = getPlacedMeta(placed);
  if (!prune) {
    if (meta.kind === "general") {
      return {
        nodeBounds: placed.worldBounds,
        triBounds: internals.triangleBoxes,
        boxShiftX: 0, boxShiftY: 0, boxShiftZ: 0,
        coords: bvh.mesh.coordinates,
        normals: null,
        degenerate: internals.degenerate,
        needsMatrix: true,
        tx: 0, ty: 0, tz: 0,
      };
    }
    return {
      nodeBounds: placed.worldBounds,
      triBounds: internals.triangleBoxes,
      boxShiftX: meta.tx, boxShiftY: meta.ty, boxShiftZ: meta.tz,
      coords: bvh.mesh.coordinates,
      normals: getLocalNormals(bvh, internals),
      degenerate: internals.degenerate,
      needsMatrix: false,
      tx: meta.tx, ty: meta.ty, tz: meta.tz,
    };
  }
  if (meta.kind !== "general") {
    return {
      nodeBounds: placed.worldBounds,
      triBounds: internals.triangleBoxes,
      boxShiftX: meta.tx, boxShiftY: meta.ty, boxShiftZ: meta.tz,
      coords: bvh.mesh.coordinates,
      normals: getLocalNormals(bvh, internals),
      degenerate: internals.degenerate,
      needsMatrix: false,
      tx: meta.tx, ty: meta.ty, tz: meta.tz,
    };
  }
  const prepared = trianglesInQuerySpace(placed);
  return {
    nodeBounds: prepared.nodeBounds,
    triBounds: prepared.bounds,
    boxShiftX: 0, boxShiftY: 0, boxShiftZ: 0,
    coords: prepared.coords ?? bvh.mesh.coordinates,
    normals: prepared.normals,
    degenerate: internals.degenerate,
    needsMatrix: prepared.coords === null,
    tx: 0, ty: 0, tz: 0,
  };
}

/**
 * Answers "do these two placed meshes interfere" and says whether the answer is
 * actually known. A BVH overlap alone never counts as a collision, and running
 * out of budget is never reported as clearance.
 */
export function bvhIntersects(a: PlacedBvh, b: PlacedBvh, options: { epsilonMm?: number; maxPairTests?: number; pruneTriangleBounds?: boolean } = {}): CollisionResult {
  const epsilon = options.epsilonMm ?? DEFAULT_EPSILON_MM;
  if (!Number.isFinite(epsilon) || epsilon < 0) throw new Error("epsilonMm must be finite and non-negative");
  const budget = options.maxPairTests ?? DEFAULT_MAX_PAIR_TESTS;
  if (!Number.isFinite(budget) || budget < 1) throw new Error("maxPairTests must be a positive number");
  const base = {
    degenerateTriangles: { a: a.bvh.degenerateTriangles, b: b.bvh.degenerateTriangles },
    testedPairs: 0,
  };
  if (a.bvh.mesh.triangleCount === 0 || b.bvh.mesh.triangleCount === 0) {
    return { ...base, status: "SEPARATED", blocked: false, pair: null, point: null, budgetExhausted: false, reason: "One mesh has no triangles, so there is no surface to collide." };
  }
  if (!boxesOverlap(a.worldBounds, 0, b.worldBounds, 0, epsilon)) {
    // Disjoint bounds also rule out containment, so the expensive probes are skipped.
    return { ...base, status: "SEPARATED", blocked: false, pair: null, point: null, budgetExhausted: false, reason: "The mesh bounds do not overlap." };
  }

  const prune = options.pruneTriangleBounds === true;
  const srcA = resolveQueryMeshSource(a, prune);
  const srcB = resolveQueryMeshSource(b, prune);
  const nodeBoundsA = srcA.nodeBounds;
  const nodeBoundsB = srcB.nodeBounds;
  const triBoundsA = srcA.triBounds;
  const triBoundsB = srcB.triBounds;
  const coordsA = srcA.coords;
  const coordsB = srcB.coords;
  const normalsA = srcA.normals;
  const normalsB = srcB.normals;
  const degenA = srcA.degenerate;
  const degenB = srcB.degenerate;
  const matA = a.matrix;
  const matB = b.matrix;
  const shiftAx = srcA.boxShiftX, shiftAy = srcA.boxShiftY, shiftAz = srcA.boxShiftZ;
  const shiftBx = srcB.boxShiftX, shiftBy = srcB.boxShiftY, shiftBz = srcB.boxShiftZ;

  const stack: number[] = [0, 0];
  let testedPairs = 0;
  let candidatePairs = 0;
  // Bound cheap leaf checks independently of the exact triangle-pair budget.
  const candidateBudget = Math.max(200_000, budget * 16);

  while (stack.length > 0) {
    const nodeB = stack.pop()!;
    const nodeA = stack.pop()!;
    if (!boxesOverlap(nodeBoundsA, nodeA * 6, nodeBoundsB, nodeB * 6, epsilon)) continue;
    const countA = a.bvh.count[nodeA];
    const countB = b.bvh.count[nodeB];
    const leafA = countA > 0;
    const leafB = countB > 0;
    if (leafA && leafB) {
      const startA = a.bvh.start[nodeA];
      const startB = b.bvh.start[nodeB];
      for (let i = 0; i < countA; i++) {
        const triangleA = a.bvh.order[startA + i];
        let aMinX = 0, aMinY = 0, aMinZ = 0, aMaxX = 0, aMaxY = 0, aMaxZ = 0;
        if (prune) {
          const boA = triangleA * 6;
          aMinX = triBoundsA[boA] + shiftAx;
          aMinY = triBoundsA[boA + 1] + shiftAy;
          aMinZ = triBoundsA[boA + 2] + shiftAz;
          aMaxX = triBoundsA[boA + 3] + shiftAx;
          aMaxY = triBoundsA[boA + 4] + shiftAy;
          aMaxZ = triBoundsA[boA + 5] + shiftAz;
        }
        let cachedA = false;
        let a0x = 0, a0y = 0, a0z = 0, a1x = 0, a1y = 0, a1z = 0, a2x = 0, a2y = 0, a2z = 0;
        let nAx = 0, nAy = 0, nAz = 0;
        let validA = false;

        for (let j = 0; j < countB; j++) {
          const triangleB = b.bvh.order[startB + j];
          if (prune) {
            if (++candidatePairs > candidateBudget) {
              return {
                ...base, testedPairs, status: "UNKNOWN", blocked: true, pair: null, point: null,
                budgetExhausted: true, reason: `Stopped after ${candidateBudget} candidate bounds checks; separation is not proven.`,
              };
            }
            const boB = triangleB * 6;
            if (
              aMinX > triBoundsB[boB + 3] + shiftBx + epsilon ||
              triBoundsB[boB] + shiftBx > aMaxX + epsilon ||
              aMinY > triBoundsB[boB + 4] + shiftBy + epsilon ||
              triBoundsB[boB + 1] + shiftBy > aMaxY + epsilon ||
              aMinZ > triBoundsB[boB + 5] + shiftBz + epsilon ||
              triBoundsB[boB + 2] + shiftBz > aMaxZ + epsilon
            ) {
              continue;
            }
          }
          if (testedPairs + 1 > budget) {
            return {
              ...base,
              testedPairs: prune ? testedPairs : testedPairs + 1,
              status: "UNKNOWN",
              blocked: true,
              pair: null,
              point: null,
              budgetExhausted: true,
              reason: `Stopped after ${budget} triangle-pair tests without finding an intersection; separation is not proven.`,
            };
          }
          testedPairs++;

          if (!cachedA) {
            cachedA = true;
            if (!degenA[triangleA]) {
              const bA = triangleA * 9;
              if (srcA.needsMatrix) {
                const lx0 = coordsA[bA], ly0 = coordsA[bA + 1], lz0 = coordsA[bA + 2];
                const lx1 = coordsA[bA + 3], ly1 = coordsA[bA + 4], lz1 = coordsA[bA + 5];
                const lx2 = coordsA[bA + 6], ly2 = coordsA[bA + 7], lz2 = coordsA[bA + 8];
                a0x = matA[0] * lx0 + matA[1] * ly0 + matA[2] * lz0 + matA[3];
                a0y = matA[4] * lx0 + matA[5] * ly0 + matA[6] * lz0 + matA[7];
                a0z = matA[8] * lx0 + matA[9] * ly0 + matA[10] * lz0 + matA[11];
                a1x = matA[0] * lx1 + matA[1] * ly1 + matA[2] * lz1 + matA[3];
                a1y = matA[4] * lx1 + matA[5] * ly1 + matA[6] * lz1 + matA[7];
                a1z = matA[8] * lx1 + matA[9] * ly1 + matA[10] * lz1 + matA[11];
                a2x = matA[0] * lx2 + matA[1] * ly2 + matA[2] * lz2 + matA[3];
                a2y = matA[4] * lx2 + matA[5] * ly2 + matA[6] * lz2 + matA[7];
                a2z = matA[8] * lx2 + matA[9] * ly2 + matA[10] * lz2 + matA[11];
              } else {
                const txA = srcA.tx, tyA = srcA.ty, tzA = srcA.tz;
                a0x = coordsA[bA] + txA; a0y = coordsA[bA + 1] + tyA; a0z = coordsA[bA + 2] + tzA;
                a1x = coordsA[bA + 3] + txA; a1y = coordsA[bA + 4] + tyA; a1z = coordsA[bA + 5] + tzA;
                a2x = coordsA[bA + 6] + txA; a2y = coordsA[bA + 7] + tyA; a2z = coordsA[bA + 8] + tzA;
              }
              if (normalsA) {
                const noA = triangleA * 3;
                nAx = normalsA[noA]; nAy = normalsA[noA + 1]; nAz = normalsA[noA + 2];
                validA = Number.isFinite(nAx);
              } else {
                const ux = a1x - a0x, uy = a1y - a0y, uz = a1z - a0z;
                const vx = a2x - a0x, vy = a2y - a0y, vz = a2z - a0z;
                const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
                const len = Math.hypot(nx, ny, nz);
                if (len > 1e-12) {
                  nAx = nx / len; nAy = ny / len; nAz = nz / len;
                  validA = true;
                }
              }
            }
          }
          if (!validA || degenB[triangleB]) continue;

          const bB = triangleB * 9;
          let b0x: number, b0y: number, b0z: number;
          let b1x: number, b1y: number, b1z: number;
          let b2x: number, b2y: number, b2z: number;
          if (srcB.needsMatrix) {
            const lx0 = coordsB[bB], ly0 = coordsB[bB + 1], lz0 = coordsB[bB + 2];
            const lx1 = coordsB[bB + 3], ly1 = coordsB[bB + 4], lz1 = coordsB[bB + 5];
            const lx2 = coordsB[bB + 6], ly2 = coordsB[bB + 7], lz2 = coordsB[bB + 8];
            b0x = matB[0] * lx0 + matB[1] * ly0 + matB[2] * lz0 + matB[3];
            b0y = matB[4] * lx0 + matB[5] * ly0 + matB[6] * lz0 + matB[7];
            b0z = matB[8] * lx0 + matB[9] * ly0 + matB[10] * lz0 + matB[11];
            b1x = matB[0] * lx1 + matB[1] * ly1 + matB[2] * lz1 + matB[3];
            b1y = matB[4] * lx1 + matB[5] * ly1 + matB[6] * lz1 + matB[7];
            b1z = matB[8] * lx1 + matB[9] * ly1 + matB[10] * lz1 + matB[11];
            b2x = matB[0] * lx2 + matB[1] * ly2 + matB[2] * lz2 + matB[3];
            b2y = matB[4] * lx2 + matB[5] * ly2 + matB[6] * lz2 + matB[7];
            b2z = matB[8] * lx2 + matB[9] * ly2 + matB[10] * lz2 + matB[11];
          } else {
            const txB = srcB.tx, tyB = srcB.ty, tzB = srcB.tz;
            b0x = coordsB[bB] + txB; b0y = coordsB[bB + 1] + tyB; b0z = coordsB[bB + 2] + tzB;
            b1x = coordsB[bB + 3] + txB; b1y = coordsB[bB + 4] + tyB; b1z = coordsB[bB + 5] + tzB;
            b2x = coordsB[bB + 6] + txB; b2y = coordsB[bB + 7] + tyB; b2z = coordsB[bB + 8] + tzB;
          }

          let nBx: number, nBy: number, nBz: number;
          if (normalsB) {
            const noB = triangleB * 3;
            nBx = normalsB[noB]; nBy = normalsB[noB + 1]; nBz = normalsB[noB + 2];
            if (!Number.isFinite(nBx)) continue;
          } else {
            const ux = b1x - b0x, uy = b1y - b0y, uz = b1z - b0z;
            const vx = b2x - b0x, vy = b2y - b0y, vz = b2z - b0z;
            const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
            const len = Math.hypot(nx, ny, nz);
            if (!(len > 1e-12)) continue;
            nBx = nx / len; nBy = ny / len; nBz = nz / len;
          }

          if (intersectTrianglesScalar(
            a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z,
            b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z,
            nAx, nAy, nAz, nBx, nBy, nBz, epsilon,
          )) {
            const cax = (a0x + a1x + a2x) / 3, cay = (a0y + a1y + a2y) / 3, caz = (a0z + a1z + a2z) / 3;
            const cbx = (b0x + b1x + b2x) / 3, cby = (b0y + b1y + b2y) / 3, cbz = (b0z + b1z + b2z) / 3;
            return {
              ...base,
              testedPairs,
              status: "INTERSECT",
              blocked: true,
              pair: { a: triangleA, b: triangleB },
              point: [(cax + cbx) / 2, (cay + cby) / 2, (caz + cbz) / 2],
              budgetExhausted: false,
              reason: `Triangles ${triangleA} and ${triangleB} intersect.`,
            };
          }
        }
      }
      continue;
    }
    // Descend the larger node first so the traversal finds near hits sooner.
    const boA = nodeA * 6;
    const boB = nodeB * 6;
    const sizeA = leafA ? 0 : (nodeBoundsA[boA + 3] - nodeBoundsA[boA]) + (nodeBoundsA[boA + 4] - nodeBoundsA[boA + 1]) + (nodeBoundsA[boA + 5] - nodeBoundsA[boA + 2]);
    const sizeB = leafB ? 0 : (nodeBoundsB[boB + 3] - nodeBoundsB[boB]) + (nodeBoundsB[boB + 4] - nodeBoundsB[boB + 1]) + (nodeBoundsB[boB + 5] - nodeBoundsB[boB + 2]);
    if (!leafA && (leafB || sizeA >= sizeB)) {
      stack.push(a.bvh.right[nodeA], nodeB, a.bvh.start[nodeA], nodeB);
    } else {
      stack.push(nodeA, b.bvh.right[nodeB], nodeA, b.bvh.start[nodeB]);
    }
  }
  const containment = classifyContainment(a, b);
  return {
    ...base,
    testedPairs,
    status: containment.status,
    blocked: containment.blocked,
    pair: null,
    point: null,
    budgetExhausted: false,
    reason: containment.status === "SEPARATED"
      ? `Every overlapping node pair was examined (${testedPairs} triangle pairs); no triangles intersect and neither mesh is inside the other.`
      : containment.reason,
  };
}

/** Convenience wrapper: build both trees and answer once. */
export function meshesIntersect(a: TriangleMesh, aMatrix: Mat4, b: TriangleMesh, bMatrix: Mat4, options: { epsilonMm?: number; maxPairTests?: number } = {}): CollisionResult {
  return bvhIntersects(placeBvh(buildBvh(a), aMatrix), placeBvh(buildBvh(b), bMatrix), options);
}
