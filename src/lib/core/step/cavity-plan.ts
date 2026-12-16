import type { Vec3 } from "@/lib/geometry/stl-mesh";
import { StepWriteError } from "./errors";
import type { ShellInfo, ShellTopology } from "./topology";
import type { WeldedMesh } from "./weld";

interface Bounds { min: Vec3; max: Vec3 }

export interface PlannedSolid {
  outer: number;
  voids: number[];
  materialVolumeMm3: number;
}

function evidenceFailure(reason: string): never {
  throw new StepWriteError(`STEP_NESTED_SHELL_UNSUPPORTED: ${reason} Use a native solid STEP exporter for unproven cavities.`);
}

export function shellBounds(mesh: WeldedMesh, shell: ShellInfo): Bounds {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const i of shell.triangles) {
    for (let j = 0; j < 3; j++) {
      const o = 3 * mesh.triangles[3 * i + j];
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], mesh.vertices[o + k]);
        max[k] = Math.max(max[k], mesh.vertices[o + k]);
      }
    }
  }
  return { min, max };
}

export function sameStepVolume(a: number, b: number, scale = Math.max(Math.abs(a), Math.abs(b))): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(scale)
    && Math.abs(a - b) <= 256 * Number.EPSILON * scale;
}

function boxVolume(mesh: WeldedMesh, shell: ShellInfo, box: Bounds): number | undefined {
  // Exact coordinate certificate: twelve facets on six planes, using eight
  // corners. On each plane the two triangles cover the full square, meeting
  // along its diagonal. The existing winding/edge checks establish closure.
  if (shell.triangles.length !== 12 || shell.signedVolumeMm3 === null) return;
  const corners = new Set<number>();
  const sides: number[][][] = Array.from({ length: 6 }, () => []);
  for (const i of shell.triangles) {
    const ids: number[] = [];
    for (let j = 0; j < 3; j++) {
      let bits = 0;
      const o = 3 * mesh.triangles[3 * i + j];
      for (let k = 0; k < 3; k++) {
        const coordinate = mesh.vertices[o + k];
        if (coordinate === box.max[k]) bits |= 1 << k;
        else if (coordinate !== box.min[k]) return;
      }
      ids.push(bits);
      corners.add(bits);
    }
    const changed = (ids[0] ^ ids[1]) | (ids[1] ^ ids[2]);
    const axis = changed === 6 ? 0 : changed === 5 ? 1 : changed === 3 ? 2 : -1;
    if (axis < 0 || new Set(ids).size !== 3) return;
    sides[2 * axis + ((ids[0] >> axis) & 1)].push(ids);
  }
  if (corners.size !== 8) return;
  for (const side of sides) {
    if (side.length !== 2) return;
    const seam = side[0].filter(id => side[1].includes(id));
    if (seam.length !== 2 || ![3, 5, 6].includes(seam[0] ^ seam[1])) return;
  }
  const spans = box.max.map((x, i) => x - box.min[i]);
  if (spans.some(x => !(x > 0) || !Number.isFinite(x))) return;
  const volume = spans[0] * spans[1] * spans[2];
  return volume > 0 && sameStepVolume(volume, Math.abs(shell.signedVolumeMm3)) ? volume : undefined;
}

/** One level of strictly enclosed, mutually disjoint orthotope voids.
 * Bounds are only used as geometry proof after the exact box certificate.
 * General or ambiguous nested meshes remain explicit refusals.
 */
export function planStepSolids(mesh: WeldedMesh, topology: ShellTopology): PlannedSolid[] {
  const shells = topology.shells;
  const closed = shells.flatMap((s, i) => s.kind === "closed" ? [i] : []);
  const inward = closed.filter(i => shells[i].orientation === "inward");
  const ordinary = (outer: number): PlannedSolid => ({
    outer, voids: [], materialVolumeMm3: Math.abs(shells[outer].signedVolumeMm3 ?? 0),
  });
  if (closed.length < 2 || inward.length === 0) return closed.map(ordinary);

  const boxes = shells.map(shell => shellBounds(mesh, shell));
  // STEP file declares 1e-5 mm uncertainty; the proof must clear both that
  // uncertainty and welding. A contact, ambiguous overlap, or near-contact
  // may not be converted into a cavity.
  const clearance = 2 * Math.max(mesh.toleranceMm, 1e-5);
  const disjoint = (a: Bounds, b: Bounds) =>
    a.max.some((hi, i) => hi + clearance < b.min[i] || b.max[i] + clearance < a.min[i]);
  const contains = (a: Bounds, b: Bounds) =>
    b.min.every((lo, i) => lo > a.min[i] + clearance && b.max[i] < a.max[i] - clearance);

  const parentOf = new Map<number, number>();
  const groups = new Map<number, number[]>();
  const certified = new Map<number, number>();
  const certify = (i: number): number => {
    const old = certified.get(i);
    if (old !== undefined) return old;
    const volume = boxVolume(mesh, shells[i], boxes[i]);
    if (volume === undefined) evidenceFailure(`Shell ${i + 1} is not a certified rectangular boundary.`);
    certified.set(i, volume);
    return volume;
  };

  let pairBudget = 1_000_000;
  const consumePairBudget = () => {
    if (--pairBudget < 0) evidenceFailure("Shell-isolation proof exceeded the pair budget.");
  };
  for (const i of inward) {
    for (const j of closed) {
      if (i === j || (shells[j].orientation === "inward" && j < i)) continue;
      consumePairBudget();
      if (disjoint(boxes[i], boxes[j])) continue;
      if (shells[i].orientation === shells[j].orientation) {
        evidenceFailure(`Overlapping shells ${i + 1} and ${j + 1} do not oppose winding.`);
      }
      let outer = i, inner = j;
      if (!contains(boxes[outer], boxes[inner])) [outer, inner] = [inner, outer];
      if (!contains(boxes[outer], boxes[inner])) evidenceFailure(`Shells ${i + 1} and ${j + 1} touch or do not have proven clearance.`);
      certify(outer);
      certify(inner);
      if (parentOf.has(inner)) evidenceFailure(`Shell ${inner + 1} has more than one possible parent.`);
      parentOf.set(inner, outer);
      const group = groups.get(outer) ?? [];
      group.push(inner);
      groups.set(outer, group);
    }
  }
  for (const [outer, members] of groups) {
    if (parentOf.has(outer)) evidenceFailure("More than one level of cavity nesting is unsupported.");
    const inner = new Set(members);
    for (let j = 0; j < shells.length; j++) {
      if (j === outer || inner.has(j)) continue;
      consumePairBudget();
      if (!disjoint(boxes[outer], boxes[j])) evidenceFailure(`Cavity body ${outer + 1} may intersect a separate shell ${j + 1}.`);
    }
    for (let a = 0; a < members.length; a++) {
      for (let b = a + 1; b < members.length; b++) {
        consumePairBudget();
        if (!disjoint(boxes[members[a]], boxes[members[b]])) evidenceFailure("Cavity shells must be mutually disjoint.");
      }
    }
  }
  return closed.filter(i => !parentOf.has(i)).map(outer => {
    const voids = groups.get(outer);
    if (!voids) return ordinary(outer);
    const outerVolume = certify(outer);
    const cavityVolume = voids.reduce((sum, i) => sum + certify(i), 0);
    const material = outerVolume - cavityVolume;
    if (!(material > 256 * Number.EPSILON * outerVolume)) evidenceFailure("Remaining material volume cannot be measured reliably.");
    return { outer, voids: [...voids].sort((a, b) => a - b), materialVolumeMm3: material };
  });
}
