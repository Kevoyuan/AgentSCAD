import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { stepEditPlan } from "../operations";

const digest = "a".repeat(64);

describe("Phase 1A stepEditPlan contracts", () => {
  test("shortenRoundedBosses validates both interiorCeilingMode options and rejects bad radii", () => {
    for (const interiorCeilingMode of ["fixed", "preserveRoofThickness"] as const) {
      const ok = stepEditPlan.safeParse({
        version: 1,
        sourceSha256: digest,
        operation: {
          kind: "shortenRoundedBosses",
          axis: "Z",
          direction: 1,
          distanceMm: 5,
          interiorCeilingMode,
          targets: [
            { centerMm: [0, 0, 29], capRadiusMm: 29.5, outerRadiusMm: 32.5, sourcePositionMm: 29 },
          ],
        },
      });
      expect(ok.success).toBe(true);
    }

    const badRadii = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "shortenRoundedBosses",
        axis: "Z",
        direction: 1,
        distanceMm: 5,
        interiorCeilingMode: "fixed",
        targets: [
          { centerMm: [0, 0, 29], capRadiusMm: 32.5, outerRadiusMm: 30, sourcePositionMm: 29 },
        ],
      },
    });
    expect(badRadii.success).toBe(false);
  });

  test("resizeOuterCylinders accepts optional referenceFeatureId", () => {
    const withoutRef = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "resizeOuterCylinders",
        featureIds: [38],
        expectedDiameterMm: 15,
        targetDiameterMm: 18,
      },
    });
    expect(withoutRef.success).toBe(true);

    const withRef = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "resizeOuterCylinders",
        referenceFeatureId: 1,
        featureIds: [0],
        expectedDiameterMm: 8,
        targetDiameterMm: 6,
      },
    });
    expect(withRef.success).toBe(true);

    const withBaseExtend = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "resizeOuterCylinders",
        featureIds: [38],
        expectedDiameterMm: 15,
        targetDiameterMm: 18,
        baseExtendDirection: -1,
        baseExtendMm: 1.5,
      },
    });
    expect(withBaseExtend.success).toBe(true);

    const halfBaseExtend = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "resizeOuterCylinders",
        featureIds: [38],
        expectedDiameterMm: 15,
        targetDiameterMm: 18,
        baseExtendMm: 1.5,
      },
    });
    expect(halfBaseExtend.success).toBe(false);
  });

  test("sliceAndTranslateSection validates anchor, deltaMm, regionBoxMm, and JSON schema export", () => {
    const valid = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "sliceAndTranslateSection",
        axis: "Z",
        cutPlaneMm: 0,
        deltaMm: -5,
        anchor: "symmetric",
        regionBoxMm: [[-10, -10, -20], [10, 10, 20]],
      },
    });
    expect(valid.success).toBe(true);

    const zeroDelta = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: { kind: "sliceAndTranslateSection", axis: "Z", cutPlaneMm: 0, deltaMm: 0 },
    });
    expect(zeroDelta.success).toBe(false);

    const badBox = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "sliceAndTranslateSection",
        axis: "Z",
        cutPlaneMm: 0,
        deltaMm: 5,
        regionBoxMm: [[10, -10, -20], [-10, 10, 20]],
      },
    });
    expect(badBox.success).toBe(false);

    const withCutBoxes = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "sliceAndTranslateSection",
        axis: "Z",
        cutPlaneMm: -3,
        deltaMm: 5,
        anchor: "lower",
        cutBoxesMm: [
          [[-111, -18, -3.5], [111, -13.5, -2.5]],
          [[-173, 11, -3.5], [-169, 78, -2.5]],
          [[169, 11, -3.5], [173, 78, -2.5]],
        ],
      },
    });
    expect(withCutBoxes.success).toBe(true);

    const bothBoxes = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: {
        kind: "sliceAndTranslateSection",
        axis: "Z",
        cutPlaneMm: -3,
        deltaMm: 5,
        regionBoxMm: [[-10, -10, -20], [10, 10, 20]],
        cutBoxesMm: [[[-10, -10, -4], [10, 10, -2]]],
      },
    });
    expect(bothBoxes.success).toBe(false);

    // Ensure step-plan-discovery can emit JSON Schema draft-7 for every new variant.
    for (const kind of ["shortenRoundedBosses", "sliceAndTranslateSection", "resizeOuterCylinders"]) {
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
