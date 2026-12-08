import { buildBvh, type Bvh } from "./mesh-collision";
import { readBinaryStl, type TriangleMesh, type Vec3 } from "./stl-mesh";
import { validateRigidTransform } from "../assembly/assembly-spec";
import { createHash } from "node:crypto";

type Polygon = Vec3[];

const PACK_STRIDE = 30;

interface PackedTriangleTable {
  /** Indexed [0..packedCount-1] for dense iteration or [0..triangleCount-1] when indexedByOriginal. */
  data: Float64Array;
  count: number;
  degenerate: Uint8Array;
}

function packTriangles(
  coords: Float64Array,
  triangleCount: number,
  compact: boolean,
): PackedTriangleTable {
  const data = new Float64Array(triangleCount * PACK_STRIDE);
  const degenerate = new Uint8Array(triangleCount);
  let count = 0;

  for (let t = 0; t < triangleCount; t++) {
    const src = t * 9;
    const ax = coords[src];
    const ay = coords[src + 1];
    const az = coords[src + 2];
    const bx = coords[src + 3];
    const by = coords[src + 4];
    const bz = coords[src + 5];
    const cx = coords[src + 6];
    const cy = coords[src + 7];
    const cz = coords[src + 8];

    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    const crx = aby * acz - abz * acy;
    const cry = abz * acx - abx * acz;
    const crz = abx * acy - aby * acx;
    const mag = Math.hypot(crx, cry, crz);
    if (!Number.isFinite(mag) || mag <= 1e-12) {
      degenerate[t] = 1;
      continue;
    }

    const slot = compact ? count : t;
    const dst = slot * PACK_STRIDE;
    const bcx = cx - bx;
    const bcy = cy - by;
    const bcz = cz - bz;
    const cax = ax - cx;
    const cay = ay - cy;
    const caz = az - cz;

    data[dst] = ax;
    data[dst + 1] = ay;
    data[dst + 2] = az;
    data[dst + 3] = bx;
    data[dst + 4] = by;
    data[dst + 5] = bz;
    data[dst + 6] = cx;
    data[dst + 7] = cy;
    data[dst + 8] = cz;
    data[dst + 9] = abx;
    data[dst + 10] = aby;
    data[dst + 11] = abz;
    data[dst + 12] = bcx;
    data[dst + 13] = bcy;
    data[dst + 14] = bcz;
    data[dst + 15] = cax;
    data[dst + 16] = cay;
    data[dst + 17] = caz;
    data[dst + 18] = crx / mag;
    data[dst + 19] = cry / mag;
    data[dst + 20] = crz / mag;
    data[dst + 21] = abx * abx + aby * aby + abz * abz;
    data[dst + 22] = bcx * bcx + bcy * bcy + bcz * bcz;
    data[dst + 23] = cax * cax + cay * cay + caz * caz;
    data[dst + 24] = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
    data[dst + 25] = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
    data[dst + 26] = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz);
    data[dst + 27] = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
    data[dst + 28] = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
    data[dst + 29] = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);
    count++;
  }

  return { data, count, degenerate };
}

function edgeDistanceSq(
  px: number,
  py: number,
  pz: number,
  vx: number,
  vy: number,
  vz: number,
  ex: number,
  ey: number,
  ez: number,
  lenSq: number,
): number {
  const dx = px - vx;
  const dy = py - vy;
  const dz = pz - vz;
  let f = (dx * ex + dy * ey + dz * ez) / lenSq;
  if (f < 0) f = 0;
  else if (f > 1) f = 1;
  const rx = dx - f * ex;
  const ry = dy - f * ey;
  const rz = dz - f * ez;
  return rx * rx + ry * ry + rz * rz;
}

function distanceToPackedTriangleSq(
  px: number,
  py: number,
  pz: number,
  data: Float64Array,
  b: number,
): number {
  const ax = data[b];
  const ay = data[b + 1];
  const az = data[b + 2];
  const nx = data[b + 18];
  const ny = data[b + 19];
  const nz = data[b + 20];
  const planeDist = (px - ax) * nx + (py - ay) * ny + (pz - az) * nz;
  const qx = px - planeDist * nx;
  const qy = py - planeDist * ny;
  const qz = pz - planeDist * nz;

  const qax = qx - ax;
  const qay = qy - ay;
  const qaz = qz - az;
  const abx = data[b + 9];
  const aby = data[b + 10];
  const abz = data[b + 11];
  if (
    (aby * qaz - abz * qay) * nx +
      (abz * qax - abx * qaz) * ny +
      (abx * qay - aby * qax) * nz >=
    0
  ) {
    const bx = data[b + 3];
    const by = data[b + 4];
    const bz = data[b + 5];
    const qbx = qx - bx;
    const qby = qy - by;
    const qbz = qz - bz;
    const bcx = data[b + 12];
    const bcy = data[b + 13];
    const bcz = data[b + 14];
    if (
      (bcy * qbz - bcz * qby) * nx +
        (bcz * qbx - bcx * qbz) * ny +
        (bcx * qby - bcy * qbx) * nz >=
      0
    ) {
      const cx = data[b + 6];
      const cy = data[b + 7];
      const cz = data[b + 8];
      const qcx = qx - cx;
      const qcy = qy - cy;
      const qcz = qz - cz;
      const cax = data[b + 15];
      const cay = data[b + 16];
      const caz = data[b + 17];
      if (
        (cay * qcz - caz * qcy) * nx +
          (caz * qcx - cax * qcz) * ny +
          (cax * qcy - cay * qcx) * nz >=
        0
      ) {
        return planeDist * planeDist;
      }
    }
  }

  const d0 = edgeDistanceSq(
    px,
    py,
    pz,
    ax,
    ay,
    az,
    abx,
    aby,
    abz,
    data[b + 21],
  );
  const d1 = edgeDistanceSq(
    px,
    py,
    pz,
    data[b + 3],
    data[b + 4],
    data[b + 5],
    data[b + 12],
    data[b + 13],
    data[b + 14],
    data[b + 22],
  );
  const d2 = edgeDistanceSq(
    px,
    py,
    pz,
    data[b + 6],
    data[b + 7],
    data[b + 8],
    data[b + 15],
    data[b + 16],
    data[b + 17],
    data[b + 23],
  );
  return d0 < d1 ? (d0 < d2 ? d0 : d2) : d1 < d2 ? d1 : d2;
}

function transformCoordinates(
  src: Float64Array,
  m: readonly number[],
): Float64Array {
  const dst = new Float64Array(src.length);
  const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3];
  const m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
  const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11];
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i];
    const y = src[i + 1];
    const z = src[i + 2];
    dst[i] = m0 * x + m1 * y + m2 * z + m3;
    dst[i + 1] = m4 * x + m5 * y + m6 * z + m7;
    dst[i + 2] = m8 * x + m9 * y + m10 * z + m11;
  }
  return dst;
}

/** Splits preserve both closed half-polygons. No residual area is discarded. */
function splitPolygon(
  polygon: Polygon,
  ox: number,
  oy: number,
  oz: number,
  ix: number,
  iy: number,
  iz: number,
  margin: number,
) {
  const inside: Polygon = [];
  const outside: Polygon = [];
  const len = polygon.length;
  for (let i = 0; i < len; i++) {
    const a = polygon[i];
    const b = polygon[i + 1 < len ? i + 1 : 0];
    const da = (a[0] - ox) * ix + (a[1] - oy) * iy + (a[2] - oz) * iz + margin;
    const db = (b[0] - ox) * ix + (b[1] - oy) * iy + (b[2] - oz) * iz + margin;
    if (da >= 0) inside.push(a);
    if (da <= 0) outside.push(a);
    if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
      const fraction = da / (da - db);
      const point: Vec3 = [
        a[0] + fraction * (b[0] - a[0]),
        a[1] + fraction * (b[1] - a[1]),
        a[2] + fraction * (b[2] - a[2]),
      ];
      inside.push(point);
      outside.push(point);
    }
  }
  return { inside, outside };
}

interface CoverCandidate {
  base: number;
  planeErrorMm: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  cx: number;
  cy: number;
  cz: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/**
 * Each removed convex fragment has all vertices within tolerance of ONE target
 * triangle. Distance to that convex triangle is convex, so the bound covers the
 * whole fragment. Target projection only selects fragments; it never proves
 * distance. Running both directions bounds the unoriented surface distance.
 * This is double precision geometry, without interval-arithmetic certification.
 */
export function compareSurfaceCover(input: {
  local: Buffer;
  posed: Buffer;
  transform: number[];
  toleranceMm?: number;
  maxClipTests?: number;
  refineResiduals?: boolean;
}) {
  const tolerance = input.toleranceMm ?? 1e-4;
  const limit = input.maxClipTests ?? 200_000;
  if (!validateRigidTransform(input.transform).success || !Number.isFinite(tolerance)
    || tolerance < 1e-6 || tolerance > 0.1 || !Number.isInteger(limit) || limit < 1 || limit > 1_000_000)
    throw new Error("Invalid surface cover protocol");
  const local = readBinaryStl(input.local), posed = readBinaryStl(input.posed);
  const base = {
    method: input.refineResiduals ? "bidirectional-convex-triangle-cover/v3" : "bidirectional-convex-triangle-cover/v2",
    toleranceMm: tolerance,
    localSha256: createHash("sha256").update(input.local).digest("hex"),
    posedSha256: createHash("sha256").update(input.posed).digest("hex"),
    transform: [...input.transform], maxClipTests: limit,
    coverage: "Double precision convex-fragment distance bounds in both directions at one pose. Unoriented surface sets only, without multiplicity, topology, solid validity, semantic identity, continuous motion or physical qualification. Arithmetic guard is a numerical margin, not an interval-arithmetic proof."
  };
  let clipTests = 0, nodeTests = 0, vertexTests = 0, maxCertifiedFragmentDistanceMm = 0;
  const unavailable = (reason: string) => ({ ...base, status: "NOT_RUN" as const, reason, clipTests, nodeTests, vertexTests, maxCertifiedFragmentDistanceMm });
  if (local.triangleCount > 5000 || posed.triangleCount > 5000) return unavailable("Triangle budget exceeded");
  const coordinates = transformCoordinates(local.coordinates, input.transform);
  const placed = { ...local, coordinates };
  let coordinateScale = 1;
  for (let i = 0; i < placed.coordinates.length; i++) {
    const abs = Math.abs(placed.coordinates[i]);
    if (abs > coordinateScale) coordinateScale = abs;
  }
  for (let i = 0; i < posed.coordinates.length; i++) {
    const abs = Math.abs(posed.coordinates[i]);
    if (abs > coordinateScale) coordinateScale = abs;
  }
  const arithmeticGuardMm = coordinateScale * 1e-9;
  if (arithmeticGuardMm > tolerance / 100) return unavailable("Coordinate scale exceeds guarded numerical range");
  const a = buildBvh(placed), b = buildBvh(posed);
  if (a.degenerateTriangles >= placed.triangleCount || b.degenerateTriangles >= posed.triangleCount) {
    return unavailable("Degenerate triangles need separate treatment");
  }

  const margin = tolerance / 4;
  const cover = (source: TriangleMesh, target: Bvh): string | undefined => {
    const targetPacked = packTriangles(target.mesh.coordinates, target.mesh.triangleCount, false);
    const tData = targetPacked.data;
    const tDegen = targetPacked.degenerate;
    const srcCoords = source.coordinates;
    const tBounds = target.bounds;
    const tStart = target.start;
    const tRight = target.right;
    const tCount = target.count;
    const tOrder = target.order;

    for (let index = 0; index < source.triangleCount; index++) {
      const sOff = index * 9;
      const sax = srcCoords[sOff], say = srcCoords[sOff + 1], saz = srcCoords[sOff + 2];
      const sbx = srcCoords[sOff + 3], sby = srcCoords[sOff + 4], sbz = srcCoords[sOff + 5];
      const scx = srcCoords[sOff + 6], scy = srcCoords[sOff + 7], scz = srcCoords[sOff + 8];
      const abx = sbx - sax, aby = sby - say, abz = sbz - saz;
      const acx = scx - sax, acy = scy - say, acz = scz - saz;
      const sCrx = aby * acz - abz * acy;
      const sCry = abz * acx - abx * acz;
      const sCrz = abx * acy - aby * acx;
      const sMag = Math.hypot(sCrx, sCry, sCrz);
      const degenerateSource = !Number.isFinite(sMag) || sMag <= 1e-12;

      const minX = Math.min(sax, sbx, scx) - tolerance;
      const minY = Math.min(say, sby, scy) - tolerance;
      const minZ = Math.min(saz, sbz, scz) - tolerance;
      const maxX = Math.max(sax, sbx, scx) + tolerance;
      const maxY = Math.max(say, sby, scy) + tolerance;
      const maxZ = Math.max(saz, sbz, scz) + tolerance;

      const sourceTriangle: [Vec3, Vec3, Vec3] = [
        [sax, say, saz],
        [sbx, sby, sbz],
        [scx, scy, scz],
      ];
      let pending: Polygon[] = [sourceTriangle];
      const nodes = [0];
      const candidates: CoverCandidate[] = [];
      while (nodes.length) {
        if (++nodeTests > 2_000_000) return "BVH traversal budget exceeded";
        const node = nodes.pop()!;
        const offset = node * 6;
        if (
          minX > tBounds[offset + 3] || maxX < tBounds[offset] ||
          minY > tBounds[offset + 4] || maxY < tBounds[offset + 1] ||
          minZ > tBounds[offset + 5] || maxZ < tBounds[offset + 2]
        ) {
          continue;
        }
        const leafCount = tCount[node];
        if (!leafCount) {
          nodes.push(tStart[node], tRight[node]);
          continue;
        }
        const start = tStart[node];
        for (let i = 0; i < leafCount; i++) {
          const triIdx = tOrder[start + i];
          if (tDegen[triIdx]) continue;
          const baseIdx = triIdx * PACK_STRIDE;
          const cax = tData[baseIdx], cay = tData[baseIdx + 1], caz = tData[baseIdx + 2];
          const cnx = tData[baseIdx + 18], cny = tData[baseIdx + 19], cnz = tData[baseIdx + 20];
          const d0 = Math.abs((sax - cax) * cnx + (say - cay) * cny + (saz - caz) * cnz);
          const d1 = Math.abs((sbx - cax) * cnx + (sby - cay) * cny + (sbz - caz) * cnz);
          const d2 = Math.abs((scx - cax) * cnx + (scy - cay) * cny + (scz - caz) * cnz);
          candidates.push({
            base: baseIdx,
            planeErrorMm: d0 > d1 ? (d0 > d2 ? d0 : d2) : (d1 > d2 ? d1 : d2),
            ax: cax, ay: cay, az: caz,
            bx: tData[baseIdx + 3], by: tData[baseIdx + 4], bz: tData[baseIdx + 5],
            cx: tData[baseIdx + 6], cy: tData[baseIdx + 7], cz: tData[baseIdx + 8],
            minX: tData[baseIdx + 24], minY: tData[baseIdx + 25], minZ: tData[baseIdx + 26],
            maxX: tData[baseIdx + 27], maxY: tData[baseIdx + 28], maxZ: tData[baseIdx + 29],
          });
        }
      }
      // Matching planes cover broad regions before crossing faces create slivers.
      // All candidates remain eligible under the same distance and work limits.
      candidates.sort((c1, c2) => c1.planeErrorMm - c2.planeErrorMm);
      if (!degenerateSource) {
        const nx = sCrx / sMag, ny = sCry / sMag, nz = sCrz / sMag;
        for (const cand of candidates) {
          if (!pending.length) break;
          const cabx = cand.bx - cand.ax, caby = cand.by - cand.ay, cabz = cand.bz - cand.az;
          const cacx = cand.cx - cand.ax, cacy = cand.cy - cand.ay, cacz = cand.cz - cand.az;
          const ccrx = caby * cacz - cabz * cacy;
          const ccry = cabz * cacx - cabx * cacz;
          const ccrz = cabx * cacy - caby * cacx;
          const projectedArea = ccrx * nx + ccry * ny + ccrz * nz;
          if (Math.abs(projectedArea) < 1e-12) continue;
          if (projectedArea < 0) {
            const tx = cand.bx, ty = cand.by, tz = cand.bz;
            cand.bx = cand.cx; cand.by = cand.cy; cand.bz = cand.cz;
            cand.cx = tx; cand.cy = ty; cand.cz = tz;
          }
          const candBase = cand.base;
          // Edge inward normals for this candidate.
          const e0x = cand.bx - cand.ax, e0y = cand.by - cand.ay, e0z = cand.bz - cand.az;
          const n0x = ny * e0z - nz * e0y, n0y = nz * e0x - nx * e0z, n0z = nx * e0y - ny * e0x;
          const m0 = Math.hypot(n0x, n0y, n0z);
          if (!Number.isFinite(m0) || m0 <= 0) throw new Error("Direction must be a finite nonzero vector");
          const i0x = n0x / m0, i0y = n0y / m0, i0z = n0z / m0;

          const e1x = cand.cx - cand.bx, e1y = cand.cy - cand.by, e1z = cand.cz - cand.bz;
          const n1x = ny * e1z - nz * e1y, n1y = nz * e1x - nx * e1z, n1z = nx * e1y - ny * e1x;
          const m1 = Math.hypot(n1x, n1y, n1z);
          if (!Number.isFinite(m1) || m1 <= 0) throw new Error("Direction must be a finite nonzero vector");
          const i1x = n1x / m1, i1y = n1y / m1, i1z = n1z / m1;

          const e2x = cand.ax - cand.cx, e2y = cand.ay - cand.cy, e2z = cand.az - cand.cz;
          const n2x = ny * e2z - nz * e2y, n2y = nz * e2x - nx * e2z, n2z = nx * e2y - ny * e2x;
          const m2 = Math.hypot(n2x, n2y, n2z);
          if (!Number.isFinite(m2) || m2 <= 0) throw new Error("Direction must be a finite nonzero vector");
          const i2x = n2x / m2, i2y = n2y / m2, i2z = n2z / m2;

          const next: Polygon[] = [];
          for (const polygon of pending) {
            if (++clipTests > limit) return "Convex fragment budget exceeded";
            vertexTests += polygon.length;
            if (vertexTests > 5_000_000) return "Clipping vertex budget exceeded";
            let directMaxSq = 0;
            for (let pIdx = 0; pIdx < polygon.length; pIdx++) {
              const pt = polygon[pIdx];
              const dSq = distanceToPackedTriangleSq(pt[0], pt[1], pt[2], tData, candBase);
              if (dSq > directMaxSq) directMaxSq = dSq;
            }
            const directBound = Math.sqrt(directMaxSq) + arithmeticGuardMm;
            if (directBound <= tolerance) {
              if (directBound > maxCertifiedFragmentDistanceMm) maxCertifiedFragmentDistanceMm = directBound;
              continue;
            }
            let inner = polygon;
            const remaining: Polygon[] = [];
            for (let edge = 0; edge < 3 && inner.length; edge++) {
              vertexTests += inner.length;
              if (vertexTests > 5_000_000) return "Clipping vertex budget exceeded";
              const split = edge === 0
                ? splitPolygon(inner, cand.ax, cand.ay, cand.az, i0x, i0y, i0z, margin)
                : edge === 1
                  ? splitPolygon(inner, cand.bx, cand.by, cand.bz, i1x, i1y, i1z, margin)
                  : splitPolygon(inner, cand.cx, cand.cy, cand.cz, i2x, i2y, i2z, margin);
              if (split.outside.length) remaining.push(split.outside);
              inner = split.inside;
            }
            let bound = Infinity;
            if (inner.length) {
              let innerMaxSq = 0;
              for (let pIdx = 0; pIdx < inner.length; pIdx++) {
                const pt = inner[pIdx];
                const dSq = distanceToPackedTriangleSq(pt[0], pt[1], pt[2], tData, candBase);
                if (dSq > innerMaxSq) innerMaxSq = dSq;
              }
              bound = Math.sqrt(innerMaxSq) + arithmeticGuardMm;
            }
            if (bound <= tolerance) {
              if (bound > maxCertifiedFragmentDistanceMm) maxCertifiedFragmentDistanceMm = bound;
              for (let rIdx = 0; rIdx < remaining.length; rIdx++) next.push(remaining[rIdx]);
            } else {
              next.push(polygon);
            }
          }
          pending = next;
          if (pending.length > 4096) return "Uncovered fragment count exceeded";
        }
      }
      if (pending.length) {
        // Clipping partitions the source face into certified and residual fragments.
        // Fan each convex residual, including point or line fragments, before bisection.
        if (input.refineResiduals &&
          pending.reduce((count, polygon) => count + Math.max(1, polygon.length - 2), 0) > limit - clipTests) {
          return "Residual triangle budget exceeded";
        }
        const faces = input.refineResiduals ? pending.flatMap(polygon =>
          polygon.length < 3 ? [[polygon[0], polygon[1] ?? polygon[0], polygon[1] ?? polygon[0]] as [Vec3, Vec3, Vec3]]
            : polygon.slice(1, -1).map((point, idx): [Vec3, Vec3, Vec3] => [polygon[0], point, polygon[idx + 2]]))
          : [sourceTriangle];
        const pieces = faces.map(face => ({ face, depth: 0 }));
        const maxDepth = input.refineResiduals ? 32 : 20;
        while (pieces.length) {
          const { face, depth } = pieces.pop()!;
          let covered = false;
          const fa = face[0], fb = face[1], fc = face[2];
          const fminX = Math.min(fa[0], fb[0], fc[0]) - tolerance;
          const fminY = Math.min(fa[1], fb[1], fc[1]) - tolerance;
          const fminZ = Math.min(fa[2], fb[2], fc[2]) - tolerance;
          const fmaxX = Math.max(fa[0], fb[0], fc[0]) + tolerance;
          const fmaxY = Math.max(fa[1], fb[1], fc[1]) + tolerance;
          const fmaxZ = Math.max(fa[2], fb[2], fc[2]) + tolerance;
          for (const candidate of candidates) {
            if (++nodeTests > 2_000_000) return "BVH traversal budget exceeded";
            if (
              fminX > candidate.maxX || fmaxX < candidate.minX ||
              fminY > candidate.maxY || fmaxY < candidate.minY ||
              fminZ > candidate.maxZ || fmaxZ < candidate.minZ
            ) {
              continue;
            }
            if (++clipTests > limit) return "Convex fragment budget exceeded";
            vertexTests += 3;
            if (vertexTests > 5_000_000) return "Clipping vertex budget exceeded";
            const d0Sq = distanceToPackedTriangleSq(fa[0], fa[1], fa[2], tData, candidate.base);
            const d1Sq = distanceToPackedTriangleSq(fb[0], fb[1], fb[2], tData, candidate.base);
            const d2Sq = distanceToPackedTriangleSq(fc[0], fc[1], fc[2], tData, candidate.base);
            const maxSq = d0Sq > d1Sq ? (d0Sq > d2Sq ? d0Sq : d2Sq) : (d1Sq > d2Sq ? d1Sq : d2Sq);
            const bound = Math.sqrt(maxSq) + arithmeticGuardMm;
            if (bound <= tolerance) {
              if (bound > maxCertifiedFragmentDistanceMm) maxCertifiedFragmentDistanceMm = bound;
              covered = true;
              break;
            }
          }
          if (covered) continue;
          if (depth >= maxDepth) return `Triangle ${index} has uncertified surface fragments`;
          const l0 = Math.hypot(fa[0] - fb[0], fa[1] - fb[1], fa[2] - fb[2]);
          const l1 = Math.hypot(fb[0] - fc[0], fb[1] - fc[1], fb[2] - fc[2]);
          const l2 = Math.hypot(fc[0] - fa[0], fc[1] - fa[1], fc[2] - fa[2]);
          const edge = l0 >= l1 && l0 >= l2 ? 0 : l1 >= l2 ? 1 : 2;
          const va = face[edge], vb = face[(edge + 1) % 3], vc = face[(edge + 2) % 3];
          const midpoint: Vec3 = [(va[0] + vb[0]) / 2, (va[1] + vb[1]) / 2, (va[2] + vb[2]) / 2];
          pieces.push({ face: [va, midpoint, vc], depth: depth + 1 }, { face: [midpoint, vb, vc], depth: depth + 1 });
        }
      }
    }
    return undefined;
  };
  const forward = cover(placed, b);
  if (forward) return { ...unavailable(forward), arithmeticGuardMm, direction: "local-to-posed" };
  const reverse = cover(posed, a);
  if (reverse) return { ...unavailable(reverse), arithmeticGuardMm, direction: "posed-to-local" };
  return { ...base, status: "PASS" as const, reason: "Every surface triangle is covered by distance-bounded convex fragments in both directions",
    clipTests, nodeTests, vertexTests, maxCertifiedFragmentDistanceMm, arithmeticGuardMm };
}

/** A finite witness can establish different surface sets. Failure to find one
 * never establishes equality. Complete target traversal is required per point.
 */
export function findSurfaceDifference(input: { local: Buffer; posed: Buffer; transform: number[]; toleranceMm?: number; maxDistanceTests?: number }) {
  const tolerance = input.toleranceMm ?? 1e-4;
  const budget = input.maxDistanceTests ?? 200_000;
  if (!validateRigidTransform(input.transform).success || !Number.isFinite(tolerance) || tolerance < 1e-6 || tolerance > 0.1
    || !Number.isInteger(budget) || budget < 1 || budget > 20_000_000)
    throw new Error("Invalid surface difference protocol");
  const local = readBinaryStl(input.local), posed = readBinaryStl(input.posed);
  const base = { method: "bidirectional-surface-point-witness/v1", toleranceMm: tolerance, maxDistanceTests: budget,
    localSha256: createHash("sha256").update(input.local).digest("hex"),
    posedSha256: createHash("sha256").update(input.posed).digest("hex"), transform: [...input.transform],
    coverage: "One source surface point farther than tolerance from every target triangle. Double precision with numerical margin. No equality, unique pose, topology or physical claim." };
  let distanceTests = 0;
  const unavailable = (reason: string) => ({ ...base, status: "NOT_RUN" as const, reason, distanceTests });
  if (local.triangleCount > 5000 || posed.triangleCount > 5000) return unavailable("Triangle budget exceeded");

  const placedCoords = transformCoordinates(local.coordinates, input.transform);
  const posedCoords = posed.coordinates;
  let scale = 1;
  for (let i = 0; i < placedCoords.length; i++) {
    const value = placedCoords[i];
    if (!Number.isFinite(value)) return unavailable("Non-finite surface coordinate");
    const abs = Math.abs(value);
    if (abs > scale) scale = abs;
  }
  for (let i = 0; i < posedCoords.length; i++) {
    const value = posedCoords[i];
    if (!Number.isFinite(value)) return unavailable("Non-finite surface coordinate");
    const abs = Math.abs(value);
    if (abs > scale) scale = abs;
  }

  const placedPacked = packTriangles(placedCoords, local.triangleCount, true);
  const targetPacked = packTriangles(posedCoords, posed.triangleCount, true);
  if (placedPacked.count === 0 || targetPacked.count === 0) {
    return unavailable("Degenerate surface needs separate treatment");
  }

  const arithmeticGuardMm = scale * 1e-9;
  if (arithmeticGuardMm > tolerance / 100) return unavailable("Coordinate scale exceeds guarded numerical range");
  const threshold = tolerance + arithmeticGuardMm;
  const thresholdSq = threshold * threshold;

  const directions: Array<{
    coords: Float64Array;
    triCount: number;
    otherData: Float64Array;
    otherCount: number;
    direction: "local-to-posed" | "posed-to-local";
  }> = [
    {
      coords: placedCoords,
      triCount: local.triangleCount,
      otherData: targetPacked.data,
      otherCount: targetPacked.count,
      direction: "local-to-posed",
    },
    {
      coords: posedCoords,
      triCount: posed.triangleCount,
      otherData: placedPacked.data,
      otherCount: placedPacked.count,
      direction: "posed-to-local",
    },
  ];

  for (const { coords, triCount, otherData, otherCount, direction } of directions) {
    for (let t = 0; t < triCount; t++) {
      const off = t * 9;
      const ax = coords[off], ay = coords[off + 1], az = coords[off + 2];
      const bx = coords[off + 3], by = coords[off + 4], bz = coords[off + 5];
      const cx = coords[off + 6], cy = coords[off + 7], cz = coords[off + 8];
      const mx = (ax + bx + cx) / 3;
      const my = (ay + by + cy) / 3;
      const mz = (az + bz + cz) / 3;

      for (let p = 0; p < 4; p++) {
        const px = p === 0 ? ax : p === 1 ? bx : p === 2 ? cx : mx;
        const py = p === 0 ? ay : p === 1 ? by : p === 2 ? cy : my;
        const pz = p === 0 ? az : p === 1 ? bz : p === 2 ? cz : mz;
        let minDistSq = Infinity;
        for (let j = 0; j < otherCount; j++) {
          if (++distanceTests > budget) return unavailable("Point-distance budget exceeded");
          const b = j * PACK_STRIDE;
          const minX = otherData[b + 24], minY = otherData[b + 25], minZ = otherData[b + 26];
          const maxX = otherData[b + 27], maxY = otherData[b + 28], maxZ = otherData[b + 29];
          const gx = px < minX ? minX - px : px > maxX ? px - maxX : 0;
          const gy = py < minY ? minY - py : py > maxY ? py - maxY : 0;
          const gz = pz < minZ ? minZ - pz : pz > maxZ ? pz - maxZ : 0;
          const boxDistSq = gx * gx + gy * gy + gz * gz;
          if (boxDistSq > minDistSq) continue;
          const dSq = distanceToPackedTriangleSq(px, py, pz, otherData, b);
          if (dSq < minDistSq) {
            minDistSq = dSq;
            if (minDistSq <= thresholdSq) break;
          }
        }
        const minimumDistanceMm = Math.sqrt(minDistSq);
        if (minimumDistanceMm > threshold) {
          return {
            ...base,
            status: "DIFFERENT" as const,
            reason: "A surface point is outside every target triangle's tolerance neighbourhood",
            direction,
            pointMm: [px, py, pz] as Vec3,
            minimumDistanceMm,
            arithmeticGuardMm,
            distanceTests,
          };
        }
      }
    }
  }
  return unavailable("No surface-difference witness found at the tested vertices and triangle centroids");
}
