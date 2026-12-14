import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { commands, guide } from "../guide";
import { boxStl } from "@/lib/geometry/__tests__/solids";

const CLI = path.resolve(import.meta.dir, "..", "agentscad.ts");

let workspace: string;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): CliResult {
  const result = spawnSync(process.execPath, [CLI, ...args, "--workspace", workspace], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGENTSCAD_OPENSCAD_BACKEND: process.env.AGENTSCAD_TEST_CLI_BACKEND ?? process.env.AGENTSCAD_OPENSCAD_BACKEND,
    },
    encoding: "utf8",
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** stdout must be exactly one JSON document in --json mode. */
function jsonOf(result: CliResult): Record<string, unknown> {
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-cli-"));
  await fs.writeFile(path.join(workspace, "model.scad"), "width = 10;\ndepth = 20;\ncube([width, depth, 5]);\n");
  await fs.writeFile(path.join(workspace, "box.stl"), boxStl([0, 0, 0], [10, 20, 30]));
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("agentscad CLI", () => {
  test("--help prints usage on stdout and exits 0", () => {
    const result = runCli(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("agentscad - headless CAD engine");
    expect(result.stdout).toContain("Exit codes:");
  });

  test("every command has an example, cost, result and a valid next step", () => {
    for (const [name, [, , , , next]] of Object.entries(commands)) {
      const page = guide(name.split(" "));
      expect(page).toContain("EXAMPLE\n  agentscad " + name);
      expect(page).toContain("OUTPUT");
      expect(page).toContain("COST & ACCESS");
      expect(Object.hasOwn(commands, next)).toBe(true);
    }
  });

  test("help does not need input files and preserves JSON schema discovery", () => {
    const page = runCli(["step", "edit", "--help"]);
    expect(page.code).toBe(0);
    expect(page.stderr).toBe("");
    expect(page.stdout).toContain("--no-vision");
    expect(page.stdout).toContain("modified/model.step");
    expect(runCli(["help", "step.edit"]).stdout).toBe(page.stdout);
    expect(runCli(["help", "step", "edit"]).stdout).toBe(page.stdout);
    expect(runCli(["drawing", "-h"]).stdout).toContain("drawing interpret");
    expect(runCli(["step", "missing", "--help"]).code).toBe(2);
    expect(runCli(["step", "edit"]).stderr).toContain("EXAMPLE");
    const payload = jsonOf(runCli(["help", "step.edit", "--json"]));
    expect(payload.operation).toBe("tools.schema");
    expect(payload.success).toBe(true);
  });

  test("--version prints the engine version", () => {
    const result = runCli(["--version"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^agentscad \d+\./);
  });

  test("doctor emits one JSON document", () => {
    const result = runCli(["doctor", "--json"]);
    expect(result.code).toBe(0);
    const payload = jsonOf(result);
    expect(payload.operation).toBe("doctor");
    expect(payload.success).toBe(true);
  });

  test("tools list can be limited to implemented operations", () => {
    const result = runCli(["tools", "list", "--implemented-only", "--json"]);
    expect(result.code).toBe(0);
    const tools = (jsonOf(result).result as { tools: Array<{ implemented: boolean }> }).tools;
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((tool) => tool.implemented)).toBe(true);
  });

  test("schema prints the JSON Schema of one operation", () => {
    const result = runCli(["schema", "render", "--json"]);
    expect(result.code).toBe(0);
    const payload = jsonOf(result).result as { inputSchema: { properties?: unknown } };
    expect(payload.inputSchema.properties).toBeDefined();
  });

  test("an unknown schema operation fails with exit code 2", () => {
    const result = runCli(["schema", "nope", "--json"]);
    expect(result.code).toBe(2);
    const payload = jsonOf(result);
    expect((payload.errors as Array<{ code: string }>)[0].code).toBe("INVALID_ARGUMENTS");
  });

  test("inspect measures an STL", () => {
    const result = runCli(["inspect", "box.stl", "--json"]);
    expect(result.code).toBe(0);
    const payload = jsonOf(result).result as { bounds: { size: number[] }; evidence?: unknown };
    expect(payload.bounds.size).toEqual([10, 20, 30]);
  });

  test("preview writes a PNG", () => {
    const result = runCli(["preview", "box.stl", "--out", "box.png", "--width", "200", "--height", "150", "--json"]);
    expect(result.code).toBe(0);
    const payload = jsonOf(result);
    expect((payload.artifacts as Array<{ type: string }>)[0].type).toBe("png");
    expect(payload.success).toBe(true);
  });

  test("parameters lists editable parameters", () => {
    const result = runCli(["parameters", "model.scad", "--json"]);
    expect(result.code).toBe(0);
    const parameters = (jsonOf(result).result as { parameters: Array<{ key: string }> }).parameters;
    expect(parameters.map((parameter) => parameter.key)).toEqual(["width", "depth"]);
  });

  test("edit writes a parameter change to a file", () => {
    const result = runCli(["edit", "model.scad", "--set", "width=42", "--out", "edited.scad", "--json"]);
    expect(result.code).toBe(0);
    expect((jsonOf(result).result as { path: string }).path).toBe("edited.scad");
    expect(runCli(["inspect", "box.stl", "--json"]).code).toBe(0);
  });

  test("a missing argument is a usage error with exit code 2", () => {
    const result = runCli(["render", "--json"]);
    expect(result.code).toBe(2);
    expect((jsonOf(result).errors as Array<{ code: string }>)[0].code).toBe("INVALID_ARGUMENTS");
  });

  test("an unknown command is a usage error", () => {
    const result = runCli(["frobnicate", "--json"]);
    expect(result.code).toBe(2);
    expect((jsonOf(result).errors as Array<{ code: string }>)[0].code).toBe("INVALID_ARGUMENTS");
  });

  test("a path outside the workspace is refused", () => {
    const result = runCli(["inspect", "../escape.stl", "--json"]);
    expect(result.code).toBe(2);
    expect((jsonOf(result).errors as Array<{ code: string }>)[0].code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  test("dry run reports the plan without writing artifacts", () => {
    const result = runCli(["render", "model.scad", "--out", "dry", "--dry-run", "--json"]);
    expect(result.code).toBe(0);
    const payload = jsonOf(result);
    expect((payload.execution as { dryRun?: boolean }).dryRun).toBe(true);
    expect(payload.artifacts).toBeUndefined();
  });

  test("human output goes to stdout and diagnostics to stderr", () => {
    const result = runCli(["inspect", "box.stl", "--verbose"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("inspect: completed");
    expect(result.stdout).toContain("bounds");
  });
});

describe("local CAD import", () => {
  test("exposes source operations without executing the worker on dry run", () => {
    for(const args of [["drawing","build","part.png","--no-repair"],["step","inspect","part.step"],["step","edit","part.stp","Widen bore","--no-vision"]]){
      const response=jsonOf(runCli([...args,"--dry-run","--json"]));
      expect(response.operation).toBe(args.slice(0,2).join("."));
      expect(response.execution).toMatchObject({dryRun:true,llmCalls:0});
    }
  });
  test("rejects a missing edit and an existing destination before running any models", async () => {
    expect(runCli(["step","edit","part.step","--json"]).code).toBe(2);
    await fs.writeFile(path.join(workspace,"part.png"),"placeholder");
    const result=jsonOf(runCli(["drawing","build","part.png","--out","box.stl","--json"]));
    expect(result.errors).toMatchObject([{code:"CONFLICT"}]);
  });
});

test("host arguments reach the core and STEP vision is opt-in", () => {
  const plan = (...args: string[]) => {
    const response = runCli([...args, "--dry-run", "--json"]);
    expect(response.code).toBe(0);
    return (jsonOf(response).result as { input: Record<string, unknown> }).input;
  };
  expect(plan("drawing", "build", "plate.png", "--source", "part.scad", "--constraints", "dims.json"))
    .toMatchObject({sourcePath:"part.scad", constraintsPath:"dims.json"});
  expect(plan("step", "edit", "part.step", "edit", "--features", "1")).toMatchObject({ vision:false, featureIds:[1] });
  expect(plan("step", "edit", "part.step", "edit", "--vision").vision).toBe(true);
  expect(runCli(["step", "edit", "part.step", "edit", "--vision=false", "--dry-run"]).code).toBe(2);
  for (const action of ["run", "repair", "visual-repair"]) {
    expect(plan("job", action, "id", "--source", "fix.scad").sourcePath).toBe("fix.scad");
  }
});
