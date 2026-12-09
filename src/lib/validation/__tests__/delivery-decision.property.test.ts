import { describe, test } from "bun:test";
import type { ValidationResult } from "@/lib/mesh-validator";
import { expectProperty, integer, pick, runProperty } from "@/lib/testing/property";
import {
  evaluateDeliveryDecision,
  isBenchmarkModelBlocker,
  isCriticalValidationFailure,
} from "../delivery-decision";
import { getValidationEvidenceStatus } from "../evidence-status";

const RULE_IDS = ["A001", "C001", "R001", "R003", "B001", "V001"] as const;
const STATUSES = ["PASS", "WARN", "FAIL", "SKIP", "ERROR", "NOT_RUN", undefined] as const;

describe("evaluateDeliveryDecision properties", () => {
  test("delivery decision invariants hold across arbitrary validation result sets", () => {
    runProperty(
      "delivery decision invariants",
      500,
      (rng) => {
        const count = integer(rng, 0, 8);
        const validationResults: ValidationResult[] = Array.from({ length: count }, () => {
          const rule_id = pick(rng, RULE_IDS);
          const status = pick(rng, STATUSES);
          const is_critical = rng() < 0.6;
          const passed = status === undefined ? rng() < 0.5 : status === "PASS" || status === "WARN";
          return {
            rule_id,
            rule_name: rule_id,
            level: "ENGINEERING",
            passed,
            status,
            is_critical,
            message: `${rule_id}:${status ?? "legacy"}`,
          };
        });
        const benchmarkGeometryOnly = rng() < 0.5;
        const visualStatus = pick(rng, STATUSES);
        return { validationResults, benchmarkGeometryOnly, visualStatus };
      },
      ({ validationResults, benchmarkGeometryOnly, visualStatus }) => {
        const decision = evaluateDeliveryDecision({
          validationResults,
          benchmarkGeometryOnly,
          visualStatus,
        });

        expectProperty(
          decision.deliverable === (decision.state === "DELIVERED"),
          "deliverable must match DELIVERED state",
        );
        expectProperty(
          decision.deliverable === (decision.reviewReasons.length === 0),
          "deliverable must be true iff reviewReasons is empty",
        );

        const hasBlockingCritical = validationResults.some(
          (rule) => isCriticalValidationFailure(rule) && isBenchmarkModelBlocker(rule, benchmarkGeometryOnly),
        );
        if (hasBlockingCritical) {
          expectProperty(
            decision.state === "HUMAN_REVIEW",
            "any blocking critical failure must require HUMAN_REVIEW",
          );
        }

        const hasUnresolvedStandardA001 = !benchmarkGeometryOnly
          && validationResults.some(
            (rule) => rule.rule_id === "A001" && getValidationEvidenceStatus(rule) !== "PASS",
          );
        if (hasUnresolvedStandardA001) {
          expectProperty(
            decision.state === "HUMAN_REVIEW" && decision.unresolvedAssembly,
            "any non-PASS A001 in standard mode must set unresolvedAssembly and HUMAN_REVIEW",
          );
        }

        const hasBenchmarkA001Error = benchmarkGeometryOnly
          && validationResults.some(
            (rule) => rule.rule_id === "A001" && getValidationEvidenceStatus(rule) === "ERROR",
          );
        if (hasBenchmarkA001Error) {
          expectProperty(
            decision.state === "HUMAN_REVIEW",
            "A001 ERROR in benchmark mode must require HUMAN_REVIEW",
          );
        }

        if (visualStatus === "ERROR") {
          expectProperty(
            decision.state === "HUMAN_REVIEW" && decision.reviewReasons.includes("V001_ERROR"),
            "visualStatus ERROR must require HUMAN_REVIEW with V001_ERROR",
          );
        }
      },
    );
  });
});
