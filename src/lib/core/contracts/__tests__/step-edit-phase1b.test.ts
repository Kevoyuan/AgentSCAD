import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { stepEditPlan } from "../operations";

const digest = "b".repeat(64);

describe("Phase 1B stepEditPlan contracts", () => {
  test("offsetPlanarWalls validates normals, backing pairs, and JSON schema", () => {
    const ok = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "offsetPlanarWalls",
        walls: [
          {
            expectedCenterMm: [-2.5, 62.8, 9.53],
            expectedNormal: [-1, 0, 0],
            expectedAreaMm2: 142.05,
            offsetMm: 5,
            curvedNeighborBackingMm: 3,
            backingDirection: [0, -1, 0],
          },
        ],
      },
    });
    expect(ok.success).toBe(true);

    const halfBacking = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "offsetPlanarWalls",
        walls: [
          {
            expectedCenterMm: [0, 0, 0],
            expectedNormal: [1, 0, 0],
            expectedAreaMm2: 100,
            offsetMm: 2,
            curvedNeighborBackingMm: 3,
          },
        ],
      },
    });
    expect(halfBacking.success).toBe(false);

    const zeroNormal = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "offsetPlanarWalls",
        walls: [
          {
            expectedCenterMm: [0, 0, 0],
            expectedNormal: [0, 0, 0],
            expectedAreaMm2: 100,
            offsetMm: 2,
          },
        ],
      },
    });
    expect(zeroNormal.success).toBe(false);
  });

  test("resizeCornerBlend validates radii and span order", () => {
    const ok = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "resizeCornerBlend",
        axis: "Z",
        blendType: "concave",
        expectedCenterMm: [-64.1, 9.64, 0],
        expectedRadiusMm: 20,
        targetRadiusMm: 50,
        wall1CenterMm: [-78.07, 29.64, -5.02],
        wall1Normal: [0, -1, 0],
        wall2CenterMm: [-29.69, -9.97, 9.01],
        wall2Normal: [-0.866, -0.5, 0],
        spanMm: [-15.99, 6.01],
      },
    });
    expect(ok.success).toBe(true);

    const sameRadius = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "resizeCornerBlend",
        axis: "Z",
        blendType: "convex",
        expectedCenterMm: [0, 0, 0],
        expectedRadiusMm: 10,
        targetRadiusMm: 10,
        wall1CenterMm: [10, 0, 0],
        wall1Normal: [1, 0, 0],
        wall2CenterMm: [0, 10, 0],
        wall2Normal: [0, 1, 0],
        spanMm: [-5, 5],
      },
    });
    expect(sameRadius.success).toBe(false);

    const badSpan = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "resizeCornerBlend",
        axis: "Z",
        blendType: "concave",
        expectedCenterMm: [0, 0, 0],
        expectedRadiusMm: 10,
        targetRadiusMm: 20,
        wall1CenterMm: [10, 0, 0],
        wall1Normal: [1, 0, 0],
        wall2CenterMm: [0, 10, 0],
        wall2Normal: [0, 1, 0],
        spanMm: [5, -5],
      },
    });
    expect(badSpan.success).toBe(false);
  });

  test("changePolarPatternCount rejects identical counts and emits JSON Schema draft-7", () => {
    const ok = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "changePolarPatternCount",
        axis: "Z",
        axisCenterMm: [0, 0, 0],
        sourceCount: 7,
        targetCount: 5,
      },
    });
    expect(ok.success).toBe(true);

    const same = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "changePolarPatternCount",
        axis: "Z",
        axisCenterMm: [0, 0, 0],
        sourceCount: 7,
        targetCount: 7,
      },
    });
    expect(same.success).toBe(false);

    for (const kind of ["offsetPlanarWalls", "resizeCornerBlend", "changePolarPatternCount"]) {
      const variant = stepEditPlan.shape.operation.options.find((v) => v.shape.kind.value === kind);
      expect(variant).toBeDefined();
      const schema = z.toJSONSchema(
        z.object({
          version: stepEditPlan.shape.version,
          sourceSha256: stepEditPlan.shape.sourceSha256,
          operation: variant!,
        }).strict(),
        { target: "draft-7", io: "input" },
      );
      expect(schema).toBeTruthy();
    }
  });
});
