import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * The core HTTP route: token, workspace, managed-operation and contract
 * boundaries. Every test uses a temporary workspace and no database.
 */

const { GET, POST } = await import("@/app/api/core/route");
const { NextRequest } = await import("next/server");

const temporary: string[] = [];

async function makeWorkspace(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-core-route-"));
  temporary.push(directory);
  return directory;
}

function request(method: "GET" | "POST", body?: unknown, token?: string) {
  return new NextRequest("http://localhost/api/core", {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

afterEach(async () => {
  delete process.env.AGENTSCAD_CORE_TOKEN;
  delete process.env.AGENTSCAD_CORE_WORKSPACE;
  delete process.env.AGENTSCAD_CORE_ALLOW_MANAGED;
  await Promise.all(temporary.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("core HTTP route", () => {
  test("is disabled without a token and refuses a wrong token", async () => {
    process.env.AGENTSCAD_CORE_WORKSPACE = await makeWorkspace();

    const disabled = await GET(request("GET"));
    expect(disabled.status).toBe(401);
    expect((await disabled.json()).errors[0].code).toBe("AUTH_FAILED");

    process.env.AGENTSCAD_CORE_TOKEN = "secret-token";
    const wrong = await GET(request("GET", undefined, "nope"));
    expect(wrong.status).toBe(401);

    const right = await GET(request("GET", undefined, "secret-token"));
    expect(right.status).toBe(200);
    const body = await right.json();
    expect(body.operation).toBe("tools.list");
    expect(body.result.tools.some((tool: { name: string }) => tool.name === "case.apply")).toBe(true);
  });

  test("needs an explicit workspace", async () => {
    process.env.AGENTSCAD_CORE_TOKEN = "secret-token";
    const response = await POST(request("POST", { operation: "version" }, "secret-token"));
    expect(response.status).toBe(503);
    expect((await response.json()).errors[0].code).toBe("CAPABILITY_UNAVAILABLE");
  });

  test("runs a direct operation and returns the shared envelope", async () => {
    const workspace = await makeWorkspace();
    process.env.AGENTSCAD_CORE_TOKEN = "secret-token";
    process.env.AGENTSCAD_CORE_WORKSPACE = workspace;
    await fs.writeFile(path.join(workspace, "cube.scad"), "cube(10);\n", "utf8");

    const response = await POST(
      request("POST", { operation: "parameters.extract", input: { sourcePath: "cube.scad" } }, "secret-token"),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.execution.workspace).toBe(workspace);
  });

  test("refuses managed operations unless they are explicitly allowed", async () => {
    process.env.AGENTSCAD_CORE_TOKEN = "secret-token";
    process.env.AGENTSCAD_CORE_WORKSPACE = await makeWorkspace();

    const refused = await POST(request("POST", { operation: "job.get", input: { jobId: "x" } }, "secret-token"));
    expect(refused.status).toBe(403);

    process.env.AGENTSCAD_CORE_ALLOW_MANAGED = "1";
    const allowed = await POST(request("POST", { operation: "job.get", input: { jobId: "x" } }, "secret-token"));
    // The database is not configured in this test, so the operation itself fails
    // rather than the route refusing it.
    expect(allowed.status).not.toBe(403);
  });

  test("refuses a local-only operation, an unknown operation and a broken body", async () => {
    process.env.AGENTSCAD_CORE_TOKEN = "secret-token";
    process.env.AGENTSCAD_CORE_WORKSPACE = await makeWorkspace();

    const watch = await POST(request("POST", { operation: "watch.start", input: { sourcePath: "a.scad" } }, "secret-token"));
    expect(watch.status).toBe(400);
    expect((await watch.json()).errors[0].code).toBe("NOT_IMPLEMENTED");

    const unknown = await POST(request("POST", { operation: "nope" }, "secret-token"));
    expect(unknown.status).toBe(400);

    const missing = await POST(request("POST", { input: {} }, "secret-token"));
    expect(missing.status).toBe(400);

    const broken = new NextRequest("http://localhost/api/core", {
      method: "POST",
      headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
      body: "{not json",
    });
    expect((await POST(broken)).status).toBe(400);
  });

  test("maps an invalid input to 400 through the shared exit code", async () => {
    process.env.AGENTSCAD_CORE_TOKEN = "secret-token";
    process.env.AGENTSCAD_CORE_WORKSPACE = await makeWorkspace();

    const response = await POST(request("POST", { operation: "inspect", input: { stlPath: "../outside.stl" } }, "secret-token"));
    expect(response.status).toBe(400);
    expect((await response.json()).errors[0].code).toBe("PATH_OUTSIDE_WORKSPACE");
  });
});
