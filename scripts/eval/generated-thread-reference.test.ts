import { expect, test } from "bun:test";
import { generateThreadReference } from "./generated-thread-reference";

const geometry = {
  minorRadiusMm: 4.15, majorRadiusMm: 4.75, outerRadiusMm: 5.25,
  heightMm: 6, pitchMm: 1.5, centerMm: [0, 0] as [number, number],
};

test("a tilted generated bore moves only the inner surface at each station", () => {
  const baseline = generateThreadReference(geometry, 2, 16, 37);
  const slope: [number, number] = [0.045, 0.015];
  const tilted = generateThreadReference({ ...geometry, boreSlopePerMm: slope }, 2, 16, 37);
  expect(tilted.triangleCount).toBe(baseline.triangleCount);
  let boreVertices = 0;
  let bodyVertices = 0;
  let maximumError = 0;
  for (let triangle = 0; triangle < baseline.triangleCount; triangle++) {
    for (let vertex = 0; vertex < 3; vertex++) {
      const at = 84 + triangle * 50 + 12 + vertex * 12;
      const [x, y, z] = [0, 4, 8].map(offset => baseline.stl.readFloatLE(at + offset));
      const wall = Math.hypot(x, y) > 5;
      if (wall) bodyVertices++;
      else boreVertices++;
      const expected = [x + (wall ? 0 : z * slope[0]), y + (wall ? 0 : z * slope[1]), z];
      for (const [k, value] of expected.entries()) {
        maximumError = Math.max(maximumError, Math.abs(value - tilted.stl.readFloatLE(at + k * 4)));
      }
    }
  }
  expect(boreVertices).toBeGreaterThan(0);
  expect(bodyVertices).toBeGreaterThan(0);
  expect(maximumError).toBeLessThan(0.000001);
});

test("the generator rejects a bore that crosses the outer body", () => {
  expect(() => generateThreadReference({ ...geometry, boreSlopePerMm: [0.2, 0] }, 2, 16, 0))
    .toThrow("Tilted bore may cross the tessellated outer wall");
});
