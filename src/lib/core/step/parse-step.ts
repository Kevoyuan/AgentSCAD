import { certifiedQuad, orientedTriangle, triangleDigest, triangleKey } from "./planar-pairs";
import { analyzeShells } from "./topology";
import { planStepSolids, sameStepVolume } from "./cavity-plan";
import type { Vec3 } from "@/lib/geometry/stl-mesh";
import { parseReal } from "./format";
import type { WeldedMesh } from "./weld";

/**
 * Structural reader for the STEP files this module writes.
 *
 * It checks the exchange structure, the entity graph and the shell topology.
 * It is not a CAD kernel: it does not prove that a third-party reader accepts
 * the file, and it cannot evaluate geometry beyond the stored points.
 */

type StepValue =
  | { kind: "list"; items: StepValue[] }
  | { kind: "string"; value: string }
  | { kind: "ref"; id: number }
  | { kind: "enum"; value: string }
  | { kind: "token"; value: string };

interface StepEntity {
  id: number;
  name: string;
  args: StepValue[];
  complex?: Array<{ name: string; args: StepValue[] }>;
}

class ArgParser {
  private pos = 0;

  constructor(private readonly text: string) {}

  private skipWhitespace(): void {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos])) this.pos += 1;
  }

  atEnd(): boolean {
    this.skipWhitespace();
    return this.pos >= this.text.length;
  }

  peek(): string {
    this.skipWhitespace();
    return this.text[this.pos] ?? "";
  }

  parseIdentifier(): string {
    this.skipWhitespace();
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.pos));
    if (!match) throw new Error(`Expected an entity name at offset ${this.pos}.`);
    this.pos += match[0].length;
    return match[0].toUpperCase();
  }

  parseList(): StepValue[] {
    this.skipWhitespace();
    if (this.text[this.pos] !== "(") throw new Error(`Expected '(' at offset ${this.pos}.`);
    this.pos += 1;
    const items: StepValue[] = [];
    this.skipWhitespace();
    if (this.text[this.pos] === ")") {
      this.pos += 1;
      return items;
    }
    for (;;) {
      items.push(this.parseValue());
      this.skipWhitespace();
      const ch = this.text[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === ")") {
        this.pos += 1;
        return items;
      }
      throw new Error(`Unexpected character '${ch ?? "end of input"}' at offset ${this.pos}.`);
    }
  }

  parseValue(): StepValue {
    this.skipWhitespace();
    const ch = this.text[this.pos];
    if (ch === "(") return { kind: "list", items: this.parseList() };
    if (ch === "'") {
      this.pos += 1;
      let value = "";
      while (this.pos < this.text.length) {
        if (this.text[this.pos] === "'") {
          if (this.text[this.pos + 1] === "'") {
            value += "'";
            this.pos += 2;
            continue;
          }
          this.pos += 1;
          return { kind: "string", value };
        }
        value += this.text[this.pos];
        this.pos += 1;
      }
      throw new Error("Unterminated string.");
    }
    if (ch === "#") {
      const match = /^#(\d+)/.exec(this.text.slice(this.pos));
      if (!match) throw new Error(`Malformed reference at offset ${this.pos}.`);
      this.pos += match[0].length;
      return { kind: "ref", id: Number(match[1]) };
    }
    if (ch === ".") {
      const match = /^\.([A-Za-z0-9_]+)\./.exec(this.text.slice(this.pos));
      if (!match) throw new Error(`Malformed enumeration at offset ${this.pos}.`);
      this.pos += match[0].length;
      return { kind: "enum", value: match[1].toUpperCase() };
    }
    if (ch === "$" || ch === "*") {
      this.pos += 1;
      return { kind: "token", value: ch };
    }
    const start = this.pos;
    while (this.pos < this.text.length && !/[\s,)]/.test(this.text[this.pos])) this.pos += 1;
    const token = this.text.slice(start, this.pos);
    if (!token) throw new Error(`Empty value at offset ${this.pos}.`);
    return { kind: "token", value: token };
  }
}

function splitStatements(data: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inString = false;
  let depth = 0;
  for (let index = 0; index < data.length; index += 1) {
    const ch = data[index];
    if (!inString && ch === "/" && data[index + 1] === "*") {
      const end = data.indexOf("*/", index + 2);
      index = end < 0 ? data.length : end + 1;
      continue;
    }
    if (ch === "'") {
      inString = !inString;
      current += ch;
      continue;
    }
    if (!inString) {
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === ";" && depth === 0) {
        if (current.trim()) statements.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

function asRef(value: StepValue | undefined): number | null {
  return value && value.kind === "ref" ? value.id : null;
}

function asList(value: StepValue | undefined): StepValue[] | null {
  return value && value.kind === "list" ? value.items : null;
}

function asEnum(value: StepValue | undefined): string | null {
  return value && value.kind === "enum" ? value.value : null;
}

function asNumber(value: StepValue | undefined): number | null {
  if (!value || value.kind !== "token") return null;
  const parsed = parseReal(value.value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asVec3(value: StepValue | undefined): Vec3 | null {
  const list = asList(value);
  if (!list || list.length !== 3) return null;
  const x = asNumber(list[0]);
  const y = asNumber(list[1]);
  const z = asNumber(list[2]);
  if (x === null || y === null || z === null) return null;
  return [x, y, z];
}

function normalize(vector: Vec3): Vec3 | null {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (!Number.isFinite(length) || length <= 0) return null;
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function newellNormal(points: readonly Vec3[]): Vec3 | null {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    nx += (current[1] - next[1]) * (current[2] + next[2]);
    ny += (current[2] - next[2]) * (current[0] + next[0]);
    nz += (current[0] - next[0]) * (current[1] + next[1]);
  }
  return normalize([nx, ny, nz]);
}

export type StepShellOrientation = "outward" | "inward" | "mixed" | "not_applicable";

export interface StepShellReport {
  id: number;
  kind: "closed" | "open";
  faceCount: number;
  edgeCount: number;
  boundaryEdgeCount: number;
  nonManifoldEdgeCount: number;
  orientation: StepShellOrientation;
  signedVolumeMm3: number | null;
  triangleDigest?: string;
  planeMismatchCount: number;
  offPlaneCount: number;
  errors: string[];
}

export interface StepParseResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  schema: "AP214" | "AP203" | "unknown";
  representation: "advanced_brep" | "faceted_brep" | "shell_based_surface_model" | "mixed" | "unknown";
  units: "mm" | "unknown";
  /** For files with recovered fan pairs: verify the exact oriented input triangle soup. */
  compactFan?: { triangles: number; digest: string };
  entityCount: number;
  closedShellCount: number;
  openShellCount: number;
  faceCount: number;
  pointCount: number;
  bounds: { min: Vec3; max: Vec3 } | null;
  shells: StepShellReport[];
  solids: { outerShellId: number; voidShellIds: number[]; materialVolumeMm3: number }[];
  voidCount: number;
}

const PLANE_TOLERANCE_MM = 1e-6;

export function parseStep(text: string): StepParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const result: StepParseResult = {
    ok: false,
    errors,
    warnings,
    schema: "unknown",
    representation: "unknown",
    units: "unknown",
    entityCount: 0,
    closedShellCount: 0,
    openShellCount: 0,
    faceCount: 0,
    pointCount: 0,
    bounds: null,
    shells: [],
    solids: [],
    voidCount: 0,
  };

  if (typeof text !== "string" || !text.trimStart().startsWith("ISO-10303-21;")) {
    errors.push("The file does not start with ISO-10303-21;.");
    return result;
  }
  if (!/END-ISO-10303-21;\s*$/.test(text)) {
    errors.push("The file does not end with END-ISO-10303-21;.");
  }

  const schemaMatch = /FILE_SCHEMA\s*\(\s*\(\s*'([^']*)'/i.exec(text);
  if (!schemaMatch) {
    errors.push("The header has no FILE_SCHEMA.");
  } else if (/AUTOMOTIVE_DESIGN/i.test(schemaMatch[1])) {
    result.schema = "AP214";
  } else if (/CONFIG_CONTROL_DESIGN/i.test(schemaMatch[1])) {
    result.schema = "AP203";
  } else {
    warnings.push(`Unrecognised schema: ${schemaMatch[1]}.`);
  }

  const dataStart = text.indexOf("DATA;");
  const dataEnd = text.lastIndexOf("ENDSEC;");
  if (dataStart < 0 || dataEnd < dataStart) {
    errors.push("The file has no DATA section.");
    return result;
  }
  const data = text.slice(dataStart + "DATA;".length, dataEnd);

  const entities = new Map<number, StepEntity>();
  const referenced = new Set<number>();
  const collectRefs = (value: StepValue): void => {
    if (value.kind === "ref") referenced.add(value.id);
    else if (value.kind === "list") value.items.forEach(collectRefs);
  };

  for (const statement of splitStatements(data)) {
    const match = /^#(\d+)\s*=\s*([\s\S]+)$/.exec(statement);
    if (!match) {
      errors.push(`Unparsable statement: ${statement.slice(0, 80)}`);
      continue;
    }
    const id = Number(match[1]);
    if (entities.has(id)) {
      errors.push(`Duplicate entity id #${id}.`);
      continue;
    }
    const body = match[2].trim();
    try {
      if (body.startsWith("(")) {
        const parser = new ArgParser(body);
        const outer = parser.parseList();
        // A complex instance is a list of NAME(...) parts; the list parser
        // cannot read the bare names, so the parts are read one by one.
        const inner = new ArgParser(body.slice(1, body.lastIndexOf(")")));
        const complex: Array<{ name: string; args: StepValue[] }> = [];
        while (!inner.atEnd()) {
          const name = inner.parseIdentifier();
          const args = inner.parseList();
          complex.push({ name, args });
          args.forEach(collectRefs);
        }
        void outer;
        entities.set(id, { id, name: "COMPLEX", args: [], complex });
      } else {
        const parser = new ArgParser(body);
        const name = parser.parseIdentifier();
        const args = parser.parseList();
        if (!parser.atEnd()) warnings.push(`Entity #${id} has trailing text.`);
        args.forEach(collectRefs);
        entities.set(id, { id, name, args });
      }
    } catch (error) {
      errors.push(`Entity #${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  result.entityCount = entities.size;

  for (const id of referenced) {
    if (!entities.has(id)) errors.push(`Reference #${id} does not resolve.`);
  }

  const points = new Map<number, Vec3>();
  const directions = new Map<number, Vec3>();
  const placements = new Map<number, { origin: number; axis: number; reference: number }>();
  const planes = new Map<number, number>();
  const loops = new Map<number, number[]>();
  const bounds = new Map<number, { loop: number; orientation: boolean }>();
  const faces = new Map<number, { boundIds: number[]; surface: number | null; sameSense: boolean }>();
  const shells = new Map<number, { kind: "closed" | "open"; faceIds: number[] }>();
  const vertexPoints = new Map<number, number>();
  const vectors = new Map<number, number>();
  const lines = new Map<number, { point: number; vector: number }>();
  const curves = new Map<number, { from: number; to: number; line: number }>();
  const orientedEdges = new Map<number, { curve: number; forward: boolean }>();
  const edgeLoops = new Map<number, number[]>();
  const advancedFaces = new Set<number>();
  const orientedShells = new Map<number, number>();
  const solids = new Map<number, { outer: number; voids: number[]; advanced: boolean }>();
  const surfaceModels = new Map<number, number[]>();
  const representations: Array<{ id: number; name: string; items: number[] }> = [];

  for (const entity of entities.values()) {
    const { name, args } = entity;
    if (name === "CARTESIAN_POINT") {
      const point = asVec3(args[1]);
      if (point) points.set(entity.id, point);
      else errors.push(`CARTESIAN_POINT #${entity.id} has no three finite coordinates.`);
    } else if (name === "DIRECTION") {
      const direction = asVec3(args[1]);
      if (direction) directions.set(entity.id, direction);
      else errors.push(`DIRECTION #${entity.id} has no three finite coordinates.`);
    } else if (name === "AXIS2_PLACEMENT_3D") {
      const origin = asRef(args[1]);
      const axis = asRef(args[2]);
      const reference = asRef(args[3]);
      if (origin !== null && axis !== null && reference !== null) {
        placements.set(entity.id, { origin, axis, reference });
      } else {
        errors.push(`AXIS2_PLACEMENT_3D #${entity.id} is missing a point or direction.`);
      }
    } else if (name === "PLANE") {
      const placement = asRef(args[1]);
      if (placement !== null) planes.set(entity.id, placement);
      else errors.push(`PLANE #${entity.id} has no placement.`);
    } else if (name === "VERTEX_POINT") {
      const point = asRef(args[1]);
      if (point !== null) vertexPoints.set(entity.id, point);
      else errors.push(`VERTEX_POINT #${entity.id} has no point.`);
    } else if (name === "VECTOR") {
      const direction = asRef(args[1]), magnitude = asNumber(args[2]);
      if (direction !== null && magnitude !== null && magnitude > 0) vectors.set(entity.id, direction);
      else errors.push(`VECTOR #${entity.id} has no usable direction or magnitude.`);
    } else if (name === "LINE") {
      const point = asRef(args[1]), vector = asRef(args[2]);
      if (point !== null && vector !== null) lines.set(entity.id, { point, vector });
      else errors.push(`LINE #${entity.id} has no origin or vector.`);
    } else if (name === "EDGE_CURVE") {
      const from = asRef(args[1]), to = asRef(args[2]), line = asRef(args[3]);
      if (from !== null && to !== null && from !== to && line !== null && asEnum(args[4]) === "T") {
        curves.set(entity.id, { from, to, line });
      } else errors.push(`EDGE_CURVE #${entity.id} is not a supported forward straight edge.`);
    } else if (name === "ORIENTED_EDGE") {
      const curve = asRef(args[3]), sense = asEnum(args[4]);
      if (curve !== null && (sense === "T" || sense === "F")) {
        orientedEdges.set(entity.id, { curve, forward: sense === "T" });
      } else errors.push(`ORIENTED_EDGE #${entity.id} has no supported edge reference or orientation.`);
    } else if (name === "EDGE_LOOP") {
      const ids = asList(args[1])?.map(asRef);
      if (ids && ids.length >= 3 && ids.every((id): id is number => id !== null)) edgeLoops.set(entity.id, ids);
      else errors.push(`EDGE_LOOP #${entity.id} has no usable oriented edge sequence.`);
    } else if (name === "POLY_LOOP") {
      const list = asList(args[1]);
      const ids = list ? list.map(asRef) : null;
      if (ids && ids.every((id): id is number => id !== null)) loops.set(entity.id, ids);
      else errors.push(`POLY_LOOP #${entity.id} has a malformed point list.`);
    } else if (name === "FACE_OUTER_BOUND" || name === "FACE_BOUND") {
      const loop = asRef(args[1]);
      if (loop !== null) bounds.set(entity.id, { loop, orientation: asEnum(args[2]) !== "F" });
      else errors.push(`${name} #${entity.id} has no loop.`);
    } else if (name === "ADVANCED_FACE" || name === "FACE_SURFACE" || name === "FACE") {
      if (name === "ADVANCED_FACE") advancedFaces.add(entity.id);
      const list = asList(args[1]);
      const boundIds = list ? list.map(asRef) : null;
      if (boundIds && boundIds.every((id): id is number => id !== null)) {
        faces.set(entity.id, {
          boundIds,
          surface: name !== "FACE" ? asRef(args[2]) : null,
          sameSense: asEnum(args[3] ?? args[2]) !== "F",
        });
      } else {
        errors.push(`${name} #${entity.id} has a malformed bound list.`);
      }
    } else if (name === "CLOSED_SHELL" || name === "OPEN_SHELL") {
      const list = asList(args[1]);
      const faceIds = list ? list.map(asRef) : null;
      if (faceIds && faceIds.every((id): id is number => id !== null)) {
        shells.set(entity.id, { kind: name === "CLOSED_SHELL" ? "closed" : "open", faceIds });
      } else {
        errors.push(`${name} #${entity.id} has a malformed face list.`);
      }
    } else if (name === "ORIENTED_CLOSED_SHELL") {
      const shell = asRef(args[2]);
      // The referenced shell is outward; .F. reverses only its use as a void.
      if (shell !== null && asEnum(args[3]) === "F") orientedShells.set(entity.id, shell);
      else errors.push(`ORIENTED_CLOSED_SHELL #${entity.id} must reference a shell with orientation FALSE.`);
    } else if (name === "FACETED_BREP" || name === "MANIFOLD_SOLID_BREP" || name === "BREP_WITH_VOIDS") {
      const outer = asRef(args[1]);
      const voids = name === "BREP_WITH_VOIDS" ? asList(args[2])?.map(asRef) : [];
      if (outer !== null && voids && (name !== "BREP_WITH_VOIDS" || voids.length > 0)
          && voids.every((id): id is number => id !== null)) {
        solids.set(entity.id, { outer, voids, advanced: name !== "FACETED_BREP" });
      } else errors.push(`${name} #${entity.id} has invalid shell references.`);
    } else if (name === "SHELL_BASED_SURFACE_MODEL") {
      const list = asList(args[1]);
      const ids = list ? list.map(asRef) : null;
      if (ids && ids.every((id): id is number => id !== null)) surfaceModels.set(entity.id, ids);
      else errors.push(`SHELL_BASED_SURFACE_MODEL #${entity.id} has a malformed shell list.`);
    } else if (name.endsWith("SHAPE_REPRESENTATION")) {
      const list = asList(args[1]);
      const items = list ? list.map(asRef) : null;
      if (items && items.every((id): id is number => id !== null)) {
        representations.push({ id: entity.id, name, items });
      } else {
        errors.push(`${name} #${entity.id} has a malformed item list.`);
      }
    } else if (entity.complex) {
      if (entity.complex.some(part => part.name === "BREP_WITH_VOIDS")) {
        errors.push(`Complex faceted void entity #${entity.id} is unsupported by this reader.`);
      }
      for (const part of entity.complex) {
        if (part.name !== "SI_UNIT") continue;
        const prefix = asEnum(part.args[0]);
        const unit = asEnum(part.args[1]);
        if (prefix === "MILLI" && unit === "METRE") result.units = "mm";
      }
    }
  }

  // Recover the faceted vertex sequence from the advanced edge topology.
  // This subset expects forward straight curves aligned to their endpoints.
  const straightEdges = new Map<number, [number, number]>();
  const edgeOwners = new Map<string, number>();
  for (const [id, curve] of curves) {
    const from = vertexPoints.get(curve.from), to = vertexPoints.get(curve.to);
    const line = lines.get(curve.line);
    const vector = line && vectors.get(line.vector);
    const direction = vector === undefined ? null : normalize(directions.get(vector) ?? [0, 0, 0]);
    const p0 = from === undefined ? undefined : points.get(from);
    const p1 = to === undefined ? undefined : points.get(to);
    const edgeDirection = p0 && p1 ? normalize([p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]) : null;
    if (!line || from === undefined || to === undefined || line.point !== from || !direction || !edgeDirection
        || direction.some((x, i) => Math.abs(x - edgeDirection[i]) > 1e-10)) {
      errors.push(`EDGE_CURVE #${id} does not match the endpoint segment.`);
      continue;
    }
    const key = from < to ? `${from}:${to}` : `${to}:${from}`;
    if (edgeOwners.has(key)) errors.push(`Multiple EDGE_CURVEs represent the same endpoint segment #${from}/#${to}.`);
    edgeOwners.set(key, id);
    straightEdges.set(id, [from, to]);
  }
  for (const [id, uses] of edgeLoops) {
    const edges = uses.map(use => {
      const orient = orientedEdges.get(use);
      const ends = orient && straightEdges.get(orient.curve);
      return ends && (orient.forward ? ends : [ends[1], ends[0]]);
    });
    if (!edges.every((edge, i) => edge && edge[1] === edges[(i + 1) % edges.length]?.[0])) {
      errors.push(`EDGE_LOOP #${id} is not a connected oriented cycle.`);
    } else loops.set(id, edges.map(edge => edge![0]));
  }

  result.pointCount = points.size;
  if (result.units !== "mm") errors.push("The file does not declare millimetre length units.");

  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const usedPoints = new Set<number>();
  let faceCount = 0;

  const shellReports: StepShellReport[] = [];
  const fan = (advancedFaces.size > 0 || Array.from(loops.values()).some(loop => loop.length === 4))
    ? [] as string[] : null;
  for (const [shellId, shell] of shells) {
    const shellErrors: string[] = [];
    const edgeUses = new Map<string, { forward: number; reverse: number }>();
    let planeMismatchCount = 0;
    let offPlaneCount = 0;
    let signedVolume = 0;
    let correction = 0;
    let volumeOrigin: Vec3 | undefined;
    let countedFaces = 0;
    const shellFan = advancedFaces.size ? [] as string[] : null;

    for (const faceId of shell.faceIds) {
      const face = faces.get(faceId);
      if (!face) {
        shellErrors.push(`Shell #${shellId} references missing face #${faceId}.`);
        continue;
      }
      countedFaces += 1;
      if (face.boundIds.length === 0) shellErrors.push(`Face #${faceId} has no bound.`);

      for (const boundId of face.boundIds) {
        const bound = bounds.get(boundId);
        if (!bound) {
          shellErrors.push(`Face #${faceId} references missing bound #${boundId}.`);
          continue;
        }
        const loop = loops.get(bound.loop);
        if (!loop) {
          shellErrors.push(`Bound #${boundId} references missing loop #${bound.loop}.`);
          continue;
        }
        if (advancedFaces.has(faceId) && (!edgeLoops.has(bound.loop) || face.surface === null)) {
          shellErrors.push(`ADVANCED_FACE #${faceId} is missing a planar edge loop.`);
        }
        if (loop.length < 3) {
          shellErrors.push(`POLY_LOOP #${bound.loop} has fewer than three points.`);
          continue;
        }
        const loopPoints: Vec3[] = [];
        for (const pointId of loop) {
          const point = points.get(pointId);
          if (!point) {
            shellErrors.push(`POLY_LOOP #${bound.loop} references missing point #${pointId}.`);
            continue;
          }
          usedPoints.add(pointId);
          loopPoints.push(point);
          for (let axis = 0; axis < 3; axis += 1) {
            if (point[axis] < min[axis]) min[axis] = point[axis];
            if (point[axis] > max[axis]) max[axis] = point[axis];
          }
        }
        if (loopPoints.length !== loop.length) continue;
        if (new Set(loop).size !== loop.length) {
          shellErrors.push(`POLY_LOOP #${bound.loop} repeats a point.`);
        }

        for (let index = 0; index < loop.length; index += 1) {
          const from = loop[index];
          const to = loop[(index + 1) % loop.length];
          const key = from < to ? `${from}_${to}` : `${to}_${from}`;
          const use = edgeUses.get(key) ?? { forward: 0, reverse: 0 };
          if (from < to) use.forward += 1;
          else use.reverse += 1;
          edgeUses.set(key, use);
        }

        if (fan && (face.boundIds.length !== 1 || !bound.orientation || !face.sameSense
            || (loopPoints.length !== 3 && !certifiedQuad(loopPoints)))) {
          shellErrors.push(`Face #${faceId} is not a certified triangle or planar quad.`);
        }
        for (let k=1; k+1<loopPoints.length; k++) {
          const [a, b, c] = [loopPoints[0],loopPoints[k],loopPoints[k+1]];
          if (fan) {
            const key = triangleKey(a,b,c);
            fan.push(key);
            shellFan?.push(key);
          }
          volumeOrigin ??= a;
          const [ox, oy, oz] = volumeOrigin;
          const bx = b[0] - ox, by = b[1] - oy, bz = b[2] - oz;
          const cx = c[0] - ox, cy = c[1] - oy, cz = c[2] - oz;
          const term = ((a[0] - ox) * (by * cz - bz * cy)
            + (a[1] - oy) * (bz * cx - bx * cz)
            + (a[2] - oz) * (bx * cy - by * cx)) / 6;
          const y = term - correction;
          const next = signedVolume + y;
          correction = (next - signedVolume) - y;
          signedVolume = next;
        }

        if (face.surface !== null) {
          const placementId = planes.get(face.surface);
          const placement = placementId === undefined ? undefined : placements.get(placementId);
          const origin = placement ? points.get(placement.origin) : undefined;
          const axis = placement ? normalize(directions.get(placement.axis) ?? [0, 0, 0]) : null;
          const loopNormal = newellNormal(loopPoints);
          if (!placement || !origin || !axis || !loopNormal) {
            shellErrors.push(`Face #${faceId} has no usable plane.`);
          } else {
            const agreement = axis[0] * loopNormal[0] + axis[1] * loopNormal[1] + axis[2] * loopNormal[2];
            const expected = face.sameSense === bound.orientation ? 1 : -1;
            if (agreement * expected < 0.999) planeMismatchCount += 1;
            for (const point of loopPoints) {
              const distance = Math.abs(
                axis[0] * (point[0] - origin[0]) + axis[1] * (point[1] - origin[1]) + axis[2] * (point[2] - origin[2]),
              );
              if (distance > PLANE_TOLERANCE_MM) {
                offPlaneCount += 1;
                break;
              }
            }
          }
        }
      }
    }

    let boundaryEdgeCount = 0;
    let nonManifoldEdgeCount = 0;
    let inconsistent = false;
    for (const use of edgeUses.values()) {
      const total = use.forward + use.reverse;
      if (total === 1) boundaryEdgeCount += 1;
      else if (total !== 2 || use.forward !== 1 || use.reverse !== 1) {
        nonManifoldEdgeCount += 1;
        inconsistent = true;
      }
    }

    const closed = shell.kind === "closed";
    if (closed && (boundaryEdgeCount > 0 || nonManifoldEdgeCount > 0)) {
      shellErrors.push(
        `CLOSED_SHELL #${shellId} has ${boundaryEdgeCount} boundary and ${nonManifoldEdgeCount} non-manifold edge(s).`,
      );
    }
    if (planeMismatchCount > 0) {
      shellErrors.push(`Shell #${shellId} has ${planeMismatchCount} face(s) whose plane disagrees with the loop direction.`);
    }
    if (offPlaneCount > 0) {
      shellErrors.push(`Shell #${shellId} has ${offPlaneCount} face(s) with a vertex off the declared plane.`);
    }

    let orientation: StepShellOrientation = "not_applicable";
    let volume: number | null = null;
    if (closed) {
      volume = signedVolume;
      if (inconsistent) orientation = "mixed";
      else orientation = signedVolume < 0 ? "inward" : "outward";
    }

    shellReports.push({
      id: shellId,
      kind: shell.kind,
      faceCount: countedFaces,
      edgeCount: edgeUses.size,
      boundaryEdgeCount,
      nonManifoldEdgeCount,
      orientation,
      signedVolumeMm3: volume,
      ...(shellFan ? { triangleDigest: triangleDigest(shellFan) } : {}),
      planeMismatchCount,
      offPlaneCount,
      errors: shellErrors,
    });
    faceCount += countedFaces;
  }

  if (fan) result.compactFan = { triangles: fan.length, digest: triangleDigest(fan) };
  result.shells = shellReports;
  result.faceCount = faceCount;
  result.closedShellCount = shellReports.filter((shell) => shell.kind === "closed").length;
  result.openShellCount = shellReports.filter((shell) => shell.kind === "open").length;
  for (const shell of shellReports) errors.push(...shell.errors);

  const representedSolids = new Set<number>();
  for (const rep of representations) {
    const advanced = rep.name === "ADVANCED_BREP_SHAPE_REPRESENTATION";
    if (!advanced && rep.name !== "FACETED_BREP_SHAPE_REPRESENTATION") continue;
    for (const id of rep.items) {
      const solid = solids.get(id);
      if (!solid) continue;
      if (representedSolids.has(id) || solid.advanced !== advanced) {
        errors.push(`Solid #${id} appears in an incompatible or duplicate representation.`);
      }
      representedSolids.add(id);
    }
  }
  const hasAdvanced = [...representedSolids].some(id => solids.get(id)!.advanced);
  const hasSolid = representedSolids.size > 0;
  const hasSurface = representations.some((representation) =>
    representation.name === "MANIFOLD_SURFACE_SHAPE_REPRESENTATION"
    && representation.items.some((item) => surfaceModels.has(item)));
  result.representation = hasSolid && hasSurface ? "mixed"
    : hasSolid ? hasAdvanced ? "advanced_brep" : "faceted_brep"
    : hasSurface ? "shell_based_surface_model" : "unknown";
  if (result.representation === "unknown") errors.push("No supported solid or surface model representation was found.");

  const usedClosed = new Set<number>();
  const reportsById = new Map(shellReports.map(report => [report.id, report]));
  const usedVoidRefs = new Set<number>();
  for (const [id, solid] of solids) {
    if (!representedSolids.has(id)) errors.push(`Solid #${id} is not represented.`);
    const used: number[] = [solid.outer];
    const voidIds: number[] = [];
    for (const oriented of solid.voids) {
      const target = orientedShells.get(oriented);
      if (target === undefined || usedVoidRefs.has(oriented)) {
        errors.push(`Solid #${id} references missing or duplicated void #${oriented}.`);
      } else {
        usedVoidRefs.add(oriented);
        used.push(target);
        voidIds.push(target);
      }
    }
    let volume = 0;
    for (const [i, shellId] of used.entries()) {
      const shell = shells.get(shellId), report = reportsById.get(shellId);
      if (usedClosed.has(shellId) || !shell || shell.kind !== "closed" || !report) {
        errors.push(`Solid #${id} requires unique CLOSED_SHELL #${shellId}.`);
        continue;
      }
      if (solid.advanced && (!shell.faceIds.every(face => advancedFaces.has(face))
          || report.orientation !== "outward" || !((report.signedVolumeMm3 ?? 0) > 0))) {
        errors.push(`Advanced shell #${shellId} has invalid faces or outward volume.`);
      }
      usedClosed.add(shellId);
      volume += (i === 0 ? 1 : -1) * (report.signedVolumeMm3 ?? 0);
    }
    if (solid.voids.length > 0 && !(volume > 0)) errors.push(`Void solid #${id} has no positive material volume.`);
    result.solids.push({ outerShellId: solid.outer, voidShellIds: voidIds, materialVolumeMm3: volume });
    result.voidCount += voidIds.length;
  }
  for (const [id, shell] of shells) {
    if (shell.kind === "closed" && !usedClosed.has(id)) errors.push(`CLOSED_SHELL #${id} is not bound to a solid.`);
  }
  for (const id of orientedShells.keys()) {
    if (!usedVoidRefs.has(id)) errors.push(`ORIENTED_CLOSED_SHELL #${id} is not bound as a void.`);
  }
  for (const [modelId, shellIds] of surfaceModels) {
    for (const shellId of shellIds) {
      if (!shells.has(shellId)) errors.push(`SHELL_BASED_SURFACE_MODEL #${modelId} references missing shell #${shellId}.`);
    }
  }

  if (usedPoints.size > 0) {
    result.bounds = { min, max };
  } else {
    errors.push("No face references a point.");
  }

  result.ok = errors.length === 0;
  return result;
}

/**
 * Compare a parsed STEP file with the mesh it was written from. Returns the
 * list of differences; an empty list means the file describes the same
 * triangles, shells and extents.
 */
export function compareStepToMesh(
  parsed: StepParseResult,
  welded: WeldedMesh,
  options: { toleranceMm?: number } = {},
): string[] {
  const tolerance = options.toleranceMm ?? 1e-4;
  const issues: string[] = [];
  if (!parsed.ok) issues.push("The STEP file did not pass structural validation.");

  const topology = analyzeShells(welded);
  if (topology.closedShellCount !== parsed.closedShellCount || topology.openShellCount !== parsed.openShellCount) {
    issues.push("The STEP shell inventory differs from the original mesh.");
  }
  try {
    const expected = planStepSolids(welded, topology);
    const shellIndex = new Map(parsed.shells.map((shell, i) => [shell.id, i]));
    const targets = new Map(parsed.solids.map(solid => [shellIndex.get(solid.outerShellId), solid]));
    if (expected.length !== targets.size || parsed.solids.length !== targets.size
        || expected.some(solid => {
          const actual = targets.get(solid.outer);
          const volumeScale = Math.abs(topology.shells[solid.outer].signedVolumeMm3 ?? 0);
          return !actual || actual.voidShellIds.length !== solid.voids.length
            || actual.voidShellIds.some((id, i) => shellIndex.get(id) !== solid.voids[i])
            || (solid.voids.length > 0 && !sameStepVolume(actual.materialVolumeMm3, solid.materialVolumeMm3, volumeScale));
        })) {
      issues.push("The STEP outer/void shell roles or material volume differ from the original mesh.");
    }
  } catch {
    issues.push("The original mesh's solid/void plan could not be proven.");
  }

  if (parsed.compactFan) {
    const keys: string[] = [];
    const vertex = (i: number): Vec3 => [welded.vertices[3*i],welded.vertices[3*i+1],welded.vertices[3*i+2]];
    for (const [ordinal, shell] of topology.shells.entries()) {
      const expected = shell.triangles.map(i => {
        const [a,b,c] = orientedTriangle(welded,i,shell.orientation === "inward").map(vertex);
        return triangleKey(a,b,c);
      });
      for (const key of expected) keys.push(key);
      if (parsed.shells[ordinal]?.triangleDigest !== undefined
          && parsed.shells[ordinal].triangleDigest !== triangleDigest(expected)) {
        issues.push(`STEP shell ${ordinal + 1} does not reproduce its original oriented facets.`);
      }
    }
    if (parsed.compactFan.triangles !== welded.triangleCount || triangleDigest(keys) !== parsed.compactFan.digest
        || parsed.closedShellCount !== topology.closedShellCount || parsed.openShellCount !== topology.openShellCount) {
      issues.push("The STEP face fans do not reproduce the original oriented triangles and shells.");
    }
  } else if (parsed.faceCount !== welded.triangleCount) {
    issues.push(`The STEP file has ${parsed.faceCount} faces; the mesh has ${welded.triangleCount} triangles.`);
  }

  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < welded.vertexCount; index += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = welded.vertices[index * 3 + axis];
      if (value < min[axis]) min[axis] = value;
      if (value > max[axis]) max[axis] = value;
    }
  }
  if (!parsed.bounds) {
    issues.push("The STEP file has no bounds.");
  } else {
    for (let axis = 0; axis < 3; axis += 1) {
      if (Math.abs(parsed.bounds.min[axis] - min[axis]) > tolerance
        || Math.abs(parsed.bounds.max[axis] - max[axis]) > tolerance) {
        issues.push(`Bounds differ on axis ${axis}: STEP [${parsed.bounds.min[axis]}, ${parsed.bounds.max[axis]}], mesh [${min[axis]}, ${max[axis]}].`);
      }
    }
  }
  return issues;
}
