import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { drawingGenerationSpecV2, type DrawingProjectionResult } from "../contracts";
import { resolveCadPython, resolveStepRuntimeScript } from "../direct/cad-python";
import { runOperation } from "../run-operation";
import { sha256Of } from "../workspace/files";
import { buildDrawingEvidence, layoutViews, renderReviewPng } from "../direct/drawing-sheet";
import { evaluateDrawingStandards, resolveDrawingProfile } from "../direct/drawing-standards";
import { pens } from "../direct/drawing-vector";

const spec = drawingGenerationSpecV2.parse({
  schemaVersion: "drawing-spec/2", unit: "mm", sourceSha256: sha256Of("fixture"), sheet: { size: "auto" },
  projectionConvention: "third-angle", frontViewDirection: [0,-1,0], upDirection: [0,0,1],
  requestedViews: ["front"], scale: "auto", formats: ["svg","png","pdf","dxf"],
});
const projection: DrawingProjectionResult = {
  sourceSha256: spec.sourceSha256, runtime: { python: "test", build123d: "test", ocp: "test" },
  modelBoundsMm: { min: [0,0,0], max: [80,46,12] },
  views: [{ name: "front", basis: { xAxis: [1,0,0], yAxis: [0,0,1], viewDir: [0,-1,0] },
    projectionMethod: "exact_hlr", approximationToleranceMm: null,
    primitives: [{ kind: "circle", layer: "visible", edgeClass: "sharp", approximated: false, cx: 30, cy: 12, r: 12 }] }],
};
const sheet = () => layoutViews(spec, projection, sha256Of("spec"));

test("resolve new, saved and conflicting conventions", () => {
  expect(resolveDrawingProfile()).toMatchObject({ standard: "din-iso", projectionConvention: "first-angle", unit: "mm" });
  expect(resolveDrawingProfile("third-angle").projectionConvention).toBe("third-angle");
  expect(resolveDrawingProfile("custom").projectionConvention).toBe("first-angle");
  expect(resolveDrawingProfile("custom","third-angle").status).toBe("OK");
  expect(resolveDrawingProfile("third-angle","first-angle").status).toBe("REVIEW_REQUIRED");
  expect(resolveDrawingProfile("din-iso",undefined,"in")).toMatchObject({ unit: "in", status: "REVIEW_REQUIRED" });
  expect(sheet().standardsReport).toMatchObject({ profile: "custom", profileStatus: "OK" });
  const s = layoutViews({ ...spec, standard: "din-iso" }, projection, sha256Of("spec"));
  expect(s.standardsProfile).toMatchObject({ projectionConvention: "third-angle", status: "REVIEW_REQUIRED",
    conflicts: [{ field: "projectionConvention", prescribed: "first-angle", overridden: "third-angle" }] });
  expect(buildDrawingEvidence(s,projection,{ sheetJsonSha256: "x", sheetSvgSha256: "y" }).evidence)
    .toContainEqual(expect.objectContaining({ id: "drawing:standard-profile", status: "NOT_RUN" }));
});

test("versioned references and explicit limits", () => {
  const report = evaluateDrawingStandards(sheet());
  expect(report.registryVersion).toBe("drawing-standards-rules/1");
  expect(report.rules.map(r => r.ruleId)).toEqual(["PROJ-001","LINE-001","LINE-002","FRAME-001","SCALE-001",
    "TITLE-001","DIM-001","DIM-002","GDT-001","FORMAL-001"].map(id => "STD-"+id));
  for (const r of report.rules) expect(["www.iso.org","www.dinmedia.de"]).toContain(new URL(r.sourceUrl).hostname);
  expect(report.rules.slice(-4).every(r => r.status === "NOT_RUN")).toBe(true);
  expect(report.summary.fail).toBe(0);
});

test("contradictory readings and unbound intent fail independently", () => {
  const s = sheet();
  s.dimensioning = { mode: "auto", maxDimensions: 24 };
  s.dimensions = [10,11].map(n => ({
    id: "x"+n, nominalValue: n, label: String(n), preferredView: "front", kind: "overall",
    source: "brep_nominal", unit: "mm", anchor: {
      sourceSha256: spec.sourceSha256, featureId: "width", entityType: "overall", axis: [1,0,0],
      datumMode: "part-min-corner", datumOriginMm: [0,0,0],
      centerMm: [5,0,0], pointsMm: [[0,0,0],[n,0,0]],
    },
  }));
  s.manufacturingIntent = { dimensionTolerances: [{ dimensionId: "missing", upperMm: 1, lowerMm: 0 }],
    gdtCallouts: [{ symbol: "flatness", toleranceMm: 0.1, datumRefs: ["B"] }] };
  const rules = evaluateDrawingStandards(s).rules;
  expect(rules.find(r => r.ruleId === "STD-DIM-002")?.status).toBe("FAIL");
  expect(rules.find(r => r.ruleId === "STD-GDT-001")).toMatchObject({ status: "FAIL",
    observed: { undeclared: ["B"], unbound: [expect.anything()], formDatums: [expect.anything()] } });
  expect(rules.at(-1)?.status).toBe("NOT_RUN");
});

const python = resolveCadPython();
for (const [part,flag] of [["mounting-plate","--plate"],["spacer","--bushing"],["bracket","--bracket"]]) {
  test.skipIf(!existsSync(python))("native repeatable DIN/ISO exports for "+part, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(),"drawing-standards-"));
    try {
      const file = part+".step";
      execFileSync(python,[resolveStepRuntimeScript("test_drawing_generate.py"),flag,path.join(workspace,file)]);
      const generate = async (outputDirectory: string) => {
        const response = await runOperation("drawing.generate",{ path: file, auto: true, outputDirectory,
          autoOptions: { formats: spec.formats } },{ workspace });
        expect(response.errors).toEqual([]);
        const read = (name: string) => fs.readFile(path.join(workspace,outputDirectory,name));
        const report = JSON.parse((await read("evidence.json")).toString());
        const s = JSON.parse((await read("sheet.json")).toString());
        expect(s.projectionConvention).toBe("first-angle");
        expect(report.standardsReport).toEqual(s.standardsReport);
        expect(report.standardsReport).toMatchObject({ profile: "din-iso", standardCompliance: "NOT_RUN",
          certificationClaim: false, profileStatus: "OK" });
        expect(report.standardsReport.rules.filter((r: { status: string }) => r.status === "FAIL")).toEqual([]);
        expect(response.evidence.find(e => e.id === "drawing:standard-profile")?.status).toBe("PASS");
        expect(response.evidence.find(e => e.id === "drawing:standard-compliance")?.status).toBe("NOT_RUN");
        const dxf = response.evidence.find(e => e.id === "drawing:export-dxf");
        expect(dxf?.status).toBe("PASS");
        expect((dxf?.details as { entities: { DIMENSION: number } }).entities.DIMENSION).toBeGreaterThan(0);
        const svg = (await read("sheet.svg")).toString();
        const [width,...dash] = pens.hidden;
        expect(svg).toContain(`stroke-width:${width};stroke-dasharray:${dash.join(" ")}`);
        expect((await read("sheet.pdf")).toString()).toContain(`${width} w [${dash.join(" ")}] 0 d`);
        const tags = (await read("sheet.dxf")).toString().split("\r\n");
        const hidden = tags.indexOf("HIDDEN");
        expect(hidden).toBeGreaterThan(0);
        const pattern = tags.indexOf("49", hidden);
        expect(tags.slice(pattern,pattern+8)).toEqual(["49",String(dash[0]),"74","0","49",String(-dash[1]),"74","0"]);
        expect(sha256Of(await renderReviewPng(svg))).toBe(report.sheetPngSha256);
        expect(report.specSha256).toBe(sha256Of(await read("spec.json")));
        expect(report.sourceSha256).toBe(sha256Of(await fs.readFile(path.join(workspace,file))));
        return Promise.all(["json","png","pdf","svg","dxf"].map(async ext => {
          const hash = sha256Of(await read("sheet."+ext));
          expect(report["sheet"+ext[0].toUpperCase()+ext.slice(1)+"Sha256"]).toBe(hash);
          return hash;
        }));
      };
      expect(await generate("first")).toEqual(await generate("repeat"));
    } finally {
      await fs.rm(workspace,{ recursive: true, force: true });
    }
  },120_000);
}
