import { preferredScales as standards, resolveDrawingProfile, evaluateDrawingStandards } from "./drawing-standards";
import { AgentScadError, type EvidenceEntry } from "../contracts";
import { annotate, withTolerances, type Box } from "./drawing-annotations";
import { attribution, draftingBlock } from "./drawing-vector";
import type { DrawingHashes, DrawingReadback } from "./drawing-verify";
import { defaultDrawingBranding, type DrawingGenerationSpec, type DrawingGenerationSpecV2,
  type DrawingProjectionResult, type SectionProjection } from "../contracts/drawing-generate";

type Spec = DrawingGenerationSpec;
type View = DrawingProjectionResult["views"][number];
type Primitive = View["primitives"][number];
type Scale = Exclude<Spec["scale"], "auto">;
type DrawingView = View | (SectionProjection & { name: "section" });
const frame = 10;
const titleWidth = 142;
const titleHeight = 32;
const gap = 6;
const labelHeight = 8;
// All transforms and checks are Y-up. Only the SVG writer flips the sheet.
function projectedBounds(primitives: Primitive[]): Box {
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  function include(x: number, y: number) {
    box.minX = Math.min(box.minX, x);
    box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x);
    box.maxY = Math.max(box.maxY, y);
  }
  for (const p of primitives) {
    if (p.kind === "polyline") {
      for (const [x, y] of p.points) include(x, y);
    } else if (p.kind === "circle") {
      include(p.cx - p.r, p.cy - p.r);
      include(p.cx + p.r, p.cy + p.r);
    } else {
      include(p.x1, p.y1);
      include(p.x2, p.y2);
      if (p.kind === "arc") {
        const lo = Math.min(p.startAngle, p.endAngle);
        const hi = Math.max(p.startAngle, p.endAngle);
        for (let k = -6; k <= 6; k++) {
          const t = k * Math.PI / 2;
          if (lo <= t && t <= hi) include(p.cx + p.r * Math.cos(t), p.cy + p.r * Math.sin(t));
        }
      }
    }
  }
  return box;
}

function separated(a: Box, b: Box) {
  return Math.max(b.minX - a.maxX, a.minX - b.maxX, b.minY - a.maxY, a.minY - b.maxY) >= gap;
}

function place(spec: Spec, projection: DrawingProjectionResult, size: "A4" | "A3", scale: Scale,
  orientation: "landscape" | "portrait", diagnose: (failure: Record<string, unknown>) => void) {
  const views: DrawingView[] = [...projection.views];
  const s = scale.numerator / scale.denominator;
  if (projection.section) {
    const cut = projection.section;
    const stride = Math.max(1, Math.round(2.75 / (cut.hatchPitchMm*s)));
    const hatch = cut.hatch.filter(line => line.index % stride === 0);
    if (!hatch.length) return null;
    views.push({ ...cut, name: "section", hatch, hatchPitchMm: cut.hatchPitchMm*stride });
  }
  const [long, short] = size === "A4" ? [297, 210] : [420, 297];
  const [widthMm, heightMm] = orientation === "landscape" ? [long, short] : [short, long];
  const v2 = spec.schemaVersion === "drawing-spec/2" ? spec : undefined;
  const title = { minX: widthMm - frame - titleWidth, maxX: widthMm - frame,
    minY: frame, maxY: frame + (v2 ? 36 : titleHeight) };
  const intent = v2?.manufacturingIntent;
  const rows = (intent?.datums?.length ?? 0) + (intent?.gdtCallouts?.length ?? 0);
  const beside = title.minX - frame >= 102;
  const notesY = beside ? frame + 14 : title.maxY + 2;
  const notes = rows ? { minX: frame + 2, maxX: beside ? title.minX - 3 : widthMm - frame - 2,
    minY: notesY, maxY: notesY + 6*(rows+1) } : undefined;
  const third = spec.projectionConvention === "third-angle";
  const right = third ? 1 : -1;
  const iso = spec.requestedViews.includes("iso");
  const columns = { front: 0, top: 0, left: -right, right, iso: 1, section: iso ? -1 : 1 };
  const detached = (v: DrawingView) => v.name === "section" || v.name === "iso";
  // Each occupied column/row reserves its widest/tallest view. Views sharing
  // a projection axis use a common model origin, even for an offset part.
  const cells = views.map(view => {
    const bounds = projectedBounds(view.primitives);
    const { minX, minY, maxX, maxY } = bounds;
    const annotations = spec.schemaVersion === "drawing-spec/2" ? annotate(view, bounds, s, projection, diagnose) : undefined;
    const b = annotations?.extent;
    const centerX = (minX + maxX) / 2;
    const halfWidth = Math.max(8, (maxX - minX) * s / 2 + 0.2);
    return {
      view, annotations, col: columns[view.name], row: view.name === "top" || detached(view) ? right : 0,
      x: b ? [b.minX - 0.3, b.maxX + 0.3] : [centerX * s - halfWidth, centerX * s + halfWidth],
      y: b ? [b.minY - 0.3, b.maxY + 0.3] : [minY * s - labelHeight, maxY * s + 0.2],
    };
  });

  if (cells.some(c => c.annotations === null)) return null;

  function origins(axis: "x" | "y", low: number, high: number) {
    const index = axis === "x" ? "col" : "row";
    const groups = [...new Set(cells.map(c => c[index]))].sort((a, b) => a - b).map(id => {
      const group = cells.filter(c => c[index] === id);
      // A section or iso view is centered in its cell independently of the model datum.
      const limits = group.filter(c => !detached(c.view)).map(c => c[axis]);
      if (!limits.length) limits.push([0, 0]);
      const min = Math.min(...limits.map(pair => pair[0]));
      const max = Math.max(...limits.map(pair => pair[1]));
      const size = Math.max(max - min, ...group.map(c => c[axis][1] - c[axis][0]));
      return { id, size, center: (min + max) / 2 };
    });
    let cursor = low;
    const space = high - low - groups.reduce((sum, group) => sum + group.size, 0);
    const padding = Math.max(0, (space - gap * (groups.length - 1)) / (groups.length + 1));
    const offsets = new Map<number, number>();
    for (const group of groups) {
      cursor += padding;
      for (const c of cells.filter(c => c[index] === group.id)) {
        const center = detached(c.view) ? (c[axis][0] + c[axis][1]) / 2 : group.center;
        offsets.set(cells.indexOf(c), cursor + group.size / 2 - center);
      }
      cursor += group.size + gap;
    }
    return offsets;
  }

  const xs = origins("x", frame + 1, widthMm - frame - 1);
  const ys = origins("y", Math.max(title.maxY, notes?.maxY ?? 0) + gap, heightMm - frame - 1);
  const placed = cells.map(({ view, x, y, annotations }, i) => {
    const originX = xs.get(i)!;
    const originY = ys.get(i)!;
    const sheetBoundsMm = { minX: originX + x[0], minY: originY + y[0],
      maxX: originX + x[1], maxY: originY + y[1] };
    const primitiveCounts = { line: 0, circle: 0, arc: 0, polyline: 0, visible: 0, hidden: 0 };
    for (const p of view.primitives) {
      primitiveCounts[p.kind]++;
      primitiveCounts[p.layer]++;
    }
    return { ...view, annotations: annotations ?? undefined, sheetTransform: { originX, originY, scale: s }, sheetBoundsMm, primitiveCounts };
  });
  const boxes = placed.map(v => v.sheetBoundsMm);
  if (!boxes.every((b, i) => Object.values(b).every(Number.isFinite)
    && b.minX > frame && b.maxX < widthMm - frame && b.minY > frame && b.maxY < heightMm - frame
    && separated(b, title) && (!notes || separated(b, notes))
    && boxes.slice(0, i).every(other => separated(b, other)))) return null;
  const section = placed.find(v => v.name === "section");
  return { sheet: { ...spec.sheet, size, orientation, widthMm, heightMm, frameMm: frame, titleBlockMm: title, notesBlockMm: notes },
    scale: { numerator: scale.numerator, denominator: scale.denominator }, views: placed.filter(v => v.name !== "section"), section };
}

function layoutBase(spec: Spec, projection: DrawingProjectionResult, specSha256: string) {
  const v2 = spec.schemaVersion === "drawing-spec/2" ? spec : undefined;
  projection = withTolerances(projection, v2?.manufacturingIntent);
  const sizes = spec.sheet.size === "auto" ? ["A4", "A3"] as const : [spec.sheet.size];
  const scales = spec.scale === "auto" ? (v2 ? standards.slice(1, -1) : standards) : [spec.scale];
  const orientations = spec.sheet.orientation === "auto" ? ["landscape", "portrait"] as const : [spec.sheet.orientation];
  let lastFailure: Record<string, unknown> = {};
  for (const size of sizes) for (const scale of scales) for (const orientation of orientations) {
    lastFailure = { reason: "Sheet clearance or section hatch unavailable" };
    const layout = place(spec, projection, size, scale, orientation, failure => { lastFailure = failure; });
    if (layout) return {
      schemaVersion: v2 ? "drawing-sheet/2" : "drawing-sheet/1",
      branding: { ...(spec.branding ?? defaultDrawingBranding) }, dimensioning: v2?.dimensioning,
      manufacturingIntent: v2?.manufacturingIntent,
      ...(projection.layoutHints ? { layoutHints: projection.layoutHints } : {}),
      features: projection.features, dimensions: projection.dimensions, centers: projection.centers,
      sourceSha256: spec.sourceSha256, specSha256,
      unit: spec.unit, projectionConvention: spec.projectionConvention, metadata: spec.metadata,
      modelBoundsMm: projection.modelBoundsMm, ...layout,
    };
  }
  throw new AgentScadError({ stage: "drawing", code: "GEOMETRY_VALIDATION_FAILED",
    details: { drawingCheck: "layout", reasonCode: "LAYOUT_OVERFLOW",
      overflow: { attemptedSizes: sizes, attemptedOrientations: orientations, attemptedScales: scales, lastFailure } },
    message: "Views and labels do not fit at the requested scale with 6 mm clearance.", recoverable: true });
}

export type Sheet = ReturnType<typeof layoutBase> & {
  standardsProfile?: ReturnType<typeof resolveDrawingProfile>;
  standardsReport?: ReturnType<typeof evaluateDrawingStandards>;
};

export function layoutViews(spec: Spec, projection: DrawingProjectionResult, specSha256: string): Sheet {
  const sheet: Sheet = layoutBase(spec, projection, specSha256);
  if (spec.schemaVersion === "drawing-spec/2") {
    sheet.standardsProfile = resolveDrawingProfile(spec.standard, spec.projectionConvention, spec.unit);
    sheet.standardsReport = evaluateDrawingStandards(sheet);
  }
  return sheet;
}
const fmt = (n: number) => Number(n.toFixed(4)).toString();
const escapeXml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function renderProjectionSymbol(convention: Spec["projectionConvention"]) {
  const first = convention === "first-angle";
  const cx = first ? 31 : 9;
  const x = first ? 4 : 20;
  return `<g id="projection-symbol" data-convention="${convention}" class="visible">
<circle cx="${cx}" cy="12" r="6"/><circle cx="${cx}" cy="12" r="3"/>
<polygon points="${x},9 ${x + 16},6 ${x + 16},18 ${x},15"/>
<path class="center" d="M 1 12 H 39 M ${cx} 4 V 20"/>
</g>`;
}

export function renderTitleBlock(sheet: Sheet) {
  if (sheet.schemaVersion === "drawing-sheet/2") {
    const h = sheet.sheet.heightMm;
    const { paths, texts } = draftingBlock(sheet);
    return `<g id="title-block" xml:space="preserve">
${paths.map(p => {
    const cls = `class="${p.style}"`;
    if (p.kind === "circle") return `<circle ${cls} cx="${p.x}" cy="${h-p.y}" r="${p.r}"/>`;
    if (p.kind !== "polyline") throw new Error("Unexpected drafting path.");
    return `<polyline ${cls} points="${p.points.map(([x, y]) => fmt(x) + "," + fmt(h-y)).join(" ")}"/>`;
  }).join("\n")}
${texts.map(t => `<text x="${fmt(t.x)}" y="${fmt(h-t.y)}" font-size="${fmt(t.size)}"${t.bold ? ' font-weight="bold"' : ""}>${escapeXml(t.text)}</text>`).join("\n")}
</g>`;
  }
  const { minX, maxY } = sheet.sheet.titleBlockMm;
  const { title, partNumber, revision, drawnBy, notes } = sheet.metadata ?? {};
  const identity = [partNumber && "PART " + partNumber, revision && "REV " + revision,
    drawnBy && "BY " + drawnBy].filter(Boolean).join(" · ");
  const field = (value: string | undefined, y: number, size: number) => {
    if (!value) return "";
    const fitted = Math.min(size, 96 / value.length);
    return `<text x="3" y="${y}" font-size="${fmt(fitted)}">${escapeXml(value)}</text>`;
  };
  return `<g id="title-block" transform="translate(${minX} ${sheet.sheet.heightMm - maxY})">
<path class="border" d="M 0 32 V 0 H 142 M 101 0 V 32 M 0 8 H 101 M 0 24 H 101"/>
<text x="3" y="5.4" font-size="${sheet.dimensions ? 2.45 : 3.5}" font-weight="bold">${sheet.dimensions
    ? "DRAFT — B-REP NOMINAL DIMENSIONS ONLY (NO MFG TOLERANCES)" : "DRAFT — UNVERIFIED (NO DIMENSIONS)"}</text>
${field(title, 14, 4)}${field(identity, 18.5, 3)}${field(notes, 22.5, 2.7)}
<text x="3" y="29.4" font-size="2.6">SCALE ${sheet.scale.numerator}:${sheet.scale.denominator} · UNITS: mm · SOURCE SHA256 ${sheet.sourceSha256.slice(0, 12)}</text>
<g transform="translate(101 1)">${renderProjectionSymbol(sheet.projectionConvention)}</g>
<text x="121.5" y="28" text-anchor="middle" font-size="3">${sheet.projectionConvention.toUpperCase()}</text>
</g>`;
}

function renderView(view: Sheet["views"][number] | NonNullable<Sheet["section"]>, height: number) {
  const { originX, originY, scale } = view.sheetTransform;
  const x = (n: number) => fmt(originX + n * scale);
  const y = (n: number) => fmt(height - (originY + n * scale));
  function primitive(p: Primitive) {
    const cls = `class="${p.layer}" data-edge-class="${p.edgeClass}"`;
    switch (p.kind) {
      case "line":
        return `<line ${cls} x1="${x(p.x1)}" y1="${y(p.y1)}" x2="${x(p.x2)}" y2="${y(p.y2)}"/>`;
      case "circle":
        return `<circle ${cls} cx="${x(p.cx)}" cy="${y(p.cy)}" r="${fmt(p.r * scale)}"/>`;
      case "arc": {
        const r = fmt(p.r * scale);
        return `<path ${cls} d="M ${x(p.x1)} ${y(p.y1)} A ${r} ${r} 0 ${+p.largeArc} ${+!p.sweep} ${x(p.x2)} ${y(p.y2)}"/>`;
      }
      case "polyline":
        return `<polyline ${cls} points="${p.points.map(([a, b]) => x(a) + "," + y(b)).join(" ")}"/>`;
    }
  }
  const b = view.sheetBoundsMm;
  const hatch = view.name === "section" ? view.hatch.map(p =>
    `<line class="hatch" x1="${x(p.x1)}" y1="${y(p.y1)}" x2="${x(p.x2)}" y2="${y(p.y2)}"/>`).join("\n") : "";
  const a = view.annotations;
  const point = ([u, v]: number[]) => fmt(originX+u) + "," + fmt(height-originY-v);
  const markup = a ? [
    ...a.lines.map(l => `<polyline class="${l.style}" points="${point(l.a)} ${point(l.b)}"/>`),
    ...a.arrows.map(({ tip, base, offset }) => {
      const corner = (sign: number) => point(base.map((v, i) => v + sign*offset[i]));
      return `<polygon fill="#111" points="${point(tip)} ${corner(1)} ${corner(-1)}"/>`;
    }),
    ...a.labels.map(l => `<text transform="translate(${point(l.center)})${l.vertical ? " rotate(-90)" : ""}" y="1.1" text-anchor="middle" font-size="3.2">${escapeXml(l.text)}</text>`),
  ].join("\n") : `<text text-anchor="middle" font-size="3.2" x="${fmt((b.minX + b.maxX) / 2)}" y="${fmt(height - b.minY - 1.5)}">${view.name.toUpperCase()}</text>`;
  return `<g id="view-${view.name}">
${hatch}
${["hidden", "visible"].map(layer => view.primitives.filter(p => p.layer === layer).map(primitive).join("\n")).join("\n")}
${markup}
</g>`;
}

function renderBranding(sheet: Sheet) {
  if (!sheet.branding.enabled) return "";
  const t = attribution(sheet);
  return `<g id="layer-branding" data-non-geometric="true"><text x="${t.x}" y="${fmt(sheet.sheet.heightMm-t.y)}" font-size="${fmt(t.size)}" xml:space="preserve">${escapeXml(t.text)}</text></g>`;
}

export function renderDrawingSvg(sheet: Sheet) {
  const { widthMm: w, heightMm: h } = sheet.sheet;
  // One viewBox unit is one mm, including stroke widths and dash lengths.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">
<style>
.thin,.grid,.heavy,.cut,.hatch{fill:none;stroke:#111;stroke-width:0.18}
.heavy{stroke-width:0.65}.cut{stroke-width:0.25;stroke-dasharray:8 1 1 1}.hatch{stroke-width:0.13}
.border,.visible,.hidden,.center{fill:none;stroke:#111;stroke-linejoin:round}
.border{stroke-width:0.5}.visible{stroke-width:0.35}
.hidden{stroke-width:0.18;stroke-dasharray:3 1.5}
.center{stroke-width:0.13;stroke-dasharray:6 1 1 1}
text{font-family:Arial,sans-serif;fill:#111}
</style>
<rect width="${w}" height="${h}" fill="white"/>
<rect class="border" x="10" y="10" width="${w - 20}" height="${h - 20}"/>
${sheet.views.map(v => renderView(v, h)).join("\n")}
${sheet.section ? renderView(sheet.section, h) : ""}
${renderTitleBlock(sheet)}
${renderBranding(sheet)}
</svg>\n`;
}

export async function renderReviewPng(svg: string) {
  const sharp = await import("sharp").then(m => m.default).catch(cause => {
    throw new AgentScadError({ code: "MISSING_DEPENDENCY", stage: "preview",
      message: "Review PNG requires sharp.", cause });
  });
  return sharp(Buffer.from(svg), { density: 180 }).png().toBuffer();
}

export function buildDrawingEvidence(sheet: Sheet, projection: DrawingProjectionResult,
  hashes: DrawingHashes, readback?: DrawingReadback) {
  const exact = sheet.views.every(v => v.projectionMethod === "exact_hlr");
  const v2 = sheet.schemaVersion === "drawing-sheet/2";
  const evidence: EvidenceEntry[] = [
    { id: "drawing:input", status: "PASS", scope: `Hash-bound mm STEP with one valid closed solid and validated drawing-spec/${v2 ? 2 : 1}.` },
    { id: "drawing:projection", status: exact ? "PASS" : "NOT_RUN",
      scope: exact ? "OCCT exact HLR in requested views. Non-circular curves may be sampled at 0.02 mm."
        : "Discretized HLR used at 0.02 mm. Exact projection unverified." },
    { id: "drawing:layout", status: "PASS", scope: "View and label bounds inside the frame with 6 mm view and title clearance." },
    sheet.dimensions ? { id: "drawing:dimensions", status: "PASS",
      measurement: { value: sheet.dimensions.length, unit: "dimensions" },
      scope: "Nominal B-rep dimensions extracted from STEP. Physical measurements and manufacturing acceptance remain NOT_RUN." }
      : { id: v2 ? "drawing:dimensions" : "drawing:geometry-dimensions", status: "NOT_RUN",
        scope: v2 ? "Dimensioning disabled." : "D1 emits an undimensioned projection draft only." },
    { id: "drawing:standard-compliance", status: "NOT_RUN",
      scope: "Draft engineering drawing referencing ISO 128-3 / ASME Y14.3 conventions; formal standards compliance and human engineering sign-off required." },
  ];
  if (v2) {
    const m: NonNullable<DrawingGenerationSpecV2["metadata"]> = sheet.metadata ?? {};
    const intent = sheet.manufacturingIntent;
    const supplied = m.material || m.generalTolerance || m.surfaceFinish
      || intent?.dimensionTolerances?.length || intent?.gdtCallouts?.length;
    const verified = !!readback && readback.sourceSha256 === sheet.sourceSha256
      && readback.sheetSha256 === hashes.sheetJsonSha256 && readback.dimensions === (sheet.dimensions?.length ?? 0);
    evidence.push({
      id: "drawing:geometry-dimensions", status: !sheet.dimensions || !readback ? "NOT_RUN" : verified ? "PASS" : "FAIL",
      scope: sheet.dimensions ? "Fresh STEP nominal dimensions within 0.001 mm or 0.01 deg. THRU uses axial intersection probes."
        : "Dimensioning disabled.",
      details: readback && { count: readback.dimensions, maxError: readback.maxError },
    }, {
      id: "drawing:manufacturing-intent", status: supplied && verified ? "PASS" : "NOT_RUN",
      scope: supplied ? "User-supplied manufacturing intent rendered verbatim; physical manufacturability unverified"
        : "Manufacturing intent (material, tolerances, finish, GD&T) not provided by user.",
    });
    if (sheet.section) evidence.push({ id: "drawing:section", status: verified ? "PASS" : "NOT_RUN",
      scope: "Fresh STEP plane intersection and hatch material classification with boundary crossing checks.",
      measurement: { value: readback?.hatchSegments ?? 0, unit: "segments" } });
    if (hashes.sheetPdfSha256) evidence.push({ id: "drawing:export-pdf", status: verified ? "PASS" : "NOT_RUN",
      scope: "PDF 1.4 vector strokes, physical MediaBox, searchable WinAnsi text, no raster images and SHA-256 readback." });
    if (hashes.sheetDxfSha256) evidence.push({ id: "drawing:export-dxf", details: readback?.dxf,
      status: verified && readback?.dxfSha256 === hashes.sheetDxfSha256 ? "PASS" : "NOT_RUN",
      scope: "R2000 mm DXF, ezdxf audit, entity and layer counts, native dimensions checked against STEP, readable text and SHA-256 readback. associativeDimensions: false, autocadValidated: false. "
        + (sheet.branding.enabled ? "Attribution text (" + sheet.branding.text + ") on layer BRANDING." : "Branding disabled.") });
    const report = sheet.standardsReport ?? evaluateDrawingStandards(sheet);
    evidence.push({ id: "drawing:standard-profile",
      status: report.profileStatus === "REVIEW_REQUIRED" ? "NOT_RUN" : report.summary.fail ? "FAIL" : "PASS",
      scope: report.conflicts.map(c => c.message).join(" ") || `Drafting checks for ${report.profile}. Formal compliance unverified.` });
  }
  return { schemaVersion: v2 ? "drawing-evidence/2" : "drawing-evidence/1", checkerVersion: v2 ? "drawing-generate/d3-v1" : "drawing-generate/d1-v1",
    sourceSha256: sheet.sourceSha256, specSha256: sheet.specSha256, ...hashes,
    ...(v2 ? { standardsProfile: sheet.standardsProfile, standardsReport: sheet.standardsReport } : {}),
    runtime: projection.runtime, evidence };
}
