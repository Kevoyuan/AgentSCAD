import { z } from "zod";
import type { EvidenceStatus } from "./evidence";

export const MODEL_EVAL_CONTRACT_VERSION = "model-eval/1" as const;

export const modelEvalOutputFormat = z.enum(["stl", "png", "step", "off", "3mf", "wrl"]);
export type ModelEvalOutputFormat = z.infer<typeof modelEvalOutputFormat>;

export const modelEvalVerdict = z.enum(["PASS", "FAIL", "NOT_RUN", "ERROR"]);
export type ModelEvalVerdict = z.infer<typeof modelEvalVerdict>;

export const modelEvalUnits = z.literal("mm");

const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const scalar = z.union([z.number().finite(), z.boolean(), z.string().max(4096)]);
const revisionIdSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/);
const positiveFinite = z.number().positive().finite();

/**
 * Existing B001 bounding-box tolerance is 3 mm per axis. Callers may tighten
 * tolerance inside (0, 3], never weaken it above 3 mm.
 */
export const MAX_BBOX_TOLERANCE_MM = 3;

export const modelEvalConstraints = z.object({
  expectedBbox: z.tuple([positiveFinite, positiveFinite, positiveFinite]).optional(),
  bboxToleranceMm: positiveFinite.max(MAX_BBOX_TOLERANCE_MM).optional(),
  expectedThroughHoles: z.number().int().min(0).max(1000).optional(),
  expectedComponentCount: z.number().int().min(1).max(1000).optional(),
  allowMultipleComponents: z.boolean().optional(),
  expectedVolumeMm3: z.object({
    value: positiveFinite,
    toleranceMm3: positiveFinite,
  }).strict().optional(),
  requireWatertight: z.boolean().optional(),
  minWallThicknessMm: positiveFinite.optional(),
  maxDimensionMm: positiveFinite.optional(),
}).strict().superRefine((constraints, ctx) => {
  if (constraints.bboxToleranceMm !== undefined && constraints.expectedBbox === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["bboxToleranceMm"],
      message: "bboxToleranceMm requires expectedBbox.",
    });
  }
});

export type ModelEvalConstraints = z.infer<typeof modelEvalConstraints>;

export const modelEvalInput = z.object({
  source: z.string().min(1).max(4_000_000).optional().describe("Inline OpenSCAD source text."),
  sourcePath: z.string().min(1).max(4096).optional().describe("Workspace-relative .scad path."),
  units: modelEvalUnits.default("mm").describe("Explicit length units (mm only)."),
  values: z.record(identifier, scalar).optional().describe("Parameter edits applied before rendering."),
  constraints: modelEvalConstraints.optional().describe("Declared structural and dimensional checks."),
  outputs: z.array(modelEvalOutputFormat).min(1).max(6).default(["stl"])
    .describe("Artifact formats to generate from the single rendered mesh."),
  backend: z.enum(["auto", "native", "wasm"]).default("auto")
    .describe("Backend selection; mismatches fail closed instead of substituting."),
  strict: z.boolean().default(true)
    .describe("When true, reject undeclared parameter edits and block commit on NOT_RUN required checks."),
  commit: z.boolean().default(true)
    .describe("Promote to accepted workspace state only when verdict is PASS."),
  expectedParentRevision: revisionIdSchema.nullable().optional()
    .describe("Optimistic concurrency guard against stale revisions."),
  reuseCache: z.boolean().default(true)
    .describe("Reuse content-addressed artifacts only after full digest and SHA-256 verification."),
  detail: z.enum(["compact", "full"]).default("compact")
    .describe("Default compact delta-first response or full check listing."),
  basename: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
  stepSchema: z.enum(["AP214", "AP203"]).optional(),
  stepClosedSolids: z.union([z.literal("any"), z.number().int().min(1).max(128)]).optional(),
  productName: z.string().min(1).max(64).optional(),
  timeoutMs: z.number().int().min(1_000).max(3_000_000).optional(),
}).strict()
  .refine(
    (value) => (value.source === undefined) !== (value.sourcePath === undefined),
    { message: "Provide exactly one of source or sourcePath." },
  )
  .refine(
    (value) => value.stepClosedSolids === undefined || value.outputs.includes("step"),
    { message: "stepClosedSolids requires step in outputs." },
  );

export type ModelEvalInput = z.infer<typeof modelEvalInput>;

export const modelEvidenceInput = z.object({
  revisionId: revisionIdSchema.optional().describe("Committed revision id; defaults to current accepted head."),
  includeSource: z.boolean().default(false).describe("Include stored OpenSCAD source text."),
}).strict();

export type ModelEvidenceInput = z.infer<typeof modelEvidenceInput>;

export const modelRollbackInput = z.object({
  revisionId: revisionIdSchema.describe("Target immutable revision id to restore."),
  expectedCurrentRevision: revisionIdSchema.nullable().optional()
    .describe("Optimistic concurrency guard against concurrent writers."),
}).strict();

export type ModelRollbackInput = z.infer<typeof modelRollbackInput>;

export type ModelCheckCategory =
  | "structural"
  | "dimensional"
  | "topological"
  | "manufacturing"
  | "export";

export interface ModelEvalCheckSummary {
  id: string;
  category: ModelCheckCategory;
  status: EvidenceStatus;
  required: boolean;
  reason: string;
  scope: string;
  measurement?: unknown;
}

export interface ModelMeasurements {
  units: "mm";
  bounds: { min: number[]; max: number[]; size: number[] } | null;
  triangles: number;
  vertices: number;
  watertight: boolean;
  componentCount: number;
  genus: number;
  volumeMm3: number | null;
}

export type DeltaStatus = "unchanged" | "modified" | "added" | "deleted" | "unknown";

export interface ModelParameterDelta {
  name: string;
  status: "added" | "deleted" | "modified";
  previous?: unknown;
  next?: unknown;
}

export interface ModelDelta {
  hasPrevious: boolean;
  sourceStatus: DeltaStatus;
  meshStatus: DeltaStatus;
  stepStatus: DeltaStatus;
  parameterChanges: ModelParameterDelta[];
  geometry: {
    status: DeltaStatus;
    bboxDeltaMm: [number, number, number] | null;
    volumeDeltaMm3: number | null;
    triangleDelta: number | null;
    componentDelta: number | null;
    genusDelta: number | null;
    watertightChanged: boolean | null;
  };
  checks: {
    newlyFailed: string[];
    resolvedFailed: string[];
    newlyNotRun: string[];
    statusChanges: Array<{ id: string; from: EvidenceStatus; to: EvidenceStatus }>;
  };
}

export interface ModelArtifactRecord {
  format: string;
  path: string;
  bytes: number;
  sha256: string;
  role: "source" | "mesh" | "step" | "preview" | "export";
}

export interface ModelCheckCounts {
  pass: number;
  fail: number;
  error: number;
  skip: number;
  notRun: number;
  warn: number;
}

export interface ModelDependencyDigest {
  path: string;
  sha256: string;
}

export interface ModelRuntimeIdentity {
  backend: "native" | "wasm" | "daemon";
  csgBackend: string;
  engine: {
    kind: "native" | "wasm" | "daemon";
    path: string | null;
    fingerprint: string | null;
    version: string | null;
  };
  meshValidator: {
    installed: boolean;
    pythonPath: string | null;
    scriptSha256: string | null;
  };
  cacheable: boolean;
  uncacheableReasons: string[];
}

export interface ModelEvidenceManifest {
  schemaVersion: "1.0";
  contractVersion: typeof MODEL_EVAL_CONTRACT_VERSION;
  revisionId: string;
  parentRevisionId: string | null;
  createdAt: string;
  contentDigest: string;
  sourceSha256: string;
  effectiveSourceSha256: string;
  dependencies?: ModelDependencyDigest[];
  unresolvedDependencies?: string[];
  runtimeIdentity?: ModelRuntimeIdentity;
  meshSha256: string | null;
  stepSha256: string | null;
  normalizedParams: Record<string, unknown>;
  constraints: ModelEvalConstraints;
  outputs: ModelEvalOutputFormat[];
  strict: boolean;
  units: "mm";
  backend: string;
  verdict: ModelEvalVerdict;
  reviewRequired: boolean;
  measurements: ModelMeasurements | null;
  checks: ModelEvalCheckSummary[];
  checkSummary: ModelCheckCounts;
  delta: ModelDelta;
  artifacts: ModelArtifactRecord[];
  warnings: string[];
  scope: string;
}

export interface ModelEvalResult {
  contractVersion: typeof MODEL_EVAL_CONTRACT_VERSION;
  verdict: ModelEvalVerdict;
  committed: boolean;
  cacheHit: boolean;
  reviewRequired: boolean;
  revisionId: string | null;
  parentRevisionId: string | null;
  sourceSha256: string;
  meshSha256: string | null;
  stepSha256: string | null;
  contentDigest: string;
  backend: string;
  units: "mm";
  measurements: ModelMeasurements | null;
  delta: ModelDelta;
  checkSummary: ModelCheckCounts;
  failedChecks: ModelEvalCheckSummary[];
  notRunChecks: ModelEvalCheckSummary[];
  artifacts: ModelArtifactRecord[];
  warnings: string[];
  scope: string;
  evidenceRef: { revisionId: string | null; manifestPath: string | null };
  checks?: ModelEvalCheckSummary[];
}

export interface ModelEvidenceResult {
  contractVersion: typeof MODEL_EVAL_CONTRACT_VERSION;
  revisionId: string;
  manifestSha256: string;
  manifest: ModelEvidenceManifest;
  source?: string;
}

export interface ModelRollbackResult {
  contractVersion: typeof MODEL_EVAL_CONTRACT_VERSION;
  previousRevisionId: string | null;
  restoredRevisionId: string;
  manifestSha256: string;
  restoredArtifacts: ModelArtifactRecord[];
  verdict: ModelEvalVerdict;
  measurements: ModelMeasurements | null;
}

export interface ModelStateHead {
  schemaVersion: "1.0";
  contractVersion: typeof MODEL_EVAL_CONTRACT_VERSION;
  revisionId: string;
  manifestSha256: string;
  updatedAt: string;
}
