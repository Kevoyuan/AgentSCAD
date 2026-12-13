/**
 * Acceptance test A: an external coding agent drives the headless CAD engine
 * end to end with zero model calls.
 *
 * Network access cannot be switched off from inside a Bun test process, so this
 * test makes no claim that the machine is offline. It removes every provider
 * credential it knows about from the environment of the calls — both the
 * in-process environment the renderer inherits and the environment handed to
 * the CLI child process — and then asserts the property that actually matters:
 * every response reports `execution.llmCalls === 0`.
 *
 * The model is a parametric plate with one central through hole, so the same
 * four numbers drive the geometry that inspect, validate and export measure.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentSCAD, exitCode, unwrap, type AgentSCAD } from "@/sdk";
import type { AgentScadResponse } from "@/lib/core/contracts";
import type { ExportResult } from "@/lib/core/direct/export";
import type { InspectResult } from "@/lib/core/direct/inspect";
import type { CompileResult, RenderResult } from "@/lib/core/direct/render";
import type { ValidateResult } from "@/lib/core/direct/validate";

const CLI = path.resolve(import.meta.dir, "../../../../cli/agentscad.ts");

/** One plate, four top-level parameters, one through hole. */
const MODEL = `// Parametric plate with one central through hole.

width = 40;
depth = 30;
thickness = 4;
hole_diameter = 8;

difference() {
  cube([width, depth, thickness], center = true);
  cylinder(h = thickness + 2, d = hole_diameter, center = true, $fn = 48);
}
`;

/** The bounding-box extent the four parameters imply, in X, Y, Z order. */
const EXPECTED_EXTENT = [40, 30, 4];
const TOLERANCE_MM = 1e-3;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Every variable name that could let an operation reach a model provider. */
const PROVIDER_VARIABLES = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "ANTHROPIC_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_GROUP_ID",
  "DEEPSEEK_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_VERTEX_PROJECT",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "PERPLEXITY_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  "AGENTSCAD_PROVIDER",
  "AGENTSCAD_MODEL",
];

let workspace: string;
let sdk: AgentSCAD;
let callEnv: NodeJS.ProcessEnv;
let rendered: RenderResult;
const savedProviderValues = new Map<string, string | undefined>();

function sha256Of(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/** The bytes the child process is allowed to see: no provider credential. */
function sanitizedEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of PROVIDER_VARIABLES) delete env[name];
  return env;
}

/** Binary STL is what OpenSCAD writes for --export-format binstl. */
function triangleCount(buffer: Buffer): number {
  if (buffer.length < 84) return 0;
  return buffer.readUInt32LE(80);
}

/** Every artifact must exist, be non-empty, and hash to its reported sha256. */
async function expectArtifactsMatchDisk(response: AgentScadResponse<unknown>): Promise<void> {
  expect(response.artifacts.length).toBeGreaterThan(0);
  for (const artifact of response.artifacts) {
    expect(typeof artifact.path).toBe("string");
    const file = path.join(workspace, artifact.path as string);
    const buffer = await fs.readFile(file);
    expect(buffer.length).toBeGreaterThan(0);
    expect(artifact.bytes).toBe(buffer.length);
    expect(artifact.sha256).toBe(sha256Of(buffer));
  }
}

beforeAll(async () => {
  for (const name of PROVIDER_VARIABLES) {
    savedProviderValues.set(name, process.env[name]);
    delete process.env[name];
  }
  callEnv = sanitizedEnvironment();
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-zero-llm-"));
  await fs.writeFile(path.join(workspace, "plate.scad"), MODEL, "utf8");
  sdk = createAgentSCAD({ workspace, env: callEnv });
});

afterAll(async () => {
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
  for (const [name, value] of savedProviderValues) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("zero-LLM direct execution with a real OpenSCAD", () => {
  test("starts from an environment without provider credentials", () => {
    for (const name of PROVIDER_VARIABLES) expect(process.env[name]).toBeUndefined();
    const leaked = Object.keys(callEnv).filter((key) => PROVIDER_VARIABLES.includes(key));
    expect(leaked).toEqual([]);
    expect(callEnv.PATH).toBeDefined();
  });

  test("compiles the parameterized plate without a model call", async () => {
    const response = await sdk.compile({ sourcePath: "plate.scad" });
    expect(response.success).toBe(true);
    expect(response.execution.llmCalls).toBe(0);
    expect(exitCode(response)).toBe(0);
    const result = unwrap<CompileResult>(response);
    expect(result.triangles).toBeGreaterThan(0);
    expect(result.sourceSha256).toBe(sha256Of(Buffer.from(MODEL, "utf8")));
    expect(response.evidence.find((entry) => entry.id === "C001")?.status).toBe("PASS");
  });

  test("renders an STL and a PNG whose bytes hash to the reported sha256", async () => {
    const response = await sdk.render({ sourcePath: "plate.scad", outputDirectory: "render" });
    expect(response.success).toBe(true);
    expect(response.execution.llmCalls).toBe(0);
    rendered = unwrap<RenderResult>(response);

    expect(rendered.stlPath).toBe("render/plate.stl");
    expect(rendered.triangles).toBeGreaterThan(0);
    expect(rendered.pngPath).toBe("render/plate.png");
    await expectArtifactsMatchDisk(response);
    expect(response.artifacts.map((artifact) => artifact.type).sort()).toEqual(["png", "stl"]);

    const stl = await fs.readFile(path.join(workspace, rendered.stlPath));
    expect(triangleCount(stl)).toBe(rendered.triangles);

    const pngPath = rendered.pngPath as string;
    const png = await fs.readFile(path.join(workspace, pngPath));
    expect(png.length).toBeGreaterThan(PNG_SIGNATURE.length);
    expect(png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)).toBe(true);
  });

  test("inspects and validates the mesh against the parameters", async () => {
    const inspectResponse = await sdk.inspect({
      stlPath: rendered.stlPath,
      include: ["bounds", "topology", "components", "triangles"],
    });
    expect(inspectResponse.success).toBe(true);
    expect(inspectResponse.execution.llmCalls).toBe(0);
    const inspected = unwrap<InspectResult>(inspectResponse);
    const size = inspected.bounds?.size ?? [];
    expect(size).toHaveLength(3);
    for (let axis = 0; axis < 3; axis += 1) {
      expect(Math.abs(size[axis] - EXPECTED_EXTENT[axis])).toBeLessThanOrEqual(TOLERANCE_MM);
    }
    expect(inspected.topology?.watertight).toBe(true);
    expect(inspected.components?.count).toBe(1);
    expect(inspected.triangles?.count).toBeGreaterThan(0);

    const validateResponse = await sdk.validate({
      stlPath: rendered.stlPath,
      expectedBbox: EXPECTED_EXTENT,
      expectedThroughHoles: 1,
    });
    expect(validateResponse.success).toBe(true);
    expect(validateResponse.execution.llmCalls).toBe(0);

    const stl = await fs.readFile(path.join(workspace, rendered.stlPath));
    const boundingBox = validateResponse.evidence.find((entry) => entry.id === "B001");
    expect(boundingBox?.status).toBe("PASS");
    expect(typeof boundingBox?.scope).toBe("string");
    expect(boundingBox?.provenance?.artifactSha256).toBe(sha256Of(stl));
    expect(validateResponse.evidence.find((entry) => entry.id === "H001")?.status).toBe("PASS");

    const validated = unwrap<ValidateResult>(validateResponse);
    expect(validated.mesh.watertight).toBe(true);
    expect(validated.mesh.genus).toBe(1);
    expect(validated.mesh.bbox?.length).toBeCloseTo(EXPECTED_EXTENT[0], 3);
  });

  test("exports STL and STEP from the same source", async () => {
    const response = await sdk.exportArtifacts({
      sourcePath: "plate.scad",
      formats: ["stl", "step"],
      outputDirectory: "export",
    });
    expect(response.success).toBe(true);
    expect(response.execution.llmCalls).toBe(0);
    expect(exitCode(response)).toBe(0);
    const result = unwrap<ExportResult>(response);
    expect(result.formats.map((format) => format.format).sort()).toEqual(["step", "stl"]);
    expect(result.triangles).toBeGreaterThan(0);
    await expectArtifactsMatchDisk(response);

    const stepPath = path.join(workspace, "export/plate.step");
    const step = await fs.readFile(stepPath, "utf8");
    expect(step.length).toBeGreaterThan(0);
    expect(step).toContain("ISO-10303-21");

    const stl = await fs.readFile(path.join(workspace, "export/plate.stl"));
    expect(triangleCount(stl)).toBeGreaterThan(0);
  });

  test("drives the same render through the CLI with a sanitized environment", async () => {
    const result = spawnSync(
      process.execPath,
      [CLI, "render", "plate.scad", "--out", "cli", "--json", "--workspace", workspace],
      { cwd: workspace, env: callEnv, encoding: "utf8", timeout: 45_000 },
    );
    expect(result.stderr ?? "").not.toContain("OPENAI_API_KEY");
    expect(result.status).toBe(0);

    const payload = JSON.parse(result.stdout ?? "") as AgentScadResponse<RenderResult>;
    expect(payload.success).toBe(true);
    expect(payload.execution.llmCalls).toBe(0);
    const cliRendered = payload.result as RenderResult;
    expect(cliRendered.stlPath).toBe("cli/plate.stl");
    expect(cliRendered.triangles).toBe(rendered.triangles);

    const stlFile = path.join(workspace, cliRendered.stlPath);
    const stl = await fs.readFile(stlFile);
    const stlArtifact = payload.artifacts.find((artifact) => artifact.type === "stl");
    expect(stlArtifact?.sha256).toBe(sha256Of(stl));
    expect(stlArtifact?.bytes).toBe(stl.length);
    expect(triangleCount(stl)).toBe(cliRendered.triangles);

    const pngPath = cliRendered.pngPath as string;
    const png = await fs.readFile(path.join(workspace, pngPath));
    expect(png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)).toBe(true);
    const pngArtifact = payload.artifacts.find((artifact) => artifact.type === "png");
    expect(pngArtifact?.sha256).toBe(sha256Of(png));

    // The CLI measured the same geometry as the SDK did.
    const inspect = spawnSync(
      process.execPath,
      [CLI, "inspect", cliRendered.stlPath, "--json", "--workspace", workspace],
      { cwd: workspace, env: callEnv, encoding: "utf8", timeout: 45_000 },
    );
    expect(inspect.status).toBe(0);
    const inspected = JSON.parse(inspect.stdout ?? "") as AgentScadResponse<InspectResult>;
    expect(inspected.execution.llmCalls).toBe(0);
    const size = inspected.result?.bounds?.size ?? [];
    for (let axis = 0; axis < 3; axis += 1) {
      expect(Math.abs(size[axis] - EXPECTED_EXTENT[axis])).toBeLessThanOrEqual(TOLERANCE_MM);
    }
  });
});
