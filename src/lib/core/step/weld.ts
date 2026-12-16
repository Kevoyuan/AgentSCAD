import type { TriangleMesh } from "@/lib/geometry/stl-mesh";
import { StepInputError } from "./errors";
import { reconcileCollinearSeams } from "./collinear-seams";

export interface WeldedMesh {
  /** Unique vertices, three coordinates each, in first-seen order. */
  vertices: Float64Array;
  vertexCount: number;
  /** Three vertex indices per kept triangle. */
  triangles: Int32Array;
  triangleCount: number;
  /** Facets with repeated vertices after welding or zero geometric area. */
  droppedDegenerate: number;
  reconciledCollinearSeams?: number;
  toleranceMm: number;
}

/**
 * Weld tolerance for a mesh. Binary STL stores float32, so at a part size of
 * `S` mm two coordinates that should be equal can differ by about one unit in
 * the last place. Four units keeps that case inside one cell without merging
 * features a float32 file could still distinguish.
 */
export function defaultWeldToleranceMm(maxAbsoluteCoordinate: number): number {
  return Math.max(1e-6, maxAbsoluteCoordinate * 2 ** -22);
}

function hashCell(cx: number, cy: number, cz: number): number {
  return (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(cz, 83492791)) >>> 0;
}

/**
 * Merge coincident vertices so that triangles share edges. The grid search
 * checks the 27 neighbouring cells, so two vertices on opposite sides of a
 * cell boundary still weld. Order is deterministic: first occurrence wins.
 */
export function weldMesh(mesh: TriangleMesh, toleranceMm?: number): WeldedMesh {
  const coordinates = mesh.coordinates;
  const triangleCount = mesh.triangleCount;
  if (!Number.isInteger(triangleCount) || triangleCount <= 0 || coordinates.length !== triangleCount * 9) {
    throw new StepInputError("Mesh contains no triangles.");
  }

  let maxAbsolute = 0;
  for (let index = 0; index < coordinates.length; index += 1) {
    const value = Math.abs(coordinates[index]);
    if (!Number.isFinite(value)) throw new StepInputError("Mesh contains a non-finite coordinate.");
    if (value > maxAbsolute) maxAbsolute = value;
  }

  const tolerance = toleranceMm ?? defaultWeldToleranceMm(maxAbsolute);
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new StepInputError("Weld tolerance must be a finite positive length in millimetres.");
  }
  const inverse = 1 / tolerance;
  const toleranceSquared = tolerance * tolerance;

  const buckets = new Map<number, number[]>();
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  const indices = new Int32Array(triangleCount * 3);

  for (let index = 0; index < triangleCount * 3; index += 1) {
    const x = coordinates[index * 3];
    const y = coordinates[index * 3 + 1];
    const z = coordinates[index * 3 + 2];
    const cx = Math.floor(x * inverse);
    const cy = Math.floor(y * inverse);
    const cz = Math.floor(z * inverse);

    let found = -1;
    const own = buckets.get(hashCell(cx, cy, cz));
    if (own) {
      for (const candidate of own) {
        const dx = xs[candidate] - x;
        const dy = ys[candidate] - y;
        const dz = zs[candidate] - z;
        if (dx * dx + dy * dy + dz * dz <= toleranceSquared) {
          found = candidate;
          break;
        }
      }
    }
    if (found < 0) {
      search: for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            if (ox === 0 && oy === 0 && oz === 0) continue;
            const bucket = buckets.get(hashCell(cx + ox, cy + oy, cz + oz));
            if (!bucket) continue;
            for (const candidate of bucket) {
              const dx = xs[candidate] - x;
              const dy = ys[candidate] - y;
              const dz = zs[candidate] - z;
              if (dx * dx + dy * dy + dz * dz <= toleranceSquared) {
                found = candidate;
                break search;
              }
            }
          }
        }
      }
    }
    if (found < 0) {
      found = xs.length;
      xs.push(x);
      ys.push(y);
      zs.push(z);
      const key = hashCell(cx, cy, cz);
      const bucket = buckets.get(key);
      if (bucket) bucket.push(found);
      else buckets.set(key, [found]);
    }
    indices[index] = found;
  }

  const kept: number[] = [];
  const seams: [number, number, number][] = [];
  let droppedDegenerate = 0;
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    const a = indices[triangle * 3];
    const b = indices[triangle * 3 + 1];
    const c = indices[triangle * 3 + 2];
    // Distinct welded vertices can still be collinear. A zero-area facet
    // has no STEP plane; discard it before shell analysis so its edges
    // cannot make an otherwise open surface appear closed. Avoid an area
    // threshold: arbitrarily narrow nonzero facets can carry topology.
    const abx = xs[b] - xs[a];
    const aby = ys[b] - ys[a];
    const abz = zs[b] - zs[a];
    const acx = xs[c] - xs[a];
    const acy = ys[c] - ys[a];
    const acz = zs[c] - zs[a];
    const collinear = aby * acz - abz * acy === 0
      && abz * acx - abx * acz === 0
      && abx * acy - aby * acx === 0;
    if (a === b || b === c || a === c || collinear) {
      if (a !== b && b !== c && a !== c) seams.push([a, b, c]);
      droppedDegenerate += 1;
      continue;
    }
    kept.push(a, b, c);
  }

  const seamResult = reconcileCollinearSeams(kept, seams, (vertex, axis) => [xs, ys, zs][axis][vertex]);
  const vertices = new Float64Array(xs.length * 3);
  for (let index = 0; index < xs.length; index += 1) {
    vertices[index * 3] = xs[index];
    vertices[index * 3 + 1] = ys[index];
    vertices[index * 3 + 2] = zs[index];
  }

  return {
    vertices,
    vertexCount: xs.length,
    triangles: Int32Array.from(seamResult.triangles),
    triangleCount: seamResult.triangles.length / 3,
    droppedDegenerate,
    reconciledCollinearSeams: seamResult.repaired,
    toleranceMm: tolerance,
  };
}
