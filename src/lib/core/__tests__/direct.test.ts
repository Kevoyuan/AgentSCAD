import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { boxStl, tubeStl, twoBoxesStl } from "@/lib/geometry/__tests__/solids";
import {
  exitCodeForResponse,
  type AgentScadResponse,
  type CapabilitiesReport,
} from "@/lib/core/contracts";
import { runOperation, type RunOperationOptions } from "@/lib/core/run-operation";
import { analyzeStlBuffer } from "@/lib/core/direct/mesh-data";
import { resolveWorkspacePath } from "@/lib/core/workspace/paths";
import type { InspectResult } from "@/lib/core/direct/inspect";
import type { ValidateResult } from "@/lib/core/direct/validate";
import type { PreviewResult } from "@/lib/core/direct/preview";
import type {
  ExtractParametersResult,
  UpdateParametersResult,
} from "@/lib/core/direct/parameters";
import type { ToolSchemaResult } from "@/lib/core/runtime/operations";
import type { RenderResult } from "@/lib/core/direct/render";
import type { DrawingExtrudeResult, DrawingInspectResult } from "@/lib/core/direct/drawing";

/** Result type of every operation the tests read fields from. */
interface ResultByOperation {
  "render": RenderResult;
  "drawing.inspect": DrawingInspectResult;
  "drawing.extrude": DrawingExtrudeResult;
  "inspect": InspectResult;
  "validate": ValidateResult;
  "preview": PreviewResult;
  "parameters.extract": ExtractParametersResult;
  "parameters.update": UpdateParametersResult;
  "capabilities": CapabilitiesReport;
  "tools.schema": ToolSchemaResult;
}

function run<K extends keyof ResultByOperation>(
  operation: K,
  input: unknown,
  options?: RunOperationOptions,
): Promise<AgentScadResponse<ResultByOperation[K]>> {
  return runOperation<ResultByOperation[K]>(operation, input, options);
}

let workspace: string;
let outside: string;

const CUBE = "cube([10, 20, 30]);";

async function writeStl(name: string, buffer: Buffer): Promise<string> {
  const target = path.join(workspace, name);
  await fs.writeFile(target, buffer);
  return name;
}

function resultOf<T>(response: AgentScadResponse<T>): T {
  if (!response.success) {
    throw new Error("Expected success, got " + JSON.stringify(response.errors));
  }
  return response.result as T;
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-core-"));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-outside-"));
  await fs.writeFile(path.join(outside, "secret.scad"), "cube(1);");
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe("workspace boundary", () => {
  test("resolves a relative path inside the workspace", async () => {
    await fs.writeFile(path.join(workspace, "inside.scad"), CUBE);
    const resolved = await resolveWorkspacePath({ workspace }, "inside.scad", { mustExist: true });
    expect(resolved).toBe(await fs.realpath(path.join(workspace, "inside.scad")));
  });

  test("rejects parent traversal", async () => {
    await expect(resolveWorkspacePath({ workspace }, "../escape.scad")).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
  });

  test("rejects an absolute path outside the workspace", async () => {
    await expect(
      resolveWorkspacePath({ workspace }, path.join(outside, "secret.scad"), { mustExist: true }),
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
  });

  test("rejects a symlink that points outside the workspace", async () => {
    const link = path.join(workspace, "link.scad");
    await fs.symlink(path.join(outside, "secret.scad"), link);
    await expect(resolveWorkspacePath({ workspace }, "link.scad", { mustExist: true })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
  });
});

describe("mesh analysis", () => {
  test("measures a closed box", () => {
    const analysis = analyzeStlBuffer(boxStl([0, 0, 0], [10, 20, 30]));
    expect(analysis.raw.isWatertight).toBe(true);
    expect(analysis.raw.componentCount).toBe(1);
    expect(analysis.raw.genus).toBe(0);
    expect(analysis.raw.volume).toBeCloseTo(6000, 3);
    expect(analysis.bounds.size).toEqual([10, 20, 30]);
    expect(analysis.warnings).toEqual([]);
  });

  test("counts two separate components", () => {
    const analysis = analyzeStlBuffer(twoBoxesStl());
    expect(analysis.raw.componentCount).toBe(2);
    expect(analysis.shells).toHaveLength(2);
  });

  test("reports genus 1 for a tube", () => {
    const analysis = analyzeStlBuffer(tubeStl({ outerRadius: 10, innerRadius: 5, height: 8, segments: 32 }));
    expect(analysis.raw.isWatertight).toBe(true);
    expect(analysis.raw.genus).toBe(1);
  });
});

describe("direct operations that need no renderer", () => {
  test("inspect returns measurements and no evidence", async () => {
    const name = await writeStl("box.stl", boxStl([0, 0, 0], [10, 20, 30]));
    const response = await run("inspect", { stlPath: name }, { workspace });
    const result = resultOf(response);
    expect(response.evidence).toEqual([]);
    expect(result.bounds?.size).toEqual([10, 20, 30]);
    expect(result.topology?.watertight).toBe(true);
    expect(result.components?.count).toBe(1);
  });

  test("inspect can be limited to one section", async () => {
    const response = await run(
      "inspect",
      { stlPath: "box.stl", include: ["bounds"] },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.bounds).toBeDefined();
    expect(result.topology).toBeUndefined();
    expect(result.components).toBeUndefined();
  });

  test("validate emits measured rows and never invents an unmeasured rule", async () => {
    const response = await run(
      "validate",
      { stlPath: "box.stl", expectedBbox: [10, 20, 30] },
      { workspace },
    );
    const result = resultOf(response);
    const byId = new Map(response.evidence.map((entry) => [entry.id, entry]));
    expect(byId.get("B001")?.status).toBe("PASS");
    expect(byId.get("C002")?.status).toBe("PASS");
    expect(byId.get("H001")?.status).toBe("SKIP");
    expect(byId.get("B002")?.status).toBe("SKIP");
    for (const rule of ["R001", "R002", "R003"]) {
      // Measured when the Python validator ran, NOT_RUN when it did not. A rule
      // is never reported as anything else.
      expect(byId.get(rule)?.status).toBe(result.pythonValidator.ran ? "PASS" : "NOT_RUN");
    }
    expect(exitCodeForResponse(response)).toBe(0);
  });

  test("mesh rules stay NOT_RUN when the Python validator is missing", async () => {
    const previous = process.env.AGENTSCAD_MESH_VALIDATOR_DIR;
    process.env.AGENTSCAD_MESH_VALIDATOR_DIR = path.join(workspace, "no-validator-here");
    try {
      const response = await run("validate", { stlPath: "box.stl" }, { workspace });
      const result = resultOf(response);
      expect(result.pythonValidator.ran).toBe(false);
      for (const rule of ["R001", "R002", "R003"]) {
        expect(response.evidence.find((entry) => entry.id === rule)?.status).toBe("NOT_RUN");
      }
    } finally {
      if (previous === undefined) delete process.env.AGENTSCAD_MESH_VALIDATOR_DIR;
      else process.env.AGENTSCAD_MESH_VALIDATOR_DIR = previous;
    }
  });

  test("a measured failure is a completed operation with FAIL evidence", async () => {
    const response = await run(
      "validate",
      { stlPath: "box.stl", expectedBbox: [1, 1, 1] },
      { workspace },
    );
    expect(response.success).toBe(true);
    expect(response.errors).toEqual([]);
    expect(response.evidence.find((entry) => entry.id === "B001")?.status).toBe("FAIL");
    expect(exitCodeForResponse(response)).toBe(5);
  });

  test("through-hole expectation is measured against the genus", async () => {
    const name = await writeStl(
      "tube.stl",
      tubeStl({ outerRadius: 10, innerRadius: 5, height: 8, segments: 32 }),
    );
    const response = await run(
      "validate",
      { stlPath: name, expectedThroughHoles: 1 },
      { workspace },
    );
    resultOf(response);
    expect(response.evidence.find((entry) => entry.id === "H001")?.status).toBe("PASS");
  });

  test("preview writes a PNG artifact", async () => {
    const response = await run(
      "preview",
      { stlPath: "box.stl", outputPath: "preview.png", width: 320, height: 240 },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.pngPath).toBe("preview.png");
    expect(response.artifacts[0]?.type).toBe("png");
    expect(response.artifacts[0]?.bytes).toBeGreaterThan(0);
    const stat = await fs.stat(path.join(workspace, "preview.png"));
    expect(stat.size).toBeGreaterThan(0);
  });

  test("preview refuses to replace an existing file", async () => {
    const response = await run(
      "preview",
      { stlPath: "box.stl", outputPath: "preview.png" },
      { workspace },
    );
    expect(response.success).toBe(false);
    expect(response.errors[0]?.code).toBe("CONFLICT");
  });
});

describe("parameters", () => {
  const SOURCE = "// Parameters\nwidth = 10; // [5:50]\ndepth = 20;\n\ncube([width, depth, 5]);\n";

  test("extracts editable parameters", async () => {
    const response = await run("parameters.extract", { source: SOURCE }, { workspace });
    const result = resultOf(response);
    expect(result.parameters.map((parameter) => parameter.key)).toEqual(["width", "depth"]);
  });

  test("updates a declared parameter and returns the new source", async () => {
    const response = await run(
      "parameters.update",
      { source: SOURCE, values: { width: 42 } },
      { workspace },
    );
    const result = resultOf(response);
    expect(result.source).toContain("width = 42;");
    expect(result.changed[0]).toEqual({ name: "width", previous: "10", next: "42" });
    expect(result.path).toBeUndefined();
  });

  test("strict mode refuses a parameter the source does not declare", async () => {
    const response = await run(
      "parameters.update",
      { source: SOURCE, values: { height: 5 }, strict: true },
      { workspace },
    );
    expect(response.success).toBe(false);
    expect(response.errors[0]?.code).toBe("PARAMETER_INVALID");
  });

  test("writes to a file only when asked, and never overwrites silently", async () => {
    const first = await run(
      "parameters.update",
      { source: SOURCE, values: { depth: 33 }, outputPath: "edited.scad" },
      { workspace },
    );
    expect(resultOf(first).path).toBe("edited.scad");
    const second = await run(
      "parameters.update",
      { source: SOURCE, values: { depth: 34 }, outputPath: "edited.scad" },
      { workspace },
    );
    expect(second.errors[0]?.code).toBe("CONFLICT");
    const third = await run(
      "parameters.update",
      { source: SOURCE, values: { depth: 34 }, outputPath: "edited.scad", overwrite: true },
      { workspace },
    );
    expect(resultOf(third).path).toBe("edited.scad");
    expect(await fs.readFile(path.join(workspace, "edited.scad"), "utf8")).toContain("depth = 34;");
  });
});

describe("drawing input", () => {
  const SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="10mm" viewBox="0 0 20 10">' +
    '<rect x="0" y="0" width="20" height="10" fill="black"/></svg>';
  const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
    "base64",
  );

  test("identifies an SVG outline as deterministically readable", async () => {
    await fs.writeFile(path.join(workspace, "outline.svg"), SVG);
    const response = await run("drawing.inspect", { path: "outline.svg" }, { workspace });
    const result = resultOf(response);
    expect(result.kind).toBe("svg");
    expect(result.readable.deterministic).toBe(true);
    expect(result.readable.vision).toBeNull();
  });

  test("identifies a raster drawing and reads its pixel size", async () => {
    await fs.writeFile(path.join(workspace, "drawing.png"), PNG_1X1);
    const response = await run("drawing.inspect", { path: "drawing.png" }, { workspace });
    const result = resultOf(response);
    expect(result.kind).toBe("image");
    expect(result.image).toEqual({ format: "png", width: 1, height: 1 });
    expect(result.readable.deterministic).toBe(false);
  });

  test("extrude refuses a file that is not a 2D outline", async () => {
    const response = await run(
      "drawing.extrude",
      { path: "drawing.png", heightMm: 5 },
      { workspace },
    );
    expect(response.success).toBe(false);
    expect(response.errors[0]?.code).toBe("INVALID_INPUT");
  });
});

describe("runtime and contracts", () => {
  test("capabilities separates implemented from unimplemented operations", async () => {
    const response = await run("capabilities", {}, { workspace });
    const report = resultOf(response);
    const byName = new Map(report.tools.map((tool) => [tool.name, tool]));
    expect(byName.get("render")?.implemented).toBe(true);
    // job.create, job.clarify, job.repair, job.visualRepair, watch.start and
    // watch.sync all have handlers now; drawing.interpret still has none and
    // must not be advertised as implemented.
    expect(byName.get("job.create")?.implemented).toBe(true);
    expect(byName.get("job.clarify")?.implemented).toBe(true);
    expect(byName.get("job.repair")?.implemented).toBe(true);
    expect(byName.get("job.visualRepair")?.implemented).toBe(true);
    expect(byName.get("watch.start")?.implemented).toBe(true);
    expect(byName.get("watch.sync")?.implemented).toBe(true);
    expect(byName.get("drawing.interpret")?.implemented).toBe(false);
    expect(byName.get("drawing.interpret")?.unavailableReason).toContain("handler");
    expect(report.runtime.network.available).toBeNull();
  });

  test("tools.schema returns a JSON schema for one operation", async () => {
    const response = await run("tools.schema", { operation: "render" }, { workspace });
    const result = resultOf(response);
    expect(result.inputSchema).toHaveProperty("properties");
    expect(result.requiresDatabase).toBe(false);
  });

  test("an unknown operation is an argument error", async () => {
    const response = await runOperation("nope", {}, { workspace });
    expect(response.errors[0]?.code).toBe("INVALID_ARGUMENTS");
    expect(exitCodeForResponse(response)).toBe(2);
  });

  test("an operation without a handler is not implemented", async () => {
    const response = await runOperation("drawing.interpret", { path: "part.png" }, { workspace });
    expect(response.errors[0]?.code).toBe("NOT_IMPLEMENTED");
    expect(exitCodeForResponse(response)).toBe(1);
  });

  test("invalid input is rejected before any work", async () => {
    const response = await run("inspect", { stlPath: "box.stl", include: [] }, { workspace });
    expect(response.errors[0]?.code).toBe("INVALID_INPUT");
    expect(exitCodeForResponse(response)).toBe(2);
  });

  test("a path outside the workspace is refused", async () => {
    const response = await run(
      "inspect",
      { stlPath: path.join(outside, "secret.scad") },
      { workspace },
    );
    expect(response.errors[0]?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  test("an aborted signal cancels the operation", async () => {
    const response = await run(
      "render",
      { source: CUBE },
      { workspace, signal: AbortSignal.abort() },
    );
    expect(response.errors[0]?.code).toBe("CANCELLED");
    expect(response.status).toBe("CANCELLED");
    expect(exitCodeForResponse(response)).toBe(9);
  });

  test("a timeout budget is reported as a timeout", async () => {
    const renderer = path.join(workspace, "slow-openscad");
    await fs.writeFile(renderer, "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o700 });
    const cli = path.resolve(import.meta.dir, "../../../cli/agentscad.ts");
    const result = spawnSync(process.execPath, [
      cli, "render", "-", "--workspace", workspace, "--name", "timeout",
      "--no-preview", "--timeout", "500", "--json",
    ], {
      env: {
        ...process.env,
        OPENSCAD_BIN: renderer,
        AGENTSCAD_OPENSCAD_BACKEND: "native",
        AGENTSCAD_OPENSCAD_CSG_BACKEND: "cgal",
      },
      input: CUBE,
      encoding: "utf8",
      timeout: 5000,
    });
    if (result.error) throw result.error;
    const response = JSON.parse(result.stdout) as AgentScadResponse<RenderResult>;
    expect(response.errors[0]?.code).toBe("TIMEOUT");
    expect(exitCodeForResponse(response)).toBe(7);
    expect(result.status).toBe(7);
  });

  test("dry run validates input without executing", async () => {
    const response = await runOperation<{ dryRun: boolean }>(
      "render",
      { source: CUBE, outputDirectory: "dry" },
      { workspace, dryRun: true },
    );
    const result = resultOf(response);
    expect(result.dryRun).toBe(true);
    expect(response.artifacts).toEqual([]);
    await expect(fs.stat(path.join(workspace, "dry"))).rejects.toThrow();
  });

  test("importing the direct layer never loads the Prisma client", async () => {
    const require = createRequire(import.meta.url);
    const prismaModules = () =>
      Object.keys(require.cache).filter((key) => key.includes("prisma")).length;
    // Other test files in the same process may already have loaded Prisma, so
    // the claim is about what this import adds, not about the absolute count.
    const before = prismaModules();
    await import("@/lib/core/direct/index");
    expect(prismaModules()).toBe(before);
  });
});
