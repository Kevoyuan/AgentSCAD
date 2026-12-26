import fs from "node:fs/promises";
import {
  AgentScadError,
  type EvidenceEntry,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { resolveWorkspacePath } from "@/lib/core/workspace/paths";
import { probeMeshValidator } from "@/lib/core/runtime/probe";
import { checkBoundingBox } from "@/lib/validation/bbox-check";
import { checkComponents } from "@/lib/validation/component-check";
import { checkDegenerateGeometry } from "@/lib/validation/degeneracy-check";
import { getValidationEvidenceStatus } from "@/lib/validation/evidence-status";
import { checkHoleCount } from "@/lib/validation/hole-check";
import { computeReport } from "@/lib/validation/report";
import { applyValidationProfile } from "@/lib/validation/validation-profile";
import type { ValidationCheck, ValidationReport } from "@/lib/validation/validation-types";
import type { ValidationResult } from "@/lib/mesh-validator";
import { MAX_STL_BYTES, sha256Of } from "./common";
import { analyzeStlBuffer } from "./mesh-data";

export interface ValidateResult {
  mesh: {
    bbox: { length: number; width: number; height: number; unit: string } | null;
    triangles: number;
    vertices: number;
    edges: number;
    watertight: boolean;
    volume: boolean;
    eulerCharacteristic: number;
    genus: number;
    componentCount: number;
    volumeMm3: number | null;
  };
  checks: ValidationCheck[];
  report: ValidationReport;
  pythonValidator: { ran: boolean; reason?: string };
}

const PYTHON_RULES = [
  { rule_id: "R001", rule_name: "Minimum Wall Thickness", level: "ENGINEERING", is_critical: true },
  { rule_id: "R002", rule_name: "Maximum Dimensions", level: "MANUFACTURING", is_critical: false },
  { rule_id: "R003", rule_name: "Manifold Geometry", level: "ENGINEERING", is_critical: true },
] as const;

const SCOPES: Record<string, string> = {
  B001: "Axis-aligned bounding box of the whole mesh, 3 mm tolerance per axis.",
  B002: "Rotation-independent extent and enclosed volume of every connected shell.",
  C002: "Edge-connected shells of the whole mesh.",
  H001: "Euler characteristic of watertight shells; estimates topological handles only.",
  R001: "Python mesh validator (trimesh) over the whole STL file.",
  R002: "Python mesh validator (trimesh) over the whole STL file.",
  R003: "Python mesh validator (trimesh) over the whole STL file.",
};

function toCheck(result: ValidationResult): ValidationCheck {
  const level = result.level === "ENGINEERING" || result.level === "MANUFACTURING" || result.level === "SEMANTIC"
    ? result.level
    : "INFO";
  return {
    rule_id: result.rule_id,
    rule_name: result.rule_name,
    level,
    passed: result.passed,
    is_critical: result.is_critical,
    message: result.message,
    ...(result.status ? { status: result.status } : {}),
    ...(result.details ? { details: result.details } : {}),
  };
}

function isActionable(check: ValidationCheck): boolean {
  return ["PASS", "WARN", "FAIL"].includes(getValidationEvidenceStatus(check));
}

/**
 * Run the shared deterministic checkers against a measured mesh.
 *
 * A completed run is a success even when a check measured FAIL: the verdict
 * lives in the evidence entries and in the exit code, never in `success`.
 */
export async function validateHandler(
  input: OperationInput<"validate">,
  ctx: OperationContext,
): Promise<OperationOutcome<ValidateResult>> {
  const stlPath = await resolveWorkspacePath(ctx, input.stlPath, { mustExist: true });
  const stat = await fs.stat(stlPath);
  if (stat.size > MAX_STL_BYTES) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "validate",
      message: "STL is " + stat.size + " bytes; the limit is " + MAX_STL_BYTES + ".",
      recoverable: true,
    });
  }
  const buffer = await fs.readFile(stlPath);
  const artifactSha256 = sha256Of(buffer);
  const analysis = analyzeStlBuffer(buffer);

  const checks: ValidationCheck[] = [
    checkBoundingBox(analysis.raw, input.expectedBbox),
    checkComponents(analysis.raw, {
      allow_multiple_components: input.allowMultipleComponents,
      expected_component_count: input.expectedComponentCount,
    }),
    checkDegenerateGeometry(analysis.raw),
    checkHoleCount(analysis.raw, input.expectedThroughHoles, input.expectedThroughHoles),
  ];

  const validator = await probeMeshValidator();
  let pythonRan = false;
  let pythonReason: string | undefined;
  if (validator.installed) {
    try {
      const { invalidateValidationCacheEntry, validateStl } = await import("@/lib/mesh-validator");
      // The validator caches by path; a rebuilt file at the same path must not
      // reuse the previous measurement.
      invalidateValidationCacheEntry(stlPath, "agentscad-direct");
      const results = await validateStl(stlPath, undefined, "agentscad-direct");
      checks.push(...results.map(toCheck));
      pythonRan = true;
    } catch (error) {
      pythonReason = "The Python mesh validator failed: " + (error instanceof Error ? error.message : String(error));
    }
  } else {
    pythonReason = validator.reason;
  }
  if (!pythonRan) {
    for (const rule of PYTHON_RULES) {
      checks.push({
        ...rule,
        passed: false,
        status: "NOT_RUN",
        message: "Not run - " + String(pythonReason),
      });
    }
  }

  let finalChecks = checks;
  if (input.profile === "cadam-visual") {
    // The profile may only turn a measured result into "not applicable". It
    // never turns a row that was never measured into one.
    const profiled = applyValidationProfile(
      checks as unknown as ValidationResult[],
      "cadam-visual",
    ) as unknown as ValidationCheck[];
    finalChecks = profiled.map((check, index) => (isActionable(checks[index]) ? check : checks[index]));
  }

  const evidence: EvidenceEntry[] = finalChecks.map((check) => ({
    id: check.rule_id,
    layer: check.level,
    status: getValidationEvidenceStatus(check),
    reason: check.message,
    scope: SCOPES[check.rule_id] ?? "Whole mesh.",
    provenance: { checker: "agentscad/validation", artifactSha256 },
    ...(check.details ? { details: check.details } : {}),
  }));

  return {
    result: {
      mesh: {
        bbox: analysis.raw.bbox,
        triangles: analysis.raw.faces,
        vertices: analysis.raw.vertices,
        edges: analysis.raw.edges,
        watertight: analysis.raw.isWatertight,
        volume: analysis.raw.isVolume,
        eulerCharacteristic: analysis.raw.eulerCharacteristic,
        genus: analysis.raw.genus,
        componentCount: analysis.raw.componentCount,
        volumeMm3: analysis.raw.volume ?? null,
      },
      checks: finalChecks,
      report: computeReport(finalChecks),
      pythonValidator: { ran: pythonRan, ...(pythonReason ? { reason: pythonReason } : {}) },
    },
    evidence,
    warnings: analysis.warnings,
    backend: "none",
  };
}
