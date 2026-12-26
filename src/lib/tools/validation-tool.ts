import { extractEmbeddedAssemblySpec } from "../assembly/embedded-spec";
import { validateAssemblyArtifact } from "../validation/assembly-validation";
import {
  clearValidationCache,
  getLastMeshData,
  invalidateValidationCacheEntry,
  validateStl,
  type ValidationResult,
} from "@/lib/mesh-validator";
import { validatePreviewAgainstRequest } from "@/lib/visual-validator";
import { checkCompile } from "@/lib/validation/compile-check";
import { checkBoundingBox } from "@/lib/validation/bbox-check";
import { checkComponents } from "@/lib/validation/component-check";
import { checkDegenerateGeometry } from "@/lib/validation/degeneracy-check";
import { checkHoleTargets } from "@/lib/validation/hole-check";
import { computeReport } from "@/lib/validation/report";
import { isCriticalValidationFailure } from "@/lib/validation/delivery-decision";
import { applyValidationProfile, resolveValidationProfile } from "@/lib/validation/validation-profile";
import type { ValidationCheck, ValidationReport } from "@/lib/validation/validation-types";
import type { CadValidationTargets } from "@/lib/harness/types";
import { cleanupArtifactWorkspace } from "@/lib/tools/artifact-store";

export { clearValidationCache, invalidateValidationCacheEntry, validateStl, validatePreviewAgainstRequest };
export type { ValidationResult, ValidationCheck, ValidationReport };

export interface ValidateRenderedInput {
  jobId?: string;
  inputRequest: string;
  partFamily: string | null;
  scadSource: string;
  stlFilePath: string;
  previewImagePath: string;
  wallThickness?: number;
  renderLog?: {
    openscad_version: string;
    render_time_ms: number;
    stl_triangles: number;
    stl_vertices: number;
    png_resolution: string | null;
    warnings: string[];
  };
  validationTargets?: CadValidationTargets;
  skipVisual?: boolean;
  signal?: AbortSignal;
}

/**
 * Run all deterministic validation checks against rendered artifacts.
 *
 * Combines:
 * - Mesh validation (Python/trimesh — R001/R002/R003)
 * - Visual validation (vision LLM — V001)
 * - Compile check (C001 — render log analysis)
 * - Bounding box check (B001 — vs validation_targets.expected_bbox)
 * - Component check (C002 — floating parts detection)
 * - Degenerate geometry check (B002 — zero-material / near-zero-thickness hull)
 * - Hole count check (H001 — Euler characteristic genus estimate)
 */
export async function validateRenderedArtifacts(
  input: ValidateRenderedInput
): Promise<ValidationResult[]> {
  try {
    return await runRenderedValidation(input);
  } finally {
    await cleanupArtifactWorkspace(input.stlFilePath);
  }
}

async function runRenderedValidation(
  input: ValidateRenderedInput
): Promise<ValidationResult[]> {
  const rawMeshResults = await validateStl(input.stlFilePath, input.wallThickness, input.jobId);
  const displayMode = input.validationTargets?.manufacturing_mode === "display"
    || process.env.AGENTSCAD_VALIDATION_MODE === "display";
  const meshResults = displayMode
    ? rawMeshResults.map((rule) => rule.rule_id === "R001"
      ? { ...rule, passed: false, status: "SKIP" as const, is_critical: false,
          message: "Skipped — FDM wall thickness is not applicable to the explicitly requested display model" }
      : rule)
    : rawMeshResults;

  // Visual validation runs only when explicitly requested (Phase 4: user-triggered)
  const visualResults: ValidationResult[] = input.skipVisual
    ? []
    : await validatePreviewAgainstRequest({
        inputRequest: input.inputRequest,
        partFamily: input.partFamily,
        previewImagePath: input.previewImagePath,
      });

  // New deterministic checks (Phase 2)
  const additionalChecks: ValidationCheck[] = [];

  // C001 — Compile check
  if (input.renderLog) {
    additionalChecks.push(checkCompile(input.renderLog));
  }

  // Mesh-derived checks (B001, C002, H001)
  const meshData = getLastMeshData(input.jobId ?? "__last__");
  if (meshData) {
    const expectedBbox = input.validationTargets?.expected_bbox;
    if (expectedBbox && expectedBbox.length >= 3) additionalChecks.push(checkBoundingBox(meshData, expectedBbox));

    const components = checkComponents(meshData, input.validationTargets, extractEmbeddedAssemblySpec(input.scadSource).status === "valid");
    if (components.status !== "NOT_RUN") additionalChecks.push(components);
    additionalChecks.push(checkDegenerateGeometry(meshData));

    const holes = checkHoleTargets(meshData, input.validationTargets);
    if (holes) additionalChecks.push(holes);
  }

  // Convert ValidationCheck → ValidationResult for backward compat
  const additionalResults: ValidationResult[] = additionalChecks.map((check) => ({
    rule_id: check.rule_id,
    rule_name: check.rule_name,
    level: check.level,
    passed: check.passed,
    status: check.status,
    is_critical: check.is_critical,
    message: check.message,
  }));

  const assemblyResults = await validateAssemblyArtifact(input);
  return promoteActionableCompileWarnings(
    applyValidationProfile(
      [...meshResults, ...visualResults, ...additionalResults, ...assemblyResults],
      resolveValidationProfile(),
    ),
  );
}

const ACTIONABLE_COMPILE_WARNING = /not closed|CGAL error|assertion violation|parser error|unable to convert points/i;

/**
 * OpenSCAD reports a non-closed mesh or a CGAL conversion failure as a warning
 * even though it is a measured geometry defect. Keep the measured text, but let
 * the repair loop act on it instead of treating it as a benign warning.
 */
export function promoteActionableCompileWarnings(
  results: readonly ValidationResult[],
): ValidationResult[] {
  return results.map((result) => {
    if (result.rule_id !== "C001" || result.status !== "WARN") return result;
    if (!ACTIONABLE_COMPILE_WARNING.test(result.message)) return result;
    return {
      ...result,
      passed: false,
      status: "FAIL",
      is_critical: true,
      level: "ENGINEERING",
      message: `${result.message} This warning describes a measured mesh defect, not a benign compile warning.`,
    };
  });
}

export function getCriticalValidationFailures(results: ValidationResult[]): ValidationResult[] {
  return results.filter(isCriticalValidationFailure);
}

/**
 * Build a structured validation report from results array.
 */
export function buildValidationReport(results: ValidationResult[]): ValidationReport {
  const checks: ValidationCheck[] = results.map((r) => ({
    rule_id: r.rule_id,
    rule_name: r.rule_name,
    level: r.level as ValidationCheck["level"],
    passed: r.passed,
    status: r.status,
    is_critical: r.is_critical,
    message: r.message,
  }));
  return computeReport(checks);
}
