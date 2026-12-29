import { defaultDrawingBranding, type DrawingGenerationSpecV2 as Spec } from "../contracts/drawing-generate";
import type { Box } from "./drawing-annotations";
import type { Sheet } from "./drawing-sheet";
import { draftingBlock, pens } from "./drawing-vector";

export const DRAWING_STANDARDS_REGISTRY_VERSION = "drawing-standards-rules/1";
export const preferredScales = Object.freeze([[5, 1], [2, 1], [1, 1], [1, 2], [1, 5], [1, 10], [1, 20], [1, 50], [1, 100]]
  .map(([numerator, denominator]) => Object.freeze({ numerator, denominator })));

type Convention = Spec["projectionConvention"];
export function resolveDrawingProfile(standard: Spec["standard"] = undefined,
  explicitConvention?: Convention, explicitUnit = "mm") {
  standard ??= explicitConvention ? "custom" : "din-iso";
  const prescribed = standard === "third-angle" ? "third-angle" : "first-angle";
  const projectionConvention = explicitConvention ?? prescribed;
  const conflicts: { field: string; prescribed: string; overridden: string; message: string }[] = [];
  function check(field: string, expected: string, actual: string) {
    if (standard !== "custom" && expected !== actual) conflicts.push({
      field, prescribed: expected, overridden: actual,
      message: `${standard} expects ${field} ${expected}. Kept ${actual}. Switch to custom for this override.`,
    });
  }
  check("projectionConvention", prescribed, projectionConvention);
  check("unit", "mm", explicitUnit);
  return { standard, projectionConvention, unit: explicitUnit, conflicts,
    status: conflicts.length ? "REVIEW_REQUIRED" as const : "OK" as const };
}

const references = {
  "ISO 128-1": ["see-official-url", "https://www.iso.org/standard/65296.html"],
  "ISO 128-2": ["see-official-url", "https://www.iso.org/standard/83355.html"],
  "ISO 128-3": ["see-official-url", "https://www.iso.org/standard/83356.html"],
  "ISO 129-1": ["see-official-url", "https://www.iso.org/standard/64007.html"],
  "DIN EN ISO 129-1": ["see-official-url", "https://www.dinmedia.de/de/norm/din-en-iso-129-1/333197796"],
  "ISO 5455": ["see-official-url", "https://www.iso.org/standard/11500.html"],
  "ISO 5456-2": ["ed-1 (see-official-url)", "https://www.iso.org/obp/ui?_escaped_fragment_=iso%3Astd%3Aiso%3A5456%3A-2%3Aed-1%3Av1%3Aen"],
  "ISO 5457": ["see-official-url", "https://www.iso.org/standard/29017.html"],
  "ISO 7200": ["see-official-url", "https://www.iso.org/standard/35446.html"],
  "DIN EN ISO 1101": ["see-official-url", "https://www.dinmedia.de/de/norm/din-en-iso-1101/258479779"],
} as const;

function inside(a: Box, b: Box, x = 0, y = 0) {
  return a.minX < a.maxX && a.minY < a.maxY && a.minX+x >= b.minX && a.maxX+x <= b.maxX
    && a.minY+y >= b.minY && a.maxY+y <= b.maxY;
}
function apart(a: Box, b: Box) {
  return a.maxX < b.minX || b.maxX < a.minX || a.maxY < b.minY || b.maxY < a.minY;
}

function rule(ruleId: string, title: string, standardRef: keyof typeof references, expected: string,
  observed: unknown, passed: boolean | undefined, measuredEvidence: unknown, skipped = "Dimensioning disabled.") {
  const [edition, sourceUrl] = references[standardRef];
  const status: "NOT_RUN" | "PASS" | "FAIL" = passed === undefined ? "NOT_RUN" : passed ? "PASS" : "FAIL";
  return { ruleId, title, standardRef, edition, sourceUrl, applicability: passed === undefined ? skipped : title,
    expected, observed, status, reason: passed === undefined ? skipped : passed ? "Matches drafting check." : expected,
    measuredEvidence };
}

export function evaluateDrawingStandards(s: Sheet) {
  const { standard: profile, status: profileStatus, conflicts } =
    resolveDrawingProfile(s.standardsProfile?.standard, s.projectionConvention, s.unit);
  const views = s.section ? [...s.views, s.section] : s.views;
  const sign = s.projectionConvention === "third-angle" ? 1 : -1;
  const front = s.views.find(v => v.name === "front")?.sheetTransform;
  const aligned = front && s.views.every(({ name, sheetTransform: t }) => {
    const x = t.originX-front.originX, y = t.originY-front.originY;
    if (name === "top") return x === 0 && sign*y > 0;
    if (name === "left" || name === "right") return y === 0 && sign*x*(name === "left" ? -1 : 1) > 0;
    return true;
  });
  const { border, visible, hidden, center, cut, hatch, heavy, thin } = pens;
  const styles = { visible, hidden, center, cut, hatch };
  const { size, orientation, widthMm, heightMm, frameMm, titleBlockMm } = s.sheet;
  const [w,h] = size === "A4" ? [297,210] : [420,297];
  const frame = { minX: 10, minY: 10, maxX: widthMm-10, maxY: heightMm-10 };
  const ratio = s.scale.numerator/s.scale.denominator;
  const scale = `${s.scale.numerator}:${s.scale.denominator}`;
  const source = s.sourceSha256.slice(0,12);
  const title = draftingBlock(s).texts.map(t => t.text);
  const dims = s.dimensions ?? [];
  const enabled = !!s.dimensioning && s.dimensioning.mode !== "none";
  const labels = views.flatMap(v => v.annotations?.labels ?? []);
  const layout = views.every(({ annotations: a, sheetBoundsMm, sheetTransform: t }) =>
    !a || a.labels.every(({ box }, i) => inside(box, sheetBoundsMm, t.originX, t.originY)
      && apart(box, a.geometry) && a.labels.slice(0,i).every(l => apart(box, l.box))));
  const readings = new Map<string, number>();
  const duplicates: { key: string; previous: number; value: number }[] = [];
  for (const d of dims) {
    const key = JSON.stringify([d.anchor.featureId, d.kind, d.anchor.axis]);
    const previous = readings.get(key);
    if (previous !== undefined) duplicates.push({ key, previous, value: d.nominalValue });
    readings.set(key,d.nominalValue);
  }
  const { dimensionTolerances = [], datums = [], gdtCallouts = [] } = s.manufacturingIntent ?? {};
  const unbound = dimensionTolerances.filter(t => !dims.some(d => d.id === t.dimensionId));
  const undeclared = gdtCallouts.flatMap(g => g.datumRefs ?? []).filter(r => !datums.some(d => d.label === r));
  const formDatums = gdtCallouts.filter(g => g.symbol === "flatness" && g.datumRefs?.length);
  const rules = [
    rule("STD-PROJ-001", "Orthogonal views", "ISO 5456-2", "Aligned origins and correct sides without conflicts",
      s.projectionConvention, conflicts.length ? false : aligned, s.views.map(v => ({ name: v.name, ...v.sheetTransform })),
      "Front view absent."),
    rule("STD-LINE-001", "Line types", "ISO 128-3", "Distinct strokes and dash patterns", styles,
      new Set(Object.values(styles).map(p => p.join())).size === 5 && visible.length === 1 && hatch.length === 1
      && hidden.length === 3 && center.length === 5 && cut.length === 5 && center.slice(1).join() !== cut.slice(1).join(),
      Object.keys(styles)),
    rule("STD-LINE-002", "Monochrome widths", "ISO 128-2",
      "border > visible > hidden >= center, heavy > visible, cut > hatch, thin = hidden", pens,
      border[0] > visible[0] && visible[0] > hidden[0] && hidden[0] >= center[0] && heavy[0] > visible[0]
      && cut[0] > hatch[0] && thin[0] === hidden[0] && Object.values(pens).every(p => p[0] > 0), "mm"),
    rule("STD-FRAME-001", "Sheet frame", "ISO 5457", "A4 or A3 with 10 mm margins", {size,orientation,widthMm,heightMm},
      (size === "A4" || size === "A3") && frameMm === 10 && (orientation === "landscape" ? widthMm === w && heightMm === h : widthMm === h && heightMm === w)
      && views.every(v => inside(v.sheetBoundsMm, frame)), frame),
    rule("STD-SCALE-001", "View scales", "ISO 5455", "Uniform positive preferred scale", scale,
      s.scale.numerator > 0 && s.scale.denominator > 0 && preferredScales.some(p => p.numerator/p.denominator === ratio) && views.every(v => v.sheetTransform.scale === ratio),
      views.map(v => v.sheetTransform.scale)),
    rule("STD-TITLE-001", "Title block", "ISO 7200", "Framed title with mm, scale, source and optional text attribution",
      titleBlockMm, inside(titleBlockMm, frame) && s.unit === "mm" && /^[a-f0-9]{64}$/i.test(s.sourceSha256)
      && title.some(t => t.includes("SCALE "+scale+" ") && t.includes("UNITS: mm") && t.includes("SOURCE SHA256 "+source))
      && (!s.branding.enabled || (profile === "din-iso" ? s.branding.text === defaultDrawingBranding.text : !!s.branding.text.trim())), { scale, source, branding: s.branding }),
    rule("STD-DIM-001", "Dimension labels", "ISO 129-1", "Separated labels in views with mm or deg units",
      labels.length, enabled ? layout && labels.filter(l => l.dimensionId).length === dims.length && dims.every(d =>
        d.unit === (d.kind === "angle" ? "deg" : "mm") && labels.some(l => l.dimensionId === d.id)) : undefined,
      labels.map(l => ({ id: l.dimensionId, box: l.box }))),
    rule("STD-DIM-002", "Dimension readings", "DIN EN ISO 129-1", "One reading per feature, kind and axis",
      dims.length, enabled ? !duplicates.length : undefined, duplicates),
    rule("STD-GDT-001", "Intent bindings", "DIN EN ISO 1101", "Bound tolerances, declared datums and datum-free flatness",
      { unbound, undeclared, formDatums }, dimensionTolerances.length || datums.length || gdtCallouts.length
        ? !unbound.length && !undeclared.length && !formDatums.length : undefined,
      { zoneSemantics: "NOT_RUN", datums }, "No user-supplied tolerances, datums or GD&T."),
    rule("STD-FORMAL-001", "Formal compliance", "ISO 128-1", "Independent formal assessment", "NOT_RUN", undefined,
      [], "Drafting checks only. No ISO/DIN certification, ASME conformity, native DWG or AutoCAD validation."),
  ];
  const count = (status: string) => rules.filter(r => r.status === status).length;
  return { registryVersion: DRAWING_STANDARDS_REGISTRY_VERSION, profile, profileStatus, conflicts,
    summary: { pass: count("PASS"), fail: count("FAIL"), notRun: count("NOT_RUN") },
    standardCompliance: "NOT_RUN", certificationClaim: false, asmeConformity: "NOT_CLAIMED",
    dwgSupport: "OUT_OF_SCOPE", autocadValidated: false, rules };
}
