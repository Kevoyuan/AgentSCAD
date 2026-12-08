import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateAssemblySpec, type AssemblySpec } from "../assembly/assembly-spec";
import { assemblySpecificationHash } from "../assembly/spec-hash";
import { readBinaryStl, type TriangleMesh, type Vec3 } from "../geometry/stl-mesh";
import { analyzeClosedManifoldTopology } from "../geometry/closed-manifold-topology";
import { transformPoint } from "../geometry/mesh-collision";
import { collectOpenScadWarnings, renderStl, type ScadExecutionOptions } from "./scad-renderer";

const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const MAX_TRIANGLES = 50_000;
const MAX_SOURCE_BYTES = 12 * 1024 * 1024;
const DEFAULT_BUDGET_MS = 15_000;
const VERTEX_TOLERANCE_MM = 1e-5;
const MAX_VERTEX_COMPARISONS = 1_000_000;

export interface ReconstructionEvidence {
  status: "PASS" | "FAIL" | "ERROR" | "NOT_RUN";
  reason: string;
  method: "placed-oriented-triangles-or-boolean/v2";
  comparison: "exact-oriented-triangles" | "exact-oriented-triangles-float32" | "bounded-oriented-vertex-correspondence" | "mesh-symmetric-difference" | null;
  coverage: string;
  specificationSha256: string | null;
  assemblySha256: string | null;
  partSha256: Record<string, string>;
  instanceIds: string[];
  budgetMs: number;
  residualTriangles: number | null;
  residualVolumeMm3: number | null;
  differenceSha256: string | null;
  diagnostics: string;
  vertexToleranceMm?: number;
  maxVertexErrorMm?: number;
}

const triangleKey = (vertices: number[][]) =>
  [0, 1, 2].map(i => [vertices[i], vertices[(i + 1) % 3], vertices[(i + 2) % 3]].flat().join(",")).sort()[0];

function isCollapsedVertexTriangle(vertices: number[][]): boolean {
  const [a, b, c] = vertices;
  const eq = (p: number[], q: number[]) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
  return eq(a, b) || eq(b, c) || eq(c, a);
}

/** Match unique vertices before checking every oriented face and its multiplicity. */
function matchPlacedVertices(
  complete: TriangleMesh,
  meshes: ReadonlyMap<string, TriangleMesh>,
  instances: AssemblySpec["instances"],
  deadline: number,
): number | null {
  const cells = new Map<string, Vec3[]>();
  const deliveredVertices = new Set<string>();
  const faces = new Map<string, number>();
  const cellOf = (point: Vec3) => point.map(value => Math.floor(value / VERTEX_TOLERANCE_MM));
  const vertexAt = (coordinates: Float64Array, offset: number): Vec3 =>
    [coordinates[offset], coordinates[offset + 1], coordinates[offset + 2]];
  for (let offset = 0; offset < complete.coordinates.length; offset += 9) {
    const triangle = [0, 3, 6].map(index => vertexAt(complete.coordinates, offset + index));
    if (isCollapsedVertexTriangle(triangle)) continue;
    const key = triangleKey(triangle);
    faces.set(key, (faces.get(key) ?? 0) + 1);
    for (const point of triangle) {
      const vertex = point.join(",");
      if (deliveredVertices.has(vertex)) continue;
      deliveredVertices.add(vertex);
      const key = cellOf(point).join(",");
      const bucket = cells.get(key) ?? [];
      bucket.push(point);
      cells.set(key, bucket);
    }
  }
  const mapped = new Map<string, Vec3>();
  const used = new Set<Vec3>();
  let maxError = 0;
  let comparisons = 0;
  const match = (point: Vec3): Vec3 | null => {
    const key = point.join(",");
    const prior = mapped.get(key);
    if (prior) return prior;
    const [cx, cy, cz] = cellOf(point);
    let found: Vec3 | null = null;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (let z = cz - 1; z <= cz + 1; z++) {
      for (const candidate of cells.get(`${x},${y},${z}`) ?? []) {
        if (++comparisons > MAX_VERTEX_COMPARISONS) return null;
        const distance = Math.hypot(candidate[0] - point[0], candidate[1] - point[1], candidate[2] - point[2]);
        if (distance > VERTEX_TOLERANCE_MM) continue;
        if (found || used.has(candidate)) return null;
        found = candidate;
        maxError = Math.max(maxError, distance);
      }
    }
    if (found) {
      mapped.set(key, found);
      used.add(found);
    }
    return found;
  };
  for (const instance of instances) {
    const { coordinates } = meshes.get(instance.partId)!;
    for (let offset = 0; offset < coordinates.length; offset += 9) {
      if (Date.now() >= deadline) return null;
      const localTriangle = [0, 3, 6].map(index => vertexAt(coordinates, offset + index));
      if (isCollapsedVertexTriangle(localTriangle)) continue;
      const triangle = localTriangle.map(vertex => match(transformPoint(instance.transform, vertex)));
      if (triangle.some(vertex => vertex === null)) return null;
      const key = triangleKey(triangle as Vec3[]);
      const count = faces.get(key);
      if (!count) return null;
      if (count === 1) faces.delete(key);
      else faces.set(key, count - 1);
    }
  }
  return faces.size === 0 && used.size === deliveredVertices.size ? maxError : null;
}

/** Topological admission only; it does not detect self-intersection or certify CAD semantics. */
function boundaryFailure(mesh: TriangleMesh): string | null {
  const topo = analyzeClosedManifoldTopology(mesh);
  return topo.ok ? null : topo.reason;
}

/** Preserve exact mesh coordinates. OpenSCAD polyhedron faces use inward winding. */
function polyhedron(mesh: TriangleMesh): string {
  const points: number[][] = [], faces: number[][] = [], indices = new Map<string, number>();
  for (let i = 0; i < mesh.coordinates.length; i += 9) {
    const face: number[] = [];
    for (let j = 0; j < 9; j += 3) {
      const point = Array.from(mesh.coordinates.subarray(i+j, i+j+3));
      const key = point.join(",");
      let index = indices.get(key);
      if (index === undefined) { index = points.length; indices.set(key, index); points.push(point); }
      face.push(index);
    }
    if (face[0] === face[1] || face[1] === face[2] || face[2] === face[0]) continue;
    faces.push(face.reverse());
  }
  return `polyhedron(points=${JSON.stringify(points)},faces=${JSON.stringify(faces)},convexity=10);`;
}

function volume(mesh: TriangleMesh, origin: number[]): number {
  let sum = 0;
  const c = mesh.coordinates;
  for (let i = 0; i < c.length; i += 9) {
    const a = [c[i]-origin[0],c[i+1]-origin[1],c[i+2]-origin[2]];
    const b = [c[i+3]-origin[0],c[i+4]-origin[1],c[i+5]-origin[2]];
    const d = [c[i+6]-origin[0],c[i+7]-origin[1],c[i+8]-origin[2]];
    sum += (a[0]*(b[1]*d[2]-b[2]*d[1])+a[1]*(b[2]*d[0]-b[0]*d[2])+a[2]*(b[0]*d[1]-b[1]*d[0]))/6;
  }
  return sum;
}

/**
 * Compare the complete delivered mesh with a union of EVERY declared instance.
 * A disjoint unit cube keeps even an empty symmetric difference renderable on
 * native and WASM backends. PASS requires only that verified sentinel remains;
 * a nonempty zero-volume residue is NOT_RUN, never accepted as equal.
 *
 * This is mesh Boolean equality at one pose and kernel precision, not a proof
 * of identity, joint constraints, continuous motion, or physical function.
 */
export async function checkAssemblyReconstruction(input: {
  spec: unknown;
  meshes: Record<string, Buffer>;
  assemblyMesh?: Buffer | null;
  options?: ScadExecutionOptions;
  budgetMs?: number;
  /** Test seam; normal calls always use the product OpenSCAD executor. */
  render?: typeof renderStl;
}): Promise<ReconstructionEvidence> {
  const budgetMs = input.budgetMs ?? DEFAULT_BUDGET_MS;
  const result: ReconstructionEvidence = {
    status: "NOT_RUN", reason: "", method: "placed-oriented-triangles-or-boolean/v2", comparison:null,
    coverage: "Union of all declared local meshes placed by their rigid instance transforms versus the complete delivered mesh at one pose. Exact-empty Boolean residue at kernel precision; no geometric error bound, self-intersection certification, semantic identity, motion or physical claim.",
    specificationSha256: null, assemblySha256: null, partSha256: {}, instanceIds: [], budgetMs,
    residualTriangles: null, residualVolumeMm3: null, differenceSha256: null, diagnostics: "",
  };
  const finish = (status: ReconstructionEvidence["status"], reason: string) => ({ ...result, status, reason });
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 120_000) return finish("ERROR", "Invalid reconstruction time budget.");
  input.options?.signal?.throwIfAborted();
  const started = Date.now();
  let timedOut = false;
  const controller = new AbortController();
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, budgetMs);
  const signal = input.options?.signal ? AbortSignal.any([input.options.signal, controller.signal]) : controller.signal;
  let workspace: string | null = null;
  try {
    const parsed = validateAssemblySpec(input.spec);
    if (!parsed.success) return finish("ERROR", "Invalid assembly specification.");
    const spec = parsed.data;
    result.specificationSha256 = assemblySpecificationHash(spec);
    result.instanceIds = spec.instances.map(instance => instance.id);
    if (!input.assemblyMesh) return finish("NOT_RUN", "No complete-assembly mesh is available for reconstruction comparison.");
    result.assemblySha256 = hash(input.assemblyMesh);
    const required = new Set(spec.instances.map(instance => instance.partId));
    const missing = [...required].filter(id => !input.meshes[id]);
    if (missing.length) return finish("NOT_RUN", `No mesh for declared part(s): ${missing.join(", ")}; purchased parts cannot be silently omitted.`);
    const triangleCount = (buffer:Buffer) => {
      if(!Buffer.isBuffer(buffer)||buffer.length<84)throw new Error("Invalid binary STL header");
      const count=buffer.readUInt32LE(80);
      if(!count||84+50*count!==buffer.length)throw new Error("Invalid binary STL triangle table");
      return count;
    };
    const total=triangleCount(input.assemblyMesh)+spec.instances.reduce((sum,instance)=>sum+triangleCount(input.meshes[instance.partId]),0);
    if (total > MAX_TRIANGLES) return finish("NOT_RUN", `Reconstruction exceeds the ${MAX_TRIANGLES} placed-triangle budget.`);
    const complete = readBinaryStl(input.assemblyMesh);
    const meshes = new Map([...required].map(id => {
      result.partSha256[id] = hash(input.meshes[id]);
      return [id, readBinaryStl(input.meshes[id])] as const;
    }));
    for (const [id,mesh] of [["delivered assembly",complete],...[...meshes]] as Array<[string,TriangleMesh]>) {
      const failure = boundaryFailure(mesh);
      if (failure) return finish("ERROR", `Invalid reconstruction boundary (${id}): ${failure}.`);
      if (!(volume(mesh,Array.from(mesh.coordinates.subarray(0,3))) > 1e-9)) return finish("ERROR", `Input boundary (${id}) has no resolved positive signed volume.`);
    }
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const include = (x: number, y: number, z: number) => {
      for (const [k, value] of [x,y,z].entries()) { min[k] = Math.min(min[k], value); max[k] = Math.max(max[k], value); }
    };
    for (let i = 0; i < complete.coordinates.length; i += 3) include(complete.coordinates[i],complete.coordinates[i+1],complete.coordinates[i+2]);
    for (const instance of spec.instances) {
      const c = meshes.get(instance.partId)!.coordinates, m = instance.transform;
      for (let i = 0; i < c.length; i += 3) include(m[0]*c[i]+m[1]*c[i+1]+m[2]*c[i+2]+m[3],m[4]*c[i]+m[5]*c[i+1]+m[6]*c[i+2]+m[7],m[8]*c[i]+m[9]*c[i+1]+m[10]*c[i+2]+m[11]);
    }
    if ([...min,...max].some(value => !Number.isFinite(value) || Math.abs(value) > 100_000)) return finish("NOT_RUN", "Coordinates exceed the admitted ±100000 mm Boolean domain.");
    // Exact oriented triangle multisets certify the same placed mesh without
    // rerunning CGAL. There is no rounding, centroid sampling, bbox shortcut or
    // winding reversal here. Retessellated unions fall through to the Boolean.
    const key = triangleKey;
    const countDistinctTriangles = (mesh: TriangleMesh) => {
      let distinct = 0;
      for (let i = 0; i < mesh.coordinates.length; i += 9) {
        const tri = [0, 3, 6].map(j => Array.from(mesh.coordinates.subarray(i + j, i + j + 3)));
        if (!isCollapsedVertexTriangle(tri)) distinct++;
      }
      return distinct;
    };
    const completeDistinctCount = countDistinctTriangles(complete);
    const expectedDistinctCount = spec.instances.reduce(
      (sum, instance) => sum + countDistinctTriangles(meshes.get(instance.partId)!),
      0,
    );
    if (expectedDistinctCount === completeDistinctCount) {
      const counts = new Map<string, number>();
      for (let i = 0; i < complete.coordinates.length; i += 9) {
        const tri = [0, 3, 6].map(j => Array.from(complete.coordinates.subarray(i + j, i + j + 3)));
        if (isCollapsedVertexTriangle(tri)) continue;
        const k = key(tri);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      let equal = true;
      outer: for (const instance of spec.instances) {
        const c = meshes.get(instance.partId)!.coordinates, m = instance.transform;
        for (let i = 0; i < c.length; i += 9) {
          const localTri = [0, 3, 6].map(j => [c[i + j], c[i + j + 1], c[i + j + 2]]);
          if (isCollapsedVertexTriangle(localTri)) continue;
          const k = key(localTri.map(pt => [m[0] * pt[0] + m[1] * pt[1] + m[2] * pt[2] + m[3], m[4] * pt[0] + m[5] * pt[1] + m[6] * pt[2] + m[7], m[8] * pt[0] + m[9] * pt[1] + m[10] * pt[2] + m[11]]));
          const count = counts.get(k) ?? 0; if (!count) { equal = false; break outer; } counts.set(k, count - 1);
        }
      }
      if (equal) {
        if (Date.now() - started >= budgetMs) return finish("NOT_RUN", "Reconstruction exhausted its time budget during exact triangle comparison.");
        result.comparison = "exact-oriented-triangles"; result.residualTriangles = 0;
        // No Boolean volume was measured in this branch.
        return finish("PASS", "Every placed exported triangle has an exactly equal, equally oriented delivered triangle, including multiplicity, at this pose.");
      }
      // STL coordinates are float32, while a placed part is transformed in
      // double precision. Compare the transformed coordinates after rounding to
      // the stored float32 mesh precision before paying for a CGAL Boolean.
      const f32 = (value: number) => Math.fround(value);
      const roundedCounts = new Map<string, number>();
      for (let i = 0; i < complete.coordinates.length; i += 9) {
        const tri = [0, 3, 6].map(j => Array.from(complete.coordinates.subarray(i + j, i + j + 3)));
        if (isCollapsedVertexTriangle(tri)) continue;
        const k = key(tri);
        roundedCounts.set(k, (roundedCounts.get(k) ?? 0) + 1);
      }
      let roundedEqual = true;
      outerRounded: for (const instance of spec.instances) {
        const c = meshes.get(instance.partId)!.coordinates, m = instance.transform;
        for (let i = 0; i < c.length; i += 9) {
          const localTri = [0, 3, 6].map(j => [c[i + j], c[i + j + 1], c[i + j + 2]]);
          if (isCollapsedVertexTriangle(localTri)) continue;
          const k = key(localTri.map(pt => [
            f32(m[0] * pt[0] + m[1] * pt[1] + m[2] * pt[2] + m[3]),
            f32(m[4] * pt[0] + m[5] * pt[1] + m[6] * pt[2] + m[7]),
            f32(m[8] * pt[0] + m[9] * pt[1] + m[10] * pt[2] + m[11]),
          ]));
          const count = roundedCounts.get(k) ?? 0; if (!count) { roundedEqual = false; break outerRounded; } roundedCounts.set(k, count - 1);
        }
      }
      if(roundedEqual) {
        if(Date.now()-started>=budgetMs)return finish("NOT_RUN","Reconstruction exhausted its time budget during float32 triangle comparison.");
        result.comparison="exact-oriented-triangles-float32";result.residualTriangles=0;
        return finish("PASS","Every placed exported triangle matches a delivered triangle at float32 mesh precision, including multiplicity and orientation, at this pose.");
      }
      const maxError = matchPlacedVertices(complete, meshes, spec.instances, started + budgetMs);
      if (maxError !== null && Date.now() - started < budgetMs) {
        result.comparison = "bounded-oriented-vertex-correspondence";
        result.vertexToleranceMm = VERTEX_TOLERANCE_MM;
        result.maxVertexErrorMm = maxError;
        result.residualTriangles = 0;
        result.coverage = "One-to-one vertex correspondence and identical oriented triangle connectivity and multiplicity at this pose, within the recorded coordinate tolerance. No Boolean volume, motion or physical function was measured.";
        return finish("PASS", "Every placed exported face matches an equally oriented delivered face under the bounded vertex correspondence.");
      }
    }
    result.comparison="mesh-symmetric-difference";
    const sentinel = [Math.floor(min[0])-4, Math.floor(min[1])-4, Math.floor(min[2])-4];
    const indices = new Map([...meshes.keys()].map((id,i) => [id,i]));
    const source = [
      ...[...meshes].map(([id,mesh]) => `module part_${indices.get(id)}(){${polyhedron(mesh)}}`),
      `module delivered(){${polyhedron(complete)}}`,
      "module rebuilt(){union(){",
      ...spec.instances.map(instance => `multmatrix(${JSON.stringify([0,1,2,3].map(row=>instance.transform.slice(row*4,row*4+4)))}) part_${indices.get(instance.partId)}();`),
      "}}",
      `union(){translate(${JSON.stringify(sentinel)}) cube(1); difference(){rebuilt();delivered();} difference(){delivered();rebuilt();}}`,
    ].join("\n");
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return finish("NOT_RUN", "Reconstruction source exceeds its 12 MiB budget.");
    // Synchronous admission/serialization also consumes the overall budget.
    if (Date.now()-started >= budgetMs) return finish("NOT_RUN", "Reconstruction exhausted its time budget before rendering.");
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-reconstruction-"));
    const sourcePath = path.join(workspace, "difference.scad"), outputPath = path.join(workspace, "difference.stl");
    await fs.writeFile(sourcePath, source);
    result.diagnostics = await (input.render ?? renderStl)(sourcePath, outputPath, undefined, { ...input.options, signal });
    signal.throwIfAborted();
    if (collectOpenScadWarnings(result.diagnostics).length) return finish("ERROR", "OpenSCAD reported diagnostics that prevent an equality certificate.");
    if ((await fs.stat(outputPath)).size > 64*1024*1024) return finish("NOT_RUN", "Boolean output exceeds its 64 MiB budget.");
    const output = await fs.readFile(outputPath);
    result.differenceSha256 = hash(output);
    const mesh = readBinaryStl(output), marker: number[] = [], residue: number[] = [];
    for (let i = 0; i < mesh.coordinates.length; i += 9) {
      let inside = 0;
      for (let j = 0; j < 9; j += 3) if ([0,1,2].every(k => mesh.coordinates[i+j+k] >= sentinel[k]-1e-7 && mesh.coordinates[i+j+k] <= sentinel[k]+1+1e-7)) inside++;
      if (inside && inside !== 3) return finish("ERROR", "Boolean output crosses the isolated sentinel boundary.");
      (inside ? marker : residue).push(...mesh.coordinates.subarray(i,i+9));
    }
    const markerMesh = { coordinates: new Float64Array(marker), triangleCount: marker.length/9 };
    if (markerMesh.triangleCount !== 12 || boundaryFailure(markerMesh) || Math.abs(volume(markerMesh,sentinel)-1) > 1e-6) return finish("ERROR", "Boolean output did not preserve the closed unit sentinel.");
    result.residualTriangles = residue.length/9;
    if (!residue.length) {
      result.residualVolumeMm3 = 0;
      return finish("PASS", "The complete delivered mesh equals the union of all placed exported instances under the mesh Boolean comparison at this pose.");
    }
    const residual = { coordinates: new Float64Array(residue), triangleCount: residue.length/9 };
    if (boundaryFailure(residual)) return finish("NOT_RUN", "A nonempty Boolean residue is not a closed boundary; equality and positive-volume mismatch are unresolved.");
    const measuredVolume = volume(residual,min);
    if (!Number.isFinite(measuredVolume) || measuredVolume <= 1e-9) return finish("NOT_RUN", "A nonempty Boolean residue has no resolved positive signed volume; equality is not established.");
    result.residualVolumeMm3 = measuredVolume;
    return finish("FAIL", `Placed exported instances and the delivered assembly differ by ${measuredVolume.toPrecision(8)} mm³ of symmetric-difference mesh volume.`);
  } catch (error) {
    input.options?.signal?.throwIfAborted();
    if (timedOut || Date.now()-started >= budgetMs) return finish("NOT_RUN", `Reconstruction exceeded its ${budgetMs} ms budget.`);
    return finish("ERROR", `Reconstruction could not be measured: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    if (workspace) await fs.rm(workspace, { recursive: true, force: true });
  }
}
