import { canonicalJson, sha256Hex } from "../canonical-json";
import type { AssemblySpec } from "./assembly-spec";
import { TOOL_ACCESS_CHECKER_VERSION, type ToolAccessReport } from "./tool-access";

export const MAX_RECORD_BYTES = 256_000;
export const TOOL_ACCESS_SHA = /^[0-9a-f]{64}$/;

export type MeasuredToolAccessPart = { partId: string; stlSha256: string };

export type ToolAccessEvidenceData = {
  schemaVersion: 1 | 2;
  measuredParts?: MeasuredToolAccessPart[];
  checkerVersion: typeof TOOL_ACCESS_CHECKER_VERSION;
  checkedAt: string;
  sourceSha256: string;
  specSha256: string;
  contractSha256: string;
  requirementFingerprint: string;
  confirmedRequirementCurrent: boolean;
  report: ToolAccessReport;
  limitations: string;
};

export type StoredToolAccessEvidence = ToolAccessEvidenceData & {
  evidenceSha256: string;
};

export function parseToolAccessEvidence(value: unknown): StoredToolAccessEvidence | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Partial<StoredToolAccessEvidence>;
  if ((record.schemaVersion !== 1 && record.schemaVersion !== 2) ||
      record.checkerVersion !== TOOL_ACCESS_CHECKER_VERSION ||
      typeof record.checkedAt !== "string" || !Number.isFinite(Date.parse(record.checkedAt)) ||
      typeof record.sourceSha256 !== "string" || !TOOL_ACCESS_SHA.test(record.sourceSha256) ||
      typeof record.specSha256 !== "string" || !TOOL_ACCESS_SHA.test(record.specSha256) ||
      typeof record.contractSha256 !== "string" || !TOOL_ACCESS_SHA.test(record.contractSha256) ||
      typeof record.requirementFingerprint !== "string" || !TOOL_ACCESS_SHA.test(record.requirementFingerprint) ||
      typeof record.confirmedRequirementCurrent !== "boolean" ||
      typeof record.evidenceSha256 !== "string" || !TOOL_ACCESS_SHA.test(record.evidenceSha256) ||
      typeof record.limitations !== "string" ||
      !record.report || record.report.schemaVersion !== 1 ||
      record.report.checkerVersion !== TOOL_ACCESS_CHECKER_VERSION) return null;
  if (record.schemaVersion === 2 ? !validMeasuredParts(record.measuredParts) : record.measuredParts !== undefined) {
    return null;
  }
  const base: ToolAccessEvidenceData = {
    schemaVersion: record.schemaVersion,
    ...(record.measuredParts ? { measuredParts: record.measuredParts } : {}),
    checkerVersion: TOOL_ACCESS_CHECKER_VERSION,
    checkedAt: record.checkedAt,
    sourceSha256: record.sourceSha256,
    specSha256: record.specSha256,
    contractSha256: record.contractSha256,
    requirementFingerprint: record.requirementFingerprint,
    confirmedRequirementCurrent: record.confirmedRequirementCurrent,
    report: record.report,
    limitations: record.limitations,
  };
  return sha256Hex(canonicalJson(base)) === record.evidenceSha256
    ? record as StoredToolAccessEvidence
    : null;
}


export function validMeasuredParts(parts: unknown): parts is MeasuredToolAccessPart[] {
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 20) return false;
  const ids = new Set<string>();
  for (const item of parts) {
    if (!item || typeof item.partId !== "string" ||
        !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(item.partId) || ids.has(item.partId) ||
        typeof item.stlSha256 !== "string" || !TOOL_ACCESS_SHA.test(item.stlSha256)) return false;
    ids.add(item.partId);
  }
  return true;
}

export function matchesToolAccessMeshes(
  evidence: StoredToolAccessEvidence,
  spec: AssemblySpec,
  meshes: ReadonlyMap<string, string>,
): boolean {
  if (!spec.toolAccess || evidence.schemaVersion !== 2 || !evidence.measuredParts ||
      spec.instances.length < 2 || spec.instances.length > 20) return false;
  const placed = new Set(spec.instances.map(instance => instance.partId));
  const generated = new Set(spec.parts.filter(part => part.source === "generated").map(part => part.id));
  return evidence.measuredParts.length === placed.size &&
    evidence.measuredParts.every(({ partId, stlSha256 }) =>
      placed.has(partId) && generated.has(partId) && meshes.get(partId) === stlSha256);
}
