import type { TriangleMesh, Vec3 } from "./stl-mesh";

/**
 * Closed cylindrical tool whose flat tip is at `tip` and extends back along
 * `-direction`. This is a deterministic geometric probe, not a model of the
 * physical tool, hand, force or contact compliance.
 */
export function toolCylinderMesh(
  tip: Vec3,
  direction: Vec3,
  radius: number,
  length: number,
  segments = 16,
): TriangleMesh {
  const lengthOf = Math.hypot(direction[0], direction[1], direction[2]);
  if (!(lengthOf > 0)) throw new Error("tool direction must be non-zero");
  const dx = direction[0] / lengthOf;
  const dy = direction[1] / lengthOf;
  const dz = direction[2] / lengthOf;
  const helper: Vec3 = Math.abs(dx) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const ux = dy * helper[2] - dz * helper[1];
  const uy = dz * helper[0] - dx * helper[2];
  const uz = dx * helper[1] - dy * helper[0];
  const ul = Math.hypot(ux, uy, uz);
  const ax = ux / ul;
  const ay = uy / ul;
  const az = uz / ul;
  const bx = dy * az - dz * ay;
  const by = dz * ax - dx * az;
  const bz = dx * ay - dy * ax;
  const points: number[] = [];
  const ring = (center: Vec3): Vec3[] => Array.from({ length: segments }, (_, index) => {
    const angle = (index / segments) * Math.PI * 2;
    const cosine = Math.cos(angle) * radius;
    const sine = Math.sin(angle) * radius;
    return [
      center[0] + ax * cosine + bx * sine,
      center[1] + ay * cosine + by * sine,
      center[2] + az * cosine + bz * sine,
    ];
  });
  const front = ring(tip);
  const backCenter: Vec3 = [tip[0] - dx * length, tip[1] - dy * length, tip[2] - dz * length];
  const back = ring(backCenter);
  const push = (a: Vec3, b: Vec3, c: Vec3) => points.push(...a, ...b, ...c);
  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments;
    push(front[index], back[index], back[next]);
    push(front[index], back[next], front[next]);
    // Each cap shares its rim with the side in the opposite direction.
    push(tip, front[index], front[next]);
    push(backCenter, back[next], back[index]);
  }
  return { triangleCount: points.length / 9, coordinates: Float64Array.from(points) };
}
