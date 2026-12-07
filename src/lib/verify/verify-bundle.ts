import path from "node:path";
import { VerifyInputError } from "./verify-errors";

export interface VerifyBundle {
  schemaVersion?: string;
  spec?: unknown;
  parts?: Record<string, string>;
  source?: string;
  sourceFile?: string;
  fitRequirements?: unknown[];
  kinematics?: Record<string, unknown>;
  assemblyMesh?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function looksLikeSpec(value: unknown): boolean {
  return isRecord(value)
    && value.schemaVersion === 1
    && Array.isArray(value.parts)
    && Array.isArray(value.instances);
}

/**
 * Validate the untrusted bundle envelope before any file is read.
 * A raw AssemblySpec is wrapped as `{ spec, parts: {} }`.
 */
export function validateBundleShape(parsed: unknown): VerifyBundle {
  if (looksLikeSpec(parsed)) {
    return { spec: parsed, parts: {} };
  }
  if (!isRecord(parsed) || !isRecord(parsed.spec)) {
    throw new VerifyInputError('The bundle must contain a top-level "spec" object, or be a raw AssemblySpec.');
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== "agentscad.verify.v1") {
    throw new VerifyInputError(`Unsupported bundle schemaVersion: ${String(parsed.schemaVersion)}.`);
  }
  if (parsed.source !== undefined && parsed.sourceFile !== undefined) {
    throw new VerifyInputError('Use either "source" or "sourceFile", not both.');
  }
  if (parsed.parts !== undefined && !isRecord(parsed.parts)) {
    throw new VerifyInputError('The bundle\'s "parts" field must be an object mapping part IDs to STL paths.');
  }
  if (parsed.parts && Object.values(parsed.parts).some((value) => typeof value !== "string")) {
    throw new VerifyInputError('Every "parts" value must be an STL path string.');
  }
  return parsed as unknown as VerifyBundle;
}

/** Resolve a part's STL path from the bundle, --parts-dir, or a missing-path error. */
export function partPath(
  partId: string,
  bundle: VerifyBundle,
  baseDir: string,
  partsDir: string | null,
): string {
  const declared = bundle.parts?.[partId];
  if (declared) return path.resolve(partsDir ?? baseDir, declared);
  if (partsDir) return path.resolve(partsDir, `${partId}.stl`);
  throw new VerifyInputError(
    `No STL path for part "${partId}". Add it to "parts" or pass --parts-dir.`,
  );
}
