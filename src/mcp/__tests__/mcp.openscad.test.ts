import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { meshBounds, readBinaryStl } from "@/lib/geometry/stl-mesh";

const SERVER = path.resolve(import.meta.dir, "..", "server.ts");
const SOURCE = "width = 10;\ndepth = 20;\nheight = 30;\n\ncube([width, depth, height]);\n";

let workspace: string;
let client: Client;

interface Envelope {
  success: boolean;
  status: string;
  result: Record<string, unknown> | null;
  artifacts?: Array<{ type: string; path?: string }>;
  evidence?: Array<{ id: string; status: string }>;
  errors: Array<{ code: string; message: string }>;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; envelope: Envelope }> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  expect(content[0].type).toBe("text");
  return {
    isError: result.isError === true,
    envelope: JSON.parse(content[0].text) as Envelope,
  };
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-mcp-"));
  client = new Client({ name: "agentscad-test-client", version: "1.0.0" });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, "--workspace", workspace, "--profile", "full"],
    env,
    stderr: "pipe",
  });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close();
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("AgentSCAD MCP server through a real client", () => {
  test("initializes and lists tools with input schemas", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("agentscad_capabilities");
    expect(names).toContain("cad_render");
    expect(names).toContain("cad_validate");
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
    }
    expect(tools.find((tool) => tool.name === "cad_inspect")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((tool) => tool.name === "cad_render")?.annotations?.destructiveHint).toBe(true);
  });

  test("capabilities reports what is implemented", async () => {
    const { envelope } = await callTool("agentscad_capabilities", {});
    expect(envelope.success).toBe(true);
    const report = envelope.result as { tools: Array<{ name: string; implemented: boolean }> };
    expect(report.tools.find((tool) => tool.name === "render")?.implemented).toBe(true);
    expect(report.tools.find((tool) => tool.name === "job.create")?.implemented).toBe(true);
    expect(report.tools.find((tool) => tool.name === "job.clarify")?.implemented).toBe(true);
  });

  test("renders a real STL and PNG from submitted source", async () => {
    const { isError, envelope } = await callTool("cad_render", {
      source: SOURCE,
      outputDirectory: "out",
    });
    expect(isError).toBe(false);
    expect(envelope.success).toBe(true);
    // Inline source is written next to the artifacts, so the set is scad + stl + png.
    expect(envelope.artifacts?.map((artifact) => artifact.type).sort()).toEqual(["png", "scad", "stl"]);
    const stl = await fs.readFile(path.join(workspace, "out", "model.stl"));
    const bounds = meshBounds(readBinaryStl(stl));
    expect(bounds.max).toEqual([10, 20, 30]);
  });

  test("inspects and validates the rendered mesh", async () => {
    const inspect = await callTool("cad_inspect", { stlPath: "out/model.stl" });
    expect(inspect.envelope.success).toBe(true);
    expect((inspect.envelope.result as { topology: { watertight: boolean } }).topology.watertight).toBe(true);

    const validate = await callTool("cad_validate", {
      stlPath: "out/model.stl",
      expectedBbox: [10, 20, 30],
    });
    expect(validate.envelope.success).toBe(true);
    expect(validate.envelope.evidence?.find((entry) => entry.id === "B001")?.status).toBe("PASS");
  });

  test("a measured failure is reported as evidence, not as a tool error", async () => {
    const { isError, envelope } = await callTool("cad_validate", {
      stlPath: "out/model.stl",
      expectedBbox: [1, 1, 1],
    });
    expect(isError).toBe(false);
    expect(envelope.success).toBe(true);
    expect(envelope.evidence?.find((entry) => entry.id === "B001")?.status).toBe("FAIL");
  });

  test("edits a parameter and the next render changes geometry", async () => {
    const edit = await callTool("cad_edit_parameters", {
      source: SOURCE,
      values: { width: 40 },
      outputPath: "wide.scad",
    });
    expect(edit.envelope.success).toBe(true);

    const render = await callTool("cad_render", {
      sourcePath: "wide.scad",
      outputDirectory: "wide",
      preview: false,
    });
    expect(render.envelope.success).toBe(true);
    const stl = await fs.readFile(path.join(workspace, "wide", "wide.stl"));
    expect(meshBounds(readBinaryStl(stl)).max).toEqual([40, 20, 30]);
  });

  test("a failing tool call returns isError with a structured error", async () => {
    const { isError, envelope } = await callTool("cad_render", { source: "cube([" });
    expect(isError).toBe(true);
    expect(envelope.errors[0].code).toBe("COMPILE_FAILED");
  });

  test("a workspace file is readable as a resource", async () => {
    const resource = await client.readResource({ uri: "agentscad://file/out/model.scad" });
    const contents = resource.contents as Array<{ text?: string }>;
    expect(contents[0].text).toContain("cube([width, depth, height])");
  });

  test("a resource outside the workspace is refused", async () => {
    await expect(
      client.readResource({ uri: "agentscad://file/../../etc/passwd" }),
    ).rejects.toThrow();
  });
});
