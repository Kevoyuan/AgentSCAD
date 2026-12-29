import { describe, expect, test } from "bun:test";
import {
  compareDrawingRevisions,
  DRAWING_REVISION_SCHEMA_VERSION,
  validateManufacturingSemantics,
  type RevisionSheetSnapshot,
} from "../direct/drawing-revision";

const SHA_OLD = "a".repeat(64);
const SHA_NEW = "b".repeat(64);
const SPEC_OLD = "1".repeat(64);
const SPEC_NEW = "2".repeat(64);

function plateSnapshot(overrides: Partial<RevisionSheetSnapshot> = {}): RevisionSheetSnapshot {
  return {
    sourceSha256: SHA_OLD,
    specSha256: SPEC_OLD,
    unit: "mm",
    metadata: {
      title: "MOUNTING PLATE",
      material: "6061-T6 Al",
      surfaceFinish: "Ra 1.6",
      generalTolerance: "ISO 2768-mK",
    },
    manufacturingIntent: {
      dimensionTolerances: [
        { dimensionId: "bore_1", upperMm: 0.1, lowerMm: -0.05 },
        { dimensionId: "overall_x", upperMm: 0.05, lowerMm: -0.05 },
      ],
      datums: [{ label: "A", description: "Bottom planar face" }],
      gdtCallouts: [{ symbol: "parallelism", toleranceMm: 0.02, datumRefs: ["A"], target: "Top face" }],
    },
    features: [
      { id: "overall_x", kind: "overall", axis: [1, 0, 0], centerMm: [40, 25, 5], pointsMm: [[0, 0, 0], [80, 0, 0]], nominalValue: 80 },
      { id: "bore_1", kind: "bore", axis: [0, 0, 1], centerMm: [20, 25, 5], pointsMm: [[20, 25, 0], [20, 25, 10]], nominalValue: 12, radiusMm: 6, diameterMm: 12 },
      { id: "bore_2", kind: "bore", axis: [0, 0, 1], centerMm: [60, 25, 5], pointsMm: [[60, 25, 0], [60, 25, 10]], nominalValue: 8, radiusMm: 4, diameterMm: 8 },
    ],
    dimensions: [
      {
        id: "overall_x", kind: "overall", nominalValue: 80, unit: "mm", label: "80 ±0.05", preferredView: "front",
        anchor: { sourceSha256: SHA_OLD, featureId: "overall_x", entityType: "overall", axis: [1, 0, 0], centerMm: [40, 25, 5], pointsMm: [[0, 0, 0], [80, 0, 0]], datumMode: "part-min-corner", datumOriginMm: [0, 0, 0] },
      },
      {
        id: "bore_1", kind: "bore", nominalValue: 12, unit: "mm", label: "Ø12 THRU +0.10/-0.05", preferredView: "top",
        anchor: { sourceSha256: SHA_OLD, featureId: "bore_1", entityType: "bore", axis: [0, 0, 1], centerMm: [20, 25, 5], pointsMm: [[20, 25, 0], [20, 25, 10]], datumMode: "part-min-corner", datumOriginMm: [0, 0, 0], radiusMm: 6, passageVerified: true },
      },
      {
        id: "bore_2", kind: "bore", nominalValue: 8, unit: "mm", label: "Ø8 THRU", preferredView: "top",
        anchor: { sourceSha256: SHA_OLD, featureId: "bore_2", entityType: "bore", axis: [0, 0, 1], centerMm: [60, 25, 5], pointsMm: [[60, 25, 0], [60, 25, 10]], datumMode: "part-min-corner", datumOriginMm: [0, 0, 0], radiusMm: 4, passageVerified: true },
      },
    ],
    ...overrides,
  };
}

describe("drawing revision correspondence and manufacturing intent semantics", () => {
  test("matches unchanged, modified (even when renumbered), added, and deleted features while preserving explicit intent", () => {
    const oldSheet = plateSnapshot();
    const newSheet = plateSnapshot({
      sourceSha256: SHA_NEW,
      specSha256: SPEC_NEW,
      features: [
        { id: "overall_x", kind: "overall", axis: [1, 0, 0], centerMm: [40, 25, 5], pointsMm: [[0, 0, 0], [80, 0, 0]], nominalValue: 80 },
        // Renumbered bore at same (20, 25) enlarged from Ø12 -> Ø14.
        { id: "bore_renamed", kind: "bore", axis: [0, 0, 1], centerMm: [20, 25, 5], pointsMm: [[20, 25, 0], [20, 25, 10]], nominalValue: 14, radiusMm: 7, diameterMm: 14 },
        // bore_2 deleted; new bore_3 added at (40, 10).
        { id: "bore_3", kind: "bore", axis: [0, 0, 1], centerMm: [40, 10, 5], pointsMm: [[40, 10, 0], [40, 10, 10]], nominalValue: 6, radiusMm: 3, diameterMm: 6 },
      ],
      dimensions: [
        {
          id: "overall_x", kind: "overall", nominalValue: 80, unit: "mm", label: "80", preferredView: "front",
          anchor: { sourceSha256: SHA_NEW, featureId: "overall_x", entityType: "overall", axis: [1, 0, 0], centerMm: [40, 25, 5], pointsMm: [[0, 0, 0], [80, 0, 0]], datumMode: "part-min-corner", datumOriginMm: [0, 0, 0] },
        },
        {
          id: "bore_renamed", kind: "bore", nominalValue: 14, unit: "mm", label: "Ø14 THRU", preferredView: "top",
          anchor: { sourceSha256: SHA_NEW, featureId: "bore_renamed", entityType: "bore", axis: [0, 0, 1], centerMm: [20, 25, 5], pointsMm: [[20, 25, 0], [20, 25, 10]], datumMode: "part-min-corner", datumOriginMm: [0, 0, 0], radiusMm: 7, passageVerified: true },
        },
        {
          id: "bore_3", kind: "bore", nominalValue: 6, unit: "mm", label: "Ø6 THRU", preferredView: "top",
          anchor: { sourceSha256: SHA_NEW, featureId: "bore_3", entityType: "bore", axis: [0, 0, 1], centerMm: [40, 10, 5], pointsMm: [[40, 10, 0], [40, 10, 10]], datumMode: "part-min-corner", datumOriginMm: [0, 0, 0], radiusMm: 3, passageVerified: true },
        },
      ],
    });

    const report = compareDrawingRevisions(oldSheet, newSheet);
    expect(report.schemaVersion).toBe(DRAWING_REVISION_SCHEMA_VERSION);
    expect(report.sourceChanged).toBe(true);
    expect(report.dwgSupport).toBe("OUT_OF_SCOPE");
    expect(report.standardCompliance).toBe("NOT_RUN");
    expect(report.manufacturingIntentFabricated).toBe(false);
    expect(report.summary.features).toEqual({ unchanged: 1, modified: 1, added: 1, deleted: 1, ambiguous: 0 });
    expect(report.summary.dimensions).toEqual({ unchanged: 1, modified: 1, added: 1, deleted: 1, ambiguous: 0 });
    expect(report.preservedMetadata).toEqual(oldSheet.metadata!);
    expect(report.preservedIntent.carriedTolerances).toEqual([
      { oldDimensionId: "bore_1", newDimensionId: "bore_renamed", upperMm: 0.1, lowerMm: -0.05, geometryModified: true, requiresReview: true },
      { oldDimensionId: "overall_x", newDimensionId: "overall_x", upperMm: 0.05, lowerMm: -0.05, geometryModified: false, requiresReview: false },
    ]);
    expect(report.preservedIntent.invalidatedTolerances).toEqual([]);
    expect(report.reviewRequired).toBe(true);
    expect(report.evidence.find((e) => e.id === "drawing-revision:standard-compliance")?.status).toBe("NOT_RUN");
  });

  test("explicitly reports ambiguous features and invalidates tolerances on ambiguous/deleted features", () => {
    const oldSheet = plateSnapshot({
      manufacturingIntent: {
        dimensionTolerances: [
          { dimensionId: "bore_1", upperMm: 0.1, lowerMm: -0.05 },
          { dimensionId: "bore_2", upperMm: 0.05, lowerMm: -0.05 },
        ],
      },
    });
    // Two new bores within tolerance of bore_1 -> ambiguous! bore_2 deleted!
    const newSheet = plateSnapshot({
      sourceSha256: SHA_NEW,
      specSha256: SPEC_NEW,
      features: [
        { id: "overall_x", kind: "overall", axis: [1, 0, 0], centerMm: [40, 25, 5], pointsMm: [[0, 0, 0], [80, 0, 0]], nominalValue: 80 },
        { id: "b_a", kind: "bore", axis: [0, 0, 1], centerMm: [20.01, 25, 5], pointsMm: [[20.01, 25, 0], [20.01, 25, 10]], nominalValue: 12, radiusMm: 6, diameterMm: 12 },
        { id: "b_b", kind: "bore", axis: [0, 0, 1], centerMm: [20.02, 25, 5], pointsMm: [[20.02, 25, 0], [20.02, 25, 10]], nominalValue: 10, radiusMm: 5, diameterMm: 10 },
      ],
      dimensions: [],
    });

    const report = compareDrawingRevisions(oldSheet, newSheet);
    expect(report.summary.features.ambiguous).toBe(1);
    expect(report.summary.features.deleted).toBe(1);
    expect(report.evidence.find((e) => e.id === "drawing-revision:correspondence")?.status).toBe("NOT_RUN");
    expect(report.preservedIntent.carriedTolerances).toEqual([]);
    expect(report.preservedIntent.invalidatedTolerances.map((t) => [t.dimensionId, t.reasonCode])).toEqual([
      ["bore_1", "FEATURE_AMBIGUOUS"],
      ["bore_2", "FEATURE_DELETED"],
    ]);
  });

  test("never fabricates manufacturing intent when absent and validates unsupported formal GD&T semantics", () => {
    const bare = plateSnapshot({ metadata: undefined, manufacturingIntent: undefined });
    const bareReport = validateManufacturingSemantics(bare);
    expect(bareReport).toEqual({
      status: "NOT_PROVIDED",
      standardCompliance: "NOT_RUN",
      dwgSupport: "OUT_OF_SCOPE",
      suppliedFields: [],
      issues: [],
    });

    const bad = validateManufacturingSemantics({
      metadata: { material: "304 SS" },
      manufacturingIntent: {
        dimensionTolerances: [{ dimensionId: "ghost", upperMm: 0.1, lowerMm: -0.1 }],
        datums: [{ label: "A", description: "Base" }],
        gdtCallouts: [
          { symbol: "position", toleranceMm: 0.05, datumRefs: ["B"] },
          { symbol: "perpendicularity", toleranceMm: 0.02 },
          { symbol: "flatness", toleranceMm: 0.01, datumRefs: ["A"], target: "Top" },
          { symbol: "profile", toleranceMm: 0.1, target: "Edge" },
        ],
      },
      dimensions: [],
    });
    expect(bad.status).toBe("REVIEW_REQUIRED");
    expect(bad.standardCompliance).toBe("NOT_RUN");
    expect(bad.issues.map((i) => i.code)).toContain("UNBOUND_DIMENSION_TOLERANCE");
    expect(bad.issues.map((i) => i.code)).toContain("UNDECLARED_DATUM_REFERENCE");
    expect(bad.issues.map((i) => i.code)).toContain("MISSING_DATUM_REFERENCE");
    expect(bad.issues.map((i) => i.code)).toContain("INVALID_DATUM_ON_FORM_CONTROL");
    expect(bad.issues.map((i) => i.code)).toContain("UNSUPPORTED_GDT_SYMBOL");
    expect(bad.issues.map((i) => i.code)).toContain("FORMAL_GDT_NOT_CERTIFIED");
  });
});
