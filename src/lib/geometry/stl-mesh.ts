/**
 * Deterministic geometry primitives over binary STL.
 *
 * Everything here measures the triangles that were actually produced by a
 * renderer. It does not prove that those triangles belong to the intended part,
 * that the mesh is watertight, that a section is representative of the solid,
 * or that any number transfers to a manufactured object. Float32 storage in the
 * file bounds the meaningful resolution to roughly 1e-6 mm at typical part
 * sizes; callers must not claim more.
 */
export type Vec3 = [number, number, number];

const MAX_TRIANGLES = 2_000_000;
/** Binary STL stores float32, so differences below this are not meaningful. */
const VERTEX_EPSILON_MM = 1e-6;

export interface TriangleMesh {
  /** Nine coordinates per triangle: ax ay az bx by bz cx cy cz. */
  coordinates: Float64Array;
  triangleCount: number;
}

export function readBinaryStl(stl: Buffer): TriangleMesh {
  if (!Buffer.isBuffer(stl) || stl.length < 84) throw new Error("Invalid binary STL header");
  const triangleCount = stl.readUInt32LE(80);
  if (!triangleCount || triangleCount > MAX_TRIANGLES || 84 + 50 * triangleCount !== stl.length) {
    throw new Error("Invalid or oversized binary STL triangle table");
  }
  const coordinates = new Float64Array(triangleCount * 9);
  for (let i = 0; i < triangleCount; i++) {
    const start = 84 + 50 * i + 12;
    for (let k = 0; k < 9; k++) {
      const value = stl.readFloatLE(start + k * 4);
      if (!Number.isFinite(value)) throw new Error("Non-finite STL vertex");
      coordinates[i * 9 + k] = value;
    }
  }
  return { coordinates, triangleCount };
}

export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function normalize(v: Vec3): Vec3 {
  const length = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(length) || length <= 0) throw new Error("Direction must be a finite nonzero vector");
  return [v[0] / length, v[1] / length, v[2] / length];
}

export function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/** Two unit vectors spanning the plane whose normal is `normal`.
 * The first is the projection of the least-aligned global axis, so a section
 * normal to +Z reports x/y coordinates a caller can read directly.
 */
export function planeBasis(normal: Vec3): { u: Vec3; v: Vec3 } {
  const n = normalize(normal);
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
  const helper: Vec3 = ax <= ay && ax <= az ? [1, 0, 0] : ay <= az ? [0, 1, 0] : [0, 0, 1];
  const along = dot(n, helper);
  const u = normalize([helper[0] - n[0] * along, helper[1] - n[1] * along, helper[2] - n[2] * along]);
  return { u, v: cross(n, u) };
}

export interface SectionSegment {
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

export interface MeshSection {
  origin: Vec3;
  normal: Vec3;
  u: Vec3;
  v: Vec3;
  segments: SectionSegment[];
  /** Triangles that crossed the plane but did not yield a clean two-point cut. */
  dropped: number;
}

/**
 * Intersects every triangle with a plane and returns the cut as 2D segments in
 * the plane basis. A plane that passes exactly through a vertex or an edge is
 * handled explicitly; a triangle coplanar with the plane contributes nothing.
 */
export function sectionMesh(mesh: TriangleMesh, origin: Vec3, normal: Vec3): MeshSection {
  const n = normalize(normal);
  const { u, v } = planeBasis(n);
  const segments: SectionSegment[] = [];
  let dropped = 0;
  const distance = [0, 0, 0];
  const point: Array<[number, number]> = [[0, 0], [0, 0], [0, 0]];
  const onPlane = [false, false, false];
  const { coordinates } = mesh;
  const ox = origin[0], oy = origin[1], oz = origin[2];
  const nx = n[0], ny = n[1], nz = n[2];
  const ux = u[0], uy = u[1], uz = u[2];
  const vx = v[0], vy = v[1], vz = v[2];

  for (let t = 0; t < mesh.triangleCount; t++) {
    const base = t * 9;
    const dx0 = coordinates[base] - ox, dy0 = coordinates[base + 1] - oy, dz0 = coordinates[base + 2] - oz;
    const d0 = dx0 * nx + dy0 * ny + dz0 * nz;
    const dx1 = coordinates[base + 3] - ox, dy1 = coordinates[base + 4] - oy, dz1 = coordinates[base + 5] - oz;
    const d1 = dx1 * nx + dy1 * ny + dz1 * nz;
    const dx2 = coordinates[base + 6] - ox, dy2 = coordinates[base + 7] - oy, dz2 = coordinates[base + 8] - oz;
    const d2 = dx2 * nx + dy2 * ny + dz2 * nz;

    if (
      (d0 > VERTEX_EPSILON_MM && d1 > VERTEX_EPSILON_MM && d2 > VERTEX_EPSILON_MM) ||
      (d0 < -VERTEX_EPSILON_MM && d1 < -VERTEX_EPSILON_MM && d2 < -VERTEX_EPSILON_MM)
    ) {
      continue;
    }

    onPlane[0] = Math.abs(d0) <= VERTEX_EPSILON_MM;
    onPlane[1] = Math.abs(d1) <= VERTEX_EPSILON_MM;
    onPlane[2] = Math.abs(d2) <= VERTEX_EPSILON_MM;
    if (onPlane[0] && onPlane[1] && onPlane[2]) continue;

    distance[0] = d0;
    distance[1] = d1;
    distance[2] = d2;
    point[0][0] = dx0 * ux + dy0 * uy + dz0 * uz;
    point[0][1] = dx0 * vx + dy0 * vy + dz0 * vz;
    point[1][0] = dx1 * ux + dy1 * uy + dz1 * uz;
    point[1][1] = dx1 * vx + dy1 * vy + dz1 * vz;
    point[2][0] = dx2 * ux + dy2 * uy + dz2 * uz;
    point[2][1] = dx2 * vx + dy2 * vy + dz2 * vz;

    // Collect boundary crossings; vertices exactly on the plane count once.
    const found: Array<[number, number]> = [];
    for (let i = 0; i < 3; i++) if (onPlane[i]) found.push(point[i]);
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      if (onPlane[i] || onPlane[j]) continue;
      if ((distance[i] < 0) === (distance[j] < 0)) continue;
      const f = distance[i] / (distance[i] - distance[j]);
      found.push([
        point[i][0] + (point[j][0] - point[i][0]) * f,
        point[i][1] + (point[j][1] - point[i][1]) * f,
      ]);
    }

    // Deduplicate without changing order: a repeated on-plane vertex must not
    // become a zero-length segment.
    const unique: Array<[number, number]> = [];
    for (const candidate of found) {
      if (!unique.some((existing) => Math.hypot(existing[0] - candidate[0], existing[1] - candidate[1]) <= VERTEX_EPSILON_MM)) {
        unique.push(candidate);
      }
    }
    if (unique.length === 2) {
      segments.push({ ax: unique[0][0], ay: unique[0][1], bx: unique[1][0], by: unique[1][1] });
    } else if (unique.length > 2) {
      dropped++;
    }
  }
  return { origin, normal: n, u, v, segments, dropped };
}

export interface RadialProfile {
  center: [number, number];
  /** Distance from the centre to the first surface along each ray, NaN when nothing was hit. */
  radii: Float64Array;
  /** Two coordinates per ray, in section coordinates. */
  points: Float64Array;
  /** Index of the nearest intersected section segment for each ray, -1 on a miss. */
  segmentIndices: Int32Array;
  misses: number;
}

const rayVectorCache = new Map<number, { cos: Float64Array; sin: Float64Array }>();
const MAX_RAY_CACHE_ENTRIES = 16;

export function getRayUnitVectors(rays: number): { cos: Float64Array; sin: Float64Array } {
  const cached = rayVectorCache.get(rays);
  if (cached) {
    rayVectorCache.delete(rays);
    rayVectorCache.set(rays, cached);
    return cached;
  }
  const cos = new Float64Array(rays);
  const sin = new Float64Array(rays);
  const step = (2 * Math.PI) / rays;
  for (let r = 0; r < rays; r++) {
    const angle = r * step;
    cos[r] = Math.cos(angle);
    sin[r] = Math.sin(angle);
  }
  if (rayVectorCache.size >= MAX_RAY_CACHE_ENTRIES) {
    const oldest = rayVectorCache.keys().next().value;
    if (oldest !== undefined) rayVectorCache.delete(oldest);
  }
  const entry = { cos, sin };
  rayVectorCache.set(rays, entry);
  return entry;
}

/**
 * Intersects every segment with only the rays falling in its subtended angular
 * wedge (with a full-scan fallback near the origin), reducing O(R * S) to O(S + R).
 */
export function scanSectionRays(
  segments: readonly SectionSegment[],
  cx: number,
  cy: number,
  rays: number,
  maxRadiusMm: number,
  mode: "nearest" | "farthest",
  recordSegments = false,
): { values: Float64Array; segmentIndices: Int32Array; misses: number; cos: Float64Array; sin: Float64Array } {
  const { cos, sin } = getRayUnitVectors(rays);
  const values = new Float64Array(rays);
  const wantMin = mode === "nearest";
  values.fill(wantMin ? Infinity : -Infinity);
  const segmentIndices = recordSegments ? new Int32Array(rays).fill(-1) : new Int32Array(0);
  const stepRad = (2 * Math.PI) / rays;
  const invTwoPi = rays / (2 * Math.PI);

  for (let s = 0; s < segments.length; s++) {
    const segment = segments[s];
    const ox = segment.ax - cx;
    const oy = segment.ay - cy;
    const bx = segment.bx - cx;
    const by = segment.by - cy;
    const ex = segment.bx - segment.ax;
    const ey = segment.by - segment.ay;
    const boxLimit = maxRadiusMm + 1e-8 * (Math.abs(ex) + Math.abs(ey)) + 1e-9;
    if (
      (ox > boxLimit && bx > boxLimit) ||
      (ox < -boxLimit && bx < -boxLimit) ||
      (oy > boxLimit && by > boxLimit) ||
      (oy < -boxLimit && by < -boxLimit)
    ) {
      continue;
    }

    const r0sq = ox * ox + oy * oy;
    const r1sq = bx * bx + by * by;
    const edgeLen = Math.hypot(ex, ey);
    const crossOrig = ox * ey - oy * ex;
    const a0 = Math.atan2(oy, ox);
    const a1 = Math.atan2(by, bx);
    let diff = a1 - a0;
    if (diff > Math.PI) diff -= 2 * Math.PI;
    else if (diff <= -Math.PI) diff += 2 * Math.PI;

    let fullScan =
      r0sq < 1e-10 ||
      r1sq < 1e-10 ||
      Math.abs(crossOrig) <= 1e-7 * edgeLen ||
      Math.abs(diff) > Math.PI * 0.9 ||
      !Number.isFinite(diff);

    let rStart = 0;
    let rEnd = rays - 1;
    if (!fullScan) {
      const startAngle = diff >= 0 ? a0 : a1;
      const span = Math.abs(diff);
      const extAngle = Math.min(0.05, (1e-8 * edgeLen) / Math.sqrt(Math.min(r0sq, r1sq)) + 1e-6);
      const pad = stepRad + 1e-4 + extAngle;
      rStart = Math.floor((startAngle - pad) * invTwoPi);
      rEnd = Math.ceil((startAngle + span + pad) * invTwoPi);
      if (rEnd - rStart + 1 >= rays) {
        fullScan = true;
      }
    }

    if (fullScan) {
      for (let r = 0; r < rays; r++) {
        const dx = cos[r];
        const dy = sin[r];
        const denominator = dx * ey - dy * ex;
        if (Math.abs(denominator) < 1e-12) continue;
        const t = crossOrig / denominator;
        if (!(t >= 0) || t > maxRadiusMm) continue;
        if (wantMin ? t >= values[r] : t <= values[r]) continue;
        const u = (ox * dy - oy * dx) / denominator;
        if (u < -1e-9 || u > 1 + 1e-9) continue;
        values[r] = t;
        if (recordSegments) segmentIndices[r] = s;
      }
    } else {
      for (let k = rStart; k <= rEnd; k++) {
        const r = ((k % rays) + rays) % rays;
        const dx = cos[r];
        const dy = sin[r];
        const denominator = dx * ey - dy * ex;
        if (Math.abs(denominator) < 1e-12) continue;
        const t = crossOrig / denominator;
        if (!(t >= 0) || t > maxRadiusMm) continue;
        if (wantMin ? t >= values[r] : t <= values[r]) continue;
        const u = (ox * dy - oy * dx) / denominator;
        if (u < -1e-9 || u > 1 + 1e-9) continue;
        values[r] = t;
        if (recordSegments) segmentIndices[r] = s;
      }
    }
  }

  let misses = 0;
  for (let r = 0; r < rays; r++) {
    if (!Number.isFinite(values[r])) {
      misses++;
      values[r] = NaN;
    }
  }
  return { values, segmentIndices, misses, cos, sin };
}

/**
 * Casts `rays` evenly spaced rays from `center` and records the nearest
 * intersection with the section. The nearest hit is what a pin gauge would
 * touch: it is the inner wall for a bore and the outer wall for a shaft.
 */
export function castRadialProfile(section: MeshSection, center: [number, number], rays: number, maxRadiusMm: number): RadialProfile {
  if (!Number.isSafeInteger(rays) || rays < 3 || rays > 100_000) throw new Error("Ray count must be an integer between 3 and 100000");
  if (!Number.isFinite(maxRadiusMm) || maxRadiusMm <= 0) throw new Error("Search radius must be finite and positive");
  const cx = center[0], cy = center[1];
  const { values: radii, segmentIndices, misses, cos, sin } = scanSectionRays(
    section.segments,
    cx,
    cy,
    rays,
    maxRadiusMm,
    "nearest",
    true,
  );
  const points = new Float64Array(rays * 2);
  for (let r = 0; r < rays; r++) {
    const best = radii[r];
    if (Number.isNaN(best)) {
      points[r * 2] = NaN;
      points[r * 2 + 1] = NaN;
    } else {
      points[r * 2] = cx + cos[r] * best;
      points[r * 2 + 1] = cy + sin[r] * best;
    }
  }
  return { center, radii, points, segmentIndices, misses };
}

/**
 * Shifts the cast centre onto the feature centre. For a centred regular
 * polygon the first radial harmonic vanishes, so its amplitude is the offset
 * between the seed and the true centre. Iterating removes the second-order
 * error that a single harmonic estimate leaves on a polygonal profile.
 */
export function refineProfileCenter(section: MeshSection, seed: [number, number], rays: number, maxRadiusMm: number, iterations = 8): { profile: RadialProfile; converged: boolean } {
  let center: [number, number] = [seed[0], seed[1]];
  let profile = castRadialProfile(section, center, rays, maxRadiusMm);
  const { cos: cosVec, sin: sinVec } = getRayUnitVectors(rays);
  for (let i = 0; i < iterations; i++) {
    if (profile.misses > 0) return { profile, converged: false };
    let cos = 0, sin = 0;
    for (let r = 0; r < rays; r++) {
      const val = profile.radii[r];
      cos += val * cosVec[r];
      sin += val * sinVec[r];
    }
    const shiftX = (2 * cos) / rays, shiftY = (2 * sin) / rays;
    if (!Number.isFinite(shiftX) || !Number.isFinite(shiftY)) return { profile, converged: false };
    if (Math.hypot(shiftX, shiftY) <= 1e-6) return { profile, converged: true };
    center = [center[0] + shiftX, center[1] + shiftY];
    profile = castRadialProfile(section, center, rays, maxRadiusMm);
  }
  return { profile, converged: false };
}

export interface ProfileShape {
  radiusMinMm: number;
  radiusMaxMm: number;
  /** Facet count when the profile is a regular polygon; null when it is a smooth circle. */
  segmentCount: number | null;
  /** Largest deviation from the fitted regular polygon, in mm. */
  formErrorMm: number;
  /** True when the profile is a regular polygon or a circle within the stated tolerance. */
  cylindrical: boolean;
  reason: string;
}

/**
 * Decides whether the measured radial profile is the cross-section of a
 * faceted cylinder. A tessellated cylinder is a regular polygon, so the ratio
 * of inradius to circumradius fixes the facet count and the residual against
 * that polygon separates a real bore from an ellipse, a slot or a wrong axis.
 */
export function analyzeProfile(profile: RadialProfile): ProfileShape {
  if (profile.misses > 0) {
    return { radiusMinMm: NaN, radiusMaxMm: NaN, segmentCount: null, formErrorMm: NaN, cylindrical: false, reason: `${profile.misses} rays missed the solid, so the section does not enclose the seed axis.` };
  }
  let min = Infinity, max = -Infinity, maxIndex = 0;
  for (let i = 0; i < profile.radii.length; i++) {
    const value = profile.radii[i];
    if (!Number.isFinite(value) || value <= 0) {
      return { radiusMinMm: NaN, radiusMaxMm: NaN, segmentCount: null, formErrorMm: NaN, cylindrical: false, reason: "A ray returned an invalid distance." };
    }
    if (value < min) min = value;
    if (value > max) { max = value; maxIndex = i; }
  }
  const tolerance = Math.max(1e-3, max * 1e-4);
  if (max - min <= tolerance) {
    return { radiusMinMm: min, radiusMaxMm: max, segmentCount: null, formErrorMm: 0, cylindrical: true, reason: "The profile is circular to within the stated tolerance; no facet count was resolved." };
  }
  const ratio = min / max;
  const nExact = Math.PI / Math.acos(Math.min(1, Math.max(-1, ratio)));
  const n = Math.round(nExact);
  if (!(n >= 3 && n <= 4096) || Math.abs(nExact - n) > 0.25) {
    return { radiusMinMm: min, radiusMaxMm: max, segmentCount: null, formErrorMm: Infinity, cylindrical: false, reason: `The profile is not a regular polygon: the inradius/circumradius ratio implies ${nExact.toFixed(2)} facets.` };
  }
  const vertexAngle = (2 * Math.PI * maxIndex) / profile.radii.length;
  const inradius = max * Math.cos(Math.PI / n);
  const period = (2 * Math.PI) / n;
  let formError = 0;
  for (let i = 0; i < profile.radii.length; i++) {
    const angle = (2 * Math.PI * i) / profile.radii.length;
    let delta = (angle - vertexAngle - Math.PI / n) % period;
    if (delta > period / 2) delta -= period;
    if (delta < -period / 2) delta += period;
    const model = inradius / Math.cos(delta);
    const error = Math.abs(profile.radii[i] - model);
    if (error > formError) formError = error;
  }
  const cylindrical = formError <= tolerance;
  return {
    radiusMinMm: min, radiusMaxMm: max, segmentCount: n, formErrorMm: formError, cylindrical,
    reason: cylindrical
      ? `The profile is a regular ${n}-gon within ${tolerance.toExponential(1)} mm.`
      : `The profile is not a regular ${n}-gon: maximum deviation ${formError.toFixed(4)} mm exceeds ${tolerance.toFixed(4)} mm.`,
  };
}

export function meshBounds(mesh: TriangleMesh): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.coordinates.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const value = mesh.coordinates[i + k];
      if (value < min[k]) min[k] = value;
      if (value > max[k]) max[k] = value;
    }
  }
  return { min, max };
}

/** Extent of the mesh projected on an axis, used to place measurement stations. */
export function extentAlongAxis(mesh: TriangleMesh, origin: Vec3, direction: Vec3): { min: number; max: number } {
  const d = normalize(direction);
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < mesh.coordinates.length; i += 3) {
    const value = (mesh.coordinates[i] - origin[0]) * d[0] + (mesh.coordinates[i + 1] - origin[1]) * d[1] + (mesh.coordinates[i + 2] - origin[2]) * d[2];
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min, max };
}
