import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { FAMILIES, formatMatrix, mergeFamilyRows, planBenchmarkRun, reportFreezeProblem, summarizeReport, unboundFamilies, type FamilyRow } from "./all";
import { evaluateSelfCheck, unmatchedUnsupportedCases } from "./self-check";

describe("benchmark gate selection", () => {
  test("selects independent tiers and keeps the remaining families in the full gate", () => {
    const core = planBenchmarkRun(["--tier", "core", "--dry-run"]);
    const extended = planBenchmarkRun(["--tier", "extended"]);
    const full = planBenchmarkRun([]);
    expect(core.dryRun).toBe(true);
    expect(core.scope?.selectedFamilies).toEqual(["assembly", "slider", "v8", "product"]);
    expect(extended.scope?.selectedFamilies).toEqual(["gear", "l4", "planetary", "thread", "cam"]);
    expect(full.planned.map(({ family }) => family)).toEqual(FAMILIES.map(({ family }) => family));
    expect(full.scope).toBeNull();
    expect(core.refreshing).toBe(false);
    expect(extended.refreshing).toBe(false);
    expect(core.scope?.omittedFamilies).toContain("twin");
    expect(extended.scope?.omittedFamilies).toContain("v8");
  });

  test("preserves family refresh and rejects mistyped or ambiguous gate arguments", () => {
    const refresh = planBenchmarkRun(["--family", "slider", "--family", "gear"]);
    expect(refresh.refreshing).toBe(true);
    expect(refresh.scope).toBeNull();
    expect(refresh.planned.map(({ family }) => family)).toEqual(["gear", "slider"]);
    for (const args of [
      ["--tier", "extra"], ["--tier"], ["--family"], ["--family", "missing"], ["--famliy", "gear"],
      ["--tier", "core", "--tier", "extended"], ["--tier", "core", "--family", "gear"],
    ]) expect(() => planBenchmarkRun(args)).toThrow();
  });
});

describe("bench matrix", () => {
  test("counts references, adversarial and layer coverage from cases", () => {
    const row = summarizeReport("demo", "bench/demo/report.json", 0, "SELF-CHECK OK: 1 reference(s) pass, 1 adversarial submission(s) rejected.", {
      cases: [
        { expected: "pass", status: "PASS", layers: { coverage: { passed: 4, observed: 4 } } },
        { expected: "fail", status: "FAIL", layers: { coverage: { passed: 1, observed: 4 } } },
      ],
    });
    expect(row.selfCheck).toBe(true);
    expect(row.references).toBe(1);
    expect(row.adversarial).toBe(1);
    expect(row.layers).toEqual({ passed: 5, observed: 8 });
    expect(formatMatrix([row])).toContain("demo");
  });

  test("merges a refreshed family into a complete matrix without dropping rows", () => {
    const allFamilies = FAMILIES.map((item) => item.family);
    const base = allFamilies.map((family, index) => ({ family, exitCode: 0, selfCheck: true, cases: index, references: 0, adversarial: 0, unscored: 0, passed: 0, failed: 0, notRun: 0, layers: { passed: 0, observed: 0 }, report: "", lastLine: "" }) as FamilyRow);
    const refreshed = [{ ...base[7], cases: 21, passed: 3 }];
    const merged = mergeFamilyRows(allFamilies, base, refreshed);
    expect(merged).toHaveLength(13);
    expect(merged[7].cases).toBe(21);
    expect(merged[0].cases).toBe(0);
    expect(merged.map((row) => row.family)).toEqual(allFamilies);
    expect(() => mergeFamilyRows(allFamilies, base.slice(1), refreshed)).toThrow();
  });

  test("marks a nonzero exit or missing self-check as failed", () => {
    const row = summarizeReport("demo", "bench/demo/report.json", 1, "boom", { reports: [] });
    expect(row.selfCheck).toBe(false);
    expect(row.cases).toBe(0);
  });

  test("requires the measured task digests and all frozen reference cases", () => {
    const tasks = [{ id: "first", sha256: "a" }, { id: "second", sha256: "b" }];
    const first = { taskId: "first", status: "NOT_RUN", expected: "pass" };
    const second = { taskId: "second", status: "PASS", expected: "pass" };
    expect(reportFreezeProblem({ reports: [first, second], taskDigests: tasks }, tasks)).toBeNull();
    expect(reportFreezeProblem({ reports: [first], taskDigests: tasks }, tasks)).toContain("Missing reference cases for second");
    expect(reportFreezeProblem({ reports: [first, second], taskDigests: [{ ...tasks[0], sha256: "c" }, tasks[1]] }, tasks)).toContain("digests differ");
  });

  test("marks legacy and different-freeze rows as unbound after a refresh", () => {
    const legacy = summarizeReport("legacy", "report.json", 0, "SELF-CHECK OK", {});
    const changed = { ...legacy, family: "changed", taskSetSha256: "old", reportSha256: "report" };
    const current = { ...legacy, family: "current", taskSetSha256: "new", reportSha256: "report" };
    expect(unboundFamilies([legacy, changed, current], "new")).toEqual(["legacy", "changed"]);
  });
});

describe("bench self-check contract", () => {
  const reference = { taskId: "t", submission: "reference", expected: "pass", status: "PASS" };
  const adversarial = { taskId: "t", submission: "adversarial", expected: "fail", status: "FAIL" };

  test("accepts a reference that passes and an adversarial that is measured as FAIL", () => {
    const result = evaluateSelfCheck([reference, adversarial]);
    expect(result.ok).toBe(true);
    expect(result.references).toBe(1);
    expect(result.referencesPassed).toBe(1);
    expect(result.adversarial).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.unresolved).toBe(0);
    expect(result.acceptedCheats).toBe(0);
  });

  test("fails when an adversarial submission passes", () => {
    const result = evaluateSelfCheck([reference, { ...adversarial, status: "PASS" }]);
    expect(result.ok).toBe(false);
    expect(result.acceptedCheats).toBe(1);
    expect(result.failures[0]).toContain("adversarial submission passed");
  });

  test("fails when an adversarial submission is not measured", () => {
    for (const status of ["NOT_RUN", "SKIP", "ERROR"] as const) {
      const result = evaluateSelfCheck([reference, { ...adversarial, status }]);
      expect(result.ok).toBe(false);
      expect(result.unresolved).toBe(1);
      expect(result.failures[0]).toContain(`unresolved (${status})`);
    }
  });

  test("fails when a reference does not pass", () => {
    for (const status of ["FAIL", "NOT_RUN", "SKIP", "ERROR"] as const) {
      const result = evaluateSelfCheck([{ ...reference, status }, adversarial]);
      expect(result.ok).toBe(false);
      expect(result.failures[0]).toContain("reference expected PASS");
    }
  });

  test("reports an explicitly unsupported case separately", () => {
    const result = evaluateSelfCheck([reference, adversarial, { taskId: "u", submission: "unsupported", expected: "unsupported", status: "NOT_RUN" }]);
    expect(result.ok).toBe(true);
    expect(result.unsupported).toBe(1);
    expect(result.rejected).toBe(1);
  });

  test("summarizeReport uses the same contract for the aggregate row", () => {
    const passing = summarizeReport("demo", "bench/demo/report.json", 0, "SELF-CHECK OK", {
      cases: [reference, adversarial],
    });
    expect(passing.selfCheck).toBe(true);
    expect(passing.rejected).toBe(1);

    const cheat = summarizeReport("demo", "bench/demo/report.json", 0, "SELF-CHECK OK", {
      cases: [reference, { ...adversarial, status: "NOT_RUN" }],
    });
    expect(cheat.selfCheck).toBe(false);
    expect(cheat.unresolved).toBe(1);
    expect(cheat.lastLine).toContain("unresolved");
  });

  test("counts a declaration refusal as rejected, not unresolved", () => {
    const result = evaluateSelfCheck([
      reference,
      {
        ...adversarial,
        status: "ERROR",
        results: [{ required: true, status: "ERROR", reason: "The embedded declaration does not match the task's frozen specification." }],
      },
    ]);
    expect(result.ok).toBe(true);
    expect(result.refused).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.unresolved).toBe(0);
  });

  test("counts a required FAIL behind an ERROR as rejected", () => {
    const result = evaluateSelfCheck([
      reference,
      {
        ...adversarial,
        status: "ERROR",
        results: [
          { required: true, status: "FAIL", reason: "Observed 1 exported part, expected 2." },
          { required: true, status: "ERROR", reason: "The later fit check could not complete." },
        ],
      },
    ]);
    expect(result.ok).toBe(true);
    expect(result.maskedFail).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.unresolved).toBe(0);
  });

  test("honors an explicit unsupported adversarial case", () => {
    const result = evaluateSelfCheck(
      [reference, { ...adversarial, status: "NOT_RUN" }],
      { unsupported: new Set(["t/adversarial"]) },
    );
    expect(result.ok).toBe(true);
    expect(result.unsupported).toBe(1);
    expect(result.rejected).toBe(0);
    expect(result.unresolved).toBe(0);
  });

  test("summarizeReport honors the checked-in unsupported registry", () => {
    const row = summarizeReport("v8", "bench/v8/report.json", 0, "SELF-CHECK OK", {
      cases: [
        { taskId: "v8-bored-8", submission: "reference", expected: "pass", status: "PASS" },
        { taskId: "v8-bored-8", submission: "adversarial-no-bores", expected: "fail", status: "NOT_RUN" },
      ],
    });
    expect(row.selfCheck).toBe(true);
    expect(row.unsupported).toBe(1);
    expect(row.unresolved).toBe(0);
    expect(row.unscored).toBe(0);
    expect(row.lastLine).toContain("unsupported case(s) skipped");
  });

  test("does not subtract an unsupported adversarial case from unscored twice", () => {
    const row = summarizeReport("demo", "bench/demo/report.json", 0, "SELF-CHECK OK", {
      cases: [
        reference,
        adversarial,
        { taskId: "unscored", submission: "model-replay", expected: "unscored", status: "NOT_RUN" },
      ],
    });
    expect(row.adversarial).toBe(1);
    expect(row.unsupported).toBe(0);
    expect(row.unscored).toBe(1);
  });

  test("flags unsupported registry entries that are absent from the run", () => {
    expect(unmatchedUnsupportedCases(
      new Set(["a/one", "b/two"]),
      [{ taskId: "a", submission: "one" }],
    )).toEqual(["b/two"]);
  });

  test("the unsupported registry has unique, well-formed keys", () => {
    const registry = JSON.parse(readFileSync(path.join(import.meta.dir, "unsupported-adversarial.json"), "utf8")) as {
      cases: Array<{ taskId?: string; submission?: string; reason?: string }>;
    };
    const keys = registry.cases.map((entry) => `${entry.taskId}/${entry.submission}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const entry of registry.cases) {
      expect(entry.taskId).toBeTruthy();
      expect(entry.submission).toBeTruthy();
      expect(entry.reason).toBeTruthy();
    }
  });
});
