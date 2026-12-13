import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exitCodeForResponse, type AgentScadResponse } from "@/lib/core/contracts";
import { runOperation, type RunOperationOptions } from "@/lib/core/run-operation";
import { parseStep } from "@/lib/core/step";
import { meshBounds, readBinaryStl } from "@/lib/geometry/stl-mesh";
import type { CompileResult, RebuildResult, RenderResult } from "@/lib/core/direct/render";
import type { ExportResult } from "@/lib/core/direct/export";
import type { ValidateResult } from "@/lib/core/direct/validate";
import type { DrawingExtrudeResult } from "@/lib/core/direct/drawing";

interface ResultByOperation {
  "drawing.extrude": DrawingExtrudeResult;
  "compile": CompileResult;
  "render": RenderResult;
  "rebuild": RebuildResult;
  "export": ExportResult;
  "validate": ValidateResult;
}

function run<K extends keyof ResultByOperation>(
  operation: K,
  input: unknown,
  options?: RunOperationOptions,
): Promise<AgentScadResponse<ResultByOperation[K]>> {
  return runOperation<ResultByOperation[K]>(operation, input, options);
}

const SOURCE = "width = 10;\ndepth = 20;\nheight = 30;\n\ncube([width, depth, height]);\n";

let workspace: string;

function resultOf<T>(response: AgentScadResponse<T>): T {
  if (!response.success) {
    throw new Error("Expected success, got " + JSON.stringify(response.errors));
  }
  return response.result as T;
}

async function boundsOf(stlPath: string): Promise<{ min: number[]; max: number[] }> {
  const buffer = await fs.readFile(path.join(workspace, stlPath));
  return meshBounds(readBinaryStl(buffer));
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-openscad-"));
  await fs.writeFile(path.join(workspace, "model.scad"), SOURCE);
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("direct operations with a real OpenSCAD", () => {
  test("compile reports a measured compile check", async () => {
    const response = await run("compile", { sourcePath: "model.scad" }, { workspace });
    const result = resultOf(response);
    expect(result.triangles).toBe(12);
    expect(response.evidence[0]?.id).toBe("C001");
    expect(response.evidence[0]?.status).toBe("PASS");
    expect(response.execution.llmCalls).toBe(0);
  });

  test("render writes a real STL and PNG", async () => {
    const response = await run(
      "render",
      { sourcePath: "model.scad", outputDirectory: "out" },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.triangles).toBe(12);
    expect(result.stlPath).toBe("out/model.stl");
    expect(result.pngPath).toBe("out/model.png");
    const bounds = await boundsOf(result.stlPath);
    expect(bounds.max).toEqual([10, 20, 30]);
    const png = await fs.stat(path.join(workspace, result.pngPath as string));
    expect(png.size).toBeGreaterThan(0);
    expect(response.artifacts.map((artifact) => artifact.type).sort()).toEqual(["png", "stl"]);
  });

  test("render from inline source keeps the source next to the artifacts", async () => {
    const response = await run(
      "render",
      { source: SOURCE, outputDirectory: "inline", preview: false },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.scadPath).toBe("inline/model.scad");
    expect(result.pngPath).toBeNull();
    expect(await fs.readFile(path.join(workspace, "inline/model.scad"), "utf8")).toBe(SOURCE);
  });

  test("rebuild applies a parameter and the geometry changes", async () => {
    const response = await run(
      "rebuild",
      { sourcePath: "model.scad", values: { width: 40 }, outputDirectory: "rebuilt", preview: false },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.appliedParameters).toEqual({ width: 40 });
    const bounds = await boundsOf(result.stlPath);
    expect(bounds.max).toEqual([40, 20, 30]);
    // The previous evidence describes the previous artifact, not this one.
    const previous = await run(
      "validate",
      { stlPath: "out/model.stl", expectedBbox: [40, 20, 30] },
      { workspace },
    );
    expect(previous.evidence.find((entry) => entry.id === "B001")?.status).toBe("FAIL");
  });

  test("export writes STL and STEP and the STEP reads back", async () => {
    const response = await run(
      "export",
      { sourcePath: "model.scad", formats: ["stl", "step"], outputDirectory: "exported" },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.formats.map((format) => format.format).sort()).toEqual(["step", "stl"]);
    const stepEntry = response.evidence.find((entry) => entry.id === "export:step");
    expect(stepEntry?.status).toBe("PASS");
    const text = await fs.readFile(path.join(workspace, "exported/model.step"), "utf8");
    const parsed = parseStep(text);
    expect(parsed.ok).toBe(true);
    expect(parsed.closedShellCount).toBe(1);
    expect(parsed.bounds?.max).toEqual([10, 20, 30]);
  });

  test("export refuses to overwrite an existing artifact", async () => {
    const response = await run(
      "export",
      { sourcePath: "model.scad", formats: ["stl"], outputDirectory: "exported" },
      { workspace },
    );
    expect(response.errors[0]?.code).toBe("CONFLICT");
    const allowed = await run(
      "export",
      { sourcePath: "model.scad", formats: ["stl"], outputDirectory: "exported", overwrite: true },
      { workspace },
    );
    expect(allowed.success).toBe(true);
  });

  test("an invalid source fails with a structured error and exit code 4", async () => {
    const response = await runOperation("render", { source: "cube([" }, { workspace });
    expect(response.success).toBe(false);
    expect(response.status).toBe("FAILED");
    expect(["COMPILE_FAILED", "RENDER_FAILED"]).toContain(response.errors[0]?.code);
    expect(exitCodeForResponse(response)).toBe(4);
  });

  test("a source that renders nothing is a compile or render failure", async () => {
    const response = await runOperation("render", { basename: "empty-render", source: "// nothing here\n" }, { workspace });
    expect(response.success).toBe(false);
    expect(["COMPILE_FAILED", "RENDER_FAILED"]).toContain(response.errors[0]?.code);
    expect(exitCodeForResponse(response)).toBe(4);
  });

  test("extrudes an SVG drawing into a solid without a model call", async () => {
    await fs.writeFile(
      path.join(workspace, "outline.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="10mm" viewBox="0 0 20 10">' +
        '<rect x="0" y="0" width="20" height="10" fill="black"/></svg>',
    );
    const response = await run(
      "drawing.extrude",
      { path: "outline.svg", heightMm: 5, outputDirectory: "drawing", preview: false },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.heightMm).toBe(5);
    expect(result.triangles).toBeGreaterThan(0);
    expect(response.execution.llmCalls).toBe(0);
    expect(response.evidence[0]?.id).toBe("drawing:extrude");
    const bounds = await boundsOf(result.stlPath);
    const size = [0, 1, 2].map((axis) => bounds.max[axis] - bounds.min[axis]);
    expect(size[2]).toBeCloseTo(5, 3);
    expect(size[0]).toBeCloseTo(20, 1);
    expect(size[1]).toBeCloseTo(10, 1);
  });

  test("a heavy model is stopped by the timeout budget", async () => {
    const response = await run(
      "render",
      { basename: "heavy-render", source: "minkowski() { sphere(10, $fn=64); sphere(10, $fn=64); }" },
      { workspace, timeoutMs: 1 },
    );
    expect(response.errors[0]?.code).toBe("TIMEOUT");
    expect(exitCodeForResponse(response)).toBe(7);
  });
});
