import fs from "node:fs/promises";
import path from "node:path";
import type { ArtifactRef, EvidenceEntry, OperationContext, OperationInput } from "../contracts";
import type { OperationOutcome } from "../handler";
import { resolveWorkspacePath, workspaceRelative } from "../workspace/paths";

export const DRAWING_REVISION_SCHEMA_VERSION = "drawing-revision/1";
export const DRAWING_REVISION_CHECKER_VERSION = "drawing-revision/v1";

export type Vector3 = [number, number, number];

export interface RevisionFeature {
  id: string;
  kind: "overall" | "step" | "bore" | "cylinder" | "radius" | "angle";
  axis: Vector3;
  normal?: Vector3;
  centerMm: Vector3;
  pointsMm: [Vector3, Vector3];
  nominalValue: number;
  radiusMm?: number;
  diameterMm?: number;
  axialSpanMm?: [number, number];
  passageVerified?: boolean;
  blindDepthMm?: number;
}

export interface RevisionDimension {
  id: string;
  kind: RevisionFeature["kind"] | "location";
  nominalValue: number;
  unit: "mm" | "deg";
  label: string;
  preferredView: string;
  anchor: {
    sourceSha256: string;
    featureId: string;
    entityType: RevisionDimension["kind"];
    axis: Vector3;
    centerMm: Vector3;
    pointsMm: [Vector3, Vector3];
    datumMode: "part-min-corner" | "declared";
    datumOriginMm: Vector3;
    radiusMm?: number;
    passageVerified?: boolean;
    blindDepthMm?: number;
  };
}

export interface RevisionDimensionTolerance {
  dimensionId: string;
  upperMm: number;
  lowerMm: number;
}

export interface RevisionDatum {
  label: string;
  description: string;
}

export interface RevisionGdtCallout {
  symbol: "flatness" | "perpendicularity" | "parallelism" | "position" | "concentricity" | "runout" | string;
  toleranceMm: number;
  datumRefs?: string[];
  target?: string;
}

export interface RevisionMetadata {
  title?: string;
  partNumber?: string;
  revision?: string;
  drawnBy?: string;
  notes?: string;
  drawingNumber?: string;
  sheetNumber?: string;
  material?: string;
  surfaceFinish?: string;
  generalTolerance?: string;
  standardReference?: string;
}

export interface RevisionManufacturingIntent {
  dimensionTolerances?: RevisionDimensionTolerance[];
  datums?: RevisionDatum[];
  gdtCallouts?: RevisionGdtCallout[];
}

export interface RevisionSheetSnapshot {
  sourceSha256: string;
  specSha256: string;
  unit: string;
  metadata?: RevisionMetadata;
  manufacturingIntent?: RevisionManufacturingIntent;
  features?: RevisionFeature[];
  dimensions?: RevisionDimension[];
}

export interface SemanticsValidationIssue {
  code:
    | "UNBOUND_DIMENSION_TOLERANCE"
    | "UNSUPPORTED_ANGLE_TOLERANCE"
    | "UNDECLARED_DATUM_REFERENCE"
    | "MISSING_DATUM_REFERENCE"
    | "INVALID_DATUM_ON_FORM_CONTROL"
    | "UNSUPPORTED_GDT_SYMBOL"
    | "UNBOUND_GDT_TARGET"
    | "FORMAL_GDT_NOT_CERTIFIED";
  severity: "warning" | "unsupported";
  target: string;
  message: string;
}

export interface ManufacturingSemanticsReport {
  status: "NOT_PROVIDED" | "PRESERVED_UNVERIFIED" | "REVIEW_REQUIRED";
  standardCompliance: "NOT_RUN";
  dwgSupport: "OUT_OF_SCOPE";
  suppliedFields: string[];
  issues: SemanticsValidationIssue[];
}

export interface FeatureCorrespondence {
  status: "unchanged" | "modified" | "added" | "deleted" | "ambiguous";
  kind: RevisionFeature["kind"];
  oldId?: string;
  newId?: string;
  candidateOldIds?: string[];
  candidateNewIds?: string[];
  oldNominalValue?: number;
  newNominalValue?: number;
  delta?: number;
  reason: string;
}

export interface DimensionCorrespondence {
  status: "unchanged" | "modified" | "added" | "deleted" | "ambiguous";
  kind: RevisionDimension["kind"];
  unit: "mm" | "deg";
  oldId?: string;
  newId?: string;
  oldFeatureId?: string;
  newFeatureId?: string;
  oldValue?: number;
  newValue?: number;
  delta?: number;
  oldLabel?: string;
  newLabel?: string;
  reason: string;
}

export interface CarriedTolerance {
  oldDimensionId: string;
  newDimensionId: string;
  upperMm: number;
  lowerMm: number;
  geometryModified: boolean;
  requiresReview: boolean;
}

export interface InvalidatedTolerance {
  dimensionId: string;
  upperMm: number;
  lowerMm: number;
  reasonCode: "FEATURE_DELETED" | "FEATURE_AMBIGUOUS" | "DIMENSION_UNMATCHED";
  reason: string;
}

export interface DrawingRevisionReport {
  schemaVersion: typeof DRAWING_REVISION_SCHEMA_VERSION;
  checkerVersion: typeof DRAWING_REVISION_CHECKER_VERSION;
  oldSourceSha256: string;
  newSourceSha256: string;
  oldSpecSha256: string;
  newSpecSha256: string;
  sourceChanged: boolean;
  dwgSupport: "OUT_OF_SCOPE";
  standardCompliance: "NOT_RUN";
  manufacturingIntentFabricated: false;
  featureMatches: FeatureCorrespondence[];
  dimensionMatches: DimensionCorrespondence[];
  summary: {
    features: { unchanged: number; modified: number; added: number; deleted: number; ambiguous: number };
    dimensions: { unchanged: number; modified: number; added: number; deleted: number; ambiguous: number };
  };
  preservedMetadata: RevisionMetadata;
  preservedIntent: {
    datums: RevisionDatum[];
    gdtCallouts: RevisionGdtCallout[];
    carriedTolerances: CarriedTolerance[];
    invalidatedTolerances: InvalidatedTolerance[];
  };
  semantics: ManufacturingSemanticsReport;
  evidence: EvidenceEntry[];
  reviewRequired: boolean;
}

const DATUM_REQUIRED_SYMBOLS = new Set([
  "perpendicularity",
  "parallelism",
  "position",
  "concentricity",
  "runout",
]);
const FORM_SYMBOLS = new Set(["flatness"]);
const KNOWN_GDT_SYMBOLS = new Set([...DATUM_REQUIRED_SYMBOLS, ...FORM_SYMBOLS]);

function dot(a: Vector3, b: Vector3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function crossNorm(a: Vector3, b: Vector3): number {
  const cx = a[1] * b[2] - a[2] * b[1];
  const cy = a[2] * b[0] - a[0] * b[2];
  const cz = a[0] * b[1] - a[1] * b[0];
  return Math.hypot(cx, cy, cz);
}

function sub(a: Vector3, b: Vector3): Vector3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function sameAxis(a: Vector3, b: Vector3): boolean {
  return Math.abs(dot(a, b)) > 1 - 1e-6;
}

function axisIndex(axis: Vector3): number | null {
  for (let i = 0; i < 3; i += 1) {
    if (Math.abs(Math.abs(axis[i]) - 1) < 1e-6) return i;
  }
  return null;
}

/**
 * Validate explicitly supplied manufacturing metadata, tolerances, datums, and
 * GD&T callouts. Reports unsupported formal ISO/ASME semantics explicitly and
 * NEVER claims standards certification.
 */
export function validateManufacturingSemantics(
  sheet: Pick<RevisionSheetSnapshot, "metadata" | "manufacturingIntent" | "dimensions">,
): ManufacturingSemanticsReport {
  const metadata = sheet.metadata ?? {};
  const intent = sheet.manufacturingIntent ?? {};
  const dimsById = new Map((sheet.dimensions ?? []).map((d) => [d.id, d]));
  const suppliedFields: string[] = [];
  const issues: SemanticsValidationIssue[] = [];

  for (const key of ["material", "surfaceFinish", "generalTolerance", "standardReference"] as const) {
    if (metadata[key]) suppliedFields.push(`metadata.${key}`);
  }
  if (intent.dimensionTolerances?.length) suppliedFields.push("manufacturingIntent.dimensionTolerances");
  if (intent.datums?.length) suppliedFields.push("manufacturingIntent.datums");
  if (intent.gdtCallouts?.length) suppliedFields.push("manufacturingIntent.gdtCallouts");

  for (const tol of intent.dimensionTolerances ?? []) {
    const dim = dimsById.get(tol.dimensionId);
    if (!dim) {
      issues.push({
        code: "UNBOUND_DIMENSION_TOLERANCE",
        severity: "unsupported",
        target: tol.dimensionId,
        message: `Tolerance references unknown dimension '${tol.dimensionId}'.`,
      });
    } else if (dim.kind === "angle" || dim.unit === "deg") {
      issues.push({
        code: "UNSUPPORTED_ANGLE_TOLERANCE",
        severity: "unsupported",
        target: tol.dimensionId,
        message: `Linear mm tolerance cannot be applied to angular dimension '${tol.dimensionId}'.`,
      });
    }
  }

  const declaredDatums = new Set((intent.datums ?? []).map((d) => d.label));
  for (const callout of intent.gdtCallouts ?? []) {
    const targetLabel = callout.target ?? callout.symbol;
    const refs = callout.datumRefs ?? [];
    if (!KNOWN_GDT_SYMBOLS.has(callout.symbol)) {
      issues.push({
        code: "UNSUPPORTED_GDT_SYMBOL",
        severity: "unsupported",
        target: targetLabel,
        message: `GD&T symbol '${callout.symbol}' is not supported by draft rendering.`,
      });
    }
    for (const ref of refs) {
      if (!declaredDatums.has(ref)) {
        issues.push({
          code: "UNDECLARED_DATUM_REFERENCE",
          severity: "unsupported",
          target: targetLabel,
          message: `GD&T callout '${callout.symbol}' references undeclared datum '${ref}'.`,
        });
      }
    }
    if (DATUM_REQUIRED_SYMBOLS.has(callout.symbol) && refs.length === 0) {
      issues.push({
        code: "MISSING_DATUM_REFERENCE",
        severity: "unsupported",
        target: targetLabel,
        message: `GD&T control '${callout.symbol}' typically requires at least one datum reference.`,
      });
    }
    if (FORM_SYMBOLS.has(callout.symbol) && refs.length > 0) {
      issues.push({
        code: "INVALID_DATUM_ON_FORM_CONTROL",
        severity: "unsupported",
        target: targetLabel,
        message: `Form control '${callout.symbol}' must not reference datum(s) (${refs.join(", ")}).`,
      });
    }
    if (!callout.target) {
      issues.push({
        code: "UNBOUND_GDT_TARGET",
        severity: "warning",
        target: callout.symbol,
        message: `GD&T callout '${callout.symbol}' has no explicit target face/feature description.`,
      });
    }
  }

  if (intent.gdtCallouts?.length || intent.datums?.length) {
    issues.push({
      code: "FORMAL_GDT_NOT_CERTIFIED",
      severity: "warning",
      target: "manufacturingIntent",
      message: "User-supplied datums/GD&T are preserved verbatim; formal ISO 1101 / ASME Y14.5 semantics, modifiers (MMC/LMC), and tolerance-zone verification are NOT certified.",
    });
  }

  const hasUnsupported = issues.some((i) => i.severity === "unsupported");
  const status: ManufacturingSemanticsReport["status"] = suppliedFields.length === 0
    ? "NOT_PROVIDED"
    : hasUnsupported
      ? "REVIEW_REQUIRED"
      : "PRESERVED_UNVERIFIED";

  return {
    status,
    standardCompliance: "NOT_RUN",
    dwgSupport: "OUT_OF_SCOPE",
    suppliedFields,
    issues,
  };
}

function featuresGeometricallyMatch(
  oldF: RevisionFeature,
  newF: RevisionFeature,
  positionToleranceMm: number,
  axialToleranceMm: number,
): boolean {
  if (oldF.kind !== newF.kind) return false;
  if (!sameAxis(oldF.axis, newF.axis)) return false;

  if (oldF.kind === "overall") {
    return true;
  }

  if (oldF.kind === "bore" || oldF.kind === "cylinder" || oldF.kind === "radius") {
    const delta = sub(newF.centerMm, oldF.centerMm);
    const transverseDist = crossNorm(delta, oldF.axis);
    const axialDist = Math.abs(dot(delta, oldF.axis));
    return transverseDist <= positionToleranceMm && axialDist <= axialToleranceMm;
  }

  if (oldF.kind === "step") {
    const idx = axisIndex(oldF.axis);
    if (idx === null) return false;
    if (oldF.normal && newF.normal && dot(oldF.normal, newF.normal) < 1 - 1e-6) return false;
    // Anchor on the stepped interior plane coordinate.
    return Math.abs(oldF.pointsMm[0][idx] - newF.pointsMm[0][idx]) <= positionToleranceMm;
  }

  // angle: require close face normal and close midpoint.
  if (oldF.normal && newF.normal && dot(oldF.normal, newF.normal) < Math.cos((1.0 * Math.PI) / 180)) {
    return false;
  }
  const dist = Math.hypot(...sub(newF.centerMm, oldF.centerMm));
  return dist <= Math.max(positionToleranceMm, axialToleranceMm);
}

/**
 * Compare two drawing sheet snapshots and produce versioned revision/change
 * evidence. Strictly distinguishes unchanged, modified, added, deleted, and
 * ambiguous features; preserves explicitly supplied manufacturing intent
 * without fabricating missing values.
 */
export function compareDrawingRevisions(
  oldSheet: RevisionSheetSnapshot,
  newSheet: RevisionSheetSnapshot,
  options: { positionToleranceMm?: number; axialToleranceMm?: number; valueTolerance?: number } = {},
): DrawingRevisionReport {
  const posTol = options.positionToleranceMm ?? 0.05;
  const axialTol = options.axialToleranceMm ?? 2.0;
  const valueTol = options.valueTolerance ?? 1e-4;

  const oldFeatures = oldSheet.features ?? [];
  const newFeatures = newSheet.features ?? [];

  // Build bipartite candidate adjacency strictly from provable geometric rules.
  const oldCandidates = new Map<string, RevisionFeature[]>();
  const newCandidates = new Map<string, RevisionFeature[]>();
  for (const oldF of oldFeatures) {
    oldCandidates.set(
      oldF.id,
      newFeatures.filter((newF) => featuresGeometricallyMatch(oldF, newF, posTol, axialTol)),
    );
  }
  for (const newF of newFeatures) {
    newCandidates.set(
      newF.id,
      oldFeatures.filter((oldF) => featuresGeometricallyMatch(oldF, newF, posTol, axialTol)),
    );
  }

  const featureMatches: FeatureCorrespondence[] = [];
  const matchedOldToNew = new Map<string, { status: FeatureCorrespondence["status"]; newFeature?: RevisionFeature }>();
  const handledOld = new Set<string>();
  const handledNew = new Set<string>();

  for (const oldF of oldFeatures) {
    if (handledOld.has(oldF.id)) continue;
    const cands = oldCandidates.get(oldF.id) ?? [];
    if (cands.length === 0) {
      handledOld.add(oldF.id);
      matchedOldToNew.set(oldF.id, { status: "deleted" });
      featureMatches.push({
        status: "deleted",
        kind: oldF.kind,
        oldId: oldF.id,
        oldNominalValue: oldF.nominalValue,
        reason: `No corresponding '${oldF.kind}' feature found in regenerated drawing within ${posTol} mm.`,
      });
    } else if (cands.length === 1 && (newCandidates.get(cands[0].id)?.length ?? 0) === 1) {
      const newF = cands[0];
      handledOld.add(oldF.id);
      handledNew.add(newF.id);
      const delta = round6(newF.nominalValue - oldF.nominalValue);
      const changed = Math.abs(delta) > valueTol;
      const status = changed ? "modified" : "unchanged";
      matchedOldToNew.set(oldF.id, { status, newFeature: newF });
      featureMatches.push({
        status,
        kind: oldF.kind,
        oldId: oldF.id,
        newId: newF.id,
        oldNominalValue: oldF.nominalValue,
        newNominalValue: newF.nominalValue,
        delta,
        reason: changed
          ? `Nominal value changed from ${oldF.nominalValue} to ${newF.nominalValue} (delta ${delta >= 0 ? "+" : ""}${delta}).`
          : "Matched feature with unchanged nominal value.",
      });
    } else {
      // Collect connected ambiguous component so nothing is silently guessed.
      const oldGroup = new Set<string>([oldF.id]);
      const newGroup = new Set<string>(cands.map((c) => c.id));
      let grew = true;
      while (grew) {
        grew = false;
        for (const nId of [...newGroup]) {
          for (const o of newCandidates.get(nId) ?? []) {
            if (!oldGroup.has(o.id)) {
              oldGroup.add(o.id);
              grew = true;
            }
          }
        }
        for (const oId of [...oldGroup]) {
          for (const n of oldCandidates.get(oId) ?? []) {
            if (!newGroup.has(n.id)) {
              newGroup.add(n.id);
              grew = true;
            }
          }
        }
      }
      const oldIds = [...oldGroup].sort();
      const newIds = [...newGroup].sort();
      for (const oId of oldIds) {
        handledOld.add(oId);
        matchedOldToNew.set(oId, { status: "ambiguous" });
      }
      for (const nId of newIds) handledNew.add(nId);
      featureMatches.push({
        status: "ambiguous",
        kind: oldF.kind,
        candidateOldIds: oldIds,
        candidateNewIds: newIds,
        reason: `Ambiguous correspondence between old feature(s) [${oldIds.join(", ")}] and new feature(s) [${newIds.join(", ")}].`,
      });
    }
  }

  for (const newF of newFeatures) {
    if (handledNew.has(newF.id)) continue;
    featureMatches.push({
      status: "added",
      kind: newF.kind,
      newId: newF.id,
      newNominalValue: newF.nominalValue,
      reason: `New '${newF.kind}' feature with no match in previous drawing.`,
    });
  }

  // Match dimensions via feature correspondence + kind + unit (+ axis for location).
  const oldDims = oldSheet.dimensions ?? [];
  const newDims = newSheet.dimensions ?? [];
  const dimensionMatches: DimensionCorrespondence[] = [];
  const matchedNewDimIds = new Set<string>();
  const oldDimToNew = new Map<string, { status: DimensionCorrespondence["status"]; newDim?: RevisionDimension }>();

  for (const oldD of oldDims) {
    const fMatch = matchedOldToNew.get(oldD.anchor.featureId);
    if (!fMatch || fMatch.status === "deleted") {
      oldDimToNew.set(oldD.id, { status: "deleted" });
      dimensionMatches.push({
        status: "deleted",
        kind: oldD.kind,
        unit: oldD.unit,
        oldId: oldD.id,
        oldFeatureId: oldD.anchor.featureId,
        oldValue: oldD.nominalValue,
        oldLabel: oldD.label,
        reason: `Parent feature '${oldD.anchor.featureId}' was deleted.`,
      });
      continue;
    }
    if (fMatch.status === "ambiguous" || !fMatch.newFeature) {
      oldDimToNew.set(oldD.id, { status: "ambiguous" });
      dimensionMatches.push({
        status: "ambiguous",
        kind: oldD.kind,
        unit: oldD.unit,
        oldId: oldD.id,
        oldFeatureId: oldD.anchor.featureId,
        oldValue: oldD.nominalValue,
        oldLabel: oldD.label,
        reason: `Parent feature '${oldD.anchor.featureId}' correspondence is ambiguous.`,
      });
      continue;
    }
    const candidates = newDims.filter(
      (n) =>
        n.anchor.featureId === fMatch.newFeature!.id
        && n.kind === oldD.kind
        && n.unit === oldD.unit
        && (oldD.kind !== "location" || sameAxis(oldD.anchor.axis, n.anchor.axis)),
    );
    if (candidates.length === 1) {
      const newD = candidates[0];
      matchedNewDimIds.add(newD.id);
      const delta = round6(newD.nominalValue - oldD.nominalValue);
      const changed = Math.abs(delta) > valueTol;
      const status = changed ? "modified" : "unchanged";
      oldDimToNew.set(oldD.id, { status, newDim: newD });
      dimensionMatches.push({
        status,
        kind: oldD.kind,
        unit: oldD.unit,
        oldId: oldD.id,
        newId: newD.id,
        oldFeatureId: oldD.anchor.featureId,
        newFeatureId: newD.anchor.featureId,
        oldValue: oldD.nominalValue,
        newValue: newD.nominalValue,
        delta,
        oldLabel: oldD.label,
        newLabel: newD.label,
        reason: changed
          ? `Dimension changed from ${oldD.nominalValue} ${oldD.unit} to ${newD.nominalValue} ${newD.unit} (delta ${delta >= 0 ? "+" : ""}${delta}).`
          : "Matched dimension with unchanged nominal value.",
      });
    } else if (candidates.length === 0) {
      oldDimToNew.set(oldD.id, { status: "deleted" });
      dimensionMatches.push({
        status: "deleted",
        kind: oldD.kind,
        unit: oldD.unit,
        oldId: oldD.id,
        oldFeatureId: oldD.anchor.featureId,
        newFeatureId: fMatch.newFeature.id,
        oldValue: oldD.nominalValue,
        oldLabel: oldD.label,
        reason: `No corresponding '${oldD.kind}' dimension on surviving feature '${fMatch.newFeature.id}'.`,
      });
    } else {
      oldDimToNew.set(oldD.id, { status: "ambiguous" });
      dimensionMatches.push({
        status: "ambiguous",
        kind: oldD.kind,
        unit: oldD.unit,
        oldId: oldD.id,
        oldFeatureId: oldD.anchor.featureId,
        newFeatureId: fMatch.newFeature.id,
        oldValue: oldD.nominalValue,
        oldLabel: oldD.label,
        reason: `Multiple matching '${oldD.kind}' dimensions on feature '${fMatch.newFeature.id}'.`,
      });
    }
  }

  for (const newD of newDims) {
    if (matchedNewDimIds.has(newD.id)) continue;
    dimensionMatches.push({
      status: "added",
      kind: newD.kind,
      unit: newD.unit,
      newId: newD.id,
      newFeatureId: newD.anchor.featureId,
      newValue: newD.nominalValue,
      newLabel: newD.label,
      reason: "New dimension in regenerated drawing.",
    });
  }

  // Carry forward ONLY explicitly supplied metadata and manufacturing intent.
  const preservedMetadata: RevisionMetadata = { ...(oldSheet.metadata ?? {}) };
  const oldIntent = oldSheet.manufacturingIntent ?? {};
  const carriedTolerances: CarriedTolerance[] = [];
  const invalidatedTolerances: InvalidatedTolerance[] = [];

  for (const tol of oldIntent.dimensionTolerances ?? []) {
    const dimMatch = oldDimToNew.get(tol.dimensionId);
    if (dimMatch && (dimMatch.status === "unchanged" || dimMatch.status === "modified") && dimMatch.newDim) {
      carriedTolerances.push({
        oldDimensionId: tol.dimensionId,
        newDimensionId: dimMatch.newDim.id,
        upperMm: tol.upperMm,
        lowerMm: tol.lowerMm,
        geometryModified: dimMatch.status === "modified",
        requiresReview: dimMatch.status === "modified",
      });
    } else {
      const reasonCode = dimMatch?.status === "ambiguous"
        ? "FEATURE_AMBIGUOUS"
        : dimMatch?.status === "deleted"
          ? "FEATURE_DELETED"
          : "DIMENSION_UNMATCHED";
      invalidatedTolerances.push({
        dimensionId: tol.dimensionId,
        upperMm: tol.upperMm,
        lowerMm: tol.lowerMm,
        reasonCode,
        reason: `Could not safely carry tolerance for '${tol.dimensionId}' (${reasonCode}).`,
      });
    }
  }

  const preservedIntent = {
    datums: [...(oldIntent.datums ?? [])],
    gdtCallouts: [...(oldIntent.gdtCallouts ?? [])],
    carriedTolerances,
    invalidatedTolerances,
  };

  // Validate semantics against the carried intent on the NEW drawing (never claim certification).
  const semantics = validateManufacturingSemantics({
    metadata: preservedMetadata,
    manufacturingIntent: {
      datums: preservedIntent.datums,
      gdtCallouts: preservedIntent.gdtCallouts,
      dimensionTolerances: carriedTolerances.map((t) => ({
        dimensionId: t.newDimensionId,
        upperMm: t.upperMm,
        lowerMm: t.lowerMm,
      })),
    },
    dimensions: newDims,
  });

  const countBy = <T extends { status: string }>(items: T[]) => ({
    unchanged: items.filter((i) => i.status === "unchanged").length,
    modified: items.filter((i) => i.status === "modified").length,
    added: items.filter((i) => i.status === "added").length,
    deleted: items.filter((i) => i.status === "deleted").length,
    ambiguous: items.filter((i) => i.status === "ambiguous").length,
  });
  const summary = { features: countBy(featureMatches), dimensions: countBy(dimensionMatches) };

  const hasAmbiguity = summary.features.ambiguous > 0 || summary.dimensions.ambiguous > 0;
  const hasInvalidated = invalidatedTolerances.length > 0;
  const hasModifiedTolerance = carriedTolerances.some((t) => t.requiresReview);
  const hasUnsupportedSemantics = semantics.issues.some((i) => i.severity === "unsupported");

  const evidence: EvidenceEntry[] = [
    {
      id: "drawing-revision:correspondence",
      status: hasAmbiguity ? "NOT_RUN" : "PASS",
      scope: `Feature correspondence between ${oldSheet.sourceSha256.slice(0, 12)} and ${newSheet.sourceSha256.slice(0, 12)} (pos tol ${posTol} mm).`,
      ...(hasAmbiguity ? { reason: `${summary.features.ambiguous} ambiguous feature group(s) require manual confirmation.` } : {}),
    },
    {
      id: "drawing-revision:dimensions",
      status: summary.dimensions.ambiguous > 0 ? "NOT_RUN" : "PASS",
      scope: `Matched ${summary.dimensions.unchanged} unchanged, ${summary.dimensions.modified} modified, ${summary.dimensions.added} added, ${summary.dimensions.deleted} deleted, ${summary.dimensions.ambiguous} ambiguous.`,
    },
    {
      id: "drawing-revision:manufacturing-intent",
      status: semantics.status === "NOT_PROVIDED"
        ? "NOT_RUN"
        : hasInvalidated || hasUnsupportedSemantics || hasModifiedTolerance
          ? "NOT_RUN"
          : "PASS",
      scope: semantics.status === "NOT_PROVIDED"
        ? "No explicit manufacturing intent supplied; nothing invented."
        : `Explicit fields preserved verbatim (${semantics.suppliedFields.join(", ")}); carried=${carriedTolerances.length}, invalidated=${invalidatedTolerances.length}, issues=${semantics.issues.length}.`,
    },
    {
      id: "drawing-revision:standard-compliance",
      status: "NOT_RUN",
      scope: "ISO/ASME formal GD&T and manufacturing certification not claimed; native DWG is out of scope.",
    },
  ];

  const reviewRequired =
    hasAmbiguity
    || hasInvalidated
    || hasModifiedTolerance
    || hasUnsupportedSemantics
    || summary.features.deleted > 0;

  return {
    schemaVersion: DRAWING_REVISION_SCHEMA_VERSION,
    checkerVersion: DRAWING_REVISION_CHECKER_VERSION,
    oldSourceSha256: oldSheet.sourceSha256,
    newSourceSha256: newSheet.sourceSha256,
    oldSpecSha256: oldSheet.specSha256,
    newSpecSha256: newSheet.specSha256,
    sourceChanged: oldSheet.sourceSha256 !== newSheet.sourceSha256,
    dwgSupport: "OUT_OF_SCOPE",
    standardCompliance: "NOT_RUN",
    manufacturingIntentFabricated: false,
    featureMatches,
    dimensionMatches,
    summary,
    preservedMetadata,
    preservedIntent,
    semantics,
    evidence,
    reviewRequired,
  };
}

export async function drawingCompareRevisionsHandler(
  input: OperationInput<"drawing.compareRevisions">,
  ctx: OperationContext,
): Promise<OperationOutcome<DrawingRevisionReport>> {
  const oldResolved = await resolveWorkspacePath(ctx, input.oldSheetPath, { mustExist: true });
  const newResolved = await resolveWorkspacePath(ctx, input.newSheetPath, { mustExist: true });
  const oldSheet = JSON.parse(await fs.readFile(oldResolved, "utf8")) as RevisionSheetSnapshot;
  const newSheet = JSON.parse(await fs.readFile(newResolved, "utf8")) as RevisionSheetSnapshot;
  const report = compareDrawingRevisions(oldSheet, newSheet, {
    ...(input.positionToleranceMm !== undefined ? { positionToleranceMm: input.positionToleranceMm } : {}),
    ...(input.axialToleranceMm !== undefined ? { axialToleranceMm: input.axialToleranceMm } : {}),
  });
  const artifacts: ArtifactRef[] = [];
  if (input.outputPath) {
    const outResolved = await resolveWorkspacePath(ctx, input.outputPath);
    await fs.mkdir(path.dirname(outResolved), { recursive: true });
    await fs.writeFile(outResolved, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    artifacts.push({
      type: "drawing-revision-report",
      path: await workspaceRelative(ctx, outResolved),
      contentType: "application/json",
    });
  }
  return {
    result: report,
    evidence: report.evidence,
    ...(artifacts.length ? { artifacts } : {}),
    backend: "none",
    llmCalls: 0,
  };
}
