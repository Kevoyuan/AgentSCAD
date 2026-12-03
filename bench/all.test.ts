import { describe, expect, test } from "bun:test";
import { FAMILIES, formatMatrix, mergeFamilyRows, reportFreezeProblem, summarizeReport, unboundFamilies, type FamilyRow } from "./all";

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
