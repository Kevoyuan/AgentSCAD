import fs from "node:fs/promises";
import {
  AgentScadError,
  emitProgress,
  evidenceStatusFromValidation,
  type EvidenceEntry,
  type EvidenceStatus,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { resolveWorkspacePath } from "@/lib/core/workspace/paths";
import { artifactRefFor, assertTargetWritable } from "@/lib/core/workspace/files";
import { verifyAssembly, type VerifyAssemblyReport } from "@/lib/verify/verify-assembly";
import {
  AssemblyBundleVerificationError,
  verifyAssemblyBundle,
  type VerifiedAssemblyBundle,
} from "@/lib/assembly/verify-assembly-bundle";
import {
  asRecord,
  bounded,
  evidenceEntry,
  invalidAssemblyInput,
  loadAssemblyMesh,
  loadAssemblySpec,
  loadPartMeshes,
  MAX_ARCHIVE_BYTES,
  scopeFrom,
} from "./common";

export interface AssemblyVerifyFitSummary {
  connectionId: string | null;
  status: EvidenceStatus;
  measuredStatus: EvidenceStatus;
  reason: string | null;
  boreInstanceId: string | null;
  shaftInstanceId: string | null;
  diametralClearanceMm: unknown;
  boreDiameterMm: unknown;
  shaftDiameterMm: unknown;
  axisOffsetMm: unknown;
  axisAngleDeg: unknown;
  stationsMm: unknown;
  stationSource: string;
  /**
   * Statuses in the checkers' own vocabulary. boreIdentity is BOUND, AMBIGUOUS
   * or NOT_RUN; the others use the five shared states.
   */
  nested: {
    boreIdentity: string;
    boreContinuity: string;
    continuousBoreClearance: string;
    jointFrames: string;
  };
}

export interface AssemblyVerifyResult {
  schemaVersion: string;
  specSha256: string;
  source: VerifyAssemblyReport["source"];
  parts: VerifyAssemblyReport["parts"];
  evidence: Record<string, { status: EvidenceStatus; reason?: string }>;
  fits: Array<AssemblyVerifyFitSummary | null>;
  summary: VerifyAssemblyReport["summary"];
  contract: { evidenceCurrent: boolean | null; reason: string | null };
  strict: boolean;
  detail: "summary" | "full";
  manifest?: unknown;
  identity?: unknown;
  kinematics?: unknown;
  reconstruction?: unknown;
  fitsFull?: unknown[];
}

function rawStatus(value: unknown): string {
  const status = asRecord(value)?.status;
  return typeof status === "string" ? status : "NOT_RUN";
}

function summarizeFit(row: Record<string, unknown> | null): AssemblyVerifyFitSummary | null {
  if (!row) return null;
  return {
    connectionId: typeof row.connectionId === "string" ? row.connectionId : null,
    status: evidenceStatusFromValidation(row.status),
    measuredStatus: evidenceStatusFromValidation(row.measuredStatus),
    reason: typeof row.reason === "string" ? bounded(row.reason) : null,
    boreInstanceId: typeof row.boreInstanceId === "string" ? row.boreInstanceId : null,
    shaftInstanceId: typeof row.shaftInstanceId === "string" ? row.shaftInstanceId : null,
    diametralClearanceMm: row.diametralClearanceMm ?? null,
    boreDiameterMm: row.boreDiameterMm ?? null,
    shaftDiameterMm: row.shaftDiameterMm ?? null,
    axisOffsetMm: row.axisOffsetMm ?? null,
    axisAngleDeg: row.axisAngleDeg ?? null,
    stationsMm: row.stationsMm ?? [],
    stationSource: typeof row.stationSource === "string" ? row.stationSource : "not-selected",
    nested: {
      boreIdentity: rawStatus(row.boreIdentity),
      boreContinuity: rawStatus(row.boreContinuity),
      continuousBoreClearance: rawStatus(row.continuousBoreClearance),
      jointFrames: rawStatus(row.jointFrames),
    },
  };
}

function clearanceBounds(fitRequirements: unknown[] | undefined): Map<string, { min: number; max: number }> {
  const bounds = new Map<string, { min: number; max: number }>();
  for (const requirement of fitRequirements ?? []) {
    const row = asRecord(requirement);
    const clearance = asRecord(row?.diametralClearanceMm);
    if (typeof row?.connectionId === "string"
      && typeof clearance?.min === "number" && typeof clearance.max === "number") {
      bounds.set(row.connectionId, { min: clearance.min, max: clearance.max });
    }
  }
  return bounds;
}

/**
 * Verify supplied STL meshes against a specification. Nothing is compiled or
 * rendered: the verifier binds the exact bytes and runs the deterministic
 * assembly checkers. The evidence layers keep their own states; a measured
 * FAIL is a completed verification with a FAIL row, not a thrown error.
 */
export async function assemblyVerifyHandler(
  input: OperationInput<"assembly.verify">,
  ctx: OperationContext,
): Promise<OperationOutcome<AssemblyVerifyResult>> {
  const loaded = await loadAssemblySpec(ctx, input);
  const parts = await loadPartMeshes(ctx, loaded, input);
  const assemblyMesh = await loadAssemblyMesh(ctx, loaded, input.assemblyMeshPath);
  ctx.signal?.throwIfAborted();
  emitProgress(
    ctx,
    "assembly.verify",
    "verify",
    "Verifying " + Object.keys(parts.meshes).length + " supplied part mesh(es) against the specification.",
  );

  const fitRequirements = input.fitRequirements ?? loaded.bundle.fitRequirements;
  const kinematics = input.kinematics ?? loaded.bundle.kinematics;
  const report = await verifyAssembly({
    spec: loaded.spec,
    meshes: parts.meshes,
    ...(loaded.source !== undefined ? { source: loaded.source } : {}),
    // Both are untrusted input; verifyAssembly validates them and rejects
    // malformed values with a VerifyInputError.
    ...(fitRequirements !== undefined ? { fitRequirements: fitRequirements as never } : {}),
    ...(kinematics !== undefined ? { kinematics: kinematics as never } : {}),
    ...(assemblyMesh ? { assemblyMesh } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  const manifest = asRecord(report.manifest) ?? {};
  const fits = Array.isArray(report.fits) ? report.fits : [];
  const kinematicsRecord = asRecord(manifest.kinematics);
  const scopeSource: Record<string, unknown> = {
    identity: report.identity,
    reconstruction: report.reconstruction,
    disassembly: manifest.declaredDisassembly,
    assemblyPath: manifest.declaredAssembly,
    motion: kinematicsRecord?.motion ?? manifest.sliderRigidMotion,
    rigidMotion: manifest.sliderRigidMotion ?? kinematicsRecord?.motion,
    sourceMotion: manifest.sourceMotion,
    jointFrames: fits.length === 1 ? asRecord(fits[0])?.jointFrames : undefined,
  };
  const provenance = { checker: "agentscad-assembly-verifier", specSha256: report.specSha256 };

  const evidence: EvidenceEntry[] = [];
  for (const [layer, value] of Object.entries(report.evidence)) {
    const row = asRecord(value);
    evidence.push(evidenceEntry({
      id: "verify:" + layer,
      layer,
      status: row?.status,
      reason: typeof row?.reason === "string" ? row.reason : undefined,
      scope: scopeFrom(scopeSource[layer]),
      provenance,
    }));
  }
  const bounds = clearanceBounds(fitRequirements);
  for (const fit of fits) {
    const row = asRecord(fit);
    if (!row) continue;
    const connectionId = typeof row.connectionId === "string" ? row.connectionId : "unknown";
    const clearance = asRecord(row.diametralClearanceMm);
    const expected = bounds.get(connectionId);
    const unknowns = Array.isArray(row.unknowns)
      ? row.unknowns.filter((item): item is string => typeof item === "string")
      : [];
    const stations = Array.isArray(row.stationsMm)
      ? row.stationsMm.filter((item): item is number => typeof item === "number")
      : [];
    const measured = typeof clearance?.min === "number" && typeof clearance.max === "number";
    evidence.push(evidenceEntry({
      id: "verify:fit:" + connectionId,
      layer: "fit",
      status: row.status,
      reason: typeof row.reason === "string" ? row.reason : undefined,
      scope: [
        ...unknowns,
        stations.length > 0
          ? "Measured at " + stations.length + " station(s) (" + String(row.stationSource ?? "not-selected") + "): "
            + stations.join(", ") + " mm."
          : "",
      ].filter((item) => item.length > 0).join(" "),
      measurement: measured
        ? { value: [clearance!.min as number, clearance!.max as number], unit: "mm", ...(expected ? { expected } : {}) }
        : undefined,
      provenance,
    }));
  }

  const contract = asRecord(manifest.contract);
  const warnings = [...loaded.warnings];
  if (contract?.evidenceCurrent === null) {
    warnings.push(
      "No user-confirmed requirement contract was supplied. PASS rows are measurements against the declared specification, not user approval.",
    );
  }

  const full = input.detail === "full";
  const result: AssemblyVerifyResult = {
    schemaVersion: report.schemaVersion,
    specSha256: report.specSha256,
    source: report.source,
    parts: report.parts,
    evidence: Object.fromEntries(Object.entries(report.evidence).map(([layer, value]) => {
      const row = asRecord(value);
      return [layer, {
        status: evidenceStatusFromValidation(row?.status),
        ...(typeof row?.reason === "string" ? { reason: bounded(row.reason) } : {}),
      }];
    })),
    fits: fits.map((fit) => summarizeFit(asRecord(fit))),
    summary: report.summary,
    contract: {
      evidenceCurrent: typeof contract?.evidenceCurrent === "boolean" ? contract.evidenceCurrent : null,
      reason: typeof contract?.reason === "string" ? bounded(contract.reason) : null,
    },
    strict: input.strict ?? false,
    detail: full ? "full" : "summary",
    ...(full
      ? {
          manifest: report.manifest,
          identity: report.identity,
          kinematics: report.kinematics,
          reconstruction: report.reconstruction,
          fitsFull: report.fits,
        }
      : {}),
  };

  let artifacts;
  if (input.reportPath !== undefined) {
    const target = await resolveWorkspacePath(ctx, input.reportPath);
    await assertTargetWritable(ctx, target, input.overwrite);
    await fs.writeFile(target, JSON.stringify(report, null, 2) + "\n", "utf8");
    artifacts = [await artifactRefFor(ctx, "verify-report", target, "application/json")];
  }

  return { result, evidence, warnings, backend: "none", ...(artifacts ? { artifacts } : {}) };
}

/**
 * Check an exported assembly ZIP for internal consistency. The archive is
 * untrusted input: entries, sizes and digests are checked before anything is
 * trusted, and a failure is a structured input error carrying the bundle
 * checker's own code.
 */
export async function assemblyVerifyBundleHandler(
  input: OperationInput<"assembly.verifyBundle">,
  ctx: OperationContext,
): Promise<OperationOutcome<VerifiedAssemblyBundle>> {
  const archivePath = await resolveWorkspacePath(ctx, input.archivePath, { mustExist: true });
  const stat = await fs.stat(archivePath);
  if (stat.size > MAX_ARCHIVE_BYTES) {
    throw invalidAssemblyInput(
      "Assembly archive is " + stat.size + " bytes; the limit is " + MAX_ARCHIVE_BYTES + ".",
      { bytes: stat.size, limit: MAX_ARCHIVE_BYTES },
    );
  }
  emitProgress(ctx, "assembly.verifyBundle", "verify", "Checking archive consistency.");
  const bytes = await fs.readFile(archivePath);
  let verification: VerifiedAssemblyBundle;
  try {
    verification = verifyAssemblyBundle(
      new Uint8Array(bytes),
      input.remeasureGear === true ? { remeasureGear: true } : {},
    );
  } catch (error) {
    if (error instanceof AssemblyBundleVerificationError) {
      throw new AgentScadError({
        code: "INVALID_INPUT",
        stage: "verify",
        message: "Assembly archive check failed (" + error.code + "): " + bounded(error.message, 4_000),
        recoverable: true,
        details: { bundleCode: error.code },
        suggestions: [
          "Rebuild the archive with the assembly exporter.",
          "Check that the ZIP was not modified or truncated after export.",
        ],
        cause: error,
      });
    }
    throw error;
  }

  const evidence: EvidenceEntry[] = [
    evidenceEntry({
      id: "verify:bundle",
      layer: "integrity",
      status: "PASS",
      reason: "Archive entries, digests and declarations are internally consistent.",
      scope: verification.limitations.join(" "),
      provenance: {
        checker: "verify-assembly-bundle",
        artifactSha256: verification.archiveSha256,
        specSha256: verification.specificationSha256,
      },
    }),
    evidenceEntry({
      id: "verify:bundle:geometry",
      layer: "geometry",
      status: "NOT_RUN",
      reason: "Declared poses and manifest evidence were not recomputed from assembly geometry.",
      scope: "Use assembly.verify with the specification and the part STLs to measure geometry.",
      provenance: { checker: "verify-assembly-bundle", specSha256: verification.specificationSha256 },
    }),
  ];
  const gear = verification.gearRemeasurement;
  if (gear) {
    evidence.push(evidenceEntry({
      id: "verify:bundle:gear",
      layer: "gear",
      status: gear.status,
      reason: gear.status === "NOT_RUN" ? gear.reason : "The gear checker was rerun on the archived pose STLs.",
      provenance: { checker: "verify-assembly-bundle", specSha256: verification.specificationSha256 },
    }));
  }

  return { result: verification, evidence, backend: "none" };
}
