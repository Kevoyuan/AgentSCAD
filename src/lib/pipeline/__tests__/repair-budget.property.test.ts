import { describe, test } from "bun:test";
import { ModelRequestError, type ModelErrorCode } from "@/lib/model-runtime";
import { isBenchmarkModelBlocker, isRetryableRepairError, resolveMaxAutoRepairs } from "../execute-cad-job";
import { expectProperty, integer, pick, runProperty } from "@/lib/testing/property";

const codes: ModelErrorCode[] = [
  "LLM_TIMEOUT",
  "LLM_AUTH_ERROR",
  "LLM_RATE_LIMITED",
  "LLM_UNAVAILABLE",
  "LLM_OUTPUT_TRUNCATED",
  "LLM_FORMAT_INVALID",
  "LLM_EMPTY_RESPONSE",
];

describe("validation repair budget properties", () => {
  test("the budget is always bounded and canonical numeric strings are exact", () => {
    runProperty("repair budget bounds", 600, (rng) => {
      const canonical = integer(rng, 0, 90);
      const raw = pick(rng, [
        String(canonical),
        ` ${canonical} `,
        String(integer(rng, 91, 9999)),
        String(-integer(rng, 1, 100)),
        "abc",
        "1.5",
        "",
      ]);
      return { raw, canonical };
    }, ({ raw, canonical }) => {
      const value = resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: raw });
      expectProperty(Number.isInteger(value) && value >= 0 && value <= 60, "budget must be an integer in [0,60]");
      if (raw.trim() === String(canonical) && canonical <= 60) {
        expectProperty(value === canonical, "canonical 0..60 strings must be preserved");
      }
      expectProperty(resolveMaxAutoRepairs({}) === 1, "default budget must be one");
    });
  });

  test("malformed decimal strings fall back instead of parsing a prefix", () => {
    runProperty("strict repair budget", 300, (rng) => pick(rng, [
      "12abc",
      "1.5",
      "0x10",
      "12 34",
      "+12",
      "--12",
      "12e3",
    ]), (raw) => {
      expectProperty(
        resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: raw }) === 1,
        `malformed value ${JSON.stringify(raw)} must fall back to 1`,
      );
    });
  });

  test("benchmark mode ignores only unmeasured A001 contract evidence", () => {
    runProperty("benchmark A001 filter", 500, (rng) => ({
      ruleId: pick(rng, ["A001", "C001", "R003", "R001", "V001"] as const),
      status: pick(rng, ["PASS", "FAIL", "ERROR", "SKIP", "NOT_RUN", undefined] as const),
      benchmark: rng() < 0.5,
    }), ({ ruleId, status, benchmark }) => {
      const rule = {
        rule_id: ruleId,
        rule_name: "generated",
        level: "ENGINEERING",
        passed: status === "PASS",
        status,
        is_critical: true,
        message: "generated",
      };
      const expected = !benchmark
        || ruleId !== "A001"
        || status === "FAIL"
        || status === "ERROR";
      expectProperty(isBenchmarkModelBlocker(rule, benchmark) === expected, "A001 filtering must preserve measured failures");
    });
  });

  test("truncation is retryable regardless of the router flag", () => {
    runProperty("retryable repair errors", 400, (rng) => ({
      code: pick(rng, codes),
      retryable: rng() < 0.5,
    }), ({ code, retryable }) => {
      const error = new ModelRequestError(code, "test", retryable);
      const expected = retryable || code === "LLM_OUTPUT_TRUNCATED";
      expectProperty(isRetryableRepairError(error) === expected, "retryability must follow the contract");
      expectProperty(isRetryableRepairError(new Error("plain")) === false, "plain errors are not retryable");
      expectProperty(isRetryableRepairError("not an error") === false, "non-errors are not retryable");
    });
  });
});
