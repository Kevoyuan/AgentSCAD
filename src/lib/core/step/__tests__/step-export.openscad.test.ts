import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { $ } from "bun";
import { compareStepToMesh, parseStep, parseStl, weldMesh, writeStepFromStl } from "../index";

const OPENSCAD = process.env.OPENSCAD_BIN || "openscad";
const OPTIONS = { timestamp: "2026-01-01T00:00:00" } as const;

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "agentscad-step-"));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function render(source: string, name: string, format: "binstl" | "asciistl" = "binstl"): Promise<Buffer> {
  const scadPath = path.join(workDir, `${name}.scad`);
  const stlPath = path.join(workDir, `${name}.${format}.stl`);
  await writeFile(scadPath, source, "utf8");
  await $`${OPENSCAD} --export-format ${format} -o ${stlPath} ${scadPath}`.quiet();
  return Buffer.from(await Bun.file(stlPath).arrayBuffer());
}

describe("STEP export of real OpenSCAD output", () => {
  test("a rendered box is one closed solid with the measured extents", async () => {
    const stl = await render("cube([20, 10, 5]);", "box");
    const result = writeStepFromStl(stl, OPTIONS);
    expect(result.representation).toBe("faceted_brep");
    expect(result.closedShellCount).toBe(1);

    const parsed = parseStep(result.step);
    expect(parsed.errors).toEqual([]);
    expect(parsed.units).toBe("mm");
    expect(parsed.bounds?.min).toEqual([0, 0, 0]);
    expect(parsed.bounds?.max).toEqual([20, 10, 5]);
    expect(parsed.shells[0].signedVolumeMm3).toBeCloseTo(1000, 2);
    expect(compareStepToMesh(parsed, weldMesh(parseStl(stl)))).toEqual([]);
  });

  test("a tessellated cylinder stays a closed solid near the analytic volume", async () => {
    const stl = await render("cylinder(h = 10, r = 5, $fn = 64);", "cylinder");
    const result = writeStepFromStl(stl, OPTIONS);
    const parsed = parseStep(result.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.closedShellCount).toBe(1);
    expect(parsed.faceCount).toBeGreaterThan(100);
    const volume = parsed.shells[0].signedVolumeMm3 ?? 0;
    // The 64-gon inscribed in r = 5 has area 800 * sin(2*pi/64) = 78.41 mm^2.
    expect(volume).toBeGreaterThan(780);
    expect(volume).toBeLessThan(790);
    expect(result.limitations[0]).toContain("faceted B-rep");
  });

  test("a part with a through hole is one closed shell with the hole removed", async () => {
    const stl = await render("difference() { cube(20); translate([10, 10, 0]) cylinder(h = 20, r = 4, $fn = 48); }", "hole");
    const parsed = parseStep(writeStepFromStl(stl, OPTIONS).step);
    expect(parsed.ok).toBe(true);
    expect(parsed.closedShellCount).toBe(1);
    const volume = parsed.shells[0].signedVolumeMm3 ?? 0;
    // 8000 mm^3 minus a 48-gon prism of radius 4 and height 20 (about 1002 mm^3).
    expect(volume).toBeGreaterThan(6950);
    expect(volume).toBeLessThan(7050);
  });

  test("two disjoint solids export as two solids in one file", async () => {
    const stl = await render("cube(10); translate([50, 0, 0]) cube(10);", "two");
    const result = writeStepFromStl(stl, OPTIONS);
    expect(result.closedShellCount).toBe(2);
    const parsed = parseStep(result.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.closedShellCount).toBe(2);
    expect(parsed.bounds?.max[0]).toBeCloseTo(60, 4);
  });

  test("ASCII STL from OpenSCAD is accepted", async () => {
    const stl = await render("cube([8, 8, 8]);", "ascii", "asciistl");
    expect(stl.subarray(0, 5).toString("utf8")).toBe("solid");
    const result = writeStepFromStl(stl, OPTIONS);
    const parsed = parseStep(result.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.shells[0].signedVolumeMm3).toBeCloseTo(512, 2);
    expect(compareStepToMesh(parsed, weldMesh(parseStl(stl)))).toEqual([]);
  });
});
