#!/usr/bin/env bun
/**
 * Record every OpenSCAD subprocess a command starts, then summarise the cost.
 *
 * This answers "is the wall clock inside the renderer or inside our code?" with
 * a measurement instead of an assumption. It works by pointing `OPENSCAD_BIN`
 * at a generated wrapper that times the real binary and appends one TSV row per
 * invocation to a log. The traced command is unchanged and inherits stdio, so
 * the only added cost is one Bun process boot per render (roughly 10 ms).
 *
 * Usage:
 *   bun scripts/ci/trace-render-calls.ts -- bun run bench:assembly:check
 *   bun scripts/ci/trace-render-calls.ts --json /tmp/calls.json -- bun run bench:gear:check
 *
 * The trace is a measurement tool, not a gate. It reports durations; it does
 * not decide whether a duration is acceptable.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface RenderCall {
  durationMs: number;
  exitCode: number;
  argCount: number;
}

export interface RenderCallSummary {
  calls: number;
  totalMs: number;
  meanMs: number;
  p50Ms: number;
  p90Ms: number;
  maxMs: number;
  failedCalls: number;
  buckets: Array<{ label: string; count: number }>;
}

const BUCKETS: Array<{ label: string; underMs: number }> = [
  { label: "<250ms", underMs: 250 },
  { label: "250-500ms", underMs: 500 },
  { label: "500ms-1s", underMs: 1000 },
  { label: "1-2s", underMs: 2000 },
  { label: "2-4s", underMs: 4000 },
  { label: ">4s", underMs: Number.POSITIVE_INFINITY },
];

/** Parse the wrapper's TSV log. Malformed rows are dropped, not guessed at. */
export function parseCallLog(text: string): RenderCall[] {
  const calls: RenderCall[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [duration, exit, args] = line.split("\t");
    const durationMs = Number(duration);
    if (!Number.isFinite(durationMs) || durationMs < 0) continue;
    calls.push({
      durationMs,
      exitCode: Number(exit),
      argCount: Number(args),
    });
  }
  return calls;
}

/** Nearest-rank percentile. Returns 0 for an empty sample. */
function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(fraction * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
}

export function summarizeCalls(calls: RenderCall[]): RenderCallSummary {
  const durations = calls.map((call) => call.durationMs).sort((a, b) => a - b);
  const totalMs = durations.reduce((sum, value) => sum + value, 0);
  const buckets = BUCKETS.map((bucket) => ({ label: bucket.label, count: 0 }));
  for (const value of durations) {
    const index = BUCKETS.findIndex((bucket) => value < bucket.underMs);
    buckets[index === -1 ? BUCKETS.length - 1 : index].count += 1;
  }
  return {
    calls: durations.length,
    totalMs,
    meanMs: durations.length === 0 ? 0 : totalMs / durations.length,
    p50Ms: percentile(durations, 0.5),
    p90Ms: percentile(durations, 0.9),
    maxMs: durations.length === 0 ? 0 : durations[durations.length - 1],
    failedCalls: calls.filter((call) => call.exitCode !== 0).length,
    buckets,
  };
}

export function formatSummary(summary: RenderCallSummary): string {
  if (summary.calls === 0) {
    return "render call trace: no OpenSCAD invocations were recorded.";
  }
  const seconds = (summary.totalMs / 1000).toFixed(1);
  const histogram = summary.buckets
    .filter((bucket) => bucket.count > 0)
    .map((bucket) => `${bucket.count} ${bucket.label}`)
    .join(" | ");
  const failures =
    summary.failedCalls === 0
      ? "0 non-zero exits"
      : `${summary.failedCalls} non-zero exits`;
  return [
    `render call trace: ${summary.calls} calls, ${seconds}s inside OpenSCAD, ` +
      `mean ${summary.meanMs.toFixed(0)}ms, p50 ${summary.p50Ms.toFixed(0)}ms, ` +
      `p90 ${summary.p90Ms.toFixed(0)}ms, max ${summary.maxMs.toFixed(0)}ms`,
    `  ${histogram}`,
    `  ${failures}`,
  ].join("\n");
}

const WRAPPER_SOURCE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const logPath = process.env.OPENSCAD_TRACE_LOG;
const realBin = process.env.OPENSCAD_REAL_BIN;
if (!logPath || !realBin) {
  process.stderr.write("openscad trace wrapper: OPENSCAD_TRACE_LOG and OPENSCAD_REAL_BIN are required\\n");
  process.exit(70);
}
const started = performance.now();
const args = process.argv.slice(2);
const child = spawn(realBin, args, { stdio: "inherit" });
const record = (code: number) => {
  const elapsed = Math.round(performance.now() - started);
  appendFileSync(logPath, elapsed + "\\t" + code + "\\t" + args.length + "\\n");
};
child.on("error", () => {
  record(127);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  record(code ?? 1);
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
`;

function parseArgs(argv: string[]): { command: string[]; jsonPath: string | null } {
  const separator = argv.indexOf("--");
  if (separator < 0) {
    throw new Error(
      "usage: bun scripts/ci/trace-render-calls.ts [--json <path>] -- <command...>"
    );
  }
  const own = argv.slice(0, separator);
  const command = argv.slice(separator + 1);
  if (command.length === 0) throw new Error("no command given after --");
  const jsonIndex = own.indexOf("--json");
  let jsonPath: string | null = null;
  if (jsonIndex >= 0) {
    const value = own[jsonIndex + 1];
    if (!value) throw new Error("--json requires a path");
    jsonPath = value;
  }
  return { command, jsonPath };
}

async function main(): Promise<number> {
  const { command, jsonPath } = parseArgs(process.argv.slice(2));
  const workspace = mkdtempSync(path.join(tmpdir(), "agentscad-render-trace-"));
  const wrapperPath = path.join(workspace, "openscad-trace");
  const logPath = path.join(workspace, "calls.tsv");
  writeFileSync(wrapperPath, WRAPPER_SOURCE, "utf8");
  chmodSync(wrapperPath, 0o755);
  writeFileSync(logPath, "", "utf8");

  const realBin = process.env.OPENSCAD_BIN || "openscad";
  if (realBin === wrapperPath) {
    throw new Error("OPENSCAD_BIN already points at a trace wrapper; unset it first");
  }
  const child = Bun.spawn(command, {
    stdio: ["inherit", "inherit", "inherit"],
    env: {
      ...process.env,
      OPENSCAD_BIN: wrapperPath,
      OPENSCAD_REAL_BIN: realBin,
      OPENSCAD_TRACE_LOG: logPath,
    },
  });
  const exitCode = await child.exited;

  const calls = parseCallLog(readFileSync(logPath, "utf8"));
  const summary = summarizeCalls(calls);
  console.log("");
  console.log(`traced command: ${command.join(" ")}`);
  console.log(`real OpenSCAD binary: ${realBin}`);
  console.log(formatSummary(summary));
  if (jsonPath) {
    writeFileSync(
      jsonPath,
      JSON.stringify({ command, realBinary: realBin, summary, calls }, null, 2),
      "utf8"
    );
    console.log(`  raw calls written to ${jsonPath}`);
  }
  rmSync(workspace, { recursive: true, force: true });
  return exitCode;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
