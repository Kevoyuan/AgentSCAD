import { describe, expect, test } from "bun:test";
import type { ValidationResult } from "@/lib/mesh-validator";
import { evaluateDeliveryDecision } from "../delivery-decision";

function rule(
  rule_id: string,
  status: ValidationResult["status"],
  overrides: Partial<ValidationResult> = {},
): ValidationResult {
  return {
    rule_id,
    rule_name: rule_id,
    level: "ENGINEERING",
    passed: status === "PASS" || status === "WARN",
    status,
    is_critical: status === "FAIL",
    message: `${rule_id} is ${status ?? "undefined"}`,
    ...overrides,
  };
}

describe("evaluateDeliveryDecision", () => {
  test("enforces the full A001 status truth table in standard mode", () => {
    const pass = evaluateDeliveryDecision({
      validationResults: [rule("R001", "PASS"), rule("A001", "PASS")],
    });
    expect(pass).toMatchObject({
      state: "DELIVERED",
      deliverable: true,
      unresolvedAssembly: false,
      visualEvaluationErrored: false,
      reviewReasons: [],
    });

    const fail = evaluateDeliveryDecision({
      validationResults: [rule("R001", "PASS"), rule("A001", "FAIL", { is_critical: true })],
    });
    expect(fail).toMatchObject({
      state: "HUMAN_REVIEW",
      deliverable: false,
      unresolvedAssembly: true,
    });
    expect(fail.criticalFailures.map((item) => item.rule_id)).toEqual(["A001"]);
    expect(fail.reviewReasons).toContain("A001");
    expect(fail.reviewReasons).toContain("A001_UNRESOLVED");

    for (const status of ["NOT_RUN", "ERROR", "SKIP"] as const) {
      const decision = evaluateDeliveryDecision({
        validationResults: [rule("R001", "PASS"), rule("A001", status, { passed: status === "SKIP", is_critical: false })],
      });
      expect(decision).toMatchObject({
        state: "HUMAN_REVIEW",
        deliverable: false,
        unresolvedAssembly: true,
      });
      expect(decision.reviewReasons).toContain("A001_UNRESOLVED");
    }
  });

  test("allows scoped advisory gaps while preserving measured blockers", () => {
    for (const status of ["NOT_RUN", "SKIP", "FAIL", "ERROR"] as const) {
      const decision = evaluateDeliveryDecision({
        validationResults: [rule("A001", status, { assemblyDeliveryAdvisory: true, is_critical: false })],
      });
      expect(decision.deliverable).toBe(status === "NOT_RUN" || status === "SKIP");
    }
  });

  test("ignores unconfirmed A001 NOT_RUN/SKIP in benchmark geometry-only mode while still blocking on FAIL/ERROR", () => {
    for (const status of ["NOT_RUN", "SKIP"] as const) {
      const decision = evaluateDeliveryDecision({
        validationResults: [rule("R001", "PASS"), rule("A001", status, { passed: status === "SKIP", is_critical: false })],
        benchmarkGeometryOnly: true,
      });
      expect(decision).toMatchObject({
        state: "DELIVERED",
        deliverable: true,
        unresolvedAssembly: false,
        reviewReasons: [],
      });
    }

    const failed = evaluateDeliveryDecision({
      validationResults: [rule("A001", "FAIL", { is_critical: true })],
      benchmarkGeometryOnly: true,
    });
    expect(failed.state).toBe("HUMAN_REVIEW");
    expect(failed.deliverable).toBe(false);
    expect(failed.criticalFailures.map((item) => item.rule_id)).toEqual(["A001"]);

    const errored = evaluateDeliveryDecision({
      validationResults: [rule("A001", "ERROR", { is_critical: false })],
      benchmarkGeometryOnly: true,
    });
    expect(errored.state).toBe("HUMAN_REVIEW");
    expect(errored.deliverable).toBe(false);
    expect(errored.unresolvedAssembly).toBe(true);
    expect(errored.reviewReasons).toContain("A001_UNRESOLVED");
  });

  test("blocks critical non-assembly failures in both standard and benchmark modes", () => {
    for (const benchmarkGeometryOnly of [false, true]) {
      for (const ruleId of ["R003", "C001"]) {
        const decision = evaluateDeliveryDecision({
          validationResults: [rule(ruleId, "FAIL", { is_critical: true })],
          benchmarkGeometryOnly,
        });
        expect(decision.state).toBe("HUMAN_REVIEW");
        expect(decision.deliverable).toBe(false);
        expect(decision.criticalFailures.map((item) => item.rule_id)).toEqual([ruleId]);
      }
    }
  });

  test("allows non-critical warnings without blocking delivery", () => {
    const decision = evaluateDeliveryDecision({
      validationResults: [
        rule("R001", "WARN", { is_critical: false, passed: true }),
        rule("R003", "PASS"),
      ],
    });
    expect(decision).toMatchObject({
      state: "DELIVERED",
      deliverable: true,
      criticalFailures: [],
      unresolvedAssembly: false,
      visualEvaluationErrored: false,
      reviewReasons: [],
    });
  });

  test("blocks when visual evaluation errors", () => {
    const decision = evaluateDeliveryDecision({
      validationResults: [rule("R003", "PASS")],
      visualStatus: "ERROR",
    });
    expect(decision).toMatchObject({
      state: "HUMAN_REVIEW",
      deliverable: false,
      visualEvaluationErrored: true,
      reviewReasons: ["V001_ERROR"],
    });
  });
});
