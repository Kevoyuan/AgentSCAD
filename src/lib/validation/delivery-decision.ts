import type { ValidationResult } from "@/lib/mesh-validator";
import { getValidationEvidenceStatus, hasUnresolvedAssemblyEvidence } from "./evidence-status";

export function isCriticalValidationFailure(rule: ValidationResult): boolean {
  return (rule.status === "FAIL" || (!rule.status && !rule.passed)) && rule.is_critical;
}

/**
 * In benchmark geometry-only mode the legacy A001 contract-confirmation gate is
 * reported separately. A measured A001 failure or error is still a model/checker
 * blocker; only NOT_RUN/SKIP contract or unsupported-requirement rows are ignored.
 */
export function isBenchmarkModelBlocker(
  rule: ValidationResult,
  benchmarkGeometryOnly: boolean,
): boolean {
  if (!benchmarkGeometryOnly) return true;
  if (rule.rule_id !== "A001") return true;
  return rule.status === "FAIL" || rule.status === "ERROR";
}

export interface DeliveryDecisionInput {
  validationResults: ValidationResult[];
  benchmarkGeometryOnly?: boolean;
  visualStatus?: ValidationResult["status"];
  criticalFailuresOverride?: ValidationResult[];
}

export interface DeliveryDecision {
  state: "DELIVERED" | "HUMAN_REVIEW";
  deliverable: boolean;
  criticalFailures: ValidationResult[];
  unresolvedAssembly: boolean;
  visualEvaluationErrored: boolean;
  reviewReasons: string[];
}

/**
 * Single authoritative delivery-acceptance decision across initial generation,
 * parameter rebuilds, manual SCAD edits, and repair routes.
 */
export function evaluateDeliveryDecision(input: DeliveryDecisionInput): DeliveryDecision {
  const benchmarkGeometryOnly = input.benchmarkGeometryOnly === true;
  const rawCritical = input.criticalFailuresOverride ?? input.validationResults.filter(isCriticalValidationFailure);
  const criticalFailures = rawCritical.filter((rule) => isBenchmarkModelBlocker(rule, benchmarkGeometryOnly));
  const benchmarkAssemblyError = benchmarkGeometryOnly
    && input.validationResults.some((rule) => rule.rule_id === "A001" && getValidationEvidenceStatus(rule) === "ERROR");
  const unresolvedAssembly = (!benchmarkGeometryOnly && hasUnresolvedAssemblyEvidence(input.validationResults))
    || benchmarkAssemblyError;
  const visualEvaluationErrored = input.visualStatus === "ERROR";
  const reviewReasons = [
    ...criticalFailures.map((rule) => rule.rule_id),
    ...(visualEvaluationErrored ? ["V001_ERROR"] : []),
    ...(unresolvedAssembly ? ["A001_UNRESOLVED"] : []),
  ];
  const deliverable = criticalFailures.length === 0 && !unresolvedAssembly && !visualEvaluationErrored;
  return {
    state: deliverable ? "DELIVERED" : "HUMAN_REVIEW",
    deliverable,
    criticalFailures,
    unresolvedAssembly,
    visualEvaluationErrored,
    reviewReasons,
  };
}
