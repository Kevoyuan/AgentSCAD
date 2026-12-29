import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { drawingGenerationSpecV2, type DrawingProjectionResult } from "../contracts";
import { resolveCadPython, resolveStepRuntimeScript } from "../direct/cad-python";
import { renderDrawingDxf } from "../direct/drawing-dxf";
import { pdfLiteral, renderDrawingPdf } from "../direct/drawing-pdf";
import { buildDrawingEvidence, layoutViews, renderDrawingSvg, type Sheet } from "../direct/drawing-sheet";
import { verifyDrawing, verifyDrawingLayout, verifyDrawingPdf, verifyDrawingSvg } from "../direct/drawing-verify";
import { runOperation } from "../run-operation";
import { sha256Of } from "../workspace/files";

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

test("v2 without dimensions or explicit manufacturing fields cannot earn either PASS", () => {
  const s = layoutViews({ ...spec, manufacturingIntent: { datums: [{ label: "A", description: "Base" }] } },
    projection, sha256Of("spec"));
  const hashes = { sheetJsonSha256: sha256Of(JSON.stringify(s)), sheetSvgSha256: sha256Of(renderDrawingSvg(s)) };
  const report = buildDrawingEvidence(s,projection,hashes,{ sourceSha256: s.sourceSha256, sheetSha256: hashes.sheetJsonSha256,
    dimensions: 0, hatchSegments: 0, maxError: { mm: 0, deg: 0 } });
  for (const id of ["drawing:geometry-dimensions", "drawing:manufacturing-intent", "drawing:standard-compliance"]) {
    expect(report.evidence.find(e => e.id === id)?.status).toBe("NOT_RUN");
  }
  verifyDrawingLayout(s);
  s.sheet.notesBlockMm!.maxX = s.sheet.titleBlockMm.maxX;
  expect(() => verifyDrawingLayout(s)).toThrow("manufacturing notes");
});

test("independent sheet checks reject altered transforms and overlapping or clipped annotation boxes", () => {
  verifyDrawingLayout(sheet());
  for (const change of [
    (s: Sheet) => s.scale.numerator++,
    (s: Sheet) => s.views[0].sheetTransform.originX += 20,
    (s: Sheet) => s.views[0].annotations!.labels.push(s.views[0].annotations!.labels[0]),
    (s: Sheet) => s.views[0].annotations!.labels[0].box.minX -= 100,
    (s: Sheet) => s.views[0].sheetBoundsMm.minY = 11,
  ]) {
    const s = sheet();
    change(s);
    expect(() => verifyDrawingLayout(s)).toThrow();
  }
  expect(() => layoutViews({ ...spec, manufacturingIntent: {
    dimensionTolerances: [{ dimensionId: "absent", upperMm: 0.01, lowerMm: -0.01 }],
  } }, projection, "a")).toThrow("measured mm dimension");
});

test("mutating returned sheet scale or branding does not affect subsequent layoutViews calls", () => {
  const allowedScales = new Set(["5:1", "2:1", "1:1", "1:2", "1:5", "1:10", "1:20", "1:50", "1:100"]);
  const before = sheet();
  const baselineSvg = renderDrawingSvg(before);
  before.scale.numerator++;
  before.branding.enabled = false;
  const after = sheet();
  expect(after.scale).toEqual({ numerator: 2, denominator: 1 });
  expect(allowedScales.has(`${after.scale.numerator}:${after.scale.denominator}`)).toBe(true);
  expect(after.branding.enabled).toBe(true);
  verifyDrawingLayout(after);
  expect(renderDrawingSvg(after)).toBe(baselineSvg);
});

test("PDF is deterministic, searchable, physically sized and raster-free with an accurate cubic circle", () => {
  const s = sheet();
  const pdf = renderDrawingPdf(s);
  expect(renderDrawingPdf(s)).toEqual(pdf);
  verifyDrawingPdf(s,pdf);
  expect(pdfLiteral("Ø ± — · ↧ °")).toBe("\\330 \\261 - \\267 DEPTH  \\260");
  const content = pdf.toString("ascii");
  expect(content).toContain("/MediaBox [0 0 841.88976378 595.27559055]");
  expect(content).toContain("0.13 w [6 1 1 1] 0 d");
  expect(content).toContain("(MATERIAL: UNSPECIFIED) Tj ET");
  expect(content).toContain("(TOLERANCE: NOT PROVIDED) Tj ET");
  expect(content).not.toContain("/Subtype /Image");
  for (const [from,to] of [["841.88976378","840.88976378"],["FRONT","WRONG"],
    ["/Subtype /Type1","/Subtype /Image"],["%PDF-1.4","%PDF-1.0"]]) {
    expect(() => verifyDrawingPdf(s, Buffer.from(content.replace(from,to)))).toThrow();
  }
  const { originX, originY, scale } = s.views[0].sheetTransform;
  const [move,...curves] = content.split("0.35 w [] 0 d\n").at(-1)!.split("\nS\n")[0].split("\n");
  let [x,y] = move.split(" ").map(Number);
  expect(curves.length).toBeGreaterThan(4);
  for (const op of curves) {
    const [a,b,c,d,e,f] = op.split(" ").map(Number);
    for (let k = 0; k <= 32; k++) {
      const t = k/32, u = 1-t;
      const at = (p: number,q: number,r: number,s: number) => u**3*p+3*t*u*u*q+3*u*t*t*r+t**3*s;
      const radius = Math.hypot(at(x,a,c,e)-originX-30*scale,at(y,b,d,f)-originY-12*scale);
      expect(Math.abs(radius-12*scale)).toBeLessThan(1e-4);
    }
    [x,y] = [e,f];
  }
});

test("branding changes only text in the non-geometric strip across SVG, PDF and DXF", () => {
  const s = sheet();
  const svg = renderDrawingSvg(s);
  const pdf = renderDrawingPdf(s).toString();
  const dxf = renderDrawingDxf(s).toString();
  verifyDrawingSvg(s,svg);
  expect(() => verifyDrawingSvg(s,svg.replace("FRONT","WRONG"))).toThrow();
  const off = { ...s, branding: { enabled: false, text: "Unused" } };
  expect(svg.replace(/<g id="layer-branding"[^>]*><text [^>]+>Generated by AgentSCAD<\/text><\/g>/,""))
    .toBe(renderDrawingSvg(off));
  const stream = (p: string) => p.split("\nstream\n")[1].split("endstream")[0];
  expect(stream(pdf).replace(/^BT .* \(Generated by AgentSCAD\) Tj ET\n/m,"")).toBe(stream(renderDrawingPdf(off).toString()));
  const branded = dxf.split("\r\n0\r\nTEXT\r\n").filter(e => e.includes("\r\n8\r\nBRANDING\r\n"));
  expect(branded).toHaveLength(1);
  expect(branded[0]).toContain("Generated by AgentSCAD");
  expect(renderDrawingDxf(off).toString()).not.toContain("Generated by AgentSCAD");
  const custom = { ...s, branding: { enabled: true, text: "Workshop 2" } };
  for (const exportText of [renderDrawingSvg(custom),renderDrawingPdf(custom).toString(),renderDrawingDxf(custom).toString()]) {
    expect(exportText).toContain("Workshop 2");
    expect(exportText).not.toContain("Generated by AgentSCAD");
  }
});

const python = resolveCadPython();
test.skipIf(!process.env.AGENTSCAD_CAD_PYTHON && !existsSync(python))(
  "all four formats round-trip with and without explicit manufacturing intent", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(),"agentscad-d3-"));
    const step = path.join(workspace,"part.step");
    try {
      execFileSync(python,[resolveStepRuntimeScript("test_drawing_generate.py"),"--plate",step]);
      const sourceSha256 = sha256Of(await fs.readFile(step));
      for (const explicit of [false,true]) {
        const outputDirectory = explicit ? "mfg" : "draft";
        const metadata = explicit ? { title: "MOUNTING PLATE", material: "6061-T6 Al", surfaceFinish: "Ra 1.6",
          drawingNumber: "MP-01", generalTolerance: "ISO 2768-mK", sheetNumber: "1 OF 1",
          standardReference: "ISO 128-3 / ISO 129-1", revision: "B", drawnBy: "Engineer" } : undefined;
        const manufacturingIntent = explicit ? {
          dimensionTolerances: [{ dimensionId: "bore", upperMm: 0.1, lowerMm: -0.05 },
            { dimensionId: "overall_x", upperMm: 0.05, lowerMm: -0.05 }],
          datums: [{ label: "A", description: "Base face" }],
          gdtCallouts: [{ symbol: "parallelism", toleranceMm: 0.02, datumRefs: ["A"], target: "Top face" }],
        } : undefined;
        const response = await runOperation("drawing.generate", { path: "part.step", outputDirectory,
          spec: { ...spec, sourceSha256, requestedViews: ["front","top","right"], dimensioning: { mode: "auto" },
            metadata, manufacturingIntent } }, { workspace });
        expect(response.errors).toEqual([]);
        const stage = path.join(workspace,outputDirectory);
        const read = (ext: string) => fs.readFile(path.join(stage,"sheet."+ext));
        const report = JSON.parse(await fs.readFile(path.join(stage,"evidence.json"),"utf8"));
        expect(report.evidence).toEqual(response.evidence);
        const row = (name: string) => response.evidence.find(e => e.id === "drawing:"+name)!;
        expect(row("standard-compliance").status).toBe("NOT_RUN");
        expect(row("manufacturing-intent").status).toBe(explicit ? "PASS" : "NOT_RUN");
        expect(row("geometry-dimensions")).toMatchObject({ status: "PASS", details: { count: 9 } });
        expect(row("export-pdf").status).toBe("PASS");
        expect(row("export-dxf")).toMatchObject({ status: "PASS", details: {
          layers: { BRANDING: 1 }, entities: { DIMENSION: 9 }, nativeDimensions: { count: 9 },
          unsupportedDimensions: [], associativeDimensions: false, autocadValidated: false } });
        expect(row("export-dxf").scope).toContain("Generated by AgentSCAD");
        for (const ext of ["json","png","svg","pdf","dxf"]) {
          expect(report["sheet"+ext[0].toUpperCase()+ext.slice(1)+"Sha256"]).toBe(sha256Of(await read(ext)));
        }
        const svg = (await read("svg")).toString(), pdf = (await read("pdf")).toString(), dxf = (await read("dxf")).toString();
        for (const value of explicit ? ["6061-T6 Al","Ra 1.6","ISO 2768-mK","PARALLELISM","Top face","Base face",
          "ISO 128-3 / ISO 129-1","1 OF 1","Engineer","MP-01","REV B","+0.10/-0.05"] : ["MATERIAL: UNSPECIFIED","TOLERANCE: NOT PROVIDED"]) {
          for (const text of [svg,pdf,dxf]) expect(text).toContain(value);
        }
        expect(pdf).toContain("\\33012 THRU");
        expect(dxf).toContain("\\U+00D812 THRU");
        if (explicit) {
          expect(svg).toContain("80 ±0.05");
          expect(pdf).toContain("80 \\2610.05");
          expect(dxf).toContain("80 \\U+00B10.05");
        }
        await expect(verifyDrawing(stage,{ ...report, sheetSvgSha256:"0".repeat(64) },{ workspace }))
          .rejects.toThrow("digest mismatch");
      }
    } finally {
      await fs.rm(workspace,{ recursive:true, force:true });
    }
  }, 90_000);
