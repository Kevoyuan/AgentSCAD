import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

interface FamilyRow {
  family: string;
  exitCode: number;
  selfCheck: boolean;
  cases: number;
  references: number;
  adversarial: number;
  unscored: number;
  rejected?: number;
  unsupported?: number;
  unresolved?: number;
  passed: number;
  failed: number;
  notRun: number;
  layers: { passed: number; observed: number };
}

interface Matrix {
  overall: "PASS" | "FAIL";
  families: FamilyRow[];
}

const matrixPath = path.join(import.meta.dir, "matrix.json");
const registryPath = path.join(import.meta.dir, "unsupported-adversarial.json");

if (!existsSync(matrixPath)) {
  test.skip("bench/matrix.json is absent; run the local full gate before checking matrix invariants", () => {});
} else {
  describe("benchmark matrix invariants", () => {
    const matrix = JSON.parse(readFileSync(matrixPath, "utf8")) as Matrix;
    const registry = JSON.parse(readFileSync(registryPath, "utf8")) as { cases: Array<{ taskId: string; submission: string }> };

    test("every family row is internally consistent", () => {
      for (const family of matrix.families) {
        expect(family.cases, `${family.family}: cases`).toBe(family.references + family.adversarial + family.unscored);
        expect(family.adversarial, `${family.family}: adversarial split`).toBe((family.rejected ?? 0) + (family.unsupported ?? 0) + (family.unresolved ?? 0));
        expect(family.passed + family.failed + family.notRun, `${family.family}: outcomes`).toBe(family.cases);
        expect(family.layers.passed, `${family.family}: layer coverage`).toBeLessThanOrEqual(family.layers.observed);
        expect(family.layers.observed, `${family.family}: observed layers`).toBeGreaterThanOrEqual(0);
      }
    });

    test("the aggregate gate and unresolved/unsupported counts agree", () => {
      const unresolved = matrix.families.reduce((sum, family) => sum + (family.unresolved ?? 0), 0);
      const unsupported = matrix.families.reduce((sum, family) => sum + (family.unsupported ?? 0), 0);
      const everySelfCheck = matrix.families.every((family) => family.selfCheck);
      expect(unresolved).toBe(0);
      expect(unsupported).toBe(registry.cases.length);
      expect(matrix.overall).toBe(everySelfCheck && unresolved === 0 ? "PASS" : "FAIL");
    });

    test("registry keys are unique and shaped as taskId/submission", () => {
      const keys = registry.cases.map((entry) => `${entry.taskId}/${entry.submission}`);
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys.every((key) => key.includes("/") && !key.startsWith("/") && !key.endsWith("/"))).toBe(true);
    });
  });
}
