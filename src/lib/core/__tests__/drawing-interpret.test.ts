import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { drawingRequest } from "../direct/interpret";

const spec: ReturnType<typeof drawingRequest>["spec"] = {
  units: "mm",
  views: ["top"],
  features: [{
    name: "bore", view: "top", callout: "Ø12 THRU", confidence: "high",
    dimensions: [{ name: "diameter", value: 12, unit: "mm" }],
  }],
  uncertainties: ["Depth unknown"],
};

test("rejects unbound views and missing observations", () => {
  expect(() => drawingRequest({ ...spec, views: ["front"] })).toThrow();
  expect(() => drawingRequest({ ...spec, features: [], uncertainties: [] })).toThrow();
});

test("CLI sends one bounded image request and produces reusable job input", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "drawing-"));
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      requests.push(await request.json());
      if (requests.length === 3) {
        return Response.json({ error: { code: "rate_limit_exceeded", message: "do-not-echo fixture detail" } }, { status: 429 });
      }
      return Response.json({
        model: "vision", choices: [{ finish_reason: "stop", message: { content: requests.length === 1 ? JSON.stringify({ ...spec, scad: "cube(12);" }) : "{}" } }],
      });
    },
  });
  try {
    await sharp({ create: { width: 40, height: 20, channels: 3, background: "white" } })
      .png().toFile(path.join(workspace, "part.png"));
    await Bun.write(path.join(workspace, ".agentscad/providers.json"), JSON.stringify({
      providers: [{
        id: "fixture", name: "Fixture", type: "openai-compatible", defaultModel: "vision",
        apiKey: "fixture", baseUrl: server.url.href + "v1",
      }],
    }));
    const run = () => Bun.spawn([process.execPath, path.resolve(import.meta.dir, "../../../cli/agentscad.ts"),
      "drawing", "interpret", "part.png", "--draft", "--provider", "fixture", "--json"], {
      cwd: workspace, env: { PATH: process.env.PATH, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe",
    });
    const child = run();
    const output = await new Response(child.stdout).text();
    expect(await child.exited, output + await new Response(child.stderr).text()).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: "vision", max_tokens: 3000 });
    expect(JSON.stringify(requests)).toContain("data:image/png;base64,");
    const { result, execution } = JSON.parse(output);
    expect(result.spec).toEqual(spec);
    expect(result.scad).toBe("cube(12);");
    expect(result.request).not.toContain("cube(12)");
    expect(result.request).toContain("Ø12 THRU");
    expect(execution.llmCalls).toBe(1);

    const retry = run();
    const failure = await new Response(retry.stdout).json();
    expect(await retry.exited).not.toBe(0);
    expect(failure.errors[0].code).toBe("MODEL_REQUEST_FAILED");
    expect(failure.errors[0].details.modelErrorCode).toBe("LLM_FORMAT_INVALID");
    expect(failure.execution.llmCalls).toBe(1);
    expect(requests).toHaveLength(2);

    const limited = run();
    const limitedResult = await new Response(limited.stdout).json();
    expect(await limited.exited).not.toBe(0);
    expect(limitedResult.errors[0]).toMatchObject({
      code: "MODEL_REQUEST_FAILED",
      details: { modelErrorCode: "LLM_RATE_LIMITED" },
    });
    expect(JSON.stringify(limitedResult)).not.toContain("do-not-echo");
    expect(limitedResult.execution.llmCalls).toBe(1);
  } finally {
    server.stop(true);
    await rm(workspace, { recursive: true, force: true });
  }
}, 15000);

test("host observations and source use the workspace without provider selection", async () => {
  const { createAgentSCAD } = await import("@/sdk");
  const workspace = await mkdtemp(path.join(tmpdir(), "drawing-host-"));
  const cad = createAgentSCAD({ workspace });
  try {
    await sharp({ create: { width: 40, height: 20, channels: 3, background: "white" } })
      .png().toFile(path.join(workspace, "part.png"));
    const response = await cad.interpretDrawing({ path: "part.png", spec, provider: "unconfigured" });
    expect(response.success).toBe(true);
    expect(response.execution.llmCalls).toBe(0);
    expect(response.result?.spec).toEqual(spec);
    const outside = await cad.buildDrawing({ path: "part.png", sourcePath: "../escape.scad" });
    expect(outside.errors[0]?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    const invalid = await cad.buildDrawing({ path: "part.png", constraints: { size: [10,10,5] } });
    expect(invalid.errors[0]?.code).toBe("INVALID_INPUT");
    const plan = await cad.buildDrawing({ path: "part.png", source: "cube(5);" }, { dryRun: true });
    expect(plan.success).toBe(true);
    expect(plan.execution.llmCalls).toBe(0);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
