import { describe, expect, test } from "bun:test";
import { readJobCreationSettings, resolveMaxAutoRepairs } from "@/lib/pipeline/execute-cad-job";
import { resolveModelSelection } from "@/lib/core/jobs/model-selection";
import { IMPLEMENTED_OPERATIONS } from "@/lib/core/registry";

/**
 * Deterministic, offline coverage for the settings a headless job.create used
 * to ignore. No database, no model call and no network.
 */

const created = (extra: Record<string, unknown>) =>
  JSON.stringify([{ event: "JOB_CREATED", message: "created", ...extra }]);

describe("job creation settings", () => {
  test("noWeb and maxRepairs are read from the JOB_CREATED entry", () => {
    expect(readJobCreationSettings(created({ noWeb: true, maxRepairs: 7 }))).toEqual({
      noWeb: true,
      maxRepairs: 7,
    });
  });

  test("a browser job, an unreadable log and an empty log keep the old behaviour", () => {
    expect(readJobCreationSettings(created({}))).toEqual({ noWeb: false, maxRepairs: null });
    expect(readJobCreationSettings(null)).toEqual({ noWeb: false, maxRepairs: null });
    expect(readJobCreationSettings("not json")).toEqual({ noWeb: false, maxRepairs: null });
    expect(readJobCreationSettings(JSON.stringify([{ event: "OTHER" }]))).toEqual({
      noWeb: false,
      maxRepairs: null,
    });
  });
});

describe("repair budget", () => {
  test("a job budget wins over the environment default and is capped at 60", () => {
    expect(resolveMaxAutoRepairs({}, 5)).toBe(5);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "2" }, 5)).toBe(5);
    expect(resolveMaxAutoRepairs({}, 900)).toBe(60);
    expect(resolveMaxAutoRepairs({}, 0)).toBe(0);
  });

  test("without a job budget the environment behaviour is unchanged", () => {
    expect(resolveMaxAutoRepairs({})).toBe(1);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "12abc" })).toBe(1);
    expect(resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "4" }, null)).toBe(4);
  });
});

describe("model selection", () => {
  test("an unsupported reasoning effort is rejected instead of ignored", async () => {
    await expect(resolveModelSelection({ reasoningEffort: "turbo" })).rejects.toThrow(
      /Unsupported reasoningEffort/,
    );
  });

  test("an unconfigured provider is rejected with the available ids", async () => {
    const error = await resolveModelSelection({ provider: "definitely-not-configured" }).catch((e) => e);
    expect(String(error.message)).toContain("not configured for headless use");
  });

  test("a plain model with no provider is kept as given", async () => {
    const selection = await resolveModelSelection({ model: "some-model" });
    expect(selection.modelId).toBe("some-model");
    expect(selection.providerId).toBeNull();
  });
});

describe("registry", () => {
  test("the three missing job operations now have handlers", () => {
    for (const operation of ["job.clarify", "job.repair", "job.visualRepair"] as const) {
      expect(IMPLEMENTED_OPERATIONS.has(operation)).toBe(true);
    }
  });
});
