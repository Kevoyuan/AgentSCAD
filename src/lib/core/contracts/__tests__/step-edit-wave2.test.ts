import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { stepEditPlan } from "../operations";

const digest = "a".repeat(64);

describe("Wave 2B stepEditPlan contracts", () => {
  test("extendDefeaturedPlanarCap validates direction, distance, optional fillet and strict keys", () => {
    const operation = {
      kind: "extendDefeaturedPlanarCap",
      axis: "Z",
      direction: 1,
      expectedCenterMm: [0, 0, 0],
      expectedAreaMm2: 100,
      distanceMm: 2,
    };
    for (const fields of [{}, { outerFilletRadiusMm: 1 }]) {
      const ok = stepEditPlan.safeParse({
        version: 1,
        sourceSha256: digest,
        operation: { ...operation, ...fields },
      });
      expect(ok.success).toBe(true);
    }
    for (const fields of [{ direction: 0 }, { distanceMm: 0.0001 }, { outerFilletRadiusMm: 0 }, { extra: 1 }]) {
      const bad = stepEditPlan.safeParse({
        version: 1,
        sourceSha256: digest,
        operation: { ...operation, ...fields },
      });
      expect(bad.success).toBe(false);
    }
  });

  test("sliceAndTranslateSection validates oriented axes, box extents and mutually exclusive regions", () => {
    const regionBoxMm = [[-1, -1, -1], [1, 1, 1]];
    const orientedRegionMm = {
      originMm: [0, 0, 0],
      xAxis: [1, 1, 0],
      yAxis: [-1, 1, 0],
      minLocalMm: regionBoxMm[0],
      maxLocalMm: regionBoxMm[1],
    };
    const regions = [
      { regionBoxMm },
      { regionBoxesMm: [regionBoxMm] },
      { orientedRegionMm },
      { cutBoxesMm: [regionBoxMm] },
    ];
    const parse = (region: object) => stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: { kind: "sliceAndTranslateSection", axis: "Z", cutPlaneMm: 0, deltaMm: 1, ...region },
    });
    for (const [i, region] of regions.entries()) {
      expect(parse(region).success).toBe(true);
      for (const other of regions.slice(i + 1)) {
        expect(parse({ ...region, ...other }).success).toBe(false);
      }
    }
    for (const fields of [
      { yAxis: [2, 2, 0] },
      { xAxis: [0, 0, 0] },
      { yAxis: [1, 1, 0.00001] },
      { maxLocalMm: [1, -1, 1] },
    ]) {
      expect(parse({ orientedRegionMm: { ...orientedRegionMm, ...fields } }).success).toBe(false);
    }
    const badBox = [[0, 0, 0], [1, 1, 0.0001]];
    expect(parse({ regionBoxesMm: [regionBoxMm, badBox] }).success).toBe(false);
  });

  test("trimToAxialBounds accepts only booleans for optional preserveEndEdgeBlends", () => {
    const operation = {
      kind: "trimToAxialBounds",
      axis: "Z",
      expectedMinMm: 0,
      expectedMaxMm: 10,
      targetMinMm: 1,
      targetMaxMm: 9,
    };
    for (const fields of [{}, { preserveEndEdgeBlends: true }, { preserveEndEdgeBlends: false }]) {
      const ok = stepEditPlan.safeParse({
        version: 1,
        sourceSha256: digest,
        operation: { ...operation, ...fields },
      });
      expect(ok.success).toBe(true);
    }
    const bad = stepEditPlan.safeParse({
      version: 1,
      sourceSha256: digest,
      operation: { ...operation, preserveEndEdgeBlends: "true" },
    });
    expect(bad.success).toBe(false);
  });

  test("extendDefeaturedPlanarCap exports draft-7 JSON schema", () => {
    const variant = stepEditPlan.shape.operation.options.find(
      (v) => v.shape.kind.value === "extendDefeaturedPlanarCap",
    );
    expect(variant).toBeDefined();
    const schema = z.toJSONSchema(variant!, { target: "draft-7", io: "input" });
    expect(schema).toBeTruthy();
  });

  test("insetBlindPocketWalls validates slice, boxes, inset and optional fillets", () => {
    const base = {
      kind: "insetBlindPocketWalls",
      axis: "Z",
      mouthPlaneMm: -10,
      mouthNormalDirection: -1,
      sampleSliceMm: 0,
      pocketRegionBoxesMm: [[[-5, -5, -12], [5, 5, 10]]],
      insetMm: 2,
    };
    for (const extra of [{}, { wallPadMm: 1.5, mouthFilletRadiusMm: 1, floorFilletRadiusMm: 2 }]) {
      expect(stepEditPlan.safeParse({ version: 1, sourceSha256: digest, operation: { ...base, ...extra } }).success).toBe(true);
    }
    for (const bad of [{ insetMm: 0 }, { mouthNormalDirection: 0 }, { pocketRegionBoxesMm: [] }, { extra: 1 }]) {
      expect(stepEditPlan.safeParse({ version: 1, sourceSha256: digest, operation: { ...base, ...bad } }).success).toBe(false);
    }
  });

  test("resizeThinShellCornerBlend validates box, radii and optional thickness", () => {
    const base = {
      kind: "resizeThinShellCornerBlend",
      regionBoxMm: [[0, 0, 0], [20, 20, 20]],
      expectedOuterRadiusMm: 18,
      targetOuterRadiusMm: 14,
    };
    for (const extra of [{}, { shellThicknessMm: 3 }]) {
      expect(stepEditPlan.safeParse({ version: 1, sourceSha256: digest, operation: { ...base, ...extra } }).success).toBe(true);
    }
    for (const bad of [{ targetOuterRadiusMm: 0 }, { shellThicknessMm: 0 }, { extra: 1 }]) {
      expect(stepEditPlan.safeParse({ version: 1, sourceSha256: digest, operation: { ...base, ...bad } }).success).toBe(false);
    }
  });

  test("resizeBore accepts optional boolean preserveEndChamfers", () => {
    const base = {
      kind: "resizeBore",
      featureId: 0,
      axis: "Z",
      centerMm: [0, 0, 0],
      expectedDiameterMm: 12,
      targetDiameterMm: 14,
    };
    for (const extra of [{}, { preserveEndChamfers: true }, { preserveEndChamfers: false }]) {
      expect(stepEditPlan.safeParse({ version: 1, sourceSha256: digest, operation: { ...base, ...extra } }).success).toBe(true);
    }
    expect(stepEditPlan.safeParse({ version: 1, sourceSha256: digest, operation: { ...base, preserveEndChamfers: "yes" } }).success).toBe(false);
  });
});
