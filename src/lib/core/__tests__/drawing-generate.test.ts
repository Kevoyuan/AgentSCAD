import { annotate } from "../direct/drawing-annotations";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildCapabilityReport } from "../capability-report";
import {
  drawingGenerationSpecV1, drawingGenerationSpecV2, drawingGenerateResult, exitCodeForResponse, type DrawingProjectionResult,
} from "../contracts";
import * as cad from "../direct/cad-python";
import { buildDrawingEvidence, layoutViews, renderDrawingSvg } from "../direct/drawing-sheet";
import { createAgentSCAD } from "../../../sdk";
import { runOperation } from "../run-operation";
import { sha256Of } from "../workspace/files";

const python = cad.resolveCadPython();
const native = Boolean(process.env.AGENTSCAD_CAD_PYTHON) || existsSync(python);
const spec = drawingGenerationSpecV1.parse({
  schemaVersion: "drawing-spec/1", unit: "mm", sourceSha256: sha256Of("fixture"), sheet: { size: "A4" },
  projectionConvention: "third-angle", frontViewDirection: [0, -1, 0], upDirection: [0, 0, 1],
  requestedViews: ["front"], scale: "auto",
});
const input = { path: "part.step", spec, outputDirectory: "new" };
const fixture: DrawingProjectionResult = {
  sourceSha256: spec.sourceSha256, runtime: { python: "test", build123d: "test", ocp: "test" },
  modelBoundsMm: { min: [0, 0, 0], max: [80, 46, 12] },
  views: [{
    name: "front", basis: { xAxis: [1, 0, 0], yAxis: [0, 0, 1], viewDir: [0, -1, 0] },
    projectionMethod: "exact_hlr", approximationToleranceMm: null,
    primitives: [
      { kind: "line", layer: "visible", edgeClass: "sharp", approximated: false, x1: 0, y1: 0, x2: 80, y2: 0 },
      { kind: "arc", layer: "visible", edgeClass: "sharp", approximated: false, cx: 10, cy: 5, r: 5,
        x1: 15, y1: 5, x2: 10, y2: 10, startAngle: 0, endAngle: Math.PI / 2, sweep: true, largeArc: false },
    ],
  }],
};
let workspace: string;
const file = (name: string) => path.join(workspace, name);
const run = (fields: Record<string, unknown> = {}) => runOperation("drawing.generate", { ...input, ...fields }, { workspace });

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-d1-"));
  await fs.writeFile(file(input.path), "fixture");
});
afterEach(async () => fs.rm(workspace, { recursive: true, force: true }));

test("refuses traversal, existing output, stale hashes and oversized files before launching Python", async () => {
  await fs.mkdir(file("existing"));
  for (const [fields, code] of [
    [{ path: "../outside.step" }, "PATH_OUTSIDE_WORKSPACE"],
    [{ outputDirectory: "../outside" }, "PATH_OUTSIDE_WORKSPACE"],
    [{ outputDirectory: "existing" }, "CONFLICT"],
    [{ spec: { ...spec, sourceSha256: "1".repeat(64) } }, "INVALID_INPUT"],
    [{ path: "plate.stl" }, "INVALID_INPUT"],
  ] as const) {
    const response = await run(fields);
    expect(response.errors[0]?.code).toBe(code);
    expect(response.execution.llmCalls).toBe(0);
  }
  await fs.writeFile(file("long.json"), " ".repeat(65537));
  expect((await run({ spec: undefined, specPath: "long.json" })).errors[0]?.code).toBe("INVALID_INPUT");
  await fs.truncate(file(input.path), 32 * 1024 * 1024 + 1);
  expect((await run()).errors[0]?.code).toBe("INVALID_INPUT");
  expect(existsSync(file("new"))).toBe(false);
});

test("rejects links in input and output paths, including a dangling output", async () => {
  await fs.mkdir(file("real"));
  await fs.writeFile(file("real/part.step"), "fixture");
  await fs.symlink(file("real"), file("link"), "junction");
  await fs.symlink(file("absent"), file("dangling"), "junction");
  for (const fields of [{ path: "link/part.step" }, { outputDirectory: "link/new" }, { outputDirectory: "dangling" }]) {
    expect((await run(fields)).errors[0]?.code).toBe("INVALID_INPUT");
  }
  expect(existsSync(file("real/new"))).toBe(false);
});

test("missing Python is a dependency error and the native probe is opt-in", async () => {
  const env = { ...process.env, AGENTSCAD_CAD_PYTHON: file("missing.exe"), AGENTSCAD_PROBE_DRAWING: "0" };
  const response = await runOperation("drawing.generate", input, { workspace, env });
  expect(response.errors[0]?.code).toBe("MISSING_DEPENDENCY");
  expect(exitCodeForResponse(response)).toBe(3);
  const report = await buildCapabilityReport({ env });
  expect(report.runtime.drawingProjection).toBeUndefined();
  expect(report.tools.find(t => t.name === "drawing.generate")).toMatchObject({ implemented: true, available: false });
  expect(existsSync(file("new"))).toBe(false);
});

test("rejects malformed worker response, mid-run replacements and explicit clipping", async () => {
  expect(() => cad.parseDrawingWorkerOutput("diagnostic\n{}")).toThrow("Malformed drawing worker output.");
  const worker = spyOn(cad, "runDrawingWorker");
  try {
    worker.mockResolvedValueOnce({ views: [] });
    expect((await run()).errors[0]?.code).toBe("CHECKER_FAILED");
    worker.mockResolvedValueOnce({ stage: "projection", error: "No visible HLR edges" });
    expect((await run()).evidence).toMatchObject([{ id: "drawing:projection", status: "FAIL" }]);
    worker.mockResolvedValueOnce({ stage: "input", error: "Expected exactly one solid" });
    expect((await run()).evidence).toMatchObject([{ id: "drawing:input", status: "FAIL" }]);
    worker.mockResolvedValueOnce(fixture);
    const clipped = await run({ spec: { ...spec, scale: { numerator: 5, denominator: 1 } } });
    expect(clipped.evidence).toMatchObject([{ id: "drawing:layout", status: "FAIL" }]);
    expect(existsSync(file("new"))).toBe(false);
    for (const name of ["spec.json", input.path]) {
      await fs.writeFile(file("spec.json"), JSON.stringify(spec));
      worker.mockImplementationOnce(async ([step, json]) => {
        expect(await fs.readFile(step, "utf8")).toBe("fixture");
        expect(JSON.parse(await fs.readFile(json, "utf8"))).toEqual(spec);
        await fs.rename(file(name), file(name + ".old"));
        await fs.writeFile(file(name), "changed");
        return fixture;
      });
      const response = await run({ specPath: "spec.json", spec: undefined });
      expect(response.errors[0]?.code).toBe("CONFLICT");
      expect(existsSync(file("new"))).toBe(false);
    }
    expect((await fs.readdir(workspace)).some(name => name.startsWith(".drawing-"))).toBe(false);
  } finally {
    worker.mockRestore();
  }
});

test("auto scale, Y-inverted analytic arcs, escaping and unverified fallback", () => {
  const sheet = layoutViews({ ...spec, metadata: { title: "<a&b>" } }, fixture, "0".repeat(64));
  expect(sheet.scale).toEqual({ numerator: 2, denominator: 1 });
  const svg = renderDrawingSvg(sheet);
  expect(svg).toContain(" A 10 10 0 0 0 ");
  expect(svg).toContain("&lt;a&amp;b&gt;");
  expect(svg).not.toMatch(/material|finish|approval|tolerance|revision|part number/i);
  expect(svg).toContain("DRAFT — UNVERIFIED (NO DIMENSIONS)");
  sheet.views[0].projectionMethod = "discretized_poly_hlr";
  const report = buildDrawingEvidence(sheet, fixture, { sheetJsonSha256: "a", sheetSvgSha256: "b" });
  expect(report.evidence.find(e => e.id === "drawing:projection")?.status).toBe("NOT_RUN");
});

test.skipIf(!native)("native plate generates hash-bound sheets with aligned views and the two projection symbols", async () => {
  execFileSync(python, [cad.resolveStepRuntimeScript("test_drawing_generate.py"), "--plate", file(input.path)]);
  const sourceSha256 = sha256Of(await fs.readFile(file(input.path)));
  const report = await buildCapabilityReport({ env: { ...process.env, AGENTSCAD_PROBE_DRAWING: "1" } });
  expect(report.runtime.drawingProjection).toEqual({ available: true });
  for (const projectionConvention of ["third-angle", "first-angle"]) {
    const third = projectionConvention === "third-angle";
    const json = JSON.stringify({ ...spec, sourceSha256, projectionConvention, formats: ["png"],
      requestedViews: ["front", "top", "right", "left", "iso"] });
    await fs.writeFile(file("spec.json"), json);
    const response = await run({ outputDirectory: projectionConvention, spec: undefined, specPath: "spec.json" });
    expect(response.errors).toEqual([]);
    expect(response.execution.llmCalls).toBe(0);
    expect(exitCodeForResponse(response)).toBe(0);
    expect(exitCodeForResponse(response, { strict: true })).toBe(6);
    expect(drawingGenerateResult.parse(response.result).reviewRequired).toBe(true);
    expect(response.artifacts.map(a => a.type)).toEqual(["sheet.svg", "sheet.json", "sheet.png", "evidence.json"]);
    const read = (name: string) => fs.readFile(file(projectionConvention + "/" + name));
    const svg = (await read("sheet.svg")).toString();
    const sheetJson = await read("sheet.json");
    const sheet = JSON.parse(sheetJson.toString()) as ReturnType<typeof layoutViews>;
    const png = await read("sheet.png");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    const evidence = JSON.parse((await read("evidence.json")).toString());
    expect(evidence).toMatchObject({
      schemaVersion: "drawing-evidence/1", checkerVersion: "drawing-generate/d1-v1",
      sourceSha256, specSha256: sha256Of(json), sheetJsonSha256: sha256Of(sheetJson),
      sheetSvgSha256: sha256Of(svg), sheetPngSha256: sha256Of(png), evidence: response.evidence,
    });
    expect(response.evidence.map(e => e.status)).toEqual(["PASS", "PASS", "PASS", "NOT_RUN", "NOT_RUN"]);
    expect(sheet).toMatchObject({ schemaVersion: "drawing-sheet/1", sourceSha256, specSha256: sha256Of(json) });
    expect(sheet.metadata).toBeUndefined();
    expect(sheet.views[1].primitives).toContainEqual(expect.objectContaining({ kind: "circle", cx: 21, cy: 17, r: 6 }));
    const [front, top, right, left, iso] = sheet.views.map(v => v.sheetTransform);
    expect(top.originX).toBe(front.originX);
    expect(right.originY).toBe(front.originY);
    expect(left.originY).toBe(front.originY);
    expect(new Set(sheet.views.map(v => v.sheetTransform.scale)).size).toBe(1);
    expect((top.originY - front.originY) * (third ? 1 : -1)).toBeGreaterThan(0);
    expect((right.originX - front.originX) * (third ? 1 : -1)).toBeGreaterThan(0);
    expect((left.originX - front.originX) * (third ? 1 : -1)).toBeLessThan(0);
    expect(iso.originX).toBeGreaterThan(front.originX);
    expect(svg).toContain(third ? '<circle cx="9" cy="12" r="6"/>' : '<circle cx="31" cy="12" r="6"/>');
    expect(svg).toContain(third ? 'points="20,9 36,6 36,18 20,15"' : 'points="4,9 20,6 20,18 4,15"');
    for (const [i, a] of sheet.views.map(v => v.sheetBoundsMm).entries()) {
      expect(a.minX).toBeGreaterThan(10);
      expect(a.maxY).toBeLessThan(200);
      expect(a.minY).toBeGreaterThanOrEqual(48);
      expect(a.maxX).toBeLessThan(287);
      for (const { sheetBoundsMm: b } of sheet.views.slice(0, i)) {
        expect(Math.max(a.minX - b.maxX, b.minX - a.maxX, a.minY - b.maxY, b.minY - a.maxY)).toBeGreaterThanOrEqual(6);
      }
    }
  }
}, 90_000);

const d2 = { ...spec, schemaVersion: "drawing-spec/2", sheet: { size: "auto" } };

test("v2 withholds the entire bundle on independent verifier mismatch", async () => {
  const worker = spyOn(cad, "runDrawingWorker");
  const verifier = spyOn(cad, "runDrawingScript");
  try {
    for (const stage of ["geometry-dimensions","export-dxf"]) {
      worker.mockResolvedValueOnce(fixture);
      verifier.mockResolvedValueOnce({ stage, error: "readback mismatch" });
      const response = await run({ spec: { ...d2, formats: ["dxf"] } });
      expect(response.evidence).toMatchObject([{ id: "drawing:"+stage, status: "FAIL" }]);
      expect(response.result).toBeNull();
      expect(existsSync(file("new"))).toBe(false);
    }
  } finally {
    worker.mockRestore();
    verifier.mockRestore();
  }
});

test("auto sheet tries A4 first, honors explicit scale, and keeps attribution separate from geometry", () => {
  const build = (options = {}) => layoutViews(drawingGenerationSpecV2.parse({ ...d2, ...options }), fixture, "0".repeat(64));
  const small = build();
  expect(small.sheet.size).toBe("A4");
  expect(small.scale).toEqual({ numerator: 2, denominator: 1 });
  const scale = { numerator: 4, denominator: 1 };
  expect(build({ scale }).sheet.size).toBe("A3");
  expect(() => build({ sheet: { size: "A4" }, scale })).toThrow("do not fit");
  expect(small.views[0].primitives).toEqual(fixture.views[0].primitives);
  expect(renderDrawingSvg(small)).toContain('id="layer-branding" data-non-geometric="true"');
  for (const sheet of [small, layoutViews(spec, fixture, "0".repeat(64))]) {
    expect(renderDrawingSvg(sheet)).toMatch(/<g id="layer-branding" data-non-geometric="true"><text [^>]+>Generated by AgentSCAD<\/text><\/g>/);
  }
  expect(renderDrawingSvg(layoutViews(spec, fixture, "0".repeat(64)))).toContain("Generated by AgentSCAD");
  const unbranded = drawingGenerationSpecV1.parse({ ...spec, branding: { enabled: false } });
  expect(renderDrawingSvg(layoutViews(unbranded, fixture, "0".repeat(64)))).not.toContain("layer-branding");
  expect(renderDrawingSvg(build({ branding: { enabled: false } }))).not.toContain("layer-branding");
  expect(renderDrawingSvg(build({ branding: { text: "A&B <C>" } }))).toContain("A&amp;B &lt;C&gt;");
  expect(buildDrawingEvidence(small, fixture, { sheetJsonSha256: "a", sheetSvgSha256: "b" })
    .evidence[3].status).toBe("NOT_RUN");
});

test("rejects absent measurements and unsatisfiable annotation tiers before publishing", async () => {
  const worker = spyOn(cad, "runDrawingWorker");
  const spec = { ...d2, dimensioning: { mode: "auto" } };
  try {
    worker.mockResolvedValueOnce(fixture);
    expect((await run({ spec })).errors[0]?.code).toBe("CHECKER_FAILED");
    const features = Array.from({ length: 10 }, (_, i) => ({
      id: "step" + i, kind: "step", axis: [1, 0, 0], pointsMm: [[0, 0, 0], [i+1, 0, 0]],
      nominalValue: i+1, centerMm: [(i+1)/2, 0, 0],
    }));
    const dimensions = features.map(({ id, kind, nominalValue, ...rest }) => ({
      id, kind, nominalValue, source: "brep_nominal", unit: "mm", preferredView: "front", label: String(nominalValue),
      anchor: { ...rest, entityType: kind, featureId: id, datumMode: "part-min-corner",
        datumOriginMm: [0, 0, 0], sourceSha256: fixture.sourceSha256 },
    }));
    worker.mockResolvedValueOnce({ ...fixture, features, dimensions, centers: [] });
    expect((await run({ spec })).evidence).toMatchObject([{ id: "drawing:layout", status: "FAIL" }]);
    expect(existsSync(file("new"))).toBe(false);
  } finally {
    worker.mockRestore();
  }
});

test.skipIf(!native)("native nominal plate and sectioned bracket have clear annotation boxes and bounded evidence", async () => {
  for (const bracket of [false, true]) {
    const name = bracket ? "bracket" : "plate";
    execFileSync(python, [cad.resolveStepRuntimeScript("test_drawing_generate.py"), "--" + name, file(input.path)]);
    const sourceSha256 = sha256Of(await fs.readFile(file(input.path)));
    const sectionView = bracket ? { planeAxis: "y", positionMm: 16, keepSide: 1, parentView: "top" } : undefined;
    const response = await run({ outputDirectory: name, spec: { ...d2, sourceSha256, sectionView,
      requestedViews: ["front", "top", "right"], dimensioning: { mode: "auto", excludeIds: ["overall_y"] } } });
    expect(response.errors).toEqual([]);
    const sheet = JSON.parse(await fs.readFile(file(name + "/sheet.json"), "utf8")) as ReturnType<typeof layoutViews>;
    const svg = await fs.readFile(file(name + "/sheet.svg"), "utf8");
    expect(sheet.sheet.size).toBe("A4");
    expect(sheet.dimensions?.some(d => d.id === "overall_y")).toBe(false);
    expect(sheet.dimensions?.every(d => d.anchor.sourceSha256 === sourceSha256)).toBe(true);
    expect(response.evidence.map(e => e.status)).toEqual(["PASS", "PASS", "PASS", "PASS", "NOT_RUN",
      "PASS", "NOT_RUN", ...(bracket ? ["PASS" as const] : []), "PASS"]);
    expect(response.evidence.at(-1)?.id).toBe("drawing:standard-profile");
    expect(response.evidence.slice(5,7).map(e => e.id)).toEqual(["drawing:geometry-dimensions", "drawing:manufacturing-intent"]);
    expect(response.evidence[3].measurement?.value).toBe(sheet.dimensions!.length);
    expect(response.evidence[3].scope).toContain("remain NOT_RUN");
    expect(svg).toContain("DRAFT — B-REP NOMINAL DIMENSIONS ONLY (NO MFG TOLERANCES)");
    expect(svg).toContain("rotate(-90)");
    expect(svg).toContain(bracket ? "R6" : "Ø12 THRU");
    if (bracket) {
      expect(svg).toContain("SECTION A-A");
      expect(svg).toContain('class="hatch"');
      expect(sheet.section!.loops.length).toBe(2);
      expect(sheet.section!.hatchPitchMm * sheet.section!.sheetTransform.scale).toBeCloseTo(2.75);
    }
    const views = [...sheet.views, ...(sheet.section ? [sheet.section] : [])];
    for (const [i, view] of views.entries()) {
      const { sheetBoundsMm: b, sheetTransform: t, annotations } = view;
      expect(b.minY).toBeGreaterThanOrEqual(48);
      expect(b.maxY).toBeLessThan(sheet.sheet.heightMm-10);
      expect(b.minX).toBeGreaterThan(10);
      expect(b.maxX).toBeLessThan(sheet.sheet.widthMm-10);
      for (const { sheetBoundsMm: a } of views.slice(0, i)) {
        expect(Math.max(a.minX-b.maxX, b.minX-a.maxX, a.minY-b.maxY, b.minY-a.maxY)).toBeGreaterThanOrEqual(6);
      }
      for (const [j, { box }] of annotations!.labels.entries()) {
        expect(box.minX+t.originX).toBeGreaterThan(b.minX);
        expect(box.maxX+t.originX).toBeLessThan(b.maxX);
        expect(box.minY+t.originY).toBeGreaterThan(b.minY);
        expect(box.maxY+t.originY).toBeLessThan(b.maxY);
        for (const a of [annotations!.geometry, ...annotations!.labels.slice(0, j).map(l => l.box)]) {
          expect(Math.max(a.minX-box.maxX, box.minX-a.maxX, a.minY-box.maxY, box.minY-a.maxY)).toBeGreaterThan(0);
        }
      }
    }
  }
}, 90_000);

test.skipIf(!native)("SDK generateDrawing auto mode emits spec.json and honors brandingEnabled: false", async () => {
  execFileSync(python, [cad.resolveStepRuntimeScript("test_drawing_generate.py"), "--plate", file(input.path)]);
  const sourceSha256 = sha256Of(await fs.readFile(file(input.path)));
  const sdk = createAgentSCAD({ workspace });
  const response = await sdk.generateDrawing({
    path: input.path,
    auto: true,
    autoOptions: { formats: ["svg"], brandingEnabled: false },
    outputDirectory: "sdk-auto",
  });
  expect(response.errors).toEqual([]);
  expect(response.execution.llmCalls).toBe(0);
  expect(drawingGenerateResult.parse(response.result)).toMatchObject({
    outputDirectory: "sdk-auto",
    sourceSha256,
    views: ["front", "top", "right", "iso"],
    reviewRequired: true,
  });
  expect(response.artifacts.map(a => a.type)).toEqual(["sheet.svg", "sheet.json", "spec.json", "evidence.json"]);
  const emittedSpec = JSON.parse(await fs.readFile(file("sdk-auto/spec.json"), "utf8"));
  expect(emittedSpec).toMatchObject({
    schemaVersion: "drawing-spec/2",
    sourceSha256,
    unit: "mm",
    standard: "din-iso",
    projectionConvention: "first-angle",
    requestedViews: ["front", "top", "right", "iso"],
    dimensioning: { mode: "auto" },
    branding: { enabled: false, text: "Generated by AgentSCAD" },
  });
  const svg = await fs.readFile(file("sdk-auto/sheet.svg"), "utf8");
  expect(svg).not.toContain("layer-branding");
}, 90_000);

test("a longer offset whose extension crosses the first label switches sides", () => {
  const dimensions: DrawingProjectionResult["dimensions"] = [10, 30].map((n, i) => ({
    id: "offset" + i, nominalValue: n, label: String(n), preferredView: "front", kind: "location",
    source: "brep_nominal", unit: "mm", anchor: {
      sourceSha256: spec.sourceSha256, featureId: "hole" + i, entityType: "location", axis: [1, 0, 0],
      centerMm: [5*i+n, 0, 0], pointsMm: [[5*i, 0, 0], [5*i+n, 0, 0]],
      datumMode: "declared", datumOriginMm: [5*i, 0, 0],
    },
  }));
  const result = annotate(fixture.views[0], { minX: 0, minY: 0, maxX: 80, maxY: 10 }, 1,
    { ...fixture, dimensions });
  expect(result?.labels[0].center[1]).toBeLessThan(0);
  expect(result?.labels[1].center[1]).toBeGreaterThan(10);
});

test("automatic orientation fits tall views in portrait and reports impossible scales", () => {
  const tall = structuredClone(fixture);
  const line = tall.views[0].primitives[0];
  if (line.kind !== "line") throw new Error("Missing test line");
  line.y2 = 190;
  const build = (numerator: number) => layoutViews(drawingGenerationSpecV2.parse({
    ...d2, sheet: { size: "auto", orientation: "auto" }, scale: { numerator, denominator: 1 },
  }), tall, "0".repeat(64));
  expect(build(1).sheet).toMatchObject({ size: "A4", orientation: "portrait" });
  try {
    build(100);
    throw new Error("Expected overflow");
  } catch (error) {
    expect(error).toMatchObject({ code: "GEOMETRY_VALIDATION_FAILED", stage: "drawing",
      details: { drawingCheck: "layout", reasonCode: "LAYOUT_OVERFLOW", overflow: {
        attemptedSizes: ["A4", "A3"], attemptedOrientations: ["landscape", "portrait"],
        attemptedScales: [{ numerator: 100, denominator: 1 }], lastFailure: { reason: expect.any(String) },
      } } });
  }
});

test.skipIf(!native)("recommended plate axes and section survive independent STEP readback", async () => {
  execFileSync(python, [cad.resolveStepRuntimeScript("test_drawing_generate.py"), "--plate", file(input.path)]);
  const response = await createAgentSCAD({ workspace }).generateDrawing({
    path: input.path, auto: true, outputDirectory: "recommended",
    autoOptions: { autoOrientation: true, autoViews: true, autoSection: true, sheetOrientation: "auto" },
  });
  expect(response.errors).toEqual([]);
  expect(response.evidence).toContainEqual(expect.objectContaining({ id: "drawing:geometry-dimensions", status: "PASS" }));
  const resolved = JSON.parse(await fs.readFile(file("recommended/spec.json"), "utf8"));
  expect(resolved).toMatchObject({ frontViewDirection: [0, 0, 1], upDirection: [0, 1, 0],
    requestedViews: ["front", "top", "right", "iso"], sectionView: { parentView: "front", planeAxis: "x" } });
  const sheet = JSON.parse(await fs.readFile(file("recommended/sheet.json"), "utf8"));
  expect(["landscape", "portrait"]).toContain(sheet.sheet.orientation);
}, 90_000);
