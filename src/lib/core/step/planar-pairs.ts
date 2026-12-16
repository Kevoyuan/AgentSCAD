import { createHash } from "node:crypto";
import type { Vec3 } from "@/lib/geometry/stl-mesh";
import type { ShellInfo } from "./topology";
import type { WeldedMesh } from "./weld";

export function orientedTriangle(mesh: WeldedMesh, i: number, flip: boolean): number[] {
  const t = mesh.triangles;
  return [t[3*i], t[3*i + (flip ? 2 : 1)], t[3*i + (flip ? 1 : 2)]];
}

/**
 * Exact structural certificate, NOT an angular tolerance. The four points
 * either share a coordinate or lie on two lines parallel to one STEP axis
 * (a prism wall). Arbitrarily slanted pairs remain triangulated.
 */
export function certifiedQuad(p: readonly Vec3[]): boolean {
  if (p.length !== 4) return false;
  const [a,b,c,d] = p;
  for (let i=0; i<3; i++) {
    const j=(i+1)%3, k=(i+2)%3;
    const parallel = (u: Vec3,v: Vec3) => u[j] === v[j] && u[k] === v[k];
    const samePlane = a[i] === b[i] && a[i] === c[i] && a[i] === d[i];
    if (!samePlane && !(parallel(a,b) && parallel(c,d)) && !(parallel(b,c) && parallel(d,a))) continue;
    // A strict consistent turn in one nonsingular projection excludes
    // folded, concave, self-intersecting or nearly degenerate boundaries.
    for (const [x,y] of [[0,1],[1,2],[2,0]]) {
      let sign = 0;
      for (let n=0; n<4; n++) {
        const u=p[n], v=p[(n+1)%4], w=p[(n+2)%4];
        const e=(v[x]-u[x])*(w[y]-v[y]);
        const f=(v[y]-u[y])*(w[x]-v[x]);
        const turn=e-f;
        if (!Number.isFinite(turn) || Math.abs(turn) <= 1e-12*(1+Math.abs(e)+Math.abs(f))
            || (sign && Math.sign(turn) !== sign)) { sign=0; break; }
        sign=Math.sign(turn);
      }
      if (sign) return true;
    }
  }
  return false;
}

/** Greedy disjoint pairs, kept inside a single certified closed shell.
 * A quad [a,b,c,d] is always the exact original fan (a,b,c),(a,c,d).
 * There is no vertex welding, edge simplification or hole filling here.
 */
export function* planarLoops(mesh: WeldedMesh, shell: ShellInfo, compact: boolean): Generator<number[]> {
  const flip = shell.orientation === "inward";
  const point = (i: number): Vec3 => [mesh.vertices[3*i],mesh.vertices[3*i+1],mesh.vertices[3*i+2]];
  if (!compact || shell.kind !== "closed") {
    for (const i of shell.triangles) yield orientedTriangle(mesh,i,flip);
    return;
  }
  const adjacent = new Map<number, number>();
  const paired = new Set<number>();
  const key = (a: number,b: number) => a*mesh.vertexCount+b;
  for (const i of shell.triangles) {
    const t = orientedTriangle(mesh,i,flip);
    for (let j=0; j<3; j++) adjacent.set(key(t[j], t[(j+1)%3]),i);
  }
  for (const i of shell.triangles) {
    if (paired.has(i)) continue;
    const t = orientedTriangle(mesh,i,flip);
    let loop=t;
    for (let j=0; j<3; j++) {
      const [a,b,c]=[t[j],t[(j+1)%3],t[(j+2)%3]];
      const other = adjacent.get(key(a,c));
      if (other === undefined || other <= i || paired.has(other)) continue;
      const d = orientedTriangle(mesh,other,flip).find(v => v !== a && v !== c);
      if (d === undefined || d === b || !certifiedQuad([a,b,c,d].map(point))) continue;
      loop=[a,b,c,d];
      paired.add(other);
      break;
    }
    yield loop;
  }
}

/** Rotation-invariant but winding-sensitive, including multiplicity. */
export function triangleKey(a: Vec3, b: Vec3, c: Vec3): string {
  const p = [a.join(","), b.join(","), c.join(",")];
  const i = p[0] <= p[1] && p[0] <= p[2] ? 0 : p[1] <= p[2] ? 1 : 2;
  return [p[i],p[(i+1)%3],p[(i+2)%3]].join(";");
}

export function triangleDigest(keys: string[]): string {
  const hash=createHash("sha256");
  for (const key of keys.sort()) hash.update(key).update("\n");
  return hash.digest("hex");
}
