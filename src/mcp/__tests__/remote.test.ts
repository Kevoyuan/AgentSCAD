import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  issueToken,
  MemoryAuditSink,
  MemoryTokenStore,
  revokeToken,
  type TokenRecord,
} from "@/lib/core/auth";
import { createRemoteMcpApp, type RemoteMcpApp } from "../remote";

/**
 * Remote MCP isolation tests.
 *
 * Every test runs against a real Streamable HTTP endpoint on 127.0.0.1 with a
 * real MCP client, a temporary workspace per token and an in-memory token
 * store. No OpenSCAD, no database, no model provider and no credential.
 */

/** One triangle, enough for `inspect` to measure bounds. */
function binaryStl(): Buffer {
  const header = Buffer.alloc(80, 0);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1, 0);
  const triangle = Buffer.alloc(50);
  const vertices = [
    [0, 0, 0],
    [10, 0, 0],
    [0, 20, 30],
  ];
  let offset = 0;
  for (const value of [0, 0, 1]) {
    triangle.writeFloatLE(value, offset);
    offset += 4;
  }
  for (const vertex of vertices) {
    for (const value of vertex) {
      triangle.writeFloatLE(value, offset);
      offset += 4;
    }
  }
  triangle.writeUInt16LE(0, 48);
  return Buffer.concat([header, count, triangle]);
}

interface Envelope {
  success: boolean;
  status: string;
  result: Record<string, unknown> | null;
  errors: Array<{ code: string; message: string }>;
}

interface Harness {
  url: string;
  store: MemoryTokenStore;
  audit: MemoryAuditSink;
  app: RemoteMcpApp;
  stop: () => void;
}

let harness: Harness;
let alphaDir: string;
let betaDir: string;
const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-remote-"));

async function start(overrides: Partial<Parameters<typeof createRemoteMcpApp>[0]> = {}): Promise<Harness> {
  const store = new MemoryTokenStore();
  const audit = new MemoryAuditSink();
  const app = createRemoteMcpApp({
    enabled: true,
    store,
    audit,
    allowedOrigins: [],
    profile: "full",
    ...overrides,
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => app.fetch(request) });
  return { url: "http://127.0.0.1:" + server.port + "/mcp", store, audit, app, stop: () => server.stop(true) };
}

async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "agentscad-remote-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: "Bearer " + token } },
    }),
  );
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; envelope: Envelope }> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { isError: result.isError === true, envelope: JSON.parse(content[0].text) as Envelope };
}

async function tokenFor(scopes: string[], workspace: string, expiresInMs?: number): Promise<{ token: string; record: TokenRecord }> {
  return issueToken(harness.store, {
    label: "test",
    subject: "owner-" + path.basename(workspace),
    scopes,
    workspace,
    ...(expiresInMs === undefined ? {} : { expiresInMs }),
  });
}

beforeAll(async () => {
  alphaDir = path.join(root, "alpha");
  betaDir = path.join(root, "beta");
  await fs.mkdir(path.join(alphaDir, ".agentscad", "out"), { recursive: true });
  await fs.mkdir(path.join(betaDir, ".agentscad", "out"), { recursive: true });
  await fs.writeFile(path.join(alphaDir, "part.stl"), binaryStl());
  await fs.writeFile(path.join(betaDir, "secret.stl"), binaryStl());
  await fs.writeFile(path.join(alphaDir, ".agentscad", "out", "note.txt"), "alpha artifact\n");
  harness = await start();
});

afterAll(async () => {
  harness?.stop();
  await fs.rm(root, { recursive: true, force: true });
});

describe("remote MCP is disabled by default", () => {
  test("the endpoint answers 404 and no metadata is published", async () => {
    const disabled = await start({ enabled: false });
    const post = await fetch(disabled.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer whatever" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(post.status).toBe(404);
    const metadata = await fetch(disabled.url.replace("/mcp", "/.well-known/oauth-protected-resource"));
    expect(metadata.status).toBe(404);
    const health = await (await fetch(disabled.url.replace("/mcp", "/healthz"))).json();
    expect(health.remoteMcp).toBe("disabled");
    disabled.stop();
  });

  test("the server refuses to start without the enable flag", async () => {
    const previous = process.env.AGENTSCAD_REMOTE_MCP;
    delete process.env.AGENTSCAD_REMOTE_MCP;
    const { startRemoteMcpServer } = await import("../remote");
    await expect(startRemoteMcpServer()).rejects.toThrow(/disabled/i);
    if (previous !== undefined) process.env.AGENTSCAD_REMOTE_MCP = previous;
  });
});

describe("authentication", () => {
  test("a request without a token is refused with a challenge", async () => {
    const response = await fetch(harness.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("bearer token");
  });

  test("an unknown token is refused", async () => {
    const response = await fetch(harness.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ascad_0000000000000000_" + "z".repeat(43) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
  });

  test("a revoked token is refused and the refusal is audited", async () => {
    const { token, record } = await tokenFor(["cad:read"], alphaDir);
    const client = await connect(harness.url, token);
    const before = await client.listTools();
    expect(before.tools.map((tool) => tool.name)).toContain("cad_inspect");
    await client.close();

    await revokeToken(harness.store, record.id);
    const response = await fetch(harness.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
    expect(harness.audit.entries.some((entry) => entry.reason === "revoked")).toBe(true);
  });

  test("an expired token is refused", async () => {
    const { token } = await tokenFor(["cad:read"], alphaDir, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const response = await fetch(harness.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
  });

  test("protected-resource metadata advertises the header method and the scopes", async () => {
    const response = await fetch(harness.url.replace("/mcp", "/.well-known/oauth-protected-resource"));
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { bearer_methods_supported: string[]; scopes_supported: string[] };
    expect(metadata.bearer_methods_supported).toEqual(["header"]);
    expect(metadata.scopes_supported).toContain("cad:render");
  });

  test("a browser origin is refused unless it is allow-listed", async () => {
    const { token } = await tokenFor(["cad:read"], alphaDir);
    const refused = await fetch(harness.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token, origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(refused.status).toBe(403);

    const allowed = await start({ allowedOrigins: ["https://allowed.example"] });
    const issued = await issueToken(allowed.store, { label: "t", subject: "o", scopes: ["cad:read"], workspace: alphaDir });
    const ok = await fetch(allowed.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + issued.token, origin: "https://allowed.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(ok.status).toBe(200);
    allowed.stop();
  });
});

describe("scopes", () => {
  test("a read-only token never sees render, export or job tools", async () => {
    const { token } = await tokenFor(["cad:read", "skills:read"], alphaDir);
    const client = await connect(harness.url, token);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("cad_inspect");
    expect(names).toContain("cad_list_skills");
    expect(names).not.toContain("cad_render");
    expect(names).not.toContain("cad_export");
    expect(names).not.toContain("cad_job_list");
    await client.close();
  });

  test("managed job tools stay off unless the operator allows them", async () => {
    const { token } = await tokenFor(["jobs:read", "jobs:write"], alphaDir);
    const client = await connect(harness.url, token);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("cad_job_list");
    await client.close();

    const managed = await start({ allowManaged: true });
    const issued = await issueToken(managed.store, { label: "t", subject: "o", scopes: ["jobs:read"], workspace: alphaDir });
    const managedClient = await connect(managed.url, issued.token);
    const managedNames = (await managedClient.listTools()).tools.map((tool) => tool.name);
    expect(managedNames).toContain("cad_job_list");
    await managedClient.close();
    managed.stop();
  });

  test("a token without cad:read has no workspace resource", async () => {
    const { token } = await tokenFor(["skills:read"], alphaDir);
    const client = await connect(harness.url, token);
    // No resource is registered at all, so the method itself is unavailable.
    await expect(client.listResources()).rejects.toThrow(/Method not found/);
    await client.close();
  });
});

describe("workspace isolation", () => {
  test("a tool call is executed in the token's own workspace", async () => {
    const { token } = await tokenFor(["cad:read"], alphaDir);
    const client = await connect(harness.url, token);
    const { envelope } = await callTool(client, "cad_inspect", { stlPath: "part.stl" });
    expect(envelope.success).toBe(true);
    const bounds = (envelope.result as { bounds: { max: number[] } }).bounds;
    expect(bounds.max).toEqual([10, 20, 30]);
    await client.close();
  });

  test("a token cannot read another token's workspace by relative or absolute path", async () => {
    const { token } = await tokenFor(["cad:read"], alphaDir);
    const client = await connect(harness.url, token);

    const relative = await callTool(client, "cad_inspect", { stlPath: "../beta/secret.stl" });
    expect(relative.isError).toBe(true);
    expect(relative.envelope.errors[0].code).toBe("PATH_OUTSIDE_WORKSPACE");

    const absolute = await callTool(client, "cad_inspect", { stlPath: path.join(betaDir, "secret.stl") });
    expect(absolute.isError).toBe(true);
    expect(absolute.envelope.errors[0].code).toBe("PATH_OUTSIDE_WORKSPACE");
    await client.close();
  });

  test("the workspace resource cannot escape the token's workspace", async () => {
    const { token } = await tokenFor(["cad:read"], alphaDir);
    const client = await connect(harness.url, token);
    const own = await client.readResource({ uri: "agentscad://file/.agentscad/out/note.txt" });
    expect((own.contents[0] as { text: string }).text).toContain("alpha artifact");
    await expect(client.readResource({ uri: "agentscad://file/" + path.join(betaDir, "secret.stl") })).rejects.toThrow();
    await client.close();
  });

  test("two tokens in different workspaces see different resources", async () => {
    const alpha = await tokenFor(["cad:read"], alphaDir);
    const beta = await tokenFor(["cad:read"], betaDir);
    const alphaClient = await connect(harness.url, alpha.token);
    const betaClient = await connect(harness.url, beta.token);
    const alphaNames = (await alphaClient.listResources()).resources.map((resource) => resource.name);
    const betaNames = (await betaClient.listResources()).resources.map((resource) => resource.name);
    expect(alphaNames).toContain("note.txt");
    expect(betaNames).toEqual([]);
    const betaSecret = await callTool(betaClient, "cad_inspect", { stlPath: "secret.stl" });
    expect(betaSecret.envelope.success).toBe(true);
    await alphaClient.close();
    await betaClient.close();
  });
});

describe("budgets and audit", () => {
  test("the rate limit answers 429 with a retry-after header", async () => {
    const limited = await start();
    const issued = await issueToken(limited.store, {
      label: "t",
      subject: "o",
      scopes: ["cad:read"],
      workspace: alphaDir,
      limits: { requestsPerMinute: 1 },
    });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + issued.token };
    const first = await fetch(limited.url, { method: "POST", headers, body });
    expect(first.status).toBe(200);
    const second = await fetch(limited.url, { method: "POST", headers, body });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    limited.stop();
  });

  test("a body over the token's cap is refused before it is parsed", async () => {
    const capped = await start();
    const issued = await issueToken(capped.store, {
      label: "t",
      subject: "o",
      scopes: ["cad:read"],
      workspace: alphaDir,
      limits: { maxBodyBytes: 1_024 },
    });
    const response = await fetch(capped.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + issued.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { padding: "x".repeat(4_096) } }),
    });
    expect(response.status).toBe(413);
    capped.stop();
  });

  test("every tool call is audited with its operation and never with the token", async () => {
    const { token, record } = await tokenFor(["cad:read"], alphaDir);
    const client = await connect(harness.url, token);
    await callTool(client, "cad_inspect", { stlPath: "part.stl" });
    await client.close();
    const entry = harness.audit.entries.find((candidate) => candidate.operation === "inspect" && candidate.tokenId === record.id);
    expect(entry).toBeDefined();
    expect(entry?.subject).toBe("owner-alpha");
    expect(JSON.stringify(harness.audit.entries)).not.toContain(token);
  });

  test("an unknown path is refused with a challenge-free JSON-RPC error", async () => {
    const response = await fetch(harness.url.replace("/mcp", "/nope"), { method: "POST" });
    expect(response.status).toBe(404);
  });
});
