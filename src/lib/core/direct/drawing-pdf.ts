import type { Sheet } from "./drawing-sheet";
import { drawingVectors, pens, type VectorPath, type VectorText } from "./drawing-vector";

const points = 72 / 25.4;
const fmt = (n: number) => n.toFixed(8).replace(/\.?0+$/, "").replace(/^-0$/, "0");
const xy = (x: number, y: number) => fmt(x) + " " + fmt(y);

export function pdfLiteral(text: string) {
  const special = "€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ";
  return [...text.replaceAll("—", "-").replaceAll("↧", "DEPTH ")].map(c => {
    const n = c.charCodeAt(0);
    if (n >= 32 && n <= 126) return "()\\".includes(c) ? "\\"+c : c;
    const byte = n >= 160 && n <= 255 ? n : special.indexOf(c)+128;
    if (byte < 128) throw new Error("PDF text outside WinAnsiEncoding: " + c);
    return "\\" + byte.toString(8);
  }).join("");
}

function stroke(p: VectorPath) {
  const [width, ...dash] = pens[p.style];
  const ops = [width + " w [" + dash.join(" ") + "] 0 d"];
  if (p.kind === "polyline") {
    p.points.forEach(([x,y], i) => ops.push(xy(x,y) + (i ? " l" : " m")));
    ops.push(p.fill ? "h f" : "S");
  } else {
    const { x, y, r } = p;
    const start = p.kind === "circle" ? 0 : p.start;
    const span = p.kind === "circle" ? Math.PI*2 : p.end-start;
    // Tangent cubic radial error is < r*angle^6/50000 for angles <= pi/4.
    const count = Math.ceil(Math.abs(span)/Math.min(Math.PI/4, (4/r)**(1/6)));
    const step = span/count;
    const k = 4/3*Math.tan(step/4);
    const at = (a: number, t = 0) => xy(x+r*(Math.cos(a)-t*Math.sin(a)), y+r*(Math.sin(a)+t*Math.cos(a)));
    ops.push(at(start) + " m");
    for (let i = 0; i < count; i++) {
      const a = start+i*step, b = start+(i+1)*step;
      ops.push([at(a,k), at(b,-k), at(b), "c"].join(" "));
    }
    ops.push("S");
  }
  return ops.join("\n");
}

// Helvetica advance widths for the centered annotation alphabet, in 1/1000 em.
const widths: Record<string, number> = {
  " ": 278, ".": 278, "/": 278, "-": 333, "+": 584, "±": 584, "Ø": 778, "°": 400,
};
function textOp(t: VectorText) {
  const { text, size, vertical } = t;
  const half = t.centered ? [...text.replaceAll("↧", "DEPTH ")].reduce((sum,c) =>
    sum + (widths[c] ?? ("ABCDEFGHIJKLMNOPQRSTUVWXYZ".includes(c)
      ? [667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611][c.charCodeAt(0)-65]
      : 556)), 0)*size/2000 : 0;
  const base = t.centered ? 1.1 : 0;
  return "BT /" + (t.bold ? "F2" : "F1") + " " + fmt(size) + " Tf "
    + (vertical ? "0 1 -1 0 " + xy(t.x+base,t.y-half) : "1 0 0 1 " + xy(t.x-half,t.y-base))
    + " Tm (" + pdfLiteral(text) + ") Tj ET";
}

export function renderDrawingPdf(sheet: Sheet) {
  const { paths, texts } = drawingVectors(sheet);
  const { widthMm, heightMm } = sheet.sheet;
  const stream = ["q " + fmt(points) + " 0 0 " + fmt(points) + " 0 0 cm 1 j",
    ...paths.map(stroke), ...texts.map(textOp), "Q\n"].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + xy(widthMm*points, heightMm*points)
      + "] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    ...["Helvetica", "Helvetica-Bold"].map(font =>
      "<< /Type /Font /Subtype /Type1 /BaseFont /" + font + " /Encoding /WinAnsiEncoding >>"),
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream",
  ];
  // All non-ASCII text is octal-escaped, so JS string offsets are byte offsets.
  let pdf = "%PDF-1.4\n";
  const xref = ["0000000000 65535 f "];
  objects.forEach((obj,i) => {
    xref.push(String(pdf.length).padStart(10,"0") + " 00000 n ");
    pdf += (i+1) + " 0 obj\n" + obj + "\nendobj\n";
  });
  const offset = pdf.length;
  pdf += "xref\n0 " + xref.length + "\n" + xref.join("\n") + "\ntrailer\n<< /Size "
    + xref.length + " /Root 1 0 R >>\nstartxref\n" + offset + "\n%%EOF\n";
  return Buffer.from(pdf, "ascii");
}
