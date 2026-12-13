/**
 * Acceptance test B: one parameter change propagates through the SDK, the CLI
 * and the MCP server, and the resulting geometry is measured independently in
 * this test instead of being taken from the engine's own `inspect` output.
 *
 * The plate starts at width 40 mm and is rebuilt at width 60 mm once per
 * interface. Every STL is parsed here — binary records, triangle vertices,
 * min/max per axis — so a stale measurement cannot certify a new artifact. The
 * last test proves the evidence contract enforces that: the baseline evidence
 * carries the baseline artifact hash, not the rebuilt file's hash, and only a
 * fresh validation of the rebuild matches the new hash.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createAgentSCAD, unwrap, type AgentSCAD } from "@/sdk";
import type { AgentScadResponse } from "@/lib/core/contracts";
import type { UpdateParametersResult } from "@/lib/core/direct/parameters";
import type { RebuildResult, RenderResult } from "@/lib/core/direct/render";

const CLI = path.resolve(import.meta.dir, "../../../../cli/agentscad.ts");
const MCP_SERVER = path.resolve(import.meta.dir, "../../../../mcp/server.ts");

const MODEL = `// Parametric plate with one central through hole.

width = 40;
depth = 30;
thickness = 4;
hole_diameter = 8;

difference() {
  cube([width, depth, thickness], center = true);
  cylinder(h = thickness + 2, d = hole_diameter, center = true, $fn = 48);
}
`;

const START_WIDTH = 40;
const CHANGED_WIDTH = 60;
const DEPTH = 30;
const THICKNESS = 4;
const TOLERANCE_MM = 1e-3;
/** Two renders of the same source are allowed to differ only by float32 noise. */
const AGREEMENT_MM = 1e-6;

interface MeasuredBounds {
  min: number[];
  max: number[];
  extent: number[];
  triangles: number;
}

interface McpEnvelope {
  success: boolean;
  status: string;
  execution: { llmCalls: number };
  result: Record<string, unknown> | null;
  artifacts?: Array<{ type: string; path?: string; sha256?: string }>;
  evidence?: Array<{ id: string; status: string; provenance?: { artifactSha256?: string } }>;
  errors: Array<{ code: string; message: string }>;
}

let workspace: string;
let sdk: AgentSCAD;
let sdkStl: string;
let cliStl: string;
let mcpStl: string;
let baselineStl: string;
let baselineSha: string;
let baselineEvidenceSha: string | undefined;
let mcpClient: Client | null = null;

function sha256Of(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Measure a binary STL from its triangle vertices.
 *
 * Layout: 80-byte header, uint32 triangle count, then 50 bytes per triangle
 * (normal, three vertices, attribute). Normals are skipped on purpose; only the
 * vertex data can bound the mesh.
 */
function measureStl(buffer: Buffer): MeasuredBounds {
  if (buffer.length < 84) {
    throw new Error("STL is shorter than a binary STL header: " + buffer.length + " bytes");
  }
  const triangles = buffer.readUInt32LE(80);
  const expectedBytes = 84 + triangles * 50;
  if (triangles === 0 || buffer.length < expectedBytes) {
    throw new Error(
      "STL is not binary: " + triangles + " triangles need " + expectedBytes + " bytes, got " + buffer.length,
    );
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let triangle = 0; triangle < triangles; triangle += 1) {
    const record = 84 + triangle * 50;
    for (let vertex = 0; vertex < 3; vertex += 1) {
      const vertexOffset = record + 12 + vertex * 12;
      for (let axis = 0; axis < 3; axis += 1) {
        const value = buffer.readFloatLE(vertexOffset + axis * 4);
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
    }
  }
  return {
    min,
    max,
    extent: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    triangles,
  };
}

async function measureFile(relativePath: string): Promise<MeasuredBounds> {
  return measureStl(await fs.readFile(path.join(workspace, relativePath)));
}

/** The requested width, and the two dimensions the change must not touch. */
function expectRebuiltWidth(bounds: MeasuredBounds): void {
  expect(bounds.triangles).toBeGreaterThan(0);
  expect(Math.abs(bounds.extent[0] - CHANGED_WIDTH)).toBeLessThanOrEqual(TOLERANCE_MM);
  expect(Math.abs(bounds.extent[1] - DEPTH)).toBeLessThanOrEqual(TOLERANCE_MM);
  expect(Math.abs(bounds.extent[2] - THICKNESS)).toBeLessThanOrEqual(TOLERANCE_MM);
}

async function connectMcp(): Promise<Client> {
  if (mcpClient) return mcpClient;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  const client = new Client({ name: "agentscad-acceptance-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER, "--workspace", workspace, "--profile", "full"],
    env,
    stderr: "pipe",
  });
  await client.connect(transport);
  mcpClient = client;
  return client;
}

async function callMcpTool(name: string, args: Record<string, unknown>): Promise<McpEnvelope> {
  const client = await connectMcp();
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError === true).toBe(false);
  const content = result.content as Array<{ type: string; text: string }>;
  expect(content[0]?.type).toBe("text");
  return JSON.parse(content[0].text) as McpEnvelope;
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-parameter-"));
  await fs.writeFile(path.join(workspace, "plate.scad"), MODEL, "utf8");
  sdk = createAgentSCAD({ workspace });
});

afterAll(async () => {
  if (mcpClient) await mcpClient.close();
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
});

describe("parameter change propagation across the SDK, the CLI and MCP", () => {
  test("records the width-40 baseline and its own evidence", async () => {
    const response = await sdk.render({ sourcePath: "plate.scad", outputDirectory: "baseline", preview: false });
    expect(response.success).toBe(true);
    expect(response.execution.llmCalls).toBe(0);
    baselineStl = unwrap<RenderResult>(response).stlPath;

    const measured = await measureFile(baselineStl);
    expect(Math.abs(measured.extent[0] - START_WIDTH)).toBeLessThanOrEqual(TOLERANCE_MM);
    expect(Math.abs(measured.extent[1] - DEPTH)).toBeLessThanOrEqual(TOLERANCE_MM);
    expect(Math.abs(measured.extent[2] - THICKNESS)).toBeLessThanOrEqual(TOLERANCE_MM);

    baselineSha = sha256Of(await fs.readFile(path.join(workspace, baselineStl)));

    const validation = await sdk.validate({ stlPath: baselineStl, expectedBbox: [START_WIDTH, DEPTH, THICKNESS] });
    expect(validation.success).toBe(true);
    const entry = validation.evidence.find((item) => item.id === "B001");
    expect(entry?.status).toBe("PASS");
    expect(entry?.provenance?.artifactSha256).toBe(baselineSha);
    expect(typeof entry?.scope).toBe("string");
    baselineEvidenceSha = entry?.provenance?.artifactSha256;
  });

  test("propagates width 60 through the SDK update and rebuild", async () => {
    const update = await sdk.updateParameters({
      sourcePath: "plate.scad",
      values: { width: CHANGED_WIDTH },
      outputPath: "sdk-plate.scad",
    });
    expect(update.success).toBe(true);
    const updated = unwrap<UpdateParametersResult>(update);
    expect(updated.path).toBe("sdk-plate.scad");
    expect(updated.changed).toEqual([{ name: "width", previous: "40", next: "60" }]);
    expect(await fs.readFile(path.join(workspace, "sdk-plate.scad"), "utf8")).toContain("width = 60;");

    const rebuild = await sdk.rebuild({
      sourcePath: "sdk-plate.scad",
      outputDirectory: "sdk",
      basename: "plate",
      preview: false,
    });
    expect(rebuild.success).toBe(true);
    expect(rebuild.execution.llmCalls).toBe(0);
    sdkStl = unwrap<RebuildResult>(rebuild).stlPath;
    expect(sdkStl).toBe("sdk/plate.stl");
    expectRebuiltWidth(await measureFile(sdkStl));
  });

  test("propagates width 60 through the CLI edit and rebuild", async () => {
    const edit = spawnSync(
      process.execPath,
      [CLI, "edit", "plate.scad", "--set", "width=" + CHANGED_WIDTH, "--out", "cli-plate.scad", "--json", "--workspace", workspace],
      { cwd: workspace, encoding: "utf8", timeout: 45_000 },
    );
    expect(edit.stderr ?? "").not.toContain("SyntaxError");
    expect(edit.status).toBe(0);
    const edited = JSON.parse(edit.stdout ?? "") as AgentScadResponse<UpdateParametersResult>;
    expect(edited.success).toBe(true);
    expect((edited.result as UpdateParametersResult).path).toBe("cli-plate.scad");

    const rebuild = spawnSync(
      process.execPath,
      [
        CLI,
        "rebuild",
        "cli-plate.scad",
        "--set",
        "width=" + CHANGED_WIDTH,
        "--out",
        "cli",
        "--name",
        "plate",
        "--no-preview",
        "--json",
        "--workspace",
        workspace,
      ],
      { cwd: workspace, encoding: "utf8", timeout: 45_000 },
    );
    expect(rebuild.stderr ?? "").not.toContain("SyntaxError");
    expect(rebuild.status).toBe(0);
    const payload = JSON.parse(rebuild.stdout ?? "") as AgentScadResponse<RebuildResult>;
    expect(payload.success).toBe(true);
    expect(payload.execution.llmCalls).toBe(0);
    const rebuilt = payload.result as RebuildResult;
    expect(rebuilt.appliedParameters).toEqual({ width: CHANGED_WIDTH });
    cliStl = rebuilt.stlPath;
    expect(cliStl).toBe("cli/plate.stl");
    expectRebuiltWidth(await measureFile(cliStl));
  });

  test("propagates width 60 through the MCP server", async () => {
    const edit = await callMcpTool("cad_edit_parameters", {
      sourcePath: "plate.scad",
      values: { width: CHANGED_WIDTH },
      outputPath: "mcp-plate.scad",
    });
    expect(edit.success).toBe(true);
    expect(edit.execution.llmCalls).toBe(0);
    expect(edit.artifacts?.some((artifact) => artifact.type === "scad")).toBe(true);

    const rebuild = await callMcpTool("cad_rebuild", {
      sourcePath: "mcp-plate.scad",
      outputDirectory: "mcp",
      basename: "plate",
      preview: false,
    });
    expect(rebuild.success).toBe(true);
    expect(rebuild.execution.llmCalls).toBe(0);
    const rebuilt = rebuild.result as unknown as RebuildResult;
    expect(rebuilt.appliedParameters).toEqual({});
    mcpStl = rebuilt.stlPath;
    expect(mcpStl).toBe("mcp/plate.stl");
    expectRebuiltWidth(await measureFile(mcpStl));
  });

  test("the three interfaces agree on the measured geometry", async () => {
    const viaSdk = await measureFile(sdkStl);
    const viaCli = await measureFile(cliStl);
    const viaMcp = await measureFile(mcpStl);

    for (let axis = 0; axis < 3; axis += 1) {
      expect(Math.abs(viaSdk.extent[axis] - viaCli.extent[axis])).toBeLessThanOrEqual(AGREEMENT_MM);
      expect(Math.abs(viaSdk.extent[axis] - viaMcp.extent[axis])).toBeLessThanOrEqual(AGREEMENT_MM);
      expect(Math.abs(viaSdk.min[axis] - viaCli.min[axis])).toBeLessThanOrEqual(AGREEMENT_MM);
      expect(Math.abs(viaSdk.min[axis] - viaMcp.min[axis])).toBeLessThanOrEqual(AGREEMENT_MM);
      expect(Math.abs(viaSdk.max[axis] - viaCli.max[axis])).toBeLessThanOrEqual(AGREEMENT_MM);
      expect(Math.abs(viaSdk.max[axis] - viaMcp.max[axis])).toBeLessThanOrEqual(AGREEMENT_MM);
    }

    // The baseline really was narrower: the change is visible in the mesh, not
    // only in the parameter text.
    const baseline = await measureFile(baselineStl);
    expect(Math.abs(baseline.extent[0] - START_WIDTH)).toBeLessThanOrEqual(TOLERANCE_MM);
    expect(viaSdk.extent[0] - baseline.extent[0]).toBeCloseTo(CHANGED_WIDTH - START_WIDTH, 3);
  });

  test("baseline evidence does not certify the rebuilt artifact", async () => {
    const rebuiltSha = sha256Of(await fs.readFile(path.join(workspace, sdkStl)));
    expect(baselineSha).toBe(sha256Of(await fs.readFile(path.join(workspace, baselineStl))));
    expect(baselineSha).not.toBe(rebuiltSha);
    expect(baselineEvidenceSha).toBe(baselineSha);
    expect(baselineEvidenceSha).not.toBe(rebuiltSha);

    // Re-validating the rebuild produces evidence bound to the new bytes.
    const fresh = await sdk.validate({ stlPath: sdkStl, expectedBbox: [CHANGED_WIDTH, DEPTH, THICKNESS] });
    expect(fresh.success).toBe(true);
    const freshEntry = fresh.evidence.find((item) => item.id === "B001");
    expect(freshEntry?.status).toBe("PASS");
    expect(freshEntry?.provenance?.artifactSha256).toBe(rebuiltSha);
    expect(freshEntry?.provenance?.artifactSha256).not.toBe(baselineEvidenceSha);

    // The baseline requirement does not describe the rebuild either.
    const stale = await sdk.validate({ stlPath: sdkStl, expectedBbox: [START_WIDTH, DEPTH, THICKNESS] });
    expect(stale.success).toBe(true);
    expect(stale.evidence.find((item) => item.id === "B001")?.status).toBe("FAIL");
  });
});
