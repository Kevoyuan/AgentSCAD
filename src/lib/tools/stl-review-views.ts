import sharp from "sharp";
import { sha256Hex } from "@/lib/canonical-json";
import { cross, dot, meshBounds, normalize, readBinaryStl, subtract, type TriangleMesh, type Vec3 } from "@/lib/geometry/stl-mesh";

export const STL_REVIEW_RENDERER_VERSION = "stl-review-views/v1";
export const STL_REVIEW_SHEET_LAYOUT = ["isometric", "front", "right", "top"] as const;
const SIZE = 384;
const MARGIN = 22;
const MAX_TRIANGLES = 100_000;
const MAX_PIXEL_VISITS_PER_VIEW = 24_000_000;
const LIGHT = normalize([0.35, -0.45, 0.82]);
const CAMERAS = [
  { id: "isometric", eye: [1, -1, 1], up: [0, 0, 1] },
  { id: "front", eye: [0, -1, 0], up: [0, 0, 1] },
  { id: "right", eye: [1, 0, 0], up: [0, 0, 1] },
  { id: "top", eye: [0, 0, 1], up: [0, 1, 0] },
] as const;

type Camera = typeof CAMERAS[number];
type PixelPoint = { x: number; y: number; depth: number };
type ImageId = (typeof CAMERAS)[number]["id"];
type ReviewView = {
  id: ImageId;
  eye: Vec3;
  up: Vec3;
  visiblePixels: number;
  pngSha256: string;
  png: Buffer;
};

function edge(a: PixelPoint, b: PixelPoint, x: number, y: number) {
  return (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
}

function rasterView(mesh: TriangleMesh, camera: Camera, center: Vec3, diagonal: number, pixelsPerMm: number) {
  const eye = normalize([...camera.eye]);
  const right = normalize(cross([...camera.up], eye));
  const up = cross(eye, right);
  const project = (point: Vec3): PixelPoint => {
    const relative = subtract(point, center);
    return {
      x: SIZE / 2 + dot(relative, right) * pixelsPerMm,
      y: SIZE / 2 - dot(relative, up) * pixelsPerMm,
      depth: dot(relative, eye),
    };
  };
  const pixels = Buffer.alloc(SIZE * SIZE * 3, 247);
  const depthBuffer = new Float64Array(SIZE * SIZE).fill(-Infinity);
  const { coordinates, triangleCount } = mesh;
  const vertex = (start: number): Vec3 => [coordinates[start], coordinates[start + 1], coordinates[start + 2]];
  let pixelVisits = 0;
  let visiblePixels = 0;

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const first = triangle * 9;
    const worldA = vertex(first);
    const worldB = vertex(first + 3);
    const worldC = vertex(first + 6);
    const a = project(worldA);
    const b = project(worldB);
    const c = project(worldC);
    const projectedArea = edge(a, b, c.x, c.y);
    if (Math.abs(projectedArea) < 1e-9) continue;

    const minX = Math.max(0, Math.ceil(Math.min(a.x, b.x, c.x) - 0.5));
    const maxX = Math.min(SIZE - 1, Math.floor(Math.max(a.x, b.x, c.x) - 0.5));
    const minY = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y) - 0.5));
    const maxY = Math.min(SIZE - 1, Math.floor(Math.max(a.y, b.y, c.y) - 0.5));
    if (minX > maxX || minY > maxY) continue;

    pixelVisits += (maxX - minX + 1) * (maxY - minY + 1);
    if (pixelVisits > MAX_PIXEL_VISITS_PER_VIEW) {
      throw new Error(`Visual review raster budget exceeded for ${camera.id}.`);
    }
    const normal = normalize(cross(subtract(worldB, worldA), subtract(worldC, worldA)));
    const light = 0.45 + 0.55 * Math.abs(dot(normal, LIGHT));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const wa = edge(b, c, x + 0.5, y + 0.5) / projectedArea;
        const wb = edge(c, a, x + 0.5, y + 0.5) / projectedArea;
        const wc = 1 - wa - wb;
        if (Math.min(wa, wb, wc) < -1e-9) continue;

        const depth = wa * a.depth + wb * b.depth + wc * c.depth;
        const index = y * SIZE + x;
        if (depth <= depthBuffer[index]) continue;
        if (depthBuffer[index] === -Infinity) visiblePixels++;
        depthBuffer[index] = depth;
        // A rear wall visible through a cutout should look recessed even
        // when its normal matches the foreground wall in an axial view.
        const tone = light * (0.65 + 0.35 * (0.5 + depth / diagonal));
        pixels[index * 3] = Math.round(52 * tone);
        pixels[index * 3 + 1] = Math.round(170 * tone);
        pixels[index * 3 + 2] = Math.round(198 * tone);
      }
    }
  }
  return { pixels, eye, up, visiblePixels };
}

/** Fixed orthographic evidence from exact STL bytes, with one scale for all views. */
export async function renderStlReviewViews(stl: Buffer) {
  if (stl.length > 84 + MAX_TRIANGLES * 50) throw new Error("STL exceeds the 100,000-triangle visual review limit.");
  const mesh = readBinaryStl(stl);
  const { min, max } = meshBounds(mesh);
  const span = subtract(max, min);
  const diagonal = Math.hypot(...span);
  if (diagonal === 0) throw new Error("STL has zero spatial extent.");
  const center: Vec3 = [min[0] + span[0] / 2, min[1] + span[1] / 2, min[2] + span[2] / 2];
  const pixelsPerMm = (SIZE - 2 * MARGIN) / diagonal;
  const views: ReviewView[] = [];
  for (const camera of CAMERAS) {
    const { pixels, eye, up, visiblePixels } = rasterView(mesh, camera, center, diagonal, pixelsPerMm);
    const png = await sharp(pixels, { raw: { width: SIZE, height: SIZE, channels: 3 } }).png().toBuffer();
    views.push({ id: camera.id, eye, up, visiblePixels, pngSha256: sha256Hex(png), png });
  }
  if (views.every(view => view.visiblePixels === 0)) throw new Error("STL has no rasterizable surface in the fixed review views.");
  return {
    rendererVersion: STL_REVIEW_RENDERER_VERSION,
    inputStlSha256: sha256Hex(stl),
    triangleCount: mesh.triangleCount,
    width: SIZE,
    height: SIZE,
    pixelsPerMm,
    center,
    views,
  };
}

function reviewSheetLabel(view: (typeof STL_REVIEW_SHEET_LAYOUT)[number], x: number, y: number) {
  const width = view === "isometric" ? 100 : 72;
  return `<g><rect x="${x + 8}" y="${y + 8}" width="${width}" height="28" rx="5" fill="rgba(8,20,28,0.82)"/>`
    + `<text x="${x + 16}" y="${y + 28}" fill="white" font-family="sans-serif" font-size="18">${view}</text></g>`;
}

/** Deterministic 2×2 contact sheet retaining labels and the four logical source views. */
export async function composeStlReviewSheet(views: ReadonlyArray<{ id: ImageId; png: Buffer }>) {
  if (views.length !== STL_REVIEW_SHEET_LAYOUT.length ||
      views.some((view, index) => view.id !== STL_REVIEW_SHEET_LAYOUT[index])) {
    throw new Error("A review sheet requires isometric, front, right and top views in that order.");
  }
  const width = SIZE * 2;
  const height = SIZE * 2;
  const images = views.map((view, index) => ({
    input: view.png,
    left: (index % 2) * SIZE,
    top: Math.floor(index / 2) * SIZE,
  }));
  const divider = Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">`
    + `<rect x="${SIZE - 1}" y="0" width="2" height="${height}" fill="white"/>`
    + `<rect x="0" y="${SIZE - 1}" width="${width}" height="2" fill="white"/>`
    + STL_REVIEW_SHEET_LAYOUT.map((id, index) => reviewSheetLabel(id, (index % 2) * SIZE, Math.floor(index / 2) * SIZE)).join("")
    + "</svg>");
  const png = await sharp({
    create: { width, height, channels: 3, background: { r: 247, g: 247, b: 247 } },
  }).composite([...images, { input: divider, left: 0, top: 0 }]).png().toBuffer();
  return {
    layout: "2x2" as const,
    width,
    height,
    quadrants: STL_REVIEW_SHEET_LAYOUT,
    png,
    pngSha256: sha256Hex(png),
  };
}
