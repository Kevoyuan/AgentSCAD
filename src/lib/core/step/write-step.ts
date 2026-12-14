import { createHash } from "node:crypto";
import type { TriangleMesh, Vec3 } from "@/lib/geometry/stl-mesh";
import { StepInputError, StepWriteError } from "./errors";
import { formatReal, stepString, wrapEntity } from "./format";
import { parseStl } from "./stl";
import { analyzeShells, type ShellTopology } from "./topology";
import { weldMesh, type WeldedMesh } from "./weld";

export const STEP_WRITER_VERSION = "agentscad-step-writer/1.1";
export const DEFAULT_MAX_TRIANGLES = 200_000;
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;

export type StepSchema = "AP214" | "AP203";
export type StepRepresentation = "faceted_brep" | "shell_based_surface_model" | "mixed";

export interface StepWriteOptions {
  schema?: StepSchema;
  productName?: string;
  description?: string;
  /** ISO 8601 timestamp for the header. Pass a fixed value for reproducible output. */
  timestamp?: string;
  weldToleranceMm?: number;
  maxTriangles?: number;
  maxBytes?: number;
}

export interface StepWriteResult {
  step: string;
  bytes: number;
  sha256: string;
  schema: StepSchema;
  representation: StepRepresentation;
  units: "mm";
  shellCount: number;
  closedShellCount: number;
  openShellCount: number;
  faceCount: number;
  vertexCount: number;
  triangleCount: number;
  droppedDegenerateTriangles: number;
  boundaryEdgeCount: number;
  nonManifoldEdgeCount: number;
  /** Closed shells whose winding pointed inward and was reversed. */
  reorientedShellCount: number;
  weldToleranceMm: number;
  limitations: string[];
}

class StepBuilder {
  private readonly lines: string[] = [];
  private nextId = 1;

  add(body: string): number {
    const id = this.nextId;
    this.nextId += 1;
    this.lines.push(`#${id} = ${wrapEntity(body)};`);
    return id;
  }

  text(): string {
    return this.lines.join("\n");
  }
}

function header(productName: string, timestamp: string, schema: StepSchema, description: string): string {
  const schemaName = schema === "AP214" ? "AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }" : "CONFIG_CONTROL_DESIGN";
  return [
    "ISO-10303-21;",
    "HEADER;",
    `FILE_DESCRIPTION((${stepString(description)},${stepString("Tessellated from an STL mesh; not an analytic B-rep.")}),'2;1');`,
    `FILE_NAME(${stepString(`${productName}.step`)},${stepString(timestamp)},('AgentSCAD'),('AgentSCAD'),${stepString(STEP_WRITER_VERSION)},'AgentSCAD','');`,
    `FILE_SCHEMA((${stepString(schemaName)}));`,
    "ENDSEC;",
    "DATA;",
  ].join("\n");
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function unit(vector: Vec3, what: string): Vec3 {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (!Number.isFinite(length) || length <= 0) {
    throw new StepWriteError(`${what} has no measurable direction.`);
  }
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function refList(ids: readonly number[]): string {
  return ids.map((id) => `#${id}`).join(",");
}

/**
 * Write an ISO 10303-21 file for a welded mesh.
 *
 * Closed shells become `FACETED_BREP` solids in a
 * `FACETED_BREP_SHAPE_REPRESENTATION`. Open or non-manifold shells become
 * `OPEN_SHELL` items of a `SHELL_BASED_SURFACE_MODEL`, because a solid cannot
 * be claimed for them. Each face is a planar `FACE_SURFACE` bounded by a
 * `POLY_LOOP`; coplanar faces share one `PLANE`.
 */
export function writeStepFromWelded(welded: WeldedMesh, options: StepWriteOptions = {}): StepWriteResult {
  const maxTriangles = options.maxTriangles ?? DEFAULT_MAX_TRIANGLES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (welded.triangleCount === 0) {
    throw new StepInputError("The mesh has no non-degenerate triangles.");
  }
  if (welded.triangleCount > maxTriangles) {
    throw new StepWriteError(
      `The mesh has ${welded.triangleCount} triangles; the STEP writer limit is ${maxTriangles}. Decimate the mesh or raise maxTriangles.`,
    );
  }

  const topology: ShellTopology = analyzeShells(welded);
  const schema = options.schema ?? "AP214";
  const productName = (options.productName ?? "agentscad-part").trim().slice(0, 64) || "agentscad-part";
  const timestamp = options.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, "");
  const description = options.description ?? "AgentSCAD faceted B-rep export";

  const builder = new StepBuilder();
  const applicationContext = builder.add("APPLICATION_CONTEXT('core data for automotive mechanical design processes')");
  builder.add(schema === "AP214"
    ? `APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#${applicationContext})`
    : `APPLICATION_PROTOCOL_DEFINITION('international standard','config_control_design',1994,#${applicationContext})`);
  const productContext = builder.add(`PRODUCT_CONTEXT('',#${applicationContext},'mechanical')`);
  const product = builder.add(`PRODUCT(${stepString(productName)},${stepString(productName)},'',(#${productContext}))`);
  const formation = builder.add(`PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE('1','',#${product},.MADE.)`);
  const definitionContext = builder.add(`PRODUCT_DEFINITION_CONTEXT('part definition',#${applicationContext},'design')`);
  const definition = builder.add(`PRODUCT_DEFINITION('design','',#${formation},#${definitionContext})`);
  const productShape = builder.add(`PRODUCT_DEFINITION_SHAPE('','',#${definition})`);
  builder.add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(#${product}))`);
  const lengthUnit = builder.add("( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) )");
  const angleUnit = builder.add("( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) )");
  const solidAngleUnit = builder.add("( NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT() )");
  const uncertainty = builder.add(
    `UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#${lengthUnit},'distance_accuracy_value','confusion accuracy')`,
  );
  const context = builder.add(
    `( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#${uncertainty})) ` +
      `GLOBAL_UNIT_ASSIGNED_CONTEXT((#${lengthUnit},#${angleUnit},#${solidAngleUnit})) ` +
      "REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY') )",
  );
  const origin = builder.add("CARTESIAN_POINT('',(0.,0.,0.))");
  const zAxis = builder.add("DIRECTION('',(0.,0.,1.))");
  const xAxis = builder.add("DIRECTION('',(1.,0.,0.))");
  const placement = builder.add(`AXIS2_PLACEMENT_3D('',#${origin},#${zAxis},#${xAxis})`);

  const vertices = welded.vertices;
  const triangles = welded.triangles;
  const pointIds = new Int32Array(welded.vertexCount);
  for (let index = 0; index < welded.vertexCount; index += 1) {
    pointIds[index] = builder.add(
      `CARTESIAN_POINT('',(${formatReal(vertices[index * 3])},${formatReal(vertices[index * 3 + 1])},${formatReal(vertices[index * 3 + 2])}))`,
    );
  }

  const directionCache = new Map<string, number>();
  const directionId = (vector: Vec3): number => {
    const key = `${formatReal(vector[0])},${formatReal(vector[1])},${formatReal(vector[2])}`;
    const cached = directionCache.get(key);
    if (cached !== undefined) return cached;
    const id = builder.add(`DIRECTION('',(${key}))`);
    directionCache.set(key, id);
    return id;
  };

  const planeCache = new Map<string, number>();
  const vertex = (index: number): Vec3 => [vertices[index * 3], vertices[index * 3 + 1], vertices[index * 3 + 2]];

  const solidIds: number[] = [];
  const openShellIds: number[] = [];
  let faceCount = 0;
  let reorientedShellCount = 0;

  for (const shell of topology.shells) {
    const flip = shell.orientation === "inward";
    if (flip) reorientedShellCount += 1;
    const faceIds: number[] = [];

    for (const triangle of shell.triangles) {
      const i0 = triangles[triangle * 3];
      let i1 = triangles[triangle * 3 + 1];
      let i2 = triangles[triangle * 3 + 2];
      if (flip) {
        const swap = i1;
        i1 = i2;
        i2 = swap;
      }
      const p0 = vertex(i0);
      const p1 = vertex(i1);
      const p2 = vertex(i2);
      const edge1 = subtract(p1, p0);
      const edge2 = subtract(p2, p0);
      const normal = unit(cross(edge1, edge2), `Triangle ${triangle}`);
      const reference = unit(edge1, `Triangle ${triangle}`);
      const offset = normal[0] * p0[0] + normal[1] * p0[1] + normal[2] * p0[2];
      // Faces on one plane share a PLANE. The key resolution is far below the
      // declared uncertainty, so a shared plane never moves a vertex measurably.
      const planeKey = `${normal[0].toFixed(12)},${normal[1].toFixed(12)},${normal[2].toFixed(12)},${offset.toFixed(9)}`;
      let plane = planeCache.get(planeKey);
      if (plane === undefined) {
        const axis = builder.add(`AXIS2_PLACEMENT_3D('',#${pointIds[i0]},#${directionId(normal)},#${directionId(reference)})`);
        plane = builder.add(`PLANE('',#${axis})`);
        planeCache.set(planeKey, plane);
      }
      const loop = builder.add(`POLY_LOOP('',(#${pointIds[i0]},#${pointIds[i1]},#${pointIds[i2]}))`);
      const bound = builder.add(`FACE_OUTER_BOUND('',#${loop},.T.)`);
      faceIds.push(builder.add(`FACE_SURFACE('',(#${bound}),#${plane},.T.)`));
    }

    faceCount += faceIds.length;
    if (shell.kind === "closed") {
      const closedShell = builder.add(`CLOSED_SHELL('',(${refList(faceIds)}))`);
      solidIds.push(builder.add(`FACETED_BREP(${stepString(productName)},#${closedShell})`));
    } else {
      openShellIds.push(builder.add(`OPEN_SHELL('',(${refList(faceIds)}))`));
    }
  }

  const representations: number[] = [];
  if (solidIds.length > 0) {
    representations.push(builder.add(
      `FACETED_BREP_SHAPE_REPRESENTATION('',(#${placement},${refList(solidIds)}),#${context})`,
    ));
  }
  if (openShellIds.length > 0) {
    const model = builder.add(`SHELL_BASED_SURFACE_MODEL(${stepString(productName)},(${refList(openShellIds)}))`);
    representations.push(builder.add(
      `MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#${placement},#${model}),#${context})`,
    ));
  }
  for (const representation of representations) {
    builder.add(`SHAPE_DEFINITION_REPRESENTATION(#${productShape},#${representation})`);
  }

  const step = `${header(productName, timestamp, schema, description)}\n${builder.text()}\nENDSEC;\nEND-ISO-10303-21;\n`;
  const bytes = Buffer.byteLength(step, "utf8");
  if (bytes > maxBytes) {
    throw new StepWriteError(`The STEP file would be ${bytes} bytes; the limit is ${maxBytes}.`);
  }

  const limitations = [
    "The STEP geometry is a faceted B-rep tessellated from the STL mesh. Planar and cylindrical surfaces are not analytic surfaces.",
  ];
  if (topology.openShellCount > 0) {
    limitations.push(
      `${topology.openShellCount} shell(s) are not closed 2-manifolds and are exported as open surface models, not solids.`,
    );
  }
  if (topology.nonManifoldEdgeCount > 0) {
    limitations.push(`${topology.nonManifoldEdgeCount} non-manifold edge(s) were found.`);
  }
  if (welded.droppedDegenerate > 0) {
    limitations.push(`${welded.droppedDegenerate} degenerate triangle(s) were dropped before export.`);
  }
  if (welded.reconciledCollinearSeams) {
    limitations.push(`${welded.reconciledCollinearSeams} collinear seam(s) were reconciled by exact edge subdivision.`);
  }
  if (reorientedShellCount > 0) {
    limitations.push(`${reorientedShellCount} closed shell(s) had inward winding and were re-oriented outward.`);
  }

  return {
    step,
    bytes,
    sha256: createHash("sha256").update(step, "utf8").digest("hex"),
    schema,
    representation: solidIds.length > 0 && openShellIds.length > 0
      ? "mixed"
      : solidIds.length > 0
        ? "faceted_brep"
        : "shell_based_surface_model",
    units: "mm",
    shellCount: topology.shells.length,
    closedShellCount: topology.closedShellCount,
    openShellCount: topology.openShellCount,
    faceCount,
    vertexCount: welded.vertexCount,
    triangleCount: welded.triangleCount,
    droppedDegenerateTriangles: welded.droppedDegenerate,
    boundaryEdgeCount: topology.boundaryEdgeCount,
    nonManifoldEdgeCount: topology.nonManifoldEdgeCount,
    reorientedShellCount,
    weldToleranceMm: welded.toleranceMm,
    limitations,
  };
}

export function writeStepFromMesh(mesh: TriangleMesh, options: StepWriteOptions = {}): StepWriteResult {
  return writeStepFromWelded(weldMesh(mesh, options.weldToleranceMm), options);
}

export function writeStepFromStl(stl: Buffer, options: StepWriteOptions = {}): StepWriteResult {
  return writeStepFromMesh(parseStl(stl), options);
}
