import { z } from "zod";

export const CIRCULAR_FEATURE_CHECKER_VERSION = "circular-feature-observation/v1";
const coordinate = z.number().finite().min(-1e5).max(1e5);
const vector = z.tuple([coordinate, coordinate, coordinate]);
export const CircularFeatureDatum = z.strictObject({
  origin: vector,
  direction: vector.refine(value => Math.hypot(...value) >= 1e-6, "Expected a nonzero direction"),
  stationsMm: z.array(coordinate).min(2).max(8).refine(
    values => values.every((value, i) => i === 0 || value - values[i - 1] >= 1e-4),
    "Expected strictly increasing and distinct stations",
  ),
  maxCenterOffsetMm: z.number().finite().min(0.001).max(1e4),
  role: z.enum(["bore", "shaft"]),
});
export type CircularFeatureDatum = z.infer<typeof CircularFeatureDatum>;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const interval = z.object({ min: z.number().finite(), max: z.number().finite() }).refine(({ min, max }) => min <= max);

export const CircularFeatureResponse = z.object({
  schemaVersion: z.literal(1),
  bindingSha256: sha256,
  binding: z.object({
    jobId: z.string(),
    sourceSha256: sha256,
    specSha256: sha256,
    instanceId: z.string(),
    partId: z.string(),
    /** The source selector the mesh was rendered from. */
    selector: z.string(),
    /** The requirement contract the observation was measured against. */
    contractSha256: sha256,
    /** Null when no confirmation is stored; differs from contractSha256 then. */
    confirmedContractSha256: sha256.nullable(),
    /** True only for a confirmed contract that still matches the request. */
    confirmedRequirementCurrent: z.boolean(),
    /** The stored requirement revision, or null when nothing is stored. */
    contractRevision: z.number().int().positive().nullable(),
    meshSha256: sha256,
    checkerVersion: z.literal(CIRCULAR_FEATURE_CHECKER_VERSION),
    /** Which OpenSCAD runtime produced the measured mesh. */
    rendererBackend: z.enum(["native", "wasm"]),
    datum: CircularFeatureDatum,
  }),
  observation: z.object({
    status: z.enum(["OBSERVED", "NOT_RUN"]),
    reason: z.string(),
    samples: z.array(z.object({
      stationMm: z.number().finite(),
      association: z.enum(["UNIQUE", "MISSING", "AMBIGUOUS", "UNAVAILABLE"]),
      candidates: z.array(z.object({
        center: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
        centerOffsetMm: z.number().finite(),
        withinDatumWindow: z.boolean(),
        diameterMm: interval,
      })).max(64),
      sectionError: z.string().nullable(),
    })).max(8),
    featureIdentityStatus: z.literal("NOT_RUN"),
    calibratedUncertaintyMm: z.null(),
    diameterMm: interval.nullable(),
    maxObservedCenterOffsetMm: z.number().finite().nullable(),
  }).refine(observation => observation.status === "OBSERVED"
    ? observation.samples.length >= 2 && observation.samples.every(sample => sample.association === "UNIQUE") &&
      observation.diameterMm !== null && observation.maxObservedCenterOffsetMm !== null
    : observation.diameterMm === null && observation.maxObservedCenterOffsetMm === null),
});
export type CircularFeatureResponse = z.infer<typeof CircularFeatureResponse>;
