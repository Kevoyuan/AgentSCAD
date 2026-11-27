import { writeScadParameters } from "@/lib/tools/scad-parameter-writer";
import { meshBounds, readBinaryStl } from "@/lib/geometry/stl-mesh";
import { mkdtemp, readFile, rm, stat, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { renderPng, renderStl } from "@/lib/tools/scad-renderer";

async function hasOpenScad(): Promise<boolean> {
  try {
    await $`${process.env.OPENSCAD_BIN || "openscad"} --version`.quiet();
    return true;
  } catch {
    return false;
  }
}

async function hasPythonMeshDependencies(): Promise<boolean> {
  try {
    await $`python3 -c "import trimesh, numpy, scipy, rtree"`.quiet();
    return true;
  } catch {
    return false;
  }
}

const openscadAvailable = await hasOpenScad();

if (!openscadAvailable) {
  console.warn("Skipping OpenSCAD integration tests: openscad not found.");
}

const describeOpenScad = openscadAvailable ? describe : describe.skip;

describeOpenScad("scad-renderer OpenSCAD integration", () => {
  test("edited spacer variants preserve the two side allowances and fixed thickness", async () => {
    const source = [
      "span = 12;",
      "allowance = 2;",
      "cube([span + 2 * allowance, span, 4]);",
    ].join("\n");
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentscad-spacer-"));
    async function measure(model: string, span: number, allowance: number) {
      const input = path.join(dir, "variant.scad");
      const output = path.join(dir, "variant.stl");
      await writeFile(input, writeScadParameters(model, { span, allowance }));
      await $`${process.env.OPENSCAD_BIN || "openscad"} --export-format binstl -o ${output} ${input}`.quiet();
      const { min, max } = meshBounds(readBinaryStl(await readFile(output)));
      return max.map((end, axis) => end - min[axis]);
    }
    try {
      for (const [span, allowance] of [[12, 2], [8, 0], [20, 2], [20, 4]]) {
        expect(await measure(source, span, allowance)).toEqual([span + 2 * allowance, span, 4]);
      }
      // A hardcoded width matches the default but fails the edited variant.
      const frozen = source.replace("span + 2 * allowance", "16");
      expect(await measure(frozen, 12, 2)).toEqual([16, 12, 4]);
      expect(await measure(frozen, 20, 4)).toEqual([16, 20, 4]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("renders SCAD source to STL and PNG artifacts", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "agentscad-openscad-test-"));
    const scadPath = path.join(tempDir, "model.scad");
    const stlPath = path.join(tempDir, "model.stl");
    const pngPath = path.join(tempDir, "preview.png");

    await writeFile(
      scadPath,
      [
        "$fn = 24;",
        "difference() {",
        "  cube([20, 12, 4], center = true);",
        "  translate([-5, 0, 0]) cylinder(h = 8, d = 3, center = true);",
        "  translate([5, 0, 0]) cylinder(h = 8, d = 3, center = true);",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );

    await renderStl(scadPath, stlPath);
    await renderPng(scadPath, pngPath);

    await expect(stat(stlPath).then((result) => result.size)).resolves.toBeGreaterThan(0);
    await expect(stat(pngPath).then((result) => result.size)).resolves.toBeGreaterThan(0);

    if (!(await hasPythonMeshDependencies())) {
      console.warn("Skipping mesh validation assertion: Python mesh dependencies are not installed.");
      return;
    }

    const validation = await $`python3 scripts/validate_stl.py ${stlPath} --min-wall 1.2`.text();
    const parsed = JSON.parse(validation);

    expect(parsed.error).toBeFalsy();
    expect(parsed.summary.total).toBeGreaterThan(0);
    expect(parsed.summary.boundingBox).toBeTruthy();
  });
});
