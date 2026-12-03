import type { buildAssemblyBundle } from "./assembly-bundle";
import { extractParameterDefsFromScad } from "../tools/scad-parameter-extractor";

type Bundle = Awaited<ReturnType<typeof buildAssemblyBundle>>;

const LAYERS = ["identity", "geometry", "assembly", "disassembly", "motion", "physical"] as const;

/**
 * Small, inspectable, one-shot report for product UI.
 * Constructed from measured outputs of the exact bundle build — never from the
 * declaration alone. Avoid returning raw pose matrices or large BVHs to a
 * browser; the ZIP remains the source of complete versioned evidence.
 *
 * A status is *already* contract-gated by prepareAssembly. Measured statuses
 * remain separate from user-confirmed evidentiary standing.
 */
export function summarizeAssemblyEvidence(bundle: Bundle, source?: string) {
  const manifest = bundle.manifest;
  const declared = manifest.declaredDisassembly;
  const parameters = source === undefined ? undefined : extractParameterDefsFromScad(source);
  const evidence = Object.fromEntries(LAYERS.map(layer => {
    const item = manifest.evidence[layer];
    return [layer, { status: item.status, reason: item.reason }];
  })) as Record<typeof LAYERS[number], { status: string; reason: string }>;
  const operations = declared.results.slice(0, 64).map(operation => {
    const path = operation.path as any;
    const blockedAt = path && "blockedAt" in path ? path.blockedAt : null;
    const undecidedAt = path && "undecidedAt" in path ? path.undecidedAt : null;
    const continuous = path?.continuousTranslation ?? null;
    return {
      operationId: operation.operationId,
      instanceId: operation.instanceId,
      measuredStatus: operation.status,
      screwExpansion: declared.screwExpansions.find(expansion => expansion.operationId === operation.operationId),
      reason: operation.reason,
      path: path ? {
        method: path.method,
        posesEvaluated: path.posesEvaluated,
        declaredPoseCount: path.poses.length,
        translationStepMm: path.translationStepMm,
        rotationStepDeg: path.rotationStepDeg,
        coverage: path.coverage,
        testedTrianglePairs: path.testedTrianglePairs,
        continuousTranslation: continuous ? {
          method: continuous.method,
          status: continuous.status,
          testedIntervals: continuous.testedIntervals,
          certifiedSegments: continuous.certifiedSegments,
          minimumClearanceMm: continuous.minimumClearanceMm,
          maxDepth: continuous.maxDepth,
          maxIntervals: continuous.maxIntervals,
          unresolvedIntervals: continuous.unresolvedIntervals.slice(0, 8),
          omittedUnresolvedIntervals: Math.max(0, continuous.unresolvedIntervals.length - 8),
          reason: continuous.reason,
        } : null,
        blockedAt: blockedAt ?? null,
        undecidedAt: undecidedAt ?? null,
      } : null,
    };
  });
  return {
    reportSchemaVersion: 1 as const,
    archiveSha256: bundle.sha256,
    sourceSha256: manifest.sourceSha256,
    specificationSha256: manifest.specificationSha256,
    evidenceMode: manifest.evidenceMode,
    contract: {
      evidenceCurrent: manifest.contract.evidenceCurrent,
      reason: manifest.contract.reason,
      binding: manifest.contract.binding,
    },
    evidence,
    disassembly: {
      status: declared.status,
      reason: declared.reason,
      measuredStatus: declared.measuredStatus,
      measuredReason: declared.measuredReason,
      method: declared.method,
      coverage: declared.coverage,
      budgetMs: "budgetMs" in declared ? declared.budgetMs : null,
      totalOperations: declared.results.length,
      omittedOperations: Math.max(0, declared.results.length - operations.length),
      operations,
    },
    fitBinding: manifest.fitBinding,
    mechanismDimensions: manifest.mechanismDimensions,
    fits: manifest.fits.slice(0, 32).map(fit => ({
      connectionId: fit.connectionId,
      status: fit.status,
      measuredStatus: fit.measuredStatus,
      reason: fit.reason,
      boreInstanceId: fit.boreInstanceId,
      shaftInstanceId: fit.shaftInstanceId,
      stationsMm: fit.stationsMm,
      stationFrame: fit.stationFrame,
      diametralClearanceMm: fit.diametralClearanceMm,
      radialEnclosure: fit.radialEnclosure,
      boreDiameterMm: fit.boreDiameterMm,
      shaftDiameterMm: fit.shaftDiameterMm,
      axisOffsetMm: fit.axisOffsetMm,
      axisAngleDeg: fit.axisAngleDeg,
      boreIdentity: fit.boreIdentity,
      boreContinuity: fit.boreContinuity,
      continuousBoreClearance: fit.continuousBoreClearance,
      boreRoleCheck: fit.boreRoleCheck,
      shaftRoleCheck: fit.shaftRoleCheck,
      unknowns: fit.unknowns,
    })),
    revision: parameters === undefined ? undefined : {
      parameters: parameters.filter(parameter => parameter.key.length <= 128).slice(0, 64).map(({ key, label, value, unit }) => ({
        key, label, value, unit,
      })),
      parts: manifest.parts.slice(0, 64).map(({ id, name, source, quantity, artifactSha256 }) => ({
        id, name, source, quantity, artifactSha256,
      })),
      partCount: manifest.parts.length,
    },
    omittedFits: Math.max(0, manifest.fits.length - 32),
    limitations: [
      "Result applies to these source/specification/archive hashes only; no persistent job verdict was written.",
      "Contract-uncertain measured PASS is not an approved PASS. Only manifest.evidence carries the gated standing.",
      manifest.evidenceMode === "continuous-translation"
        ? "Continuous-translation mode proves only disjoint swept-AABB intervals for unchanged orientations. Rotation, envelope overlap, through-hole conservatism and budget exhaustion remain NOT_RUN; thread engagement, tool access and physical function are not checked."
        : "Declared removal checks sampled geometry only; continuous clearance, thread engagement, tool access and physical function are not checked.",
      "A collision witness is only a midpoint of intersecting triangle centroids, not the exact contact point, collision penetration depth, or a continuous sweep.",
      "Missing fit/motion measurements are NOT_RUN and must not be promoted to PASS.",
      "Section topology now independently observes solid vs void at discrete stations; a matching observed role is not independent identification of the intended CAD feature or calibrated fit uncertainty. Auto-bound fit stays NOT_RUN.",
      "Sampled radial margin subtracts measured centre offset from conservative polygon radii; its numerical guard band is not a calibrated uncertainty, continuous clearance, manufactured tolerance or full collision test.",
    ],
  };
}

export type AssemblyEvidenceReport = ReturnType<typeof summarizeAssemblyEvidence>;
export type AssemblyEvidenceInspection = AssemblyEvidenceReport & {
  observation?: { checkerVersion: string; checkedAt: string; requirementFingerprint: string };
};
