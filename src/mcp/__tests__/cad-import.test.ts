import { expect, test } from "bun:test";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PROFILES, profileOperations, stdioOperations } from "../tools";

test("CAD import is opt-in and excluded from every shared remote profile", () => {
  expect(() => profileOperations("cad-import")).toThrow();
  for (const [profile, ops] of Object.entries(PROFILES)) {
    expect(stdioOperations(profile)).toEqual(ops);
    for (const name of ["drawing.interpret", "drawing.build", "drawing.generate", "step.inspect", "step.compare", "step.verify", "step.edit"]) {
      expect(ops as string[]).not.toContain(name);
    }
  }
});

test("local CAD import advertises the seven tools and enforces the workspace", async () => {
  const client = new Client({ name: "test-import", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dir, "../server.ts"), "--profile", "cad-import"],
      stderr: "pipe",
    }));
    const { tools } = await client.listTools();
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    for (const name of ["cad_step_inspect", "cad_step_edit", "cad_drawing_interpret", "cad_drawing_build"]) {
      expect(byName.get(name)?.inputSchema.properties).toHaveProperty("path");
      expect(byName.get(name)?.annotations?.openWorldHint).toBe(name !== "cad_step_inspect");
    }
    for (const name of ["cad_step_compare", "cad_step_verify"]) {
      expect(byName.get(name)?.inputSchema.properties).toHaveProperty("sourcePath");
      expect(byName.get(name)?.inputSchema.properties).toHaveProperty("candidatePath");
      expect(byName.get(name)?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get(name)?.annotations?.idempotentHint).toBe(true);
      expect(byName.get(name)?.annotations?.openWorldHint).toBe(false);
    }
    expect(byName.get("cad_drawing_generate")?.inputSchema.properties).toHaveProperty("path");
    expect(byName.get("cad_drawing_generate")?.inputSchema.properties).toHaveProperty("auto");
    expect(byName.get("cad_drawing_generate")?.annotations?.openWorldHint).toBe(false);
    expect(byName.get("cad_drawing_generate")?.description).toContain("DXF");
    expect(byName.get("cad_step_edit")?.description).toContain("Offline by default");
    expect(byName.get("cad_step_edit")?.inputSchema.properties).toHaveProperty("plan");
    expect(byName.get("cad_step_inspect")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("cad_step_inspect")?.inputSchema.properties).toHaveProperty("circularTransitions");
    expect(byName.get("cad_step_edit")?.inputSchema.properties).not.toHaveProperty("circularTransitions");
    expect(byName.get("cad_step_inspect")?.inputSchema.properties).toHaveProperty("compoundReview");
    expect(byName.get("cad_step_edit")?.inputSchema.properties).not.toHaveProperty("compoundReview");
    const result = await client.callTool({ name: "cad_step_inspect", arguments: { path: "../outside.step" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("PATH_OUTSIDE_WORKSPACE");
  } finally {
    await client.close();
  }
});
