/**
 * Shared bench-side geometry primitives.
 *
 * These helpers are pure functions over already-rendered triangle meshes. They
 * exist so the v8, product and thread scorers do not each keep their own copy of
 * a ray test, a matrix point transform, a tool cylinder or a cross-section
 * centre. They measure tessellated geometry only; nothing here is a calibrated
 * metrology operation.
 */
import type { TriangleMesh } from "../src/lib/geometry/stl-mesh";
export { toolCylinderMesh } from "../src/lib/geometry/tool-mesh";

export type Vec3 = [number, number, number];

/** Row-major 4x4 transform of one point. */
export function applyMatrixPoint(matrix: readonly number[], point: readonly [number, number, number]): Vec3 {
  return [
    matrix[0] * point[0] + matrix[1] * point[1] + matrix[2] * point[2] + matrix[3],
    matrix[4] * point[0] + matrix[5] * point[1] + matrix[6] * point[2] + matrix[7],
    matrix[8] * point[0] + matrix[9] * point[1] + matrix[10] * point[2] + matrix[11],
  ];
}

/**
 * Nearest positive ray/triangle distance for a mesh, or null when the ray misses
 * within `maxDistance`. Two-sided: a ray may hit a triangle from either face.
 */
export function nearestTriangleHit(mesh: TriangleMesh, origin: Vec3, direction: Vec3, maxDistance: number): number | null {
  const [ox, oy, oz] = origin;
  const [dx, dy, dz] = direction;
  let best = maxDistance;
  for (let triangle = 0; triangle < mesh.triangleCount; triangle += 1) {
    const base = triangle * 9;
    const ax = mesh.coordinates[base], ay = mesh.coordinates[base + 1], az = mesh.coordinates[base + 2];
    const bx = mesh.coordinates[base + 3], by = mesh.coordinates[base + 4], bz = mesh.coordinates[base + 5];
    const cx = mesh.coordinates[base + 6], cy = mesh.coordinates[base + 7], cz = mesh.coordinates[base + 8];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
    const determinant = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(determinant) < 1e-12) continue;
    const inverse = 1 / determinant;
    const tx = ox - ax, ty = oy - ay, tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * inverse;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inverse;
    if (v < 0 || u + v > 1) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inverse;
    if (t > 1e-6 && t < best) best = t;
  }
  return best < maxDistance ? best : null;
}

/**
 * Lateral bounding-box centre of the vertices accepted by `accept`. Used for
 * symmetric thread/cross-section measurements where the full turn cancels. A
 * sample with fewer than 12 accepted vertices is inconclusive and returns null.
 */
export function crossSectionCenter(mesh: TriangleMesh, accept: (x: number, y: number, z: number) => boolean): { x: number; y: number; n: number } | null {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, n = 0;
  for (let triangle = 0; triangle < mesh.triangleCount; triangle += 1) for (let corner = 0; corner < 3; corner += 1) {
    const base = triangle * 9 + corner * 3;
    const x = mesh.coordinates[base], y = mesh.coordinates[base + 1], z = mesh.coordinates[base + 2];
    if (!accept(x, y, z)) continue;
    n += 1;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return n < 12 ? null : { x: (minX + maxX) / 2, y: (minY + maxY) / 2, n };
}
