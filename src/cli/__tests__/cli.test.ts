import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolveCadPython, resolveStepRuntimeScript } from "@/lib/core/direct/cad-python";
import { sha256Of } from "@/lib/core/workspace/files";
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

function runCli(args: string[], env: Record<string, string> = {}): CliResult {
  const result = spawnSync(process.execPath, [CLI, ...args, "--workspace", workspace], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...env,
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
  const generate = ["drawing", "generate", "plate.step", "--spec", "drawing.json", "--out", "draft", "--preview-png", "--json"];
  test("drawing generate dry-run validates arguments, refuses overwrite and never creates output", () => {
    const dry = runCli([...generate, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(jsonOf(dry)).toMatchObject({ operation: "drawing.generate", execution: { dryRun: true, llmCalls: 0 },
      result: { input: { path: "plate.step", specPath: "drawing.json", outputDirectory: "draft", previewPng: true } } });
    expect(runCli([...generate, "--overwrite"]).code).toBe(2);
    expect(runCli([...generate, "--auto"]).code).toBe(2);
    expect(runCli(["drawing", "generate", "plate.step", "--out", "draft"]).code).toBe(2);
    expect(runCli(["drawing", "generate", "plate.step", "--spec", "drawing.json", "--formats", "svg,dxf", "--out", "draft"]).code).toBe(2);
    expect(existsSync(path.join(workspace, "draft"))).toBe(false);
  });

  test.skipIf(!process.env.AGENTSCAD_CAD_PYTHON && !existsSync(resolveCadPython()))(
    "drawing generate --auto emits SVG, PNG, PDF, DXF, sheet.json, spec.json and evidence.json", async () => {
      const step = path.join(workspace, "auto-plate.step");
      execFileSync(resolveCadPython(), [resolveStepRuntimeScript("test_drawing_generate.py"), "--plate", step]);
      const args = ["drawing", "generate", "auto-plate.step", "--standard"];
      expect(runCli([...args, "invalid", "--auto", "--out", "invalid"]).code).toBe(2);
      expect(runCli([...args, "custom", "--spec", "s.json", "--out", "invalid"]).code).toBe(2);
      for (const standard of ["third-angle", "custom"]) {
        const flags = standard === "custom" ? ["--convention", "third-angle"] : [];
        const result = runCli([...args, standard, "--auto", ...flags, "--out", standard, "--json"]);
        const sheet = JSON.parse(await fs.readFile(path.join(workspace, standard, "sheet.json"), "utf8"));
        expect(sheet.standardsReport.rules.filter((r: { status: string }) => r.status === "FAIL")).toEqual([]);
        expect(result.code).toBe(0);
        expect(JSON.parse(await fs.readFile(path.join(workspace, standard, "spec.json"), "utf8")))
          .toMatchObject({ standard, projectionConvention: "third-angle" });
      }
      const result = runCli([
        "drawing", "generate", "auto-plate.step", "--auto",
        "--formats", "svg,png,pdf,dxf", "--out", "auto-out", "--json",
      ]);
      expect(result.code).toBe(0);
      expect(jsonOf(result)).toMatchObject({ success: true, execution: { llmCalls: 0 } });
      for (const name of ["sheet.svg", "sheet.png", "sheet.pdf", "sheet.dxf", "sheet.json", "spec.json", "evidence.json"]) {
        expect(existsSync(path.join(workspace, "auto-out", name))).toBe(true);
      }
      const spec = JSON.parse(await fs.readFile(path.join(workspace, "auto-out", "spec.json"), "utf8"));
      expect(spec).toMatchObject({
        schemaVersion: "drawing-spec/2",
        unit: "mm",
        standard: "din-iso",
        projectionConvention: "first-angle",
        requestedViews: ["front", "top", "right", "iso"],
        dimensioning: { mode: "auto" },
        branding: { enabled: true, text: "Generated by AgentSCAD" },
        formats: ["svg", "png", "pdf", "dxf"],
      });
    }, 90_000);

  test.skipIf(!process.env.AGENTSCAD_CAD_PYTHON && !existsSync(resolveCadPython()))(
    "drawing generate produces a local draft, with strict exit 6 and missing Python exit 3", async () => {
      const step = path.join(workspace, "plate.step");
      execFileSync(resolveCadPython(), [resolveStepRuntimeScript("test_drawing_generate.py"), "--plate", step]);
      await fs.writeFile(path.join(workspace, "drawing.json"), JSON.stringify({
        schemaVersion: "drawing-spec/1", unit: "mm", sourceSha256: sha256Of(await fs.readFile(step)),
        sheet: { size: "A4", orientation: "portrait" }, frontViewDirection: [0, -1, 0], upDirection: [0, 0, 1],
        projectionConvention: "first-angle", requestedViews: ["front", "top", "right"], scale: "auto",
      }));
      const missing = runCli(generate, { AGENTSCAD_CAD_PYTHON: path.join(workspace, "missing.exe") });
      expect(missing.code).toBe(3);
      expect(jsonOf(missing)).toMatchObject({ errors: [{ code: "MISSING_DEPENDENCY" }] });
      const result = runCli(generate);
      expect(result.code).toBe(0);
      expect(jsonOf(result)).toMatchObject({ success: true, execution: { llmCalls: 0 } });
      expect(existsSync(path.join(workspace, "draft", "sheet.png"))).toBe(true);
      const strict = runCli([...generate.map(arg => arg === "draft" ? "draft-strict" : arg), "--strict"]);
      expect(strict.code).toBe(6);
      expect(jsonOf(strict)).toMatchObject({ success: true });
    }, 90_000);

  test.skipIf(!process.env.AGENTSCAD_CAD_PYTHON && !existsSync(resolveCadPython()))(
    "drawing generate resolves selected dimensions and rejects missing bores without output", async () => {
      const step = path.join(workspace, "selected.step");
      execFileSync(resolveCadPython(), [resolveStepRuntimeScript("test_drawing_generate.py"), "--plate", step]);
      const args = ["drawing", "generate", "selected.step", "--spec", "selected.json", "--out", "selected", "--json"];
      for (const diameterMm of [11, 12]) {
        await fs.writeFile(path.join(workspace, "selected.json"), JSON.stringify({
          schemaVersion: "drawing-spec/2", unit: "mm", sourceSha256: sha256Of(await fs.readFile(step)),
          sheet: { size: "auto" }, frontViewDirection: [0, -1, 0], upDirection: [0, 0, 1],
          projectionConvention: "first-angle", requestedViews: ["front", "top"], scale: "auto",
          dimensioning: { mode: "selected", selectors: [{ kind: "bore", axis: "z", id: "hole", diameterMm }] },
        }));
        const result = runCli([...args, "--strict"]);
        if (diameterMm === 11) {
          expect(jsonOf(result)).toMatchObject({ success: false, evidence: [{ id: "drawing:dimensions", status: "FAIL" }] });
          expect(existsSync(path.join(workspace, "selected"))).toBe(false);
        } else {
          expect(result.code).toBe(6);
          const sheet = JSON.parse(await fs.readFile(path.join(workspace, "selected", "sheet.json"), "utf8"));
          expect(sheet.dimensions).toMatchObject([{ id: "hole", label: "Ø12 THRU", source: "brep_nominal" }]);
        }
      }
    }, 90_000);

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
    expect(page.stdout).toContain("--no-preview");
    expect(page.stdout).toContain("--keep-review");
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

  test("a verified STEP with an advisory whole-volume residual still exits successfully", async () => {
    const runner = path.join(workspace, "native-step-report");
    const semanticWarnings = [
      { code: "SOURCE_DIMENSION_MISMATCH_UNIQUE_MATCH", message: "Using measured bore diameter." },
      { code: "BORE_PAIR_SOURCE_MISMATCH_UNIQUE_MATCH", message: "Using measured pair spacing." },
    ];
    await fs.writeFile(path.join(workspace, "test-input.step"), "test fixture");
    // Simulate the already-tested Python worker envelope, not CAD validity.
    await fs.writeFile(runner, [
      "#!/bin/sh",
      `printf '%s' test > "$2/model.step"`,
      "printf '%s' '" + JSON.stringify({
        task: "editing", validity: "Local STEP readback", reviewRequired: false,
        diagnostics: { warnings: [{ code: "WHOLE_VOLUME_DRIFT" }, ...semanticWarnings] },
      }) + `' > "$2/summary.json"`,
      "",
    ].join("\n"), { mode: 0o700 });
    const output = runCli([
      "step", "edit", "test-input.step", "test", "--no-vision", "--no-preview", "--out", "step-warning", "--json",
    ], { AGENTSCAD_CAD_PYTHON: runner });
    expect(output.code).toBe(0);
    const payload = jsonOf(output);
    expect(payload.success).toBe(true);
    expect(payload.result).toHaveProperty("diagnostics.warnings", [
      { code: "WHOLE_VOLUME_DRIFT" }, ...semanticWarnings,
    ]);
    for (const warning of semanticWarnings) {
      expect(payload.warnings).toContain(warning.message);
    }
    expect(payload.warnings).toContain(
      "STEP geometry verified; whole-volume residual is within the no-edit allowance. See summary.json.",
    );
  });

  test("bore relocation reports its signed integration warning without claiming no-edit calibration", async () => {
    const runner = path.join(workspace, "relocation-warning-report");
    await fs.writeFile(path.join(workspace, "relocation-input.step"), "test fixture");
    // Simulate only the worker transport envelope. CAD proof has independent Python tests.
    await fs.writeFile(runner, [
      "#!/bin/sh",
      `printf '%s' test > "$2/model.step"`,
      "printf '%s' '" + JSON.stringify({
        task: "editing", validity: "Local STEP readback", reviewRequired: false,
        diagnostics: { warnings: [{ code: "RELOCATION_WHOLE_VOLUME_DRIFT",
          signedResidualMm3: -0.078, strictLimitMm3: 0.001 }] },
      }) + `' > "$2/summary.json"`,
      "",
    ].join("\n"), { mode: 0o700 });
    for (const json of [true, false]) {
      const output = runCli([
        "step", "edit", "relocation-input.step", "test", "--no-vision", "--no-preview",
        "--out", json ? "relocation-json" : "relocation-text", ...(json ? ["--json"] : []),
      ], { AGENTSCAD_CAD_PYTHON: runner });
      expect(output.code).toBe(0);
      const messages = json ? JSON.stringify(jsonOf(output).warnings) : output.stdout;
      expect(messages).toContain("-0.078 mm³ exceeds 0.001 mm³");
      expect(messages).not.toContain("no-edit allowance");
    }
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
  test("STEP planning failures identify the planning stage without claiming a verification failure", async () => {
    const runner = path.join(workspace, "native-preflight-failure");
    await fs.writeFile(path.join(workspace, "failure.step"), "STEP fixture");
    const diagnostic = {
      version:"step-edit-intent-preflight/1", status:"unsupportedOperation", executionStatus:"notRun",
      candidateVerified:false, sourceSha256:"a".repeat(64), reason:"BLEND_UNSUPPORTED",
      message:"The requested curved blend has no supported operator.",
    };
    await fs.writeFile(runner, [
      "#!/bin/sh",
      "printf '%s' '" + JSON.stringify(diagnostic) + `' > "$2/step-edit-intent-preflight.json"`,
      `printf '%s' '{"active":"plan"}' > "$2/step-edit-timings.json"`,
      'printf "%s\n" "ValueError: Expected an explicit positive length in mm" >&2',
      "exit 1",
      "",
    ].join("\n"), {mode:0o700});
    const result = runCli(["step", "edit", "failure.step", "Replace the chamfer with a 3 mm fillet.",
      "--no-vision", "--no-preview", "--json"], {AGENTSCAD_CAD_PYTHON:runner});
    expect(result.code).toBe(5);
    const payload = jsonOf(result);
    expect(payload.success).toBe(false);
    expect(payload.artifacts ?? []).toEqual([]);
    const error = (payload.errors as Array<{code:string; stage:string; message:string; details:unknown}>)[0];
    expect(error.code).toBe("PLAN_FAILED");
    expect(error.stage).toBe("plan");
    expect(error.message).toContain("Expected an explicit positive length in mm");
    expect(error.details).toEqual({nativeStage:"plan",stepEditPreflight:diagnostic});
    const human = runCli(["step", "edit", "failure.step", "Replace the chamfer with a 3 mm fillet.",
      "--no-vision", "--no-preview"], {AGENTSCAD_CAD_PYTHON:runner});
    expect(human.code).toBe(5);
    expect(human.stdout).toContain("STEP preflight: The requested curved blend has no supported operator.");
  });

  test("A native not-run clarification is machine-readable before any candidate exists", async () => {
    const runner = path.join(workspace, "native-edit-preflight-clarification");
    await fs.writeFile(path.join(workspace, "frame.step"), "STEP fixture");
    const diagnostic = {
      version: "step-edit-intent-preflight/1", status: "needsClarification",
      executionStatus: "notRun", candidateVerified: false, sourceSha256: "b".repeat(64),
      reason: "WALL_PAIR_FRAME_CONFLICT", message: "Confirm the source coordinate frame.",
    };
    await fs.writeFile(runner, [
      "#!/bin/sh",
      "printf '%s' '" + JSON.stringify(diagnostic) + `' > "$2/step-edit-intent-preflight.json"`,
      `printf '%s' '{"active":"plan"}' > "$2/step-edit-timings.json"`,
      "exit 1",
      "",
    ].join("\n"), { mode: 0o700 });
    const output = runCli([
      "step", "edit", "frame.step", "Remove the matched pair.", "--no-vision", "--json",
    ], { AGENTSCAD_CAD_PYTHON: runner });
    expect(output.code).toBe(10);
    const payload = jsonOf(output);
    expect(payload).toMatchObject({
      status: "CLARIFICATION_REQUIRED", success: false, result: null,
      errors: [{
        code: "CLARIFICATION_REQUIRED", stage: "plan", message: diagnostic.message,
        details: { nativeStage: "plan", stepEditPreflight: diagnostic },
      }],
    });
    expect(payload.artifacts ?? []).toEqual([]);
  });

  test("A verification mismatch cannot be masked by a planning advisory", async () => {
    const runner = path.join(workspace, "native-edit-verification-mismatch");
    await fs.writeFile(path.join(workspace, "mismatch.step"), "STEP fixture");
    const diagnostic = {
      version: "step-edit-intent-preflight/1", status: "needsClarification",
      executionStatus: "notRun", candidateVerified: false, sourceSha256: "c".repeat(64),
      reason: "WALL_PAIR_FRAME_CONFLICT", message: "Confirm the source coordinate frame.",
    };
    await fs.writeFile(runner, [
      "#!/bin/sh",
      "printf '%s' '" + JSON.stringify(diagnostic) + `' > "$2/step-edit-intent-preflight.json"`,
      `printf '%s' '{"active":"readback"}' > "$2/step-edit-timings.json"`,
      `printf '%s' '{"status":"MISMATCH","reason":"The wrong bore moved"}' > "$2/verification-error.json"`,
      "exit 1",
      "",
    ].join("\n"), { mode: 0o700 });
    const output = runCli([
      "step", "edit", "mismatch.step", "Move one bore.", "--no-vision", "--json",
    ], { AGENTSCAD_CAD_PYTHON: runner });
    expect(output.code).toBe(5);
    expect(jsonOf(output)).toMatchObject({
      status: "FAILED", success: false, result: null,
      errors: [{
        code: "VERIFICATION_FAILED", stage: "verify", message: "MISMATCH: The wrong bore moved",
      }],
    });
  });

  test("STEP inspect forwards advisory intent without editing or invoking a model", async () => {
    const runner = path.join(workspace, "native-preflight-report");
    const instruction = "Decrease the overall thickness of the part by 5mm from 55mm to 50mm.";
    await fs.writeFile(path.join(workspace, "preflight.step"), "STEP fixture");
    await fs.writeFile(runner, [
      "#!/bin/sh",
      `test "$#" = 2 || exit 31`,
      `grep -Fq '"inspect":true' "$2/settings.json" || exit 32`,
      `grep -Fq '"text":${JSON.stringify(instruction)}' "$2/settings.json" || exit 33`,
      `grep -Fq '"vision":false' "$2/settings.json" || exit 34`,
      `printf '%s' '{"stepEditPreflight":{"status":"needsClarification"}}' > "$2/summary.json"`,
      "",
    ].join("\n"), { mode: 0o700 });
    const output = runCli([
      "step", "inspect", "preflight.step", "--instruction", instruction, "--json",
    ], { AGENTSCAD_CAD_PYTHON: runner });
    expect(output.code).toBe(0);
    const payload = jsonOf(output);
    expect(payload.operation).toBe("step.inspect");
    expect(payload.result).toEqual({stepEditPreflight:{status:"needsClarification"}});
    expect(payload.artifacts ?? []).toEqual([]);
    expect((payload.execution as {llmCalls:number}).llmCalls).toBe(0);
    expect(runCli(["step", "inspect", "preflight.step", "--instruction", instruction,
      "--plan", "not-read.json", "--json"], { AGENTSCAD_CAD_PYTHON: runner }).code).toBe(2);
  });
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

test("STEP material self-check is explicit, offline, and mutually exclusive with intent preflight", () => {
  const built = runCli(["step", "inspect", "part.step", "--material-self-check", "--dry-run", "--json"]);
  expect(built.code).toBe(0);
  expect(jsonOf(built)).toMatchObject({operation:"step.inspect", result:{input:{path:"part.step", materialSelfCheck:true}}});
  expect(runCli(["step", "inspect", "part.step", "--material-self-check", "--instruction", "resize", "--dry-run"]).code).toBe(2);
  expect(runCli(["step", "edit", "part.step", "resize", "--material-self-check", "--dry-run"]).code).toBe(2);
});


test("STEP circular-transition inventory is explicit and read-only", () => {
  const built = runCli(["step", "inspect", "part.step", "--circular-transitions", "--dry-run", "--json"]);
  expect(built.code).toBe(0);
  expect(jsonOf(built)).toMatchObject({operation:"step.inspect",
    result:{input:{path:"part.step", circularTransitions:true}}});
  for (const flags of [["--instruction", "resize"], ["--plan", "f.json"], ["--material-self-check"],
      ["--vision"], ["--features","0"], ["--out","result"]]) {
    expect(runCli(["step", "inspect", "part.step", "--circular-transitions", ...flags, "--dry-run"]).code).toBe(2);
  }
  expect(runCli(["step", "edit", "part.step", "resize", "--circular-transitions", "--dry-run"]).code).toBe(2);
});

test("drawing generate auto layout flags, compare-revisions, and step verify-accept wire cleanly", () => {
  const auto = runCli([
    "drawing", "generate", "plate.step", "--auto",
    "--auto-orientation", "--auto-views", "--auto-section",
    "--sheet-orientation", "auto", "--formats", "svg,pdf,dxf",
    "--out", "auto-layout", "--dry-run", "--json",
  ]);
  expect(auto.code).toBe(0);
  expect(jsonOf(auto)).toMatchObject({
    operation: "drawing.generate",
    execution: { dryRun: true, llmCalls: 0 },
    result: {
      input: {
        auto: true,
        autoOptions: {
          autoOrientation: true,
          autoViews: true,
          autoSection: true,
          sheetOrientation: "auto",
          formats: ["svg", "pdf", "dxf"],
        },
      },
    },
  });

  const rev = runCli(["drawing", "compare-revisions", "old/sheet.json", "new/sheet.json", "--out", "rev.json", "--dry-run", "--json"]);
  expect(rev.code).toBe(0);
  expect(jsonOf(rev)).toMatchObject({
    operation: "drawing.compareRevisions",
    result: { input: { oldSheetPath: "old/sheet.json", newSheetPath: "new/sheet.json", outputPath: "rev.json" } },
  });

  const acc = runCli([
    "step", "verify-accept", "src.step",
    "--spec", "req.json", "--candidate", "c1.step", "--candidate", "c2.step",
    "--promote-to", "accepted.step", "--max-attempts", "2", "--dry-run", "--json",
  ]);
  expect(acc.code).toBe(0);
  expect(jsonOf(acc)).toMatchObject({
    operation: "step.verifyAccept",
    result: {
      input: {
        sourcePath: "src.step",
        specPath: "req.json",
        candidatePaths: ["c1.step", "c2.step"],
        promoteTo: "accepted.step",
        maxAttempts: 2,
      },
    },
  });
});
