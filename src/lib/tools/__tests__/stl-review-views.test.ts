import { expect, test } from "bun:test";
import sharp from "sharp";
import { sha256Hex } from "@/lib/canonical-json";
import { tubeStl } from "@/lib/geometry/__tests__/solids";
import { composeStlReviewSheet, renderStlReviewViews } from "@/lib/tools/stl-review-views";

function stlFor(triangles: number[][][]) {
  const stl = Buffer.alloc(84 + 50 * triangles.length);
  stl.writeUInt32LE(triangles.length, 80);
  triangles.forEach((triangle, i) =>
    triangle.flat().forEach((coordinate, k) => stl.writeFloatLE(coordinate, 96 + 50 * i + 4 * k)));
  return stl;
}

async function pixelAt(png: Buffer, x: number, y: number) {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const start = (y * info.width + x) * info.channels;
  return Array.from(data.subarray(start, start + 3));
}

test("uses one scale and four reproducible camera views for the exact input mesh", async () => {
  const mesh = tubeStl({ outerRadius: 5, innerRadius: 2, height: 4, segments: 32 });
  const result = await renderStlReviewViews(mesh);
  expect(result.inputStlSha256).toBe(sha256Hex(mesh));
  expect(result.views.map(view => view.id)).toEqual(["isometric", "front", "right", "top"]);
  expect(result.width).toBe(384);
  expect(result.height).toBe(384);
  expect(result.pixelsPerMm).toBeCloseTo(340 / Math.hypot(10, 10, 4), 8);
  const repeat = await renderStlReviewViews(mesh);
  expect(result.views.map(view => view.pngSha256)).toEqual(repeat.views.map(view => view.pngSha256));
  for (const view of result.views) {
    expect(view.pngSha256).toBe(sha256Hex(view.png));
    expect(view.visiblePixels).toBeGreaterThan(0);
  }
  const top = result.views.find(view => view.id === "top")!;
  expect(await pixelAt(top.png, 192, 192)).toEqual([247, 247, 247]);
  expect(await pixelAt(top.png, 250, 192)).not.toEqual([247, 247, 247]);
});

test("composes the four labelled views into a deterministic 2x2 review sheet", async () => {
  const mesh = tubeStl({ outerRadius: 5, innerRadius: 2, height: 4, segments: 32 });
  const result = await renderStlReviewViews(mesh);
  const sheet = await composeStlReviewSheet(result.views);
  const repeat = await composeStlReviewSheet(result.views);
  const metadata = await sharp(sheet.png).metadata();
  expect(sheet).toMatchObject({
    layout: "2x2",
    width: 768,
    height: 768,
    quadrants: ["isometric", "front", "right", "top"],
  });
  expect(sheet.pngSha256).toBe(sha256Hex(sheet.png));
  expect(repeat.pngSha256).toBe(sheet.pngSha256);
  expect(metadata).toMatchObject({ width: 768, height: 768, format: "png" });
  expect(await pixelAt(sheet.png, 20, 20)).not.toEqual(await pixelAt(result.views[0].png, 20, 20));
  await expect(composeStlReviewSheet(result.views.slice(0, 3))).rejects.toThrow("requires isometric");
});

test("the nearest face changes within one view of two intersecting triangles", async () => {
  const flat = [[-1, -1, 0], [1, -1, 0], [0, 1, 0]];
  const slope = [[-1, -1, -1], [1, -1, 1], [0, 1, 0]];
  const top = async (triangles: number[][][]) =>
    (await renderStlReviewViews(stlFor(triangles))).views.find(view => view.id === "top")!;
  const first = await top([flat, slope]);
  const reversed = await top([slope, flat]);
  const left = await pixelAt(first.png, 150, 220);
  const right = await pixelAt(first.png, 232, 220);
  expect(left[0]).toBeGreaterThan(right[0]);
  expect(left[0]).toBeLessThan(247);
  expect(right[0]).toBeGreaterThan(0);
  expect(await pixelAt(reversed.png, 150, 220)).toEqual(left);
  expect(await pixelAt(reversed.png, 232, 220)).toEqual(right);
});

test("parallel walls have distinct tones where an orthographic view exposes a recess", async () => {
  const panel = (left: number, right: number, z: number) => [
    [[left, -1, z], [right, -1, z], [right, 1, z]],
    [[left, -1, z], [right, 1, z], [left, 1, z]],
  ];
  const mesh = stlFor([...panel(-2, 2, 0), ...panel(-2, 0, 1), ...panel(1, 2, 1)]);
  const top = (await renderStlReviewViews(mesh)).views.find(view => view.id === "top")!;
  const foreground = await pixelAt(top.png, 170, 192);
  const opening = await pixelAt(top.png, 232, 192);
  expect(foreground[1] - opening[1]).toBeGreaterThan(8);
});

test("refuses preview evidence when all facets miss the pixel grid or mesh size budget", async () => {
  await expect(renderStlReviewViews(stlFor([[[0, 0, 0], [1, 0, 0], [2, 0, 0]]])))
    .rejects.toThrow("no rasterizable surface");
  await expect(renderStlReviewViews(Buffer.alloc(84 + 100_001 * 50))).rejects.toThrow("100,000-triangle");
});
