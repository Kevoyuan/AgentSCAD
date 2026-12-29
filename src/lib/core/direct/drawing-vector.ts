import type { DrawingGenerationSpecV2 } from "../contracts/drawing-generate";
import type { Sheet } from "./drawing-sheet";

type Point = [number, number];
export const pens = {
  border: [0.5], grid: [0.18], visible: [0.35], hidden: [0.18, 3, 1.5], center: [0.13, 6, 1, 1, 1],
  thin: [0.18], heavy: [0.65], cut: [0.25, 8, 1, 1, 1], hatch: [0.13],
};
type Style = keyof typeof pens;
export type VectorPath = { style: Style } & (
  | { kind: "polyline"; points: Point[]; fill?: boolean }
  | { kind: "circle"; x: number; y: number; r: number }
  | { kind: "arc"; x: number; y: number; r: number; start: number; end: number }
);
export type VectorText = { x: number; y: number; text: string; size: number; bold?: boolean;
  centered?: boolean; vertical?: boolean; branding?: boolean };

function rectangle(x: number, y: number, w: number, h: number, style: Style): VectorPath {
  return { kind: "polyline", style, points: [[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]] };
}

export function draftingBlock(sheet: Sheet) {
  const paths: VectorPath[] = [], texts: VectorText[] = [];
  const { minX: x, minY: y } = sheet.sheet.titleBlockMm;
  const m: NonNullable<DrawingGenerationSpecV2["metadata"]> = sheet.metadata ?? {};
  const intent = sheet.manufacturingIntent;
  const line = (a: Point, b: Point, style: Style = "grid") =>
    paths.push({ kind: "polyline", points: [a, b], style });
  function field(text: string | undefined, x: number, y: number, width: number, size = 2.7, bold = false) {
    if (!text) return;
    const ems = [...text].reduce((sum, c) => sum + (/[ .,':ilI]/.test(c) ? 0.36
      : /[0-9a-hj-kn-rt-z]/.test(c) ? 0.64 : /[A-LN-VXYZ]/.test(c) ? 0.8 : 1.05), 0);
    texts.push({ text, x, y, bold, size: Math.min(size, width/ems) });
  }
  const join = (...items: (string | undefined)[]) => items.filter(Boolean).join(" · ");
  line([x,y], [x,y+36], "border");
  line([x,y+36], [x+142,y+36], "border");
  line([x+101,y], [x+101,y+36], "border");
  for (const h of [5, 13, 21, 31]) line([x,y+h], [x+101,y+h]);
  const toleranced = m.generalTolerance || intent?.dimensionTolerances?.length || intent?.gdtCallouts?.length;
  field(!sheet.dimensions ? "DRAFT — UNVERIFIED (NO DIMENSIONS)" : toleranced
    ? "DRAFT — NOMINAL DIMENSIONS · USER-SUPPLIED TOLERANCES"
    : "DRAFT — B-REP NOMINAL DIMENSIONS ONLY (NO MFG TOLERANCES)", x+2, y+32.6, 97, 2.55, true);
  field(m.title, x+2, y+27, 97, 3.8, true);
  field(join(m.drawingNumber && "DWG " + m.drawingNumber, m.partNumber && "PART " + m.partNumber,
    m.revision && "REV " + m.revision), x+2, y+22.6, 97);
  field("MATERIAL: " + (m.material ?? "UNSPECIFIED"), x+2, y+17.8, 97);
  field("TOLERANCE: " + (m.generalTolerance ?? "NOT PROVIDED"), x+2, y+14.2, 97);
  field(m.surfaceFinish && "FINISH: " + m.surfaceFinish, x+2, y+9.8, 97);
  field(m.notes, x+2, y+6.2, 97, 2.5);
  field(`SCALE ${sheet.scale.numerator}:${sheet.scale.denominator} · UNITS: mm · SOURCE SHA256 ${sheet.sourceSha256.slice(0,12)}`,
    x+2, y+1.6, 97, 2.6);
  field(m.sheetNumber && "SHEET " + m.sheetNumber, x+103, y+9.8, 37);
  field(m.drawnBy && "BY " + m.drawnBy, x+103, y+6.2, 37);
  field(m.standardReference && "REF " + m.standardReference, x+103, y+1.6, 37, 2.3);
  line([x+101,y+13], [x+142,y+13]);
  field(sheet.projectionConvention.toUpperCase(), x+110, y+14.8, 30, 2.8);
  const first = sheet.projectionConvention === "first-angle";
  const cx = x + (first ? 132 : 110), cy = y+26, left = x + (first ? 105 : 121);
  for (const r of [6, 3]) paths.push({ kind: "circle", style: "visible", x: cx, y: cy, r });
  paths.push({ kind: "polyline", style: "visible", points: [[left,cy+3],[left+16,cy+6],
    [left+16,cy-6],[left,cy-3],[left,cy+3]] });
  line([x+102,cy], [x+140,cy], "center");
  line([cx,cy-8], [cx,cy+8], "center");

  const box = sheet.sheet.notesBlockMm;
  if (box) {
    const { minX: l, minY: b, maxX: r, maxY: t } = box;
    paths.push(rectangle(l, b, r-l, t-b, "border"));
    field("DATUMS / GD&T · USER-SUPPLIED", l+2, t-4, r-l-4, 2.7, true);
    let row = t-6;
    for (const d of intent?.datums ?? []) {
      line([l,row], [r,row]);
      line([l+9,row], [l+9,row-6]);
      field(d.label, l+3, row-4, 5, 2.9, true);
      field(d.description, l+11, row-4, r-l-13);
      row -= 6;
    }
    for (const g of intent?.gdtCallouts ?? []) {
      line([l,row], [r,row]);
      let start = l;
      function cell(value: string, width: number) {
        field(value, start+1.5, row-4, width-3);
        start += width;
        line([start,row], [start,row-6]);
      }
      cell(g.symbol.toUpperCase(), 32);
      cell(String(g.toleranceMm), 16);
      for (const ref of g.datumRefs ?? []) cell(ref, 7);
      field(g.target, start+1.5, row-4, r-start-3);
      row -= 6;
    }
  }
  return { paths, texts };
}

export function attribution(sheet: Sheet): VectorText {
  const { text } = sheet.branding;
  return { x: 13, y: 15.35, text, size: Math.min(2.8, (sheet.sheet.titleBlockMm.minX-16)/text.length), branding: true };
}

// Both vector file formats use sheet millimetres, Y up. Annotation offsets are
// already in paper units, so only model-space strokes get the view scale.
export function drawingVectors(sheet: Sheet, blocks?: Map<string, ReturnType<typeof draftingBlock>>) {
  const { paths, texts } = draftingBlock(sheet);
  const { widthMm, heightMm, frameMm: f } = sheet.sheet;
  paths.unshift(rectangle(f, f, widthMm-2*f, heightMm-2*f, "border"));
  for (const v of [...sheet.views, ...(sheet.section ? [sheet.section] : [])]) {
    const { originX: x, originY: y, scale: s } = v.sheetTransform;
    const model = (u: number, w: number): Point => [x+s*u, y+s*w];
    const paper = ([u, w]: Point): Point => [x+u, y+w];
    if (v.name === "section") for (const p of v.hatch) {
      paths.push({ kind: "polyline", style: "hatch", points: [model(p.x1,p.y1), model(p.x2,p.y2)] });
    }
    for (const style of ["hidden", "visible"] as const) for (const p of v.primitives) {
      if (p.layer !== style) continue;
      if (p.kind === "circle" || p.kind === "arc") {
        const [cx, cy] = model(p.cx, p.cy);
        const base = { x: cx, y: cy, r: p.r*s, style };
        paths.push(p.kind === "circle" ? { ...base, kind: "circle" }
          : { ...base, kind: "arc", start: p.startAngle, end: p.endAngle });
      } else {
        const points = p.kind === "polyline" ? p.points.map(([u,w]) => model(u,w))
          : [model(p.x1,p.y1), model(p.x2,p.y2)];
        paths.push({ kind: "polyline", points, style });
      }
    }
    if (!v.annotations) throw new Error("Missing drawing annotations.");
    const destination = (id?: string) => (id && blocks?.get(id)) || { paths, texts };
    for (const l of v.annotations.lines) {
      destination(l.dimensionId).paths.push({ kind: "polyline", style: l.style, points: [paper(l.a), paper(l.b)] });
    }
    for (const a of v.annotations.arrows) {
      const corner = (sign: number): Point => paper([a.base[0]+sign*a.offset[0], a.base[1]+sign*a.offset[1]]);
      destination(a.dimensionId).paths.push({ kind: "polyline", style: "thin", fill: true, points: [paper(a.tip), corner(1), corner(-1)] });
    }
    for (const l of v.annotations.labels) {
      const [u,w] = paper(l.center);
      destination(l.dimensionId).texts.push({ x: u, y: w, text: l.text, centered: true, vertical: l.vertical, size: 3.2 });
    }
  }
  if (sheet.branding.enabled) texts.push(attribution(sheet));
  return { paths, texts };
}
