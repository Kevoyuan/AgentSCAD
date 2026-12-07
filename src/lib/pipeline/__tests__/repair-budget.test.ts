import { describe, expect, test } from "bun:test";
import { ModelRequestError } from "@/lib/model-runtime";
import { isRetryableRepairError, resolveMaxAutoRepairs } from "../execute-cad-job";

describe("validation repair budget", () => {
  test("defaults to one attempt and caps at CADAM's 60-step ceiling", () => {
    expect(resolveMaxAutoRepairs({})).toBe(1);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "" })).toBe(1);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "0" })).toBe(0);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "12" })).toBe(12);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "60" })).toBe(60);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "61" })).toBe(60);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "not-a-number" })).toBe(1);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "12abc" })).toBe(1);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "1.5" })).toBe(1);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "0x10" })).toBe(1);
  });

  test("treats output truncation as retryable even when the router marks it non-retryable", () => {
    expect(isRetryableRepairError(new ModelRequestError("LLM_OUTPUT_TRUNCATED", "cut off", false))).toBe(true);
    expect(isRetryableRepairError(new ModelRequestError("LLM_FORMAT_INVALID", "bad json", true))).toBe(true);
    expect(isRetryableRepairError(new ModelRequestError("LLM_AUTH_ERROR", "bad key", false))).toBe(false);
    expect(isRetryableRepairError(new Error("ordinary failure"))).toBe(false);
  });
});
