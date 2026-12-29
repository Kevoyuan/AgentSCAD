import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AgentScadError, type OperationContext } from "../contracts";
import { sha256Of } from "../workspace/files";
import { runDrawingScript } from "./cad-python";
import type { Box } from "./drawing-annotations";
import type { Sheet } from "./drawing-sheet";
import { drawingVectors } from "./drawing-vector";

export type DrawingHashes = {
  sheetJsonSha256: string; sheetSvgSha256: string; sheetPngSha256?: string;
  sheetPdfSha256?: string; sheetDxfSha256?: string;
};
const count = z.number().int().nonnegative();
const counts = z.record(z.string(), count);
const result = z.object({
  sourceSha256: z.string(), sheetSha256: z.string(), dimensions: count, hatchSegments: count,
  maxError: z.object({ mm: z.number().nonnegative().max(0.001), deg: z.number().nonnegative().max(0.01) }),
  dxfSha256: z.string().optional(),
  dxf: z.object({ layers: counts, entities: counts, total: count.positive(), ezdxf: z.string(),
    dimstyles: z.record(z.string(), z.object({ dimlfac: z.number().positive() })),
    dimensionBlocks: z.array(z.string()), nativeDimensions: z.object({ count, byKind: counts }),
    unsupportedDimensions: z.array(z.object({ id: z.string(), kind: z.string(), reason: z.string() })),
    associativeDimensions: z.literal(false), autocadValidated: z.literal(false) }).optional(),
});
export type DrawingReadback = z.infer<typeof result>;

function check(ok: unknown, message: string, drawingCheck?: string): asserts ok {
  if (!ok) throw new AgentScadError({ stage: "drawing", code: "GEOMETRY_VALIDATION_FAILED",
    message, details: drawingCheck ? { drawingCheck } : undefined });
}
const near = (a: number, b: number) => Math.abs(a-b) < 1e-7;
function gap(a: Box, b: Box) {
  return Math.max(a.minX-b.maxX, b.minX-a.maxX, a.minY-b.maxY, b.minY-a.maxY);
}

export function verifyDrawingLayout(sheet: Sheet) {
  const { widthMm: w, heightMm: h, titleBlockMm: title, frameMm: f, notesBlockMm: notes } = sheet.sheet;
  const [long, short] = sheet.sheet.size === "A4" ? [297,210] : [420,297];
  const landscape = sheet.sheet.orientation === "landscape";
  const scale = sheet.scale.numerator/sheet.scale.denominator;
  check(f === 10 && w === (landscape ? long : short) && h === (landscape ? short : long)
    && title.maxX === w-f && title.minX === w-f-142 && title.minY === f && title.maxY === f+36,
  "Frame or title block mismatch.");
  const rows = (sheet.manufacturingIntent?.datums?.length ?? 0) + (sheet.manufacturingIntent?.gdtCallouts?.length ?? 0);
  check(rows ? notes && notes.minX > f && notes.maxX < w-f && notes.maxX-notes.minX >= 90
    && notes.minY >= 24 && notes.maxY < h-f && notes.maxY-notes.minY === (rows+1)*6 && gap(notes,title) >= 2
    : !notes, "Invalid or overlapping manufacturing notes.");
  const views = [...sheet.views, ...(sheet.section ? [sheet.section] : [])];
  const front = sheet.views.find(v => v.name === "front")!.sheetTransform;
  const occupied = [title, ...(notes ? [notes] : [])];
  const labels = new Map(sheet.dimensions?.map(d => [d.id,d]));
  for (const v of views) {
    const { sheetBoundsMm: b, annotations: a, sheetTransform: t } = v;
    const { originX: x, originY: y } = t;
    check(a && scale > 0 && near(t.scale,scale)
      && (v.name !== "top" || near(x,front.originX))
      && (!(v.name === "left" || v.name === "right") || near(y,front.originY)), "Invalid scale or view alignment.");
    check(b.minX > f && b.maxX < w-f && b.minY > f && b.maxY < h-f
      && occupied.every(o => gap(o,b) >= 6-1e-7), "View overlaps frame, title, notes or another view.");
    occupied.push(b);
    const inside = (u: number, z: number) => u+x > b.minX && u+x < b.maxX && z+y > b.minY && z+y < b.maxY;
    const g = a.geometry;
    check(near(b.minX,x+a.extent.minX-0.3) && near(b.maxX,x+a.extent.maxX+0.3)
      && near(b.minY,y+a.extent.minY-0.3) && near(b.maxY,y+a.extent.maxY+0.3),
    "Annotation extents disagree with view transform.");
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    function model(u: number, z: number) {
      minX = Math.min(minX,u*scale);
      minY = Math.min(minY,z*scale);
      maxX = Math.max(maxX,u*scale);
      maxY = Math.max(maxY,z*scale);
      check(inside(u*scale,z*scale) && u*scale >= g.minX-1e-7 && u*scale <= g.maxX+1e-7
        && z*scale >= g.minY-1e-7 && z*scale <= g.maxY+1e-7, "Geometry outside view.");
    }
    for (const p of v.primitives) {
      if (p.kind === "polyline") for (const pt of p.points) model(...pt);
      else if (p.kind === "circle") {
        model(p.cx-p.r,p.cy-p.r);
        model(p.cx+p.r,p.cy+p.r);
      } else {
        model(p.x1,p.y1);
        model(p.x2,p.y2);
        if (p.kind === "arc") for (let k = -6; k <= 6; k++) {
          const angle = k*Math.PI/2;
          if ((angle-p.startAngle)*(angle-p.endAngle) <= 0) model(p.cx+p.r*Math.cos(angle),p.cy+p.r*Math.sin(angle));
        }
      }
    }
    check(near(minX,g.minX) && near(maxX,g.maxX) && near(minY,g.minY) && near(maxY,g.maxY),
      "Projected extents disagree with scale.");
    if (v.name === "section") for (const p of v.hatch) {
      model(p.x1,p.y1);
      model(p.x2,p.y2);
    }
    for (const l of a.lines) check(inside(...l.a) && inside(...l.b), "Clipped annotation line.");
    for (const arrow of a.arrows) for (const sign of [-1,1]) {
      check(inside(...arrow.tip) && inside(arrow.base[0]+sign*arrow.offset[0], arrow.base[1]+sign*arrow.offset[1]),
        "Clipped arrow.");
    }
    const boxes = [g];
    for (const l of a.labels) {
      const o = l.box;
      check(inside(o.minX,o.minY) && inside(o.maxX,o.maxY) && boxes.every(other => gap(o,other) > 0.4)
        && near(o.minX+o.maxX,2*l.center[0]) && near(o.minY+o.maxY,2*l.center[1])
        && (l.vertical ? o.maxX-o.minX : o.maxY-o.minY) >= 4.39
        && (l.vertical ? o.maxY-o.minY : o.maxX-o.minX) >= 2*l.text.length,
      "Overlapping or clipped annotation box.");
      boxes.push(o);
      if (l.id) {
        const d = labels.get(l.id);
        check(d && d.label === l.text && d.preferredView === v.name, "Mismatched dimension text.");
        labels.delete(l.id);
      }
    }
  }
  check(!labels.size, "Missing dimension annotations.");
}

function sameTexts(actual: string[], expected: string[]) {
  return JSON.stringify(actual.sort()) === JSON.stringify(expected.sort());
}
export function verifyDrawingSvg(sheet: Sheet, svg: string) {
  const { widthMm: w, heightMm: h } = sheet.sheet;
  const texts = [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(m =>
    m[1].replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&"));
  check(svg.startsWith("<svg ") && svg.includes('viewBox="0 0 '+w+' '+h+'"')
    && !/<image\b/i.test(svg) && svg.includes('class="visible" data-edge-class')
    && sameTexts(texts,drawingVectors(sheet).texts.map(t => t.text)), "SVG viewBox, strokes or text mismatch.");
}

export function verifyDrawingPdf(sheet: Sheet, bytes: Buffer) {
  const pdf = bytes.toString("latin1");
  const box = /\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf);
  const xref = /startxref\n(\d+)\n%%EOF\n$/.exec(pdf);
  check(pdf.startsWith("%PDF-1.4\n") && xref && pdf.startsWith("xref\n", Number(xref[1]))
    && box && near(Number(box[1]),sheet.sheet.widthMm*72/25.4) && near(Number(box[2]),sheet.sheet.heightMm*72/25.4)
    && !/\/Subtype\s*\/Image\b/.test(pdf) && pdf.includes("/WinAnsiEncoding"), "Invalid vector PDF or MediaBox.");
  const stream = /\/Length (\d+) >>\nstream\n([\s\S]*?)endstream/.exec(pdf);
  check(stream && stream[2].length === Number(stream[1]) && / w \[[^\]]*\] 0 d\n/.test(stream[2])
    && / m\n.* l\n/.test(stream[2]) && / c\n/.test(stream[2]) && /\nS\n/.test(stream[2]), "Missing PDF strokes.");
  const decode = new TextDecoder("windows-1252");
  const texts = [...stream[2].matchAll(/ Tm \(((?:\\.|[^\\()])*)\) Tj ET/g)].map(m =>
    m[1].replace(/\\([0-7]{3}|[\\()])/g, (_, value: string) =>
      value.length === 1 ? value : decode.decode(Uint8Array.of(parseInt(value,8)))));
  check(sameTexts(texts,drawingVectors(sheet).texts.map(t => t.text.replaceAll("—","-").replaceAll("↧","DEPTH "))),
    "PDF searchable text mismatch.");
}

export async function verifyDrawing(stage: string, hashes: DrawingHashes, ctx: OperationContext) {
  const file = (name: string) => path.join(stage, "sheet."+name);
  async function read(name: string, digest: string) {
    const bytes = await fs.readFile(file(name));
    check(sha256Of(bytes) === digest, "Artifact digest mismatch: " + name, "export-" + name);
    return bytes;
  }
  const sheet: Sheet = JSON.parse((await read("json", hashes.sheetJsonSha256)).toString());
  verifyDrawingLayout(sheet);
  verifyDrawingSvg(sheet, (await read("svg",hashes.sheetSvgSha256)).toString());
  if (hashes.sheetPngSha256) await read("png",hashes.sheetPngSha256);
  if (hashes.sheetPdfSha256) {
    try {
      verifyDrawingPdf(sheet, await read("pdf",hashes.sheetPdfSha256));
    } catch (error) {
      throw new AgentScadError({ stage: "drawing", code: "VERIFICATION_FAILED",
        message: error instanceof Error ? error.message : "PDF verification failed.", details: { drawingCheck: "export-pdf" } });
    }
  }
  const args = [path.join(stage,"source.step"),file("json")];
  if (hashes.sheetDxfSha256) {
    await read("dxf",hashes.sheetDxfSha256);
    args.push(file("dxf"));
  }
  const raw = await runDrawingScript("drawing_verify.py",args,ctx);
  if (raw && typeof raw === "object" && "error" in raw) {
    const dxf = "stage" in raw && raw.stage === "export-dxf";
    throw new AgentScadError({ stage: "drawing", code: "VERIFICATION_FAILED",
      message: (dxf ? "DXF" : "STEP") + " readback failed: " + String(raw.error).slice(0,1000),
      details: { drawingCheck: dxf ? "export-dxf" : "geometry-dimensions" } });
  }
  const parsed = result.safeParse(raw);
  if (!parsed.success) throw new AgentScadError({ stage: "drawing", code: "CHECKER_FAILED",
    message: "Invalid drawing verifier response." });
  const r = parsed.data;
  check(r.sourceSha256 === sheet.sourceSha256 && r.sheetSha256 === hashes.sheetJsonSha256
    && r.dimensions === (sheet.dimensions?.length ?? 0) && r.hatchSegments === (sheet.section?.hatch.length ?? 0),
  "STEP readback binding mismatch.");
  check(r.dxfSha256 === hashes.sheetDxfSha256 && !!r.dxf === !!hashes.sheetDxfSha256,
    "DXF readback binding mismatch.", "export-dxf");
  if (r.dxf) {
    const { nativeDimensions, dimensionBlocks, unsupportedDimensions } = r.dxf;
    check(nativeDimensions.count === dimensionBlocks.length &&
      nativeDimensions.count === (r.dxf.entities.DIMENSION ?? 0) &&
      nativeDimensions.count + unsupportedDimensions.length === r.dimensions,
      "DXF dimension coverage mismatch.", "export-dxf");
  }
  return r;
}
