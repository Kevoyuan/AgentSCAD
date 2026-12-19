#!/usr/bin/env bun
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAgentScadMcpServer, stdioOperations } from "./tools";

/**
 * AgentSCAD MCP server (stdio).
 *
 * The tool layer lives in `./tools` and is transport independent: the remote
 * Streamable HTTP server registers the same tools with the same handlers.
 */

function redirectConsoleToStderr(): void {
  const write = (...parts: unknown[]): void => {
    process.stderr.write(parts.map((part) => String(part)).join(" ") + "\n");
  };
  console.log = write;
  console.info = write;
  console.debug = write;
  console.warn = write;
  console.error = write;
}

function parseOptions(argv: string[]): { workspace: string; profile: string } {
  let workspace = process.env.AGENTSCAD_WORKSPACE ?? process.cwd();
  let profile = process.env.AGENTSCAD_MCP_PROFILE ?? "modeling";
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--workspace" && argv[index + 1]) {
      workspace = argv[index + 1];
      index += 1;
    } else if (token === "--profile" && argv[index + 1]) {
      profile = argv[index + 1];
      index += 1;
    }
  }
  // Throws on an unknown profile, before any transport is opened.
  stdioOperations(profile);
  return { workspace: path.resolve(workspace), profile };
}

async function main(): Promise<void> {
  const { workspace, profile } = parseOptions(process.argv.slice(2));
  const server = await createAgentScadMcpServer({ workspace, profile });
  await server.connect(new StdioServerTransport());
  process.stdin.once("end", () => {
    void import("../lib/core/direct/cad-workspace-runtime")
      .then(({disposeCadWorkspaceRuntime}) => disposeCadWorkspaceRuntime())
      .finally(() => server.close());
  });
}

redirectConsoleToStderr();

main().catch((error: unknown) => {
  process.stderr.write("agentscad mcp failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
