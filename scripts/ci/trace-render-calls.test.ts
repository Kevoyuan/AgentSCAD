import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatSummary,
  parseCallLog,
  summarizeCalls,
  type RenderCall,
} from "./trace-render-calls";

const scriptPath = path.join(import.meta.dir, "trace-render-calls.ts");

describe("parseCallLog", () => {
  test("reads rows and drops malformed lines", () => {
    const parsed = parseCallLog("120\t0\t7\n\nnot-a-number\t0\t1\n-5\t0\t1\n900\t2\t9\n");
    expect(parsed).toEqual<RenderCall[]>([
      { durationMs: 120, exitCode: 0, argCount: 7 },
      { durationMs: 900, exitCode: 2, argCount: 9 },
    ]);
  });

  test("returns an empty list for an empty log", () => {
    expect(parseCallLog("")).toEqual([]);
  });
});

describe("summarizeCalls", () => {
  const calls: RenderCall[] = [
    { durationMs: 100, exitCode: 0, argCount: 1 },
    { durationMs: 300, exitCode: 0, argCount: 1 },
    { durationMs: 600, exitCode: 1, argCount: 1 },
    { durationMs: 1500, exitCode: 0, argCount: 1 },
    { durationMs: 5000, exitCode: 0, argCount: 1 },
  ];

  test("reports totals, nearest-rank percentiles and failures", () => {
    const summary = summarizeCalls(calls);
    expect(summary.calls).toBe(5);
    expect(summary.totalMs).toBe(7500);
    expect(summary.meanMs).toBe(1500);
    expect(summary.p50Ms).toBe(600);
    expect(summary.p90Ms).toBe(5000);
    expect(summary.maxMs).toBe(5000);
    expect(summary.failedCalls).toBe(1);
  });

  test("buckets by duration without losing calls", () => {
    const summary = summarizeCalls(calls);
    expect(summary.buckets.map((bucket) => bucket.count)).toEqual([1, 1, 1, 1, 0, 1]);
    expect(summary.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(5);
  });

  test("handles an empty sample without dividing by zero", () => {
    const summary = summarizeCalls([]);
    expect(summary.calls).toBe(0);
    expect(summary.meanMs).toBe(0);
    expect(summary.maxMs).toBe(0);
    expect(formatSummary(summary)).toContain("no OpenSCAD invocations");
  });
});

describe("trace-render-calls end to end", () => {
  test("wraps every invocation, keeps exit codes and writes the summary", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    try {
      const fakeScad = path.join(workspace, "fake-openscad.sh");
      await writeFile(
        fakeScad,
        [
          "#!/usr/bin/env bash",
          'for arg in "$@"; do [ "$arg" = "fail" ] && exit 7; done',
          "sleep 0.05",
          "exit 0",
          "",
        ].join("\n"),
        "utf8"
      );
      await chmod(fakeScad, 0o755);

      const jsonPath = path.join(workspace, "calls.json");
      const inner = [
        'const first = Bun.spawnSync([process.env.OPENSCAD_BIN, "ok"]);',
        'const second = Bun.spawnSync([process.env.OPENSCAD_BIN, "fail"]);',
        "process.exit(first.success && second.exitCode === 7 ? 0 : 1);",
      ].join("\n");

      const proc = Bun.spawn(
        [process.execPath, scriptPath, "--json", jsonPath, "--", process.execPath, "-e", inner],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, OPENSCAD_BIN: fakeScad },
        }
      );
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(await proc.exited).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toContain("2 calls");
      expect(stdout).toContain("1 non-zero exits");

      const written = JSON.parse(await readFile(jsonPath, "utf8")) as {
        summary: { calls: number; failedCalls: number };
        calls: RenderCall[];
      };
      expect(written.summary.calls).toBe(2);
      expect(written.summary.failedCalls).toBe(1);
      expect(written.calls.map((call) => call.exitCode).sort()).toEqual([0, 7]);
      const successful = written.calls.find((call) => call.exitCode === 0);
      expect(successful?.durationMs).toBeGreaterThanOrEqual(40);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }, 30000);
});
