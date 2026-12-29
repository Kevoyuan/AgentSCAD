import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentScadMcpServer, profileOperations, stdioOperations } from "../tools";

test("modeling-compact is stdio-only, minimal, and preserves existing profiles", async () => {
  expect(() => profileOperations("modeling-compact")).toThrow();
  expect(stdioOperations("modeling-compact")).toEqual([
    "model.eval",
    "model.evidence",
    "model.rollback",
    "inspect",
    "tools.list",
    "tools.schema",
  ]);
  expect(profileOperations("modeling")).toContain("compile");
  expect(profileOperations("modeling")).toContain("render");
  expect(profileOperations("modeling")).not.toContain("model.eval");

  const listFor = async (profile: string) => {
    const server = await createAgentScadMcpServer({
      profile,
      workspace: process.cwd(),
      resources: false,
      run: async () => {
        throw new Error("should not dispatch during list");
      },
    });
    const client = new Client({ name: "compact-profile-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const listed = await client.listTools();
      return {
        tools: listed.tools,
        bytes: Buffer.byteLength(JSON.stringify(listed), "utf8"),
      };
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  };

  const modeling = await listFor("modeling");
  const compact = await listFor("modeling-compact");

  expect(compact.tools.map((t) => t.name)).toEqual([
    "cad_model_eval",
    "cad_model_evidence",
    "cad_model_rollback",
    "cad_inspect",
    "agentscad_tools_list",
    "agentscad_tools_schema",
  ]);
  expect(compact.tools.find((t) => t.name === "cad_model_eval")?.description).toContain("model-eval/1");
  expect(compact.tools.find((t) => t.name === "cad_model_evidence")?.annotations?.readOnlyHint).toBe(true);
  expect(compact.tools.length).toBeLessThan(modeling.tools.length);
  // Goal check: compact profile bytes should be meaningfully smaller than modeling profile.
  expect(compact.bytes).toBeLessThan(modeling.bytes * 0.7);
});
