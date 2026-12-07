import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CHECKLIST_END, CHECKLIST_START, README_END, README_START, README_TOTALS_END, README_TOTALS_START, renderMatrixTable, renderTotals, syncBenchDocs, validateMatrix } from "./bench-docs";

const families = Array.from({ length: 13 }, (_, index) => ({
  family: `family${index}`.replace("family", "f"),
  selfCheck: "OK",
  cases: 2,
  references: 1,
  adversarial: 1,
  rejected: 1,
  unresolved: 0,
  unsupported: 0,
  unscored: 0,
  passed: 1,
  failed: 1,
  notRun: 0,
  layers: { passed: index, observed: index + 1 },
}));
const fixture = { schemaVersion: 1, generatedAt: "2026-11-23T00:00:00.000Z", overall: "PASS", families };

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "bench-docs-"));
  const fs = await import("node:fs/promises");
  await fs.mkdir(path.join(root, "bench"), { recursive: true });
  await fs.mkdir(path.join(root, "docs"), { recursive: true });
  await writeFile(path.join(root, "bench/matrix.json"), JSON.stringify(fixture), "utf8");
  await writeFile(path.join(root, "bench/README.md"), `${README_START}\nstale\n${README_END}\n${README_TOTALS_START}\nstale totals\n${README_TOTALS_END}\n`, "utf8");
  await writeFile(path.join(root, "docs/PHASE_MERGE_CHECKLIST.md"), `${CHECKLIST_START}\nstale\n${CHECKLIST_END}\n`, "utf8");
  return root;
}

describe("bench docs generation", () => {
  test("validates the matrix schema and sums totals", () => {
    const matrix = validateMatrix(fixture);
    expect(matrix.families).toHaveLength(13);
    expect(renderMatrixTable(matrix)).toContain("f0 ");
    expect(renderTotals({ ...matrix, provenance: { mode: "family-refresh", refreshedFamilies: ["f0"], baseGeneratedAt: "2026-11-01T00:00:00.000Z" } })).toContain("carried from the recorded full gate");
    const totals = renderTotals(matrix);
    expect(totals).toContain("26 cases");
    expect(totals).toContain("13 PASS / 13 FAIL");
    expect(totals).toContain("13 rejected, 0 unsupported, 0 unresolved");
    expect(totals).toContain("78/91");
    expect(() => validateMatrix({ ...fixture, families: fixture.families.slice(1) })).toThrow();
  });

  test("renders and checks the docs idempotently", async () => {
    const root = await tempRoot();
    try {
      expect(await syncBenchDocs(root, false)).toEqual(["bench/README.md", "docs/PHASE_MERGE_CHECKLIST.md"]);
      const readme = await readFile(path.join(root, "bench/README.md"), "utf8");
      expect(readme).toContain("family");
      expect(readme).not.toContain("stale");
      const checklist = await readFile(path.join(root, "docs/PHASE_MERGE_CHECKLIST.md"), "utf8");
      expect(checklist).toContain("26 cases");
      expect(await syncBenchDocs(root, true)).toEqual([]);
      await writeFile(path.join(root, "bench/matrix.json"), JSON.stringify({ ...fixture, generatedAt: "2026-11-24T00:00:00.000Z" }), "utf8");
      await expect(syncBenchDocs(root, true)).rejects.toThrow("stale");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("labels unverified rows and excludes their case counts from generated totals", () => {
    const observed = families.map((family) => ({ ...family, selfCheck: true }));
    const matrix = validateMatrix({ ...fixture, overall: "NOT_RUN", families: observed, unverifiedFamilies: ["f0"] });
    expect(renderMatrixTable(matrix)).toContain("f0           UNVERIFIED");
    const summary = renderTotals(matrix);
    expect(summary).toContain("24 cases");
    expect(summary).toContain("Totals exclude 1 unverified families");
  });
});
