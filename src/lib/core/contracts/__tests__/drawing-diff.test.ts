import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { jsonSchemaForOperation, OPERATIONS, type OperationInput, parseOperationInput } from "../operations";

type DiffInput = OperationInput<"drawing.diff">;
const files = { drawingPath: "part.png", modelPath: "part.step" };
const section: DiffInput["section"] = { axis: "X", positionMm: -2.5, keepSide: -1 };
const orientation: DiffInput["orientation"] = { viewDir: [-1, 0, 0], upDir: [0, 0, 1] };
const regionBoxMm: DiffInput["regionBoxMm"] = [[-3, -2, -1], [1, 2, 3]];
const viewBox: DiffInput["viewBox"] = [0, 1, 800, 600];

function cli(...flags: string[]) {
  const script = path.resolve(import.meta.dir, "../../../../cli/agentscad.ts");
  const run = spawnSync(process.execPath, [
    script, "drawing", "diff", files.drawingPath, files.modelPath, ...flags, "--dry-run", "--json",
  ], { encoding: "utf8" });
  return { code: run.status, ...JSON.parse(run.stdout) };
}

describe("drawing.diff", () => {
  test("accepts a single crop or a views file and exports an offline schema", () => {
    for (const input of [files, { ...files, viewBox, regionBoxMm, section, orientation, includeHidden: false },
      { ...files, viewsPath: "views.json", includeHidden: true }]) {
      expect(parseOperationInput("drawing.diff", input)).toEqual(input);
    }
    expect(OPERATIONS["drawing.diff"]).toMatchObject({
      group: "drawing", requiresLLM: false, requiresNetwork: false, requiresDatabase: false,
    });
    expect(jsonSchemaForOperation("drawing.diff")).toMatchObject({
      required: ["drawingPath", "modelPath"],
      properties: {
        regionBoxMm: { type: "array" }, viewBox: { type: "array" }, section: { type: "object" }, orientation: { type: "object" },
        includeHidden: { type: "boolean" }, viewsPath: { type: "string" },
      },
    });
  });

  test("rejects conflicting views, degenerate crops and malformed parameters", () => {
    for (const fields of [
      { regionBoxMm: [0, 0, 0, 1, 1, 1] }, { regionBoxMm: [[0, 0, 0], [1, 1, Infinity]] },
      { regionBoxMm: [[0, 0, 0], [1, 0, 1]] }, { regionBoxMm: [[0, 0, 1], [1, 1, 0]] },
      { viewBox, viewsPath: "views.json" }, { viewBox: [] }, { viewBox: [1, 0, 1, 3] },
      { viewBox: [0, 1, 4, 0] }, { viewBox: [0, 0, Infinity, 4] },
      { section: { ...section, axis: "A" } }, { section: { ...section, keepSide: 0 } },
      { section: { ...section, positionMm: NaN } }, { section: { ...section, extra: true } },
      { orientation: { ...orientation, viewDir: [1, 2] } },
      { orientation: { ...orientation, upDir: [0, 1, Infinity] } }, { includeHidden: "false" },
    ]) {
      expect(() => parseOperationInput("drawing.diff", { ...files, ...fields })).toThrow();
    }
  });

  test("CLI forwards signed vectors, sections, crops and hidden edges", () => {
    const run = cli("--region-box", regionBoxMm.flat().join(","), "--view-box", viewBox.join(","), "--section", "x=-2.5:-1",
      "--orientation", "-1,0,0:0,0,1", "--no-hidden", "--out", "diff");
    expect(run.code).toBe(0);
    expect(run.result.input).toEqual({
      ...files, viewBox, regionBoxMm, section, orientation, includeHidden: false, outputDirectory: "diff",
    });
    expect(cli("--views", "views.json", "--section", "Z=0:+1").result.input).toMatchObject({
      viewsPath: "views.json", section: { axis: "Z", positionMm: 0, keepSide: 1 },
    });
  });

  test("CLI reports syntax errors before dispatch", () => {
    for (const args of [["--region-box", "0,0,1,1"], ["--region-box", "0,0,0,1,1,NaN"],
      ["--view-box", "0,,1,2"], ["--section", "Z=2:0"], ["--orientation", "1,2:0,1,0"]]) {
      const run = cli(...args);
      expect(run.code).toBe(2);
      expect(run.errors[0].code).toBe("INVALID_ARGUMENTS");
    }
  });
});
