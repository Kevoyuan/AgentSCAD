#!/usr/bin/env bun
/**
 * Deterministic measurement harness for AgentSCAD agent-native execution (M0 vs final).
 *
 * Uses only ordinary civilian mechanical fixtures (mounting plate, spacer, bracket,
 * invalid dimension candidate, and malformed OpenSCAD source). Measures:
 * - External tool call counts
 * - Serialized input and result UTF-8 bytes (never fabricated token counts)
 * - MCP tools/list serialized bytes and tool counts per profile
 * - Cold elapsed time and >=5 warm repetitions (median, min, max)
 * - Backend invocations and honest evidence statuses
 *
 * No paid model calls, no network access, no mock renderer claims.
 */
import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { boxStl, mergeStl, tubeStl } from "@/lib/geometry/__tests__/solids";
import { compactResponse } from "@/lib/core/contracts";
import { runOperation } from "@/lib/core/run-operation";
import { createAgentScadMcpServer } from "@/mcp/tools";

interface TimingStats {
  coldMs: number;
  warmRunsMs: number[];
  warmMedianMs: number;
  warmMinMs: number;
  warmMaxMs: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function gitRevision(): string {
  try {
    return execSync("git rev-parse --short=12 HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function measureRepeated<T>(
  warmupCount: number,
  fn: () => Promise<T>,
): Promise<{ first: T; stats: TimingStats }> {
  const t0 = performance.now();
  const first = await fn();
  const coldMs = Number((performance.now() - t0).toFixed(3));
  const warmRunsMs: number[] = [];
  for (let i = 0; i < warmupCount; i += 1) {
    const start = performance.now();
    await fn();
    warmRunsMs.push(Number((performance.now() - start).toFixed(3)));
  }
  return {
    first,
    stats: {
      coldMs,
      warmRunsMs,
      warmMedianMs: Number(median(warmRunsMs).toFixed(3)),
      warmMinMs: Math.min(...warmRunsMs),
      warmMaxMs: Math.max(...warmRunsMs),
    },
  };
}

function bracketStl(): Buffer {
  // Simple L-bracket: base plate 40x30x5 + vertical web 40x5x25 overlapping cleanly on face?
  // Two disjoint boxes with 0.01mm gap? Keep as clean two-part shell for deterministic synthetic measurement,
  // explicitly documented as synthetic non-unioned STL when OpenSCAD is unavailable.
  return mergeStl(boxStl([0, 0, 0], [40, 30, 5]), boxStl([0, 0, 5], [40, 5, 30]));
}

async function measureMcpProfiles(workspace: string, profileNames: string[]) {
  const results: Array<{
    profile: string;
    toolCount: number;
    toolNames: string[];
    toolsListBytes: number;
    error?: string;
  }> = [];
  for (const profile of profileNames) {
    try {
      const server = await createAgentScadMcpServer({ profile, workspace, resources: false });
      const client = new Client({ name: "agent-native-measure", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      try {
        const listed = await client.listTools();
        const toolsListBytes = bytesOf(listed);
        results.push({
          profile,
          toolCount: listed.tools.length,
          toolNames: listed.tools.map((t) => t.name),
          toolsListBytes,
        });
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    } catch (error) {
      results.push({
        profile,
        toolCount: 0,
        toolNames: [],
        toolsListBytes: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

const PLATE_SCAD = "width = 60;\ndepth = 40;\nthickness = 5;\ncube([width, depth, thickness]);\n";
const SPACER_SCAD = "od = 20;\nid = 10;\nh = 8;\ndifference() { cylinder(d=od, h=h, $fn=32); translate([0,0,-1]) cylinder(d=id, h=h+2, $fn=32); }\n";
const MALFORMED_SCAD = "cube([10, 20;\n";

async function main() {
  const reps = 5;
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-m0-"));
  try {
    await fs.writeFile(path.join(workspace, "mounting-plate.stl"), boxStl([0, 0, 0], [60, 40, 5]));
    await fs.writeFile(path.join(workspace, "mounting-plate.scad"), PLATE_SCAD);
    await fs.writeFile(path.join(workspace, "spacer.stl"), tubeStl({ outerRadius: 10, innerRadius: 5, height: 8, segments: 32 }));
    await fs.writeFile(path.join(workspace, "spacer.scad"), SPACER_SCAD);
    await fs.writeFile(path.join(workspace, "bracket.stl"), bracketStl());
    await fs.writeFile(path.join(workspace, "malformed.scad"), MALFORMED_SCAD);

    const workflows: Record<string, unknown> = {};

    // 1. Existing multi-call parameter edit + inspect + validate workflow on mounting-plate
    const plateInspectInput = { stlPath: "mounting-plate.stl" };
    const plateValidateInput = { stlPath: "mounting-plate.stl", expectedBbox: [60, 40, 5] };
    const plateEditInput = { sourcePath: "mounting-plate.scad", values: { width: 80 } };
    const plateExtractInput = { sourcePath: "mounting-plate.scad" };

    const multiCall = await measureRepeated(reps, async () => {
      const r1 = compactResponse(await runOperation("parameters.extract", plateExtractInput, { workspace }));
      const r2 = compactResponse(await runOperation("parameters.update", plateEditInput, { workspace }));
      const r3 = compactResponse(await runOperation("inspect", plateInspectInput, { workspace }));
      const r4 = compactResponse(await runOperation("validate", plateValidateInput, { workspace }));
      return { r1, r2, r3, r4 };
    });
    workflows["mounting-plate:multi-call-no-render"] = {
      toolCalls: 4,
      note: "parameters.extract + parameters.update + inspect + validate (existing STL; OpenSCAD render unavailable on host)",
      inputBytes: bytesOf(plateExtractInput) + bytesOf(plateEditInput) + bytesOf(plateInspectInput) + bytesOf(plateValidateInput),
      resultBytes: bytesOf(multiCall.first.r1) + bytesOf(multiCall.first.r2) + bytesOf(multiCall.first.r3) + bytesOf(multiCall.first.r4),
      timing: multiCall.stats,
      backendInvocations: 0,
      evidenceStatuses: multiCall.first.r4.evidence.map((e) => ({ id: e.id, status: e.status })),
    };

    // 2. Spacer validate (genus=1 through-hole)
    const spacerInput = { stlPath: "spacer.stl", expectedBbox: [20, 20, 8], expectedThroughHoles: 1 };
    const spacerRun = await measureRepeated(reps, async () =>
      compactResponse(await runOperation("validate", spacerInput, { workspace })),
    );
    workflows["spacer:validate"] = {
      toolCalls: 1,
      inputBytes: bytesOf(spacerInput),
      resultBytes: bytesOf(spacerRun.first),
      timing: spacerRun.stats,
      backendInvocations: 0,
      evidenceStatuses: spacerRun.first.evidence.map((e) => ({ id: e.id, status: e.status })),
    };

    // 3. Bracket inspect + validate (two shells in synthetic fixture)
    const bracketInput = { stlPath: "bracket.stl", allowMultipleComponents: true, expectedBbox: [40, 30, 30] };
    const bracketRun = await measureRepeated(reps, async () =>
      compactResponse(await runOperation("validate", bracketInput, { workspace })),
    );
    workflows["bracket:validate-synthetic-multibox"] = {
      toolCalls: 1,
      note: "Synthetic two-box L-bracket fixture (non-unioned); tests component handling honestly.",
      inputBytes: bytesOf(bracketInput),
      resultBytes: bytesOf(bracketRun.first),
      timing: bracketRun.stats,
      backendInvocations: 0,
      evidenceStatuses: bracketRun.first.evidence.map((e) => ({ id: e.id, status: e.status })),
    };

    // 4. Invalid dimension candidate on mounting-plate
    const invalidInput = { stlPath: "mounting-plate.stl", expectedBbox: [100, 40, 5] };
    const invalidRun = await measureRepeated(reps, async () =>
      compactResponse(await runOperation("validate", invalidInput, { workspace })),
    );
    workflows["mounting-plate:invalid-dimension"] = {
      toolCalls: 1,
      inputBytes: bytesOf(invalidInput),
      resultBytes: bytesOf(invalidRun.first),
      timing: invalidRun.stats,
      backendInvocations: 0,
      success: invalidRun.first.success,
      evidenceStatuses: invalidRun.first.evidence.map((e) => ({ id: e.id, status: e.status })),
    };

    // 5. Real compile call on malformed.scad (honest missing backend vs compile failure)
    const compileInput = { sourcePath: "malformed.scad" };
    const compileRun = compactResponse(await runOperation("compile", compileInput, { workspace }));
    workflows["malformed-scad:compile"] = {
      toolCalls: 1,
      inputBytes: bytesOf(compileInput),
      resultBytes: bytesOf(compileRun),
      success: compileRun.success,
      status: compileRun.status,
      errorCode: compileRun.errors?.[0]?.code ?? null,
      note: "No OpenSCAD native binary or WASM runtime installed on host; failure preserved honestly.",
    };

    // 6. Optional model.eval check if registered in this revision
    const evalInput = {
      sourcePath: "mounting-plate.scad",
      units: "mm",
      values: { width: 80 },
      constraints: { expectedBbox: [80, 40, 5] },
      outputs: ["stl"],
    };
    const evalRun = compactResponse(await runOperation("model.eval", evalInput, { workspace }));
    workflows["model-eval:probe"] = {
      implemented: evalRun.errors?.[0]?.code !== "INVALID_ARGUMENTS",
      inputBytes: bytesOf(evalInput),
      resultBytes: bytesOf(evalRun),
      errorCode: evalRun.errors?.[0]?.code ?? null,
      status: evalRun.status,
    };

    const profileList = ["core", "modeling", "modeling-compact", "verification", "cad-import", "cad-import-thin", "full"];
    const mcpProfiles = await measureMcpProfiles(workspace, profileList);

    const report = {
      measuredAt: new Date().toISOString(),
      revision: gitRevision(),
      machine: {
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
        cpu: os.cpus()[0]?.model ?? "unknown",
        cpuCount: os.cpus().length,
        memoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        bunVersion: Bun.version,
      },
      tokenizer: "none (UTF-8 bytes measured; no local tokenizer invoked)",
      repetitions: { cold: 1, warm: reps },
      workflows,
      mcpProfiles,
    };

    const outIndex = process.argv.indexOf("--out");
    const json = JSON.stringify(report, null, 2) + "\n";
    if (outIndex >= 0 && process.argv[outIndex + 1]) {
      await fs.writeFile(process.argv[outIndex + 1], json, "utf8");
      console.error(`wrote ${process.argv[outIndex + 1]}`);
    } else {
      process.stdout.write(json);
    }
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
