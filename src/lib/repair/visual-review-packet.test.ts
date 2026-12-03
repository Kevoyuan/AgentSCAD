import { expect, test } from "bun:test";
import { sha256Hex } from "@/lib/canonical-json";
import { tubeStl } from "@/lib/geometry/__tests__/solids";
import { buildVisualReviewPacket } from "./visual-review-packet";

test("binds one deterministic contact sheet to the exact source and STL bytes", async () => {
  const source = "cylinder(r=5,h=8);";
  const stl = tubeStl({ outerRadius: 5, innerRadius: 2, height: 8, segments: 32 });
  const first = await buildVisualReviewPacket({ scadSource: source, stl });
  const repeat = await buildVisualReviewPacket({ scadSource: source, stl });

  expect(first.png.equals(repeat.png)).toBe(true);
  expect(first.views?.map((view) => view.id)).toEqual(["isometric", "front", "right", "top"]);
  expect(first.views?.every((view) => sha256Hex(view.png) === first.evidence.viewSha256[view.id])).toBe(true);
  expect(first.evidence).toMatchObject({
    schemaVersion: 1,
    packetVersion: "visual-review-contact-sheet/v1",
    rendererVersion: "stl-review-views/v1",
    inputMode: "tiled",
    sourceSha256: sha256Hex(source),
    stlSha256: sha256Hex(stl),
    sheetSha256: sha256Hex(first.png),
    sheetWidth: 768,
    sheetHeight: 768,
    quadrants: ["isometric", "front", "right", "top"],
    triangleCount: 256,
  });
  expect(first.evidence.evidenceSha256).toBe(repeat.evidence.evidenceSha256);
});

test("a changed source cannot reuse identical evidence bytes", async () => {
  const stl = tubeStl({ outerRadius: 4, innerRadius: 1, height: 6, segments: 24 });
  const first = await buildVisualReviewPacket({ scadSource: "cube(4);", stl });
  const changed = await buildVisualReviewPacket({ scadSource: "cube(5);", stl });
  expect(changed.evidence.stlSha256).toBe(first.evidence.stlSha256);
  expect(changed.evidence.sourceSha256).not.toBe(first.evidence.sourceSha256);
  expect(changed.evidence.evidenceSha256).not.toBe(first.evidence.evidenceSha256);
});
