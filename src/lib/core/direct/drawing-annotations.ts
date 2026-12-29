import { AgentScadError } from "../contracts";
import type { DrawingGenerationSpecV2, DrawingProjectionResult, SectionProjection } from "../contracts/drawing-generate";

// Keep the full input precision, including small offsets that would round to zero at two places.
function decimals(n: number) {
  const [base, exponent] = Math.abs(n).toString().split("e");
  return (base.split(".")[1]?.length ?? 0) - Number(exponent ?? 0);
}

export function withTolerances(projection: DrawingProjectionResult, intent?: DrawingGenerationSpecV2["manufacturingIntent"]) {
  const rows = intent?.dimensionTolerances;
  if (!rows?.length) return projection;
  const dimensions = projection.dimensions?.map(d => ({ ...d })) ?? [];
  for (const { dimensionId, upperMm: u, lowerMm: l } of rows) {
    const d = dimensions.find(d => d.id === dimensionId);
    const digits = Math.max(2, decimals(u), decimals(l));
    if (!d || d.unit !== "mm" || digits > 100 || Math.max(Math.abs(u), Math.abs(l)) >= 1e21) {
      throw new AgentScadError({ stage: "drawing", code: "INVALID_INPUT",
        message: "Expected a representable tolerance for a measured mm dimension: " + dimensionId });
    }
    const upper = (u < 0 ? "-" : "+") + Math.abs(u).toFixed(digits);
    const lower = (l <= 0 ? "-" : "+") + Math.abs(l).toFixed(digits);
    d.label += u === -l ? " ±" + Math.abs(u).toFixed(digits) : " " + upper + "/" + lower;
  }
  return { ...projection, dimensions };
}

type Point = [number, number];
export type Box = { minX: number; minY: number; maxX: number; maxY: number };
type View = DrawingProjectionResult["views"][number] | (SectionProjection & { name: "section" });
type Line = { dimensionId?: string; a: Point; b: Point; style: "thin" | "center" | "cut" | "heavy" };
type Label = { dimensionId?: string; text: string; center: Point; vertical: boolean; box: Box; id?: string };
type Arrow = { dimensionId?: string; tip: Point; base: Point; offset: Point };

function disjoint(a: Box, b: Box) {
  return Math.max(b.minX - a.maxX, a.minX - b.maxX, b.minY - a.maxY, a.minY - b.maxY) > 0.4;
}

function crosses({ a, b }: Line, box: Box) {
  let lo = 0, hi = 1;
  for (const i of [0, 1]) {
    const min = i ? box.minY : box.minX;
    const max = i ? box.maxY : box.maxX;
    const delta = b[i] - a[i];
    if (Math.abs(delta) < 1e-8) {
      if (a[i] < min || a[i] > max) return false;
    } else {
      const t = (min - a[i]) / delta, u = (max - a[i]) / delta;
      lo = Math.max(lo, Math.min(t, u));
      hi = Math.min(hi, Math.max(t, u));
    }
  }
  return lo <= hi;
}

function label(text: string, center: Point, vertical = false, id?: string): Label {
  // Conservative ink envelope for the 3.2 mm numeric and uppercase alphabet.
  const length = 1 + [...text.replaceAll("↧", "DEPTH ")].reduce((n, c) => n + (/[0-9. ]/.test(c) ? 2 : 2.85), 0);
  const w = vertical ? 4.4 : length, h = vertical ? length : 4.4;
  return { text, center, vertical, id, dimensionId: id, box: { minX: center[0] - w/2, maxX: center[0] + w/2,
    minY: center[1] - h/2, maxY: center[1] + h/2 } };
}

function move(a: Point, dir: Point, by: number): Point {
  return [a[0] + dir[0]*by, a[1] + dir[1]*by];
}

function unit(a: Point, b: Point): Point {
  const d = Math.hypot(b[0]-a[0], b[1]-a[1]);
  return [(b[0]-a[0])/d, (b[1]-a[1])/d];
}

// Coordinates are sheet mm relative to the projected model origin, Y up.
// These exact primitives drive both the layout checks and the SVG writer.
export function annotate(view: View, bounds: Box, s: number, projection: DrawingProjectionResult,
  diagnose?: (failure: Record<string, unknown>) => void) {
  function fail(reason: string, d?: NonNullable<DrawingProjectionResult["dimensions"]>[number]) {
    diagnose?.({ viewName: view.name, dimensionId: d?.id, kind: d?.kind, label: d?.label, reason });
    return null;
  }
  const lines: Line[] = [], arrows: Arrow[] = [], labels: Label[] = [];
  const geometry = { minX: bounds.minX*s, maxX: bounds.maxX*s, minY: bounds.minY*s, maxY: bounds.maxY*s };
  const extent = { ...geometry };
  function include([x, y]: Point) {
    extent.minX = Math.min(extent.minX, x);
    extent.minY = Math.min(extent.minY, y);
    extent.maxX = Math.max(extent.maxX, x);
    extent.maxY = Math.max(extent.maxY, y);
  }
  let dimensionId: string | undefined;
  function line(a: Point, b: Point, style: Line["style"] = "thin") {
    include(a);
    include(b);
    lines.push({ dimensionId, a, b, style });
  }
  function head(tip: Point, direction: Point, size = 2.7): Arrow {
    const base = move(tip, direction, size);
    const offset: Point = [-direction[1]*size/6, direction[0]*size/6];
    return { dimensionId, tip, base, offset };
  }
  function arrow({ dimensionId, tip, base, offset }: Arrow) {
    include(move(base, offset, 1));
    include(move(base, offset, -1));
    arrows.push({ dimensionId, tip, base, offset });
  }
  function arrowHits(a: Arrow, box: Box) {
    const left = move(a.base, a.offset, 1), right = move(a.base, a.offset, -1);
    return [[a.tip, left], [a.tip, right], [left, right]].some(([start, end]) =>
      crosses({ a: start, b: end, style: "thin" }, box));
  }
  function fits(l: Label, newLines: Line[], candidates: Arrow[] = []) {
    return disjoint(geometry, l.box) && !lines.some(seg => crosses(seg, l.box))
      && !arrows.some(a => arrowHits(a, l.box))
      && !labels.some(other => !disjoint(other.box, l.box) || newLines.some(seg => crosses(seg, other.box))
        || candidates.some(a => arrowHits(a, other.box)));
  }
  function add(l: Label) {
    include([l.box.minX, l.box.minY]);
    include([l.box.maxX, l.box.maxY]);
    labels.push(l);
  }
  const dot = (p: number[], axis: number[]) => p.reduce((n, v, i) => n + v*axis[i], 0);
  const project = (p: number[]): Point => [s*dot(p, view.basis.xAxis), s*dot(p, view.basis.yAxis)];
  const scaled = ([x, y]: Point): Point => [x*s, y*s];
  const centerKeys = new Set<string>();
  for (const c of projection.centers ?? []) {
    if (c.view !== view.name) continue;
    const key = JSON.stringify(c.points);
    if (centerKeys.has(key)) continue;
    centerKeys.add(key);
    const a = scaled(c.points[0]);
    if (c.kind === "mark") {
      for (const axis of [[1, 0], [0, 1]] as Point[]) line(move(a, axis, -2.5), move(a, axis, 2.5));
    } else {
      const b = scaled(c.points[1]), axis = unit(a, b);
      line(move(a, axis, -2), move(b, axis, 2), "center");
    }
  }
  const cut = projection.section;
  if (cut?.parentView === view.name) {
    const { x1, y1, x2, y2, direction } = cut.cuttingPlane;
    const a = scaled([x1, y1]), b = scaled([x2, y2]), tangent = unit(a, b);
    line(a, b, "cut");
    for (const [end, sign] of [[a, -1], [b, 1]] as const) {
      const tip = move(end, tangent, sign*5);
      line(end, tip, "heavy");
      line(tip, move(tip, direction, -8));
      arrow(head(tip, [-direction[0], -direction[1]], 3.6));
      const letter = [[5, 3.5], [5, 6], [8, 6], [2, 8], [10, 8]]
        .map(([along, out]) => label(cut.label, move(move(tip, direction, -along), tangent, sign*out)))
        .find(candidate => fits(candidate, []));
      if (!letter) return fail("Cutting-plane label collision");
      add(letter);
    }
  }
  const dimensions = projection.dimensions?.filter(d => d.preferredView === view.name) ?? [];
  const tiers = new Map<string, number>();
  const linear = dimensions.filter(d => ["step", "location", "overall"].includes(d.kind));
  for (const d of linear.sort((a, b) => Number(a.kind === "overall") - Number(b.kind === "overall")
    || a.nominalValue - b.nominalValue)) {
    dimensionId = d.id;
    const vertical = Math.abs(dot(d.anchor.axis, view.basis.yAxis)) > 0.999999;
    const [a, b] = d.anchor.pointsMm.map(project);
    const along = vertical ? 1 : 0, across = 1-along;
    const xy = (t: number, u: number): Point => vertical ? [u, t] : [t, u];
    const length = Math.abs(a[along]-b[along]);
    if (Math.abs(length - d.nominalValue*s) > 1e-5 || length < 0.6) return fail("Invalid or too short projected span", d);
    const preferred = d.kind === "step" ? 1 : -1;
    let placed = false;
    for (const sign of [preferred, -preferred]) {
      const edge = vertical ? (sign > 0 ? geometry.maxX : geometry.minX)
        : (sign > 0 ? geometry.maxY : geometry.minY);
      const key = along + "/" + sign;
      for (let tier = tiers.get(key) ?? 0; tier < 10; tier++) {
        const u = edge + sign*(8 + 7*tier);
        const dim = (pt: Point) => xy(pt[along], u);
        const segs: Line[] = [{ a: dim(a), b: dim(b), style: "thin" }];
        for (const pt of [a, b]) {
          const start = d.kind === "location" && pt === b ? b[across] : edge;
          segs.push({ a: xy(pt[along], start+sign), b: xy(pt[along], u+sign*2), style: "thin" });
        }
        const l = label(d.label, xy((a[along]+b[along])/2, u+sign*2.7), vertical, d.id);
        const heads: Arrow[] = [];
        const dir = unit(dim(a), dim(b));
        const outside = length < 6;
        for (const [pt, k] of [[a, 1], [b, -1]] as const) {
          const v = move([0, 0], dir, k*(outside ? -1 : 1));
          heads.push(head(dim(pt), v));
          if (outside) segs.push({ a: dim(pt), b: move(dim(pt), v, 4), style: "thin" });
        }
        if (!fits(l, segs, heads)) continue;
        for (const seg of segs) line(seg.a, seg.b);
        heads.forEach(arrow);
        add(l);
        tiers.set(key, tier+1);
        placed = true;
        break;
      }
      if (placed) break;
    }
    if (!placed) return fail("No collision-free dimension tier", d);
  }

  for (const d of dimensions.filter(item => !linear.includes(item))) {
    dimensionId = d.id;
    const center = project(d.anchor.centerMm);
    const radius = (d.anchor.radiusMm ?? 0)*s;
    const rim = d.anchor.rimPointMm && project(d.anchor.rimPointMm);
    const width = label(d.label, [0, 0]).box.maxX;
    // Approach a concave fillet from its open side, through the arc center.
    const radial = d.kind === "radius" && rim ? unit(rim, center) : undefined;
    const minSide = radial ? Math.sign(radial[0]) || 1 : center[0] < (geometry.minX + geometry.maxX)/2 ? -1 : 1;
    let placed = false;
    for (let tier = 0; tier < 10 && !placed; tier++) {
      for (const side of [minSide, -minSide]) {
        const height = geometry.maxY+5+tier*7;
        const bend: Point = radial && radial[1] > 0.1 && side === minSide
          ? move(center, radial, (height-center[1])/radial[1])
          : [side > 0 ? geometry.maxX+5 : geometry.minX-5, height];
        const target = d.kind === "radius" && rim ? rim : move(center, unit(center, bend), radius);
        const end = move(bend, [side, 0], width*2+2);
        const l = label(d.label, [(bend[0]+end[0])/2, end[1]+2.7], false, d.id);
        const segs: Line[] = [{ a: target, b: bend, style: "thin" }, { a: bend, b: end, style: "thin" }];
        const leader = head(target, unit(target, bend));
        if (!fits(l, segs, [leader])) continue;
        line(target, bend);
        line(bend, end);
        arrow(leader);
        add(l);
        placed = true;
        break;
      }
    }
    if (!placed) return fail("No collision-free dimension tier", d);
  }
  const caption = view.name === "section" ? "SECTION " + view.label + "-" + view.label : view.name.toUpperCase();
  add(label(caption, [(geometry.minX+geometry.maxX)/2, extent.minY-5]));
  if (!labels.every((l, i) => disjoint(geometry, l.box)
    && labels.slice(0, i).every(other => disjoint(l.box, other.box))
    && !lines.some(seg => crosses(seg, l.box))
    && !arrows.some(a => arrowHits(a, l.box)))) return fail("Annotation collision");
  return { lines, labels, arrows, extent, geometry };
}
