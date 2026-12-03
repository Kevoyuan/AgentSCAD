import { canonicalJson, sha256Hex } from "../canonical-json";
import { randomUUID } from "node:crypto";
import { db } from "../db";
import { GEAR_PAIR_CHECKER_VERSION } from "./gear-pair-binding";
import { PLANETARY_GEAR_CHECKER_VERSION } from "./planetary-gear-binding";
import {
  gearMeshPath, matchesGearMesh, MAX_GEAR_MESH_BYTES, MAX_GEAR_RECORD_BYTES, parseGearEvidence,
  type GearEvidence, type GearEvidenceData, type GearMesh, type GearMeshObserver,
} from "./gear-evidence";

export const GEAR_EVIDENCE_FIELD = "__assembly_gear_evidence";
export const GEAR_MESH_FIELD = "__assembly_gear_evidence_meshes";
const MAX_PAYLOAD_BYTES = Math.ceil(MAX_GEAR_MESH_BYTES / 3) * 4 + 16 * 1024;

export function collectGearMeshes() {
  const meshes: GearMesh[] = [];
  const bytes: Buffer[] = [];
  let retainedTotal = 0;
  const observe: GearMeshObserver = (inputDeg, mesh) => {
    meshes.push({
      inputDeg, instanceId: mesh.partId, stlSha256: mesh.sha256,
      triangleCount: mesh.triangleCount, byteLength: mesh.stl.length,
    });
    retainedTotal += mesh.stl.length;
    if (retainedTotal > MAX_GEAR_MESH_BYTES) bytes.length = 0;
    else bytes.push(mesh.stl);
  };
  return {
    observe,
    finish() {
      return { meshes, bytes, meshRetention: retainedTotal <= MAX_GEAR_MESH_BYTES
        ? "COMPLETE" as const : "OMITTED_LIMIT" as const };
    },
  };
}

export async function appendGearEvidence(jobId: string, data: GearEvidenceData, bytes: Buffer[]) {
  const evidence = parseGearEvidence({ ...data, evidenceSha256: sha256Hex(canonicalJson(data)) });
  if (!evidence || (data.meshRetention === "COMPLETE" && bytes.length !== evidence.meshes.length)) {
    throw new Error("Incomplete gear evidence cannot be saved.");
  }
  const id = "gear-evidence:" + randomUUID();
  const writeRecord = db.jobVersion.create({
    data: { id, jobId, field: GEAR_EVIDENCE_FIELD, changedBy: "system",
      oldValue: bindingKey(evidence), newValue: JSON.stringify(evidence) },
  });
  if (data.meshRetention === "COMPLETE") {
    const writeMeshes = db.jobVersion.create({
      data: { id: id + ":meshes", jobId, field: GEAR_MESH_FIELD, changedBy: "system",
        newValue: JSON.stringify(bytes.map(mesh => mesh.toString("base64"))) },
    });
    await db.$transaction([writeRecord, writeMeshes]);
  } else await writeRecord;
  return { id, evidenceSha256: evidence.evidenceSha256, checkedAt: evidence.checkedAt, meshRetention: evidence.meshRetention };
}

export type GearEvidenceContext = {
  sourceSha256: string | null;
  specSha256: string | null;
  contractSha256: string;
  requirementFingerprint: string;
  isDelivered: boolean;
};

function bindingKey(context: Omit<GearEvidenceContext, "isDelivered">) {
  return sha256Hex(canonicalJson([context.sourceSha256, context.specSha256, context.contractSha256, context.requirementFingerprint]));
}

function readEntry(row: { id: string; createdAt: Date; newValue: string | null }, context: GearEvidenceContext) {
  let evidence: GearEvidence | null = null;
  try {
    if (row.newValue && Buffer.byteLength(row.newValue) <= MAX_GEAR_RECORD_BYTES) {
      evidence = parseGearEvidence(JSON.parse(row.newValue));
    }
  } catch {
    // Retain an integrity error in history even when the row cannot be parsed.
  }
  const currentChecker = evidence?.mode === "external-gear-pair" ? GEAR_PAIR_CHECKER_VERSION : PLANETARY_GEAR_CHECKER_VERSION;
  const reasons = evidence ? [
    !context.isDelivered && "Job is not currently delivered",
    evidence.sourceSha256 !== context.sourceSha256 && "Source geometry changed",
    evidence.specSha256 !== context.specSha256 && "Assembly specification changed",
    evidence.contractSha256 !== context.contractSha256 && "Requirement contract changed",
    evidence.requirementFingerprint !== context.requirementFingerprint && "Requirement confirmation changed",
    evidence.checkerVersion !== currentChecker && "Gear checker changed",
  ].filter(reason => typeof reason === "string") : ["Stored gear evidence failed integrity validation"];
  return { id: row.id, savedAt: row.createdAt.toISOString(), bindingCurrent: reasons.length === 0, reasons, evidence };
}

const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];
const select = { id: true, createdAt: true, newValue: true } as const;
const HISTORY_PAGE_SIZE = 10;

export async function hasSavedGearEvidence(jobId: string) {
  return Boolean(await db.jobVersion.findFirst({
    where: { jobId, field: GEAR_EVIDENCE_FIELD }, select: { id: true },
  }));
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function finiteRatio(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function summarizeGearEvidence(evidence: GearEvidence) {
  const planets = Array.isArray(evidence.report.planets) ? evidence.report.planets.map(fields) : [];
  const ratios = evidence.mode === "external-gear-pair"
    ? [{ instanceId: evidence.binding.parts[1].partId, status: evidence.report.status,
      assemblyRatio: finiteRatio(fields(evidence.report.coupling).measuredRatio), carrierFrameRatio: null }]
    : evidence.binding.parts.slice(3).flatMap(part => {
      const planet = planets.find(item => item.instanceId === part.partId);
      if (!planet || (planet.status !== "PASS" && planet.status !== "FAIL" && planet.status !== "NOT_RUN")) return [];
      const coupling = fields(planet.coupling);
      return [{ instanceId: part.partId, status: planet.status,
        assemblyRatio: finiteRatio(coupling.planetRatioMeasured), carrierFrameRatio: finiteRatio(coupling.planetCarrierFrameRatioMeasured) }];
    });
  return {
    mode: evidence.mode, status: evidence.report.status, meshRetention: evidence.meshRetention,
    evidenceSha256: evidence.evidenceSha256, sourceSha256: evidence.sourceSha256, specSha256: evidence.specSha256,
    contractSha256: evidence.contractSha256, checkerVersion: evidence.checkerVersion,
    meshCount: evidence.meshes.length, anglesDeg: evidence.binding.anglesDeg, ratios,
  };
}

export async function readGearEvidenceHistory(jobId: string, context: GearEvidenceContext, cursor: string | null) {
  const where = { jobId, field: GEAR_EVIDENCE_FIELD };
  if (cursor && !await db.jobVersion.findFirst({ where: { ...where, id: cursor }, select: { id: true } })) return null;
  const rows = await db.jobVersion.findMany({
    where, orderBy, take: HISTORY_PAGE_SIZE + 1, select,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const entries = rows.slice(0, HISTORY_PAGE_SIZE).map(row => readEntry(row, context));
  return { entries, nextCursor: rows.length > HISTORY_PAGE_SIZE ? entries.at(-1)!.id : null };
}

export async function readCurrentGearEvidence(jobId: string, context: GearEvidenceContext) {
  const row = await db.jobVersion.findFirst({
    where: { jobId, field: GEAR_EVIDENCE_FIELD, oldValue: bindingKey(context) }, orderBy, select,
  });
  const entry = row && readEntry(row, context);
  return entry?.bindingCurrent ? entry : null;
}

export async function readGearEvidenceMeshes(jobId: string, id: string, evidence: GearEvidence) {
  if (evidence.meshRetention !== "COMPLETE") return null;
  const row = await db.jobVersion.findFirst({
    where: { jobId, id: id + ":meshes", field: GEAR_MESH_FIELD }, select: { newValue: true },
  });
  if (!row?.newValue || Buffer.byteLength(row.newValue) > MAX_PAYLOAD_BYTES) return null;
  try {
    const stored: unknown = JSON.parse(row.newValue);
    if (!Array.isArray(stored) || stored.length !== evidence.meshes.length) return null;
    const files = new Map<string, Buffer>();
    for (const [index, mesh] of evidence.meshes.entries()) {
      if (typeof stored[index] !== "string") return null;
      const bytes = Buffer.from(stored[index], "base64");
      if (!matchesGearMesh(mesh, bytes)) return null;
      files.set(gearMeshPath(evidence.binding, mesh), bytes);
    }
    return files;
  } catch {
    return null;
  }
}
