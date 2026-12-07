import { expect, test } from "bun:test";
import { compareBenchReports, stripVolatile } from "./compare-bench-reports";

const report = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: "assembly-bench.report.v1",
  createdAt: "2026-12-07T00:00:00.000Z",
  cases: [
    {
      taskId: "piston-bore-45",
      submission: "reference",
      status: "PASS",
      timingsMs: { render: 100, motion: 200 },
      measurements: {
        parts: [{ partId: "barrel", sha256: "a".repeat(64), triangleCount: 508, volumeMm3: 3365.053 }],
      },
      results: [{ id: "distinct-exported-parts", status: "PASS", required: true }],
    },
  ],
  ...overrides,
});

test("ignores timestamps, timings and raw STL hashes", () => {
  const left = report();
  const right = report({
    createdAt: "2026-12-07T01:00:00.000Z",
    cases: [
      {
        ...report().cases[0],
        timingsMs: { render: 999, motion: 1 },
        measurements: {
          parts: [{ partId: "barrel", sha256: "b".repeat(64), triangleCount: 508, volumeMm3: 3365.053 }],
        },
      },
    ],
  });
  expect(compareBenchReports(left, right)).toBeNull();
});

test("reports a status or measurement change", () => {
  const left = report();
  const right = report({
    cases: [
      {
        ...report().cases[0],
        status: "FAIL",
      },
    ],
  });
  expect(compareBenchReports(left, right)).toContain("Reports differ");
});

test("strips volatile fields at every depth without reordering arrays", () => {
  const value = stripVolatile({
    createdAt: "x",
    nested: [{ sha256: "a", keep: 1 }, { createdAt: "y", keep: 2 }],
  });
  expect(value).toEqual({ nested: [{ keep: 1 }, { keep: 2 }] });
});
