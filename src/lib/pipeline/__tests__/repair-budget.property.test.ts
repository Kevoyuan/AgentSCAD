import { describe, test } from "bun:test";
import { ModelRequestError, type ModelErrorCode } from "@/lib/model-runtime";
import { isRetryableRepairError, resolveMaxAutoRepairs } from "../execute-cad-job";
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
