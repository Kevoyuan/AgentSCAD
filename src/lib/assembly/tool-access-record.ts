import { randomUUID } from "node:crypto";
import { canonicalJson, sha256Hex } from "../canonical-json";
import { readBinaryStl } from "../geometry/stl-mesh";
import type { RenderedAssemblyPart } from "../tools/assembly-part-renderer";
import { db } from "../db";
import type { RequirementContractRecord } from "../requirements/requirement-contract-record";
import {
  TOOL_ACCESS_CHECKER_VERSION,
  type ToolAccessReport,
} from "./tool-access";
import { fingerprintRequirementState } from "./evidence-snapshot-record";

import {
  MAX_RECORD_BYTES, parseToolAccessEvidence, TOOL_ACCESS_SHA, validMeasuredParts,
  type MeasuredToolAccessPart, type StoredToolAccessEvidence, type ToolAccessEvidenceData,
} from "./tool-access-evidence";

const MAX_HISTORY_PAGE = 20;
const MAX_MEASURED_MESH_BYTES = 8 * 1024 * 1024;
const MAX_MEASURED_PAYLOAD_BYTES = Math.ceil(MAX_MEASURED_MESH_BYTES / 3) * 4 + 128 * 1024;

export const TOOL_ACCESS_EVIDENCE_FIELD = "__assembly_tool_access_evidence";
export const TOOL_ACCESS_MESH_FIELD = "__assembly_tool_access_meshes";

export type ToolAccessEvidenceContext = {
  sourceSha256: string | null;
  specSha256: string | null;
  contractSha256: string;
  requirementFingerprint: string;
  isDelivered: boolean;
};

export function createToolAccessEvidence(input: {
  report: ToolAccessReport;
  measuredParts: MeasuredToolAccessPart[];
  sourceSha256: string;
  specSha256: string;
  requirements: RequirementContractRecord;
  limitations: string;
  checkedAt?: string;
}): StoredToolAccessEvidence {
  const checkedAt = input.checkedAt ?? new Date().toISOString();
  if (!TOOL_ACCESS_SHA.test(input.sourceSha256) ||
      !TOOL_ACCESS_SHA.test(input.specSha256) ||
      !TOOL_ACCESS_SHA.test(input.requirements.contractSha256) ||
      !validMeasuredParts(input.measuredParts) ||
      input.report.checkerVersion !== TOOL_ACCESS_CHECKER_VERSION ||
      !Number.isFinite(Date.parse(checkedAt))) {
    throw new Error("Tool-access evidence requires current source, specification, contract and checker bindings.");
  }
  const base: ToolAccessEvidenceData = {
    schemaVersion: 2,
    measuredParts: input.measuredParts,
    checkerVersion: TOOL_ACCESS_CHECKER_VERSION,
    checkedAt,
    sourceSha256: input.sourceSha256,
    specSha256: input.specSha256,
    contractSha256: input.requirements.contractSha256,
    requirementFingerprint: fingerprintRequirementState(input.requirements),
    confirmedRequirementCurrent: input.requirements.evidenceCurrent,
    report: input.report,
    limitations: input.limitations,
  };
  const evidence: StoredToolAccessEvidence = {
    ...base,
    evidenceSha256: sha256Hex(canonicalJson(base)),
  };
  if (Buffer.byteLength(JSON.stringify(evidence)) > MAX_RECORD_BYTES) {
    throw new Error("Tool-access evidence exceeds the 256 kB record limit.");
  }
  return evidence;
}

export function toolAccessEvidenceStanding(
  evidence: StoredToolAccessEvidence,
  context: ToolAccessEvidenceContext,
) {
  const reasons: string[] = [];
  if (!context.isDelivered) reasons.push("Job is not currently delivered");
  if (evidence.sourceSha256 !== context.sourceSha256) reasons.push("Source geometry changed");
  if (evidence.specSha256 !== context.specSha256) reasons.push("Assembly specification changed");
  if (evidence.contractSha256 !== context.contractSha256) reasons.push("Requirement contract changed");
  if (evidence.requirementFingerprint !== context.requirementFingerprint) reasons.push("Requirement confirmation changed");
  return { bindingCurrent: reasons.length === 0, reasons };
}

export async function appendToolAccessEvidence(
  jobId: string, evidence: StoredToolAccessEvidence, parts: RenderedAssemblyPart[],
) {
  const id = "tool-access-evidence:" + jobId + ":" + randomUUID();
  const writeEvidence = db.jobVersion.create({
    data: {
      id, jobId, field: TOOL_ACCESS_EVIDENCE_FIELD,
      newValue: JSON.stringify(evidence), changedBy: "system",
    },
    select: { id: true, createdAt: true },
  });
  if (parts.reduce((total, part) => total + part.stl.length, 0) > MAX_MEASURED_MESH_BYTES) return writeEvidence;
  const payload = JSON.stringify(parts.map(({ partId, stl, diagnostics }) => ({
    partId, stl: stl.toString("base64"), diagnostics,
  })));
  if (Buffer.byteLength(payload) > MAX_MEASURED_PAYLOAD_BYTES) return writeEvidence;
  const [saved] = await db.$transaction([writeEvidence, db.jobVersion.create({
    data: { id: id + ":meshes", jobId, field: TOOL_ACCESS_MESH_FIELD, newValue: payload, changedBy: "system" },
  })]);
  return saved;
}

/** Read after the caller has checked job access and current evidence standing. */
export async function readToolAccessMeshes(jobId: string, id: string, evidence: StoredToolAccessEvidence) {
  if (evidence.schemaVersion !== 2 || !evidence.measuredParts) return null;
  const row = await db.jobVersion.findFirst({
    where: { id: id + ":meshes", jobId, field: TOOL_ACCESS_MESH_FIELD }, select: { newValue: true },
  });
  if (!row?.newValue || Buffer.byteLength(row.newValue) > MAX_MEASURED_PAYLOAD_BYTES) return null;
  try {
    const stored: unknown = JSON.parse(row.newValue);
    if (!Array.isArray(stored) || stored.length !== evidence.measuredParts.length) return null;
    const expected = new Map(evidence.measuredParts.map(part => [part.partId, part.stlSha256]));
    const parts: RenderedAssemblyPart[] = [];
    let totalBytes = 0;
    for (const item of stored) {
      if (!item || typeof item.partId !== "string" || typeof item.stl !== "string" ||
          typeof item.diagnostics !== "string" || !expected.has(item.partId)) return null;
      const stl = Buffer.from(item.stl, "base64");
      totalBytes += stl.length;
      const sha256 = sha256Hex(stl);
      if (totalBytes > MAX_MEASURED_MESH_BYTES || sha256 !== expected.get(item.partId)) return null;
      expected.delete(item.partId);
      parts.push({ partId: item.partId, stl, sha256, diagnostics: item.diagnostics,
        triangleCount: readBinaryStl(stl).triangleCount });
    }
    return parts;
  } catch {
    return null;
  }
}

export async function readToolAccessEvidenceHistory(
  jobId: string,
  context: ToolAccessEvidenceContext,
  limit = 10,
) {
  const take = Math.min(Math.max(Number.isInteger(limit) ? limit : 10, 1), MAX_HISTORY_PAGE);
  const rows = await db.jobVersion.findMany({
    where: { jobId, field: TOOL_ACCESS_EVIDENCE_FIELD },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take,
  });
  return rows.map(row => {
    let evidence: StoredToolAccessEvidence | null = null;
    try {
      if (row.newValue && Buffer.byteLength(row.newValue) <= MAX_RECORD_BYTES) {
        evidence = parseToolAccessEvidence(JSON.parse(row.newValue));
      }
    } catch {
      // Corrupt evidence remains visible as an integrity failure.
    }
    if (!evidence) {
      return {
        id: row.id,
        savedAt: row.createdAt.toISOString(),
        integrity: "ERROR" as const,
        bindingCurrent: false,
        reasons: ["Stored tool-access evidence could not be read or its digest did not match."],
        evidence: null,
      };
    }
    return {
      id: row.id,
      savedAt: row.createdAt.toISOString(),
      integrity: "PASS" as const,
      ...toolAccessEvidenceStanding(evidence, context),
      evidence,
    };
  });
}
