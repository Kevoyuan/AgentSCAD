/**
 * Generator-agnostic assembly verification from supplied STL meshes.
 *
 * The verifier does not compile or render a source file. It binds the exact
 * STL bytes, validates the declared assembly specification, and reuses the
 * existing deterministic checkers through `prepareAssembly` with a custom
 * renderer. The result is an assembly evidence manifest, not a physical or
 * manufacturing claim.
 */

import { sha256Hex } from "../canonical-json";
import {
  prepareAssembly,
  type AssemblyFitRequirement,
} from "../assembly/prepare-assembly";
import { assemblySpecificationHash } from "../assembly/spec-hash";
import { validateAssemblySpec, type AssemblySpec } from "../assembly/assembly-spec";
import { readBinaryStl } from "../geometry/stl-mesh";
import type { RenderedAssemblyPart } from "../tools/assembly-part-renderer";

export interface VerifyKinematics {
  connectionId: string;
  movingInstanceIds?: string[];
  pathSteps?: number;
  motionSteps?: number;
  sliderCrank?: boolean;
}

export interface VerifyAssemblyInput {
  spec: unknown;
  /** Generated-part STL bytes keyed by part ID. Purchased parts need no mesh. */
  meshes: Record<string, Buffer>;
  /** Optional source text for provenance only; it is not compiled or rendered. */
  source?: string;
  fitRequirements?: AssemblyFitRequirement[];
  kinematics?: VerifyKinematics;
  requireContinuousTranslation?: boolean;
  continuousMaxDepth?: number;
  maxContinuousIntervals?: number;
  assemblyMesh?: { stl: Buffer; sha256?: string } | null;
  contractGate?: { evidenceCurrent: boolean; reason?: string | null };
  reconstructionBudgetMs?: number;
  signal?: AbortSignal;
}

export interface VerifyAssemblyReport {
  schemaVersion: "agentscad.verify.report.v1";
  source: {
    kind: "external-stl";
    scadSourceUsedForBinding: string;
    providedSourceSha256: string | null;
    note: string;
  };
  specSha256: string;
  parts: Array<{ partId: string; sha256: string; triangleCount: number }>;
  evidence: Record<string, { status?: string; reason?: string }>;
  fits: unknown[];
  identity: unknown;
  kinematics: unknown;
  reconstruction: unknown;
  manifest: unknown;
  summary: {
    pass: number;
    fail: number;
    error: number;
    notRun: number;
    skip: number;
  };
}

export class VerifyInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyInputError";
  }
}

export class VerifyRuntimeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VerifyRuntimeError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function validateFitRequirements(value: unknown): AssemblyFitRequirement[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new VerifyInputError("fitRequirements must be an array.");
  return value.map((item, index) => {
    const row = asRecord(item);
    if (!row) throw new VerifyInputError(`fitRequirements[${index}] must be an object.`);
    if (typeof row.connectionId !== "string" || !row.connectionId) {
      throw new VerifyInputError(`fitRequirements[${index}].connectionId must be a non-empty string.`);
    }
    if (typeof row.boreInstanceId !== "string" || !row.boreInstanceId) {
      throw new VerifyInputError(`fitRequirements[${index}].boreInstanceId must be a non-empty string.`);
    }
    const clearance = asRecord(row.diametralClearanceMm);
    if (!clearance || typeof clearance.min !== "number" || !Number.isFinite(clearance.min)
      || typeof clearance.max !== "number" || !Number.isFinite(clearance.max)
      || clearance.max < clearance.min) {
      throw new VerifyInputError(`fitRequirements[${index}].diametralClearanceMm must be a finite {min,max} with max >= min.`);
    }
    for (const key of [
      "boreIdentityToleranceMm",
      "boreContinuityMaxGapMm",
      "boreContinuityRadialSamples",
      "boreContinuousClearanceRadiusFactor",
      "maxAxisOffsetMm",
      "maxAxisAngleDeg",
    ]) {
      const field = row[key];
      if (field !== undefined && (typeof field !== "number" || !Number.isFinite(field))) {
        throw new VerifyInputError(`fitRequirements[${index}].${key} must be a finite number.`);
      }
      if (key === "boreContinuityRadialSamples" && field !== undefined && !Number.isInteger(field)) {
        throw new VerifyInputError(`fitRequirements[${index}].${key} must be an integer.`);
      }
    }
    if (row.stationsMm !== undefined
      && (!Array.isArray(row.stationsMm) || row.stationsMm.some((value) => typeof value !== "number" || !Number.isFinite(value)))) {
      throw new VerifyInputError(`fitRequirements[${index}].stationsMm must be an array of finite numbers.`);
    }
    return row as unknown as AssemblyFitRequirement;
  });
}

function validateKinematics(value: unknown): VerifyKinematics | undefined {
  if (value === undefined) return undefined;
  const row = asRecord(value);
  if (!row) throw new VerifyInputError("kinematics must be an object.");
  if (typeof row.connectionId !== "string" || !row.connectionId) {
    throw new VerifyInputError("kinematics.connectionId must be a non-empty string.");
  }
  if (row.movingInstanceIds !== undefined
    && (!Array.isArray(row.movingInstanceIds) || row.movingInstanceIds.some((id) => typeof id !== "string"))) {
    throw new VerifyInputError("kinematics.movingInstanceIds must be an array of strings.");
  }
  for (const key of ["pathSteps", "motionSteps"]) {
    const field = row[key];
    if (field !== undefined && (typeof field !== "number" || !Number.isInteger(field) || field < 2)) {
      throw new VerifyInputError(`kinematics.${key} must be an integer >= 2.`);
    }
  }
  if (row.sliderCrank !== undefined && typeof row.sliderCrank !== "boolean") {
    throw new VerifyInputError("kinematics.sliderCrank must be a boolean.");
  }
  return row as unknown as VerifyKinematics;
}

function summarizeEvidence(evidence: unknown): VerifyAssemblyReport["summary"] {
  const summary = { pass: 0, fail: 0, error: 0, notRun: 0, skip: 0 };
  const record = asRecord(evidence);
  if (!record) return summary;
  for (const value of Object.values(record)) {
    const row = asRecord(value);
    if (!row || typeof row.status !== "string") continue;
    if (row.status === "PASS") summary.pass += 1;
    else if (row.status === "FAIL") summary.fail += 1;
    else if (row.status === "ERROR") summary.error += 1;
    else if (row.status === "NOT_RUN") summary.notRun += 1;
    else if (row.status === "SKIP") summary.skip += 1;
  }
  return summary;
}

/**
 * Verify supplied STL meshes against an assembly specification. Throws
 * `VerifyInputError` for malformed specifications or missing/invalid STLs, and
 * `VerifyRuntimeError` when the checker pipeline itself fails.
 */
export async function verifyAssembly(input: VerifyAssemblyInput): Promise<VerifyAssemblyReport> {
  const checked = validateAssemblySpec(input.spec);
  if (!checked.success) {
    throw new VerifyInputError(`Invalid assembly specification: ${checked.error.message}`);
  }
  const spec: AssemblySpec = checked.data;
  const generated = spec.parts.filter((part) => part.source === "generated");
  const purchased = spec.parts.filter((part) => part.source === "purchased");

  const parts: RenderedAssemblyPart[] = generated.map((part) => {
    const stl = input.meshes[part.id];
    if (!stl || stl.length === 0) {
      throw new VerifyInputError(`Missing STL bytes for generated part "${part.id}".`);
    }
    let triangleCount: number;
    try {
      triangleCount = readBinaryStl(stl).triangleCount;
    } catch (error) {
      throw new VerifyInputError(
        `Invalid binary STL for part "${part.id}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {
      partId: part.id,
      stl,
      sha256: sha256Hex(stl),
      triangleCount,
      diagnostics: "External STL supplied by the caller; no OpenSCAD render was performed.",
    };
  });

  const unexpected = Object.keys(input.meshes).filter((partId) => !generated.some((part) => part.id === partId));
  if (unexpected.length > 0) {
    throw new VerifyInputError(`STL bytes were supplied for unknown or purchased part(s): ${unexpected.join(", ")}.`);
  }

  const fitRequirements = validateFitRequirements(input.fitRequirements);
  const kinematics = validateKinematics(input.kinematics);

  const placeholderSource = "// external STL input; no SCAD source compiled or rendered\n";
  const scadSource = input.source?.trim() ? input.source : placeholderSource;
  const providedSourceSha256 = input.source?.trim() ? sha256Hex(input.source) : null;

  let result: Awaited<ReturnType<typeof prepareAssembly>>;
  try {
    result = await prepareAssembly({
      scadSource,
      spec,
      render: async () => ({ parts, purchasedPartIds: purchased.map((part) => part.id) }),
      assemblyMesh: input.assemblyMesh ?? null,
      fitRequirements,
      kinematics,
      requireContinuousTranslation: input.requireContinuousTranslation,
      continuousMaxDepth: input.continuousMaxDepth,
      maxContinuousIntervals: input.maxContinuousIntervals,
      contractGate: input.contractGate,
      reconstructionBudgetMs: input.reconstructionBudgetMs,
      options: input.signal ? { signal: input.signal } : undefined,
    });
  } catch (error) {
    throw new VerifyRuntimeError(
      `Assembly verification failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const manifest = result.manifest as { evidence?: unknown };
  const evidence = asRecord(manifest.evidence) ?? {};
  const report: VerifyAssemblyReport = {
    schemaVersion: "agentscad.verify.report.v1",
    source: {
      kind: "external-stl",
      scadSourceUsedForBinding: sha256Hex(scadSource),
      providedSourceSha256,
      note: input.source?.trim()
        ? "A source string was provided for provenance only. It was not compiled or rendered; all geometry comes from the supplied STL files."
        : "No source was supplied. All geometry comes from the supplied STL files.",
    },
    specSha256: assemblySpecificationHash(spec),
    parts: parts.map(({ partId, sha256, triangleCount }) => ({ partId, sha256, triangleCount })),
    evidence: evidence as Record<string, { status?: string; reason?: string }>,
    fits: result.fits as unknown[],
    identity: result.identity,
    kinematics: result.kinematics,
    reconstruction: result.reconstruction,
    manifest: result.manifest,
    summary: summarizeEvidence(evidence),
  };
  return report;
}

/** Exit code convention for the CLI and callers. */
export function verifyExitCode(report: VerifyAssemblyReport, options: { strict?: boolean } = {}): number {
  if (report.summary.fail > 0 || report.summary.error > 0) return 1;
  if (options.strict && report.summary.notRun > 0) return 1;
  return 0;
}
