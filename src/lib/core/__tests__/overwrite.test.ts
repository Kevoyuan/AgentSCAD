import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { exitCodeForResponse, type AgentScadResponse } from "@/lib/core/contracts";
import { runOperation } from "@/lib/core/run-operation";
import { createAgentSCAD } from "@/sdk";

/**
 * Overwrite protection for the three operations that write an artifact set into
 * an output directory: render, rebuild and drawing.extrude.
 *
 * Every check runs before the renderer starts, so a refused operation must leave
 * the workspace byte-for-byte unchanged. The refusal needs no OpenSCAD, which is
 * why these are unit tests: an authorised run is covered by the openscad suites.
 */

const CLI = path.resolve(import.meta.dir, "..", "..", "..", "cli", "agentscad.ts");
const MCP_SERVER = path.resolve(import.meta.dir, "..", "..", "..", "mcp", "server.ts");
const SOURCE = "width = 10;\ndepth = 20;\ncube([width, depth, 5]);\n";
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="10mm" viewBox="0 0 20 10">' +
  '<rect x="0" y="0" width="20" height="10" fill="black"/></svg>';
const SENTINEL = "previous artifact that must survive";

let workspace: string;

function firstError(response: AgentScadResponse<unknown>): { code: string; stage: string } | undefined {
  return response.errors[0];
}

async function seed(relative: string, contents = SENTINEL): Promise<string> {
  const target = path.join(workspace, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents, "utf8");
  return target;
}

async function readIfPresent(relative: string): Promise<string | null> {
  return fs.readFile(path.join(workspace, relative), "utf8").catch(() => null);
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-overwrite-"));
  await fs.writeFile(path.join(workspace, "model.scad"), SOURCE, "utf8");
  await fs.writeFile(path.join(workspace, "outline.svg"), SVG, "utf8");
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("render", () => {
  test("refuses to replace an existing STL and writes nothing", async () => {
    await seed("out/model.stl");
    const response = await runOperation("render", { sourcePath: "model.scad", outputDirectory: "out" }, { workspace });
    expect(response.success).toBe(false);
    expect(firstError(response)?.code).toBe("CONFLICT");
    expect(firstError(response)?.stage).toBe("render");
    expect(exitCodeForResponse(response)).toBe(1);
    expect(await readIfPresent("out/model.stl")).toBe(SENTINEL);
    // The refusal happens before the renderer runs, so no preview appeared either.
    expect(await readIfPresent("out/model.png")).toBeNull();
  });

  test("refuses an existing preview even when the STL is absent", async () => {
    await seed("png-only/model.png");
    const response = await runOperation("render", { sourcePath: "model.scad", outputDirectory: "png-only" }, { workspace });
    expect(firstError(response)?.code).toBe("CONFLICT");
    expect(await readIfPresent("png-only/model.png")).toBe(SENTINEL);
    expect(await readIfPresent("png-only/model.stl")).toBeNull();
  });

  test("refuses to replace the source copy written for inline source", async () => {
    await seed("inline/model.scad");
    const response = await runOperation("render", { source: SOURCE, outputDirectory: "inline" }, { workspace });
    expect(firstError(response)?.code).toBe("CONFLICT");
    expect(await readIfPresent("inline/model.scad")).toBe(SENTINEL);
  });

  test("--no-preview only protects the artifacts that are actually written", async () => {
    await seed("no-preview/model.png");
    const response = await runOperation(
      "render",
      { sourcePath: "model.scad", outputDirectory: "no-preview", preview: false },
      { workspace },
    );
    expect(firstError(response)?.code).not.toBe("CONFLICT");
  });

  test("overwrite: true authorises the replacement", async () => {
    await seed("authorised/model.stl");
    const response = await runOperation(
      "render",
      { sourcePath: "model.scad", outputDirectory: "authorised", overwrite: true },
      { workspace },
    );
    // The outcome now depends on the renderer, never on the overwrite guard.
    expect(firstError(response)?.code).not.toBe("CONFLICT");
  });
});

describe("rebuild", () => {
  test("refuses to replace an existing artifact set", async () => {
    await seed("rebuilt/model.scad");
    const response = await runOperation(
      "rebuild",
      { sourcePath: "model.scad", values: { width: 40 }, outputDirectory: "rebuilt" },
      { workspace },
    );
    expect(firstError(response)?.code).toBe("CONFLICT");
    expect(await readIfPresent("rebuilt/model.scad")).toBe(SENTINEL);
    expect(await readIfPresent("rebuilt/model.stl")).toBeNull();
  });

  test("overwrite: true authorises the replacement", async () => {
    await seed("rebuilt-ok/model.scad");
    const response = await runOperation(
      "rebuild",
      { sourcePath: "model.scad", values: { width: 40 }, outputDirectory: "rebuilt-ok", overwrite: true },
      { workspace },
    );
    expect(firstError(response)?.code).not.toBe("CONFLICT");
  });
});

describe("drawing.extrude", () => {
  test("refuses to replace an existing extrusion", async () => {
    await seed("drawing/outline.stl");
    const response = await runOperation(
      "drawing.extrude",
      { path: "outline.svg", heightMm: 5, outputDirectory: "drawing" },
      { workspace },
    );
    expect(firstError(response)?.code).toBe("CONFLICT");
    expect(firstError(response)?.stage).toBe("drawing");
    expect(await readIfPresent("drawing/outline.stl")).toBe(SENTINEL);
    expect(await readIfPresent("drawing/outline.scad")).toBeNull();
  });

  test("overwrite: true authorises the replacement", async () => {
    await seed("drawing-ok/outline.stl");
    const response = await runOperation(
      "drawing.extrude",
      { path: "outline.svg", heightMm: 5, outputDirectory: "drawing-ok", overwrite: true },
      { workspace },
    );
    expect(firstError(response)?.code).not.toBe("CONFLICT");
  });
});

describe("the same guard through every interface", () => {
  test("the SDK refuses and reports the conflict", async () => {
    await seed("sdk/model.stl");
    const cad = createAgentSCAD({ workspace });
    const response = await cad.render({ sourcePath: "model.scad", outputDirectory: "sdk" });
    expect(response.errors[0]?.code).toBe("CONFLICT");
    expect(await readIfPresent("sdk/model.stl")).toBe(SENTINEL);
  });

  test("the CLI exits 1 with one JSON document and --overwrite authorises it", async () => {
    await seed("cli/model.stl");
    const run = (extra: string[]) =>
      spawnSync(process.execPath, [CLI, "render", "model.scad", "--out", "cli", "--json", "--workspace", workspace, ...extra], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          AGENTSCAD_OPENSCAD_BACKEND: process.env.AGENTSCAD_TEST_CLI_BACKEND ?? process.env.AGENTSCAD_OPENSCAD_BACKEND,
        },
        encoding: "utf8",
      });
    const refused = run([]);
    expect(refused.status).toBe(1);
    const payload = JSON.parse(refused.stdout ?? "{}") as AgentScadResponse<unknown>;
    expect(payload.errors[0]?.code).toBe("CONFLICT");
    expect(await readIfPresent("cli/model.stl")).toBe(SENTINEL);

    const authorised = run(["--overwrite"]);
    const allowed = JSON.parse(authorised.stdout ?? "{}") as AgentScadResponse<unknown>;
    expect(allowed.errors?.[0]?.code).not.toBe("CONFLICT");
    expect(allowed.success).toBe(true);
  });

  test("the MCP tool refuses and reports the conflict", async () => {
    await seed("mcp/model.stl");
    const client = new Client({ name: "agentscad-overwrite-test", version: "1.0.0" });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [MCP_SERVER, "--workspace", workspace, "--profile", "modeling"],
        env,
        stderr: "pipe",
      }),
    );
    try {
      const result = await client.callTool({
        name: "cad_render",
        arguments: { sourcePath: "model.scad", outputDirectory: "mcp" },
      });
      expect(result.isError).toBe(true);
      const content = result.content as Array<{ type: string; text: string }>;
      const envelope = JSON.parse(content[0].text) as AgentScadResponse<unknown>;
      expect(envelope.errors[0]?.code).toBe("CONFLICT");
      expect(await readIfPresent("mcp/model.stl")).toBe(SENTINEL);
    } finally {
      await client.close();
    }
  });
});
