import { describe, test } from "bun:test";
import {
  getValidationEvidenceStatus,
  isValidationActionable,
  isValidationUnresolved,
  parseValidationEvidenceStatus,
  type ValidationEvidenceStatus,
} from "../evidence-status";
import { expectProperty, pick, runProperty } from "@/lib/testing/property";

const valid: ValidationEvidenceStatus[] = ["PASS", "WARN", "FAIL", "SKIP", "ERROR", "NOT_RUN"];

describe("evidence status properties", () => {
  test("explicit status parsing is case-insensitive and rejects unknown values", () => {
    runProperty("status parsing", 500, (rng) => ({
      value: pick(rng, [
        ...valid,
        ...valid.map((status) => status.toLowerCase()),
        "pass ", "bogus", "", "RUN", "NOTRUN", "warn",
      ]),
      unknown: pick(rng, [undefined, null, 42, {}, [], ""] as const),
    }), ({ value, unknown }) => {
      const parsed = parseValidationEvidenceStatus(value);
      const expected = valid.includes(value.toUpperCase() as ValidationEvidenceStatus)
        ? value.toUpperCase() as ValidationEvidenceStatus
        : undefined;
      expectProperty(parsed === expected, "only exact, case-insensitive known statuses are accepted");
      expectProperty(parseValidationEvidenceStatus(unknown) === undefined, "non-strings are rejected");
    });
  });

  test("legacy payloads preserve explicit status, recognize skipped messages, and default to passed", () => {
    runProperty("legacy evidence status", 500, (rng) => ({
      status: rng() < 0.5 ? pick(rng, [...valid, "BOGUS"]) : undefined,
      passed: rng() < 0.5,
      message: pick(rng, ["Skipped: validator unavailable", "  skipped by policy", "ok", "failed"]),
    }), ({ status, passed, message }) => {
      const value = getValidationEvidenceStatus({ status, passed, message });
      if (status !== undefined) {
        const expected = valid.includes(status as ValidationEvidenceStatus)
          ? status as ValidationEvidenceStatus
          : "ERROR";
        expectProperty(value === expected, "explicit status wins; invalid status becomes ERROR");
      } else if (/^skipped\b/i.test(message.trim())) {
        expectProperty(value === "SKIP", "legacy skipped message becomes SKIP");
      } else {
        expectProperty(value === (passed ? "PASS" : "FAIL"), "legacy passed maps to PASS/FAIL");
      }
    });
  });

  test("actionable and unresolved statuses partition every valid status", () => {
    runProperty("status partition", 300, (rng) => {
      const status = pick(rng, valid);
      return { status, passed: rng() < 0.5 };
    }, ({ status, passed }) => {
      const row = { status, passed, message: "generated" };
      const actionable = isValidationActionable(row);
      const unresolved = isValidationUnresolved(row);
      expectProperty(actionable !== unresolved, "a status cannot be both actionable and unresolved");
      expectProperty(actionable === ["PASS", "WARN", "FAIL"].includes(status), "actionable set");
      expectProperty(unresolved === ["SKIP", "ERROR", "NOT_RUN"].includes(status), "unresolved set");
    });
  });
});
