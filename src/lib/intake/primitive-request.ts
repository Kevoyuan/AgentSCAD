import type { RequestIntelligenceV1 } from "./request-intelligence";

type Extents = [number, number, number];
type Primitive = { shape: "cube" | "cuboid" | "sphere" | "cylinder"; bbox: Extents };

// Only accept complete requests in millimetres. Extra clauses, alternatives,
// missing units and product names must still go through normal intake.
const mm = String.raw`(\d{1,6}(?:\.\d{1,6})?)\s*(?:mm|毫米)`;
const diameter = String.raw`(?:直径|diameter|ø|⌀)\s*${mm}`;
const height = String.raw`(?:高度?|height)\s*${mm}`;
const shapeName = "圆柱体?|球体?|正方体|立方体|长方体|cylinder|sphere|cube|cuboid";
const shapeFirst = new RegExp(`^(${shapeName}) *(?:,|with )? *(.*)$`);
const shapeLast = new RegExp(`^(.*?) *(?:的)? *(${shapeName})$`);
const cylinder = new RegExp(`^${diameter}(?:[ ,、]+(?:and )?|(?=高))${height}$`);
const sphere = new RegExp(`^${diameter}$`);
const cube = new RegExp(`^(?:(?:边长|side(?: length)?) *)?${mm}$`);
const cuboid = /^(\d{1,6}(?:\.\d{1,6})?) *(?:mm|毫米)? *[x×*] *(\d{1,6}(?:\.\d{1,6})?) *(?:mm|毫米)? *[x×*] *(\d{1,6}(?:\.\d{1,6})?) *(?:mm|毫米)$/;

function parsePrimitive(raw: string): Primitive | null {
  if (raw.length > 180) return null;
  const text = raw.normalize("NFC").toLowerCase().trim().replace(/\s+/g, " ")
    .replace(/[，]/g, ",").replace(/[。.!！]$/, "").trim()
    .replace(/^(?:请)?(?:生成|创建|做|画|建模|设计)?(?:一个)? */, "")
    .replace(/^(?:(?:make|create|generate|model|draw) )?(?:a |an )?/, "");
  const first = shapeFirst.exec(text);
  const last = first ? null : shapeLast.exec(text);
  const shape = first?.[1] ?? last?.[2];
  const dimensions = (first?.[2] ?? last?.[1])?.trim();
  if (!shape || !dimensions) return null;
  if (/^(圆柱|cylinder)/.test(shape)) {
    const values = cylinder.exec(dimensions);
    if (!values) return null;
    const [, d, h] = values.map(Number);
    return { shape: "cylinder", bbox: [d, d, h] };
  }
  if (/^(长方体|cuboid)$/.test(shape)) {
    const values = cuboid.exec(dimensions);
    if (!values) return null;
    const [, x, y, z] = values.map(Number);
    return { shape: "cuboid", bbox: [x, y, z] };
  }
  const round = /^(球|sphere)/.test(shape);
  const size = Number((round ? sphere : cube).exec(dimensions)?.[1]);
  return { shape: round ? "sphere" : "cube", bbox: [size, size, size] };
}

export function primitiveIntake(base: RequestIntelligenceV1) {
  if (base.status === "AMBIGUOUS") return null;
  const primitive = parsePrimitive(base.rawRequest);
  if (!primitive || !primitive.bbox.every(value => Number.isFinite(value) && value > 0)) return null;
  const { shape, bbox } = primitive;
  const constraint = `XYZ extents in mm: ${bbox.join(" × ")}`;
  // Only resume our own local brief. Preserve existing model or user decisions.
  if (base.status === "MATCHED") {
    return base.interpretations.length === 1 && base.interpretations[0].id === `primitive_${shape}`
      && base.brief?.explicitConstraints[0] === constraint
      ? { intelligence: base, bbox } : null;
  }
  const intelligence: RequestIntelligenceV1 = {
    ...base, status: "MATCHED", requiresClarification: false, confidence: 1,
    interpretations: [{
      id: `primitive_${shape}`, label: shape, domain: "geometry", objectKind: shape,
      probability: 1, score: 100, evidence: [base.rawRequest], conflicts: [],
    }],
    brief: {
      summary: base.rawRequest, intendedUse: "", requiredFeatures: [shape],
      explicitConstraints: [constraint], acceptanceCriteria: [constraint],
    },
  };
  return { intelligence, bbox };
}

// Update only dimensions bound to the old target by both parameter name and
// value. Never infer a new target from the mesh being validated.
export function revisedPrimitiveBounds(
  shape: string, previous: number[], values: Record<string, unknown>, edits: Record<string, unknown>,
): number[] | null {
  if (previous.length !== 3 || previous.some(n => !Number.isFinite(n))) return null;
  const next = [...previous];
  const claimed = new Set<number>();
  for (const [key, value] of Object.entries(edits)) {
    const old = values[key];
    if (value === old || typeof old !== "number" || typeof value !== "number" || value <= 0) continue;
    const name = key.toLowerCase().replace(/_mm$/, "");
    let axes: number[] = [];
    let scale = 1;
    if (shape === "cylinder" || shape === "sphere") {
      if (/^(radius|r|diameter|d)$/.test(name)) {
        axes = shape === "sphere" ? [0, 1, 2] : [0, 1];
        scale = /^(radius|r)$/.test(name) ? 2 : 1;
      } else if (shape === "cylinder" && /^(height|h)$/.test(name)) axes = [2];
    } else if (shape === "cube" && /^(side|side_length|edge|edge_length|size)$/.test(name)) {
      axes = [0, 1, 2];
    } else if (shape === "cuboid") {
      const axis = ["x", "y", "z"].indexOf(name.replace(/^(size_|length_)/, "").replace(/_size$/, ""));
      if (axis >= 0) axes = [axis];
      else if (/^(length|width|height|depth)$/.test(name)) {
        const matches = previous.flatMap((size, index) => size === old ? [index] : []);
        if (matches.length === 1) axes = matches;
      }
    }
    if (!axes.every(axis => previous[axis] === old * scale)) continue;
    for (const axis of axes) {
      if (claimed.has(axis)) return null;
      claimed.add(axis);
      next[axis] = value * scale;
    }
  }
  return claimed.size ? next : null;
}
