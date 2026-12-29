import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const finite = z.number().finite();
const vector = z.tuple([finite, finite, finite]);
const direction = vector.refine(v => Math.hypot(...v) >= 1e-6, "Direction must have norm >= 1e-6.");
const viewName = z.enum(["front", "top", "right", "left", "iso"]);
const ratioPart = z.number().int().min(1).max(1000);
const ratio = z.object({ numerator: ratioPart, denominator: ratioPart }).strict();
const filePath = z.string().min(1).max(4096);
const text = (length: number) => z.string().trim().min(1).max(length)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]+$/u);

function normalized(v: number[]) {
  const peak = Math.max(...v.map(Math.abs));
  const scaled = v.map(x => x / peak);
  const norm = Math.hypot(...scaled);
  return scaled.map(x => x / norm);
}

export const drawingGenerationSpecV1 = z.object({
  schemaVersion: z.literal("drawing-spec/1"),
  sourceSha256: digest,
  unit: z.literal("mm"),
  sheet: z.object({
    size: z.enum(["A4", "A3"]),
    orientation: z.enum(["landscape", "portrait"]).default("landscape"),
  }).strict(),
  projectionConvention: z.enum(["first-angle", "third-angle"]),
  frontViewDirection: direction.describe("Points from the part toward the viewer."),
  upDirection: direction,
  requestedViews: z.array(viewName).min(1).max(5)
    .refine(v => v.includes("front") && new Set(v).size === v.length, "Include front and use each view once."),
  scale: z.union([z.literal("auto"), ratio]),
  selectedFeatures: z.array(z.never()).max(0).optional().default([]),
  includeHiddenLines: z.boolean().optional().default(true),
  allowDiscretizedFallback: z.boolean().optional().default(false),
  metadata: z.object({
    title: text(48).optional(),
    partNumber: text(24).optional(),
    revision: text(12).optional(),
    drawnBy: text(32).optional(),
    notes: text(96).optional(),
  }).strict().optional(),
  formats: z.array(z.enum(["svg", "png"])).min(1).max(2).optional().default(["svg"]),
}).strict().refine(spec => {
  const f = normalized(spec.frontViewDirection);
  const u = normalized(spec.upDirection);
  return Math.abs(f.reduce((dot, x, i) => dot + x * u[i], 0)) <= 1e-8;
}, "frontViewDirection and upDirection must be orthogonal.");
export type DrawingGenerationSpecV1 = z.infer<typeof drawingGenerationSpecV1>;

export const drawingGenerateInput = z.object({
  path: filePath.regex(/\.(step|stp)$/i),
  specPath: filePath.regex(/\.json$/i).optional(),
  spec: drawingGenerationSpecV1.optional(),
  outputDirectory: filePath,
  previewPng: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(3_000_000).optional(),
}).strict().refine(i => (i.spec === undefined) !== (i.specPath === undefined),
  "Supply exactly one of spec or specPath.");

const edge = {
  layer: z.enum(["visible", "hidden"]),
  edgeClass: z.enum(["sharp", "outline", "smooth"]),
  approximated: z.literal(false),
};
const ends = { x1: finite, y1: finite, x2: finite, y2: finite };
const circle = { cx: finite, cy: finite, r: finite.positive() };
const primitive = z.discriminatedUnion("kind", [
  z.object({ ...edge, kind: z.literal("line"), ...ends }).strict(),
  z.object({ ...edge, kind: z.literal("circle"), ...circle }).strict(),
  z.object({
    ...edge, kind: z.literal("arc"), ...circle, ...ends,
    startAngle: finite, endAngle: finite, largeArc: z.boolean(), sweep: z.boolean(),
  }).strict(),
  z.object({
    ...edge, kind: z.literal("polyline"), approximated: z.literal(true),
    curveType: z.string().min(1).max(64), deflectionMm: z.literal(0.02),
    points: z.array(z.tuple([finite, finite])).min(2).max(100_000),
  }).strict(),
]);
export const drawingRuntime = z.object({
  python: z.string().min(1), ocp: z.string().min(1), build123d: z.string().min(1),
}).strict();
const projectedView = z.object({
  name: viewName,
  basis: z.object({ xAxis: direction, yAxis: direction, viewDir: direction }).strict(),
  projectionMethod: z.enum(["exact_hlr", "discretized_poly_hlr"]),
  approximationToleranceMm: z.literal(0.02).nullable(),
  primitives: z.array(primitive).min(1).max(100_000),
}).strict().refine(v => {
  const { xAxis: x, yAxis: y, viewDir: d } = v.basis;
  const determinant = d[0] * (x[1] * y[2] - x[2] * y[1])
    + d[1] * (x[2] * y[0] - x[0] * y[2]) + d[2] * (x[0] * y[1] - x[1] * y[0]);
  return [x, y, d].every(axis => Math.abs(Math.hypot(...axis) - 1) <= 1e-8) && determinant > 0.999999;
}, "Expected a right-handed view basis.").refine(v => v.primitives.some(p => p.layer === "visible")
  && v.primitives.some(p => p.approximated) === (v.approximationToleranceMm !== null)
  && (v.projectionMethod === "exact_hlr" || v.primitives.every(p => p.approximated)));
export const drawingProjectionResult = z.object({
  sourceSha256: digest,
  runtime: drawingRuntime,
  modelBoundsMm: z.object({ min: vector, max: vector }).strict().refine(b => b.min.every((x, i) => x < b.max[i])),
  views: z.array(projectedView).min(1).max(5),
}).strict().refine(r => r.views.reduce((n, v) => n + v.primitives.length, 0) <= 100_000);
export type DrawingProjectionResult = z.infer<typeof drawingProjectionResult>;

export const drawingGenerateResult = z.object({
  outputDirectory: filePath,
  sourceSha256: digest,
  specSha256: digest,
  scale: ratio,
  views: z.array(viewName).min(1).max(5),
  reviewRequired: z.literal(true),
}).strict();
export type DrawingGenerateResult = z.infer<typeof drawingGenerateResult>;
