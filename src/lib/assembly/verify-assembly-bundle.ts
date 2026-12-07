import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { validateAssemblySpec } from "./assembly-spec";
import { canonicalJson } from "../canonical-json";
import { MAX_RECORD_BYTES, matchesToolAccessMeshes, parseToolAccessEvidence } from "./tool-access-evidence";
import { readBinaryStl } from "../geometry/stl-mesh";
import {
  GEAR_MESH_PATH, gearMeshPath, matchesGearDeclaration, matchesGearMesh,
  MAX_GEAR_MESH_BYTES, MAX_GEAR_MESHES, MAX_GEAR_RECORD_BYTES, parseGearEvidence, type GearEvidence,
} from "./gear-evidence";
import { GearRemeasurementMismatch, remeasureVerifiedGearEvidence } from "./remeasure-gear-evidence";

/**
 * Offline, independent check of the bytes delivered by the assembly exporter.
 * This checks internal consistency, NOT the authenticity of the producer or
 * any mechanical, physical or functional property claimed in the manifest.
 */
const MAX_ZIP_BYTES = 256 * 1024 * 1024;
const MAX_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_UNPACKED_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 204; // 200 possible parts + manifest, spec, README and source
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const PART_FILE = /^[A-Za-z][A-Za-z0-9_-]{0,63}\.stl$/;

export class AssemblyBundleVerificationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "AssemblyBundleVerificationError";
  }
}

function requireValue(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new AssemblyBundleVerificationError(code, message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value),
    "INVALID_METADATA", label + " must be an object");
  return value as Record<string, unknown>;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJson(bytes: Uint8Array, label: string): Record<string, unknown> {
  try {
    return record(JSON.parse(strFromU8(bytes)), label);
  } catch (error) {
    if (error instanceof AssemblyBundleVerificationError) throw error;
    throw new AssemblyBundleVerificationError("INVALID_METADATA", label + " is not valid JSON");
  }
}

export interface VerifiedAssemblyBundle {
  status: "PASS";
  /** Hash of the entire ZIP as received, not an authenticity signature. */
  archiveSha256: string;
  sourceSha256: string;
  specificationSha256: string;
  bundleSchemaVersion: 1 | 2;
  sourceVerified: boolean;
  partCount: number;
  instanceCount: number;
  parts: Array<{ id: string; source: "generated" | "purchased"; quantity: number; triangleCount: number | null }>;
  /** A manifest's assertions are never converted to validation evidence here. */
  contractCurrent: boolean | null;
  /** Digest and mesh bindings checked. The sampled verdict is not rerun. */
  toolAccessEvidenceSha256?: string;
  gearEvidence?: { sha256: string; verifiedMeshCount: number };
  gearRemeasurement?: ReturnType<typeof remeasureVerifiedGearEvidence>;
  limitations: string[];
}

export function verifyAssemblyBundle(bytes: Uint8Array, options: { remeasureGear?: boolean } = {}): VerifiedAssemblyBundle {
  return readVerifiedAssemblyBundle(bytes, options).verification;
}

/** Reuse the same verified bytes for optional replay without inflating the ZIP twice. */
export function readVerifiedAssemblyBundle(bytes: Uint8Array, options: { remeasureGear?: boolean } = {}) {
  requireValue(bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= MAX_ZIP_BYTES,
    "ARCHIVE_SIZE", "Assembly ZIP is empty or exceeds the 256 MiB verification limit");

  // Apply limits BEFORE inflation. The filter also sees duplicate and
  // unexpected entry names; silently overwriting a duplicate would be unsafe.
  const seen = new Set<string>();
  let declaredTotal = 0;
  let declaredGearBytes = 0;
  let declaredGearMeshes = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter(entry) {
        const name = entry.name;
        const gearMesh = GEAR_MESH_PATH.test(name);
        requireValue(name === "manifest.json" || name === "specification.json" ||
          name === "README.txt" || name === "model.scad" || PART_FILE.test(name) || gearMesh,
          "UNEXPECTED_ENTRY", "Unexpected ZIP entry: " + name);
        requireValue(!seen.has(name), "DUPLICATE_ENTRY", "Duplicate ZIP entry: " + name);
        seen.add(name);
        requireValue(seen.size <= MAX_ENTRIES + MAX_GEAR_MESHES, "TOO_MANY_ENTRIES", "Too many ZIP entries");
        requireValue(Number.isSafeInteger(entry.originalSize) && entry.originalSize >= 0 &&
          entry.originalSize <= MAX_ENTRY_BYTES, "ENTRY_SIZE", "ZIP entry exceeds size limit: " + name);
        declaredTotal += entry.originalSize;
        if (gearMesh) {
          declaredGearBytes += entry.originalSize;
          requireValue(++declaredGearMeshes <= MAX_GEAR_MESHES && declaredGearBytes <= MAX_GEAR_MESH_BYTES,
            "GEAR_MESH_LIMIT", "Gear sampling archive exceeds its mesh limit");
        }
        requireValue(declaredTotal <= MAX_TOTAL_UNPACKED_BYTES, "ARCHIVE_SIZE",
          "Uncompressed archive exceeds the 512 MiB verification limit");
        return true;
      },
    });
  } catch (error) {
    if (error instanceof AssemblyBundleVerificationError) throw error;
    throw new AssemblyBundleVerificationError("INVALID_ZIP", "Could not read assembly ZIP");
  }

  const requiredFiles = ["manifest.json", "specification.json", "README.txt"];
  for (const filename of requiredFiles) {
    requireValue(files[filename] !== undefined, "MISSING_ENTRY", "Missing " + filename);
  }
  const actualTotal = Object.values(files).reduce((sum, file) => sum + file.length, 0);
  requireValue(actualTotal <= MAX_TOTAL_UNPACKED_BYTES &&
    Object.values(files).every(file => file.length <= MAX_ENTRY_BYTES),
    "ARCHIVE_SIZE", "Extracted data exceeds verification limits");

  const manifest = readJson(files["manifest.json"], "manifest.json");
  requireValue(manifest.schemaVersion === 1 && (manifest.bundleSchemaVersion === 1 || manifest.bundleSchemaVersion === 2),
    "UNSUPPORTED_VERSION", "Unsupported assembly bundle or manifest schema version");
  const bundleSchemaVersion = manifest.bundleSchemaVersion as 1 | 2;
  requireValue(typeof manifest.sourceSha256 === "string" && SHA256.test(manifest.sourceSha256),
    "INVALID_METADATA", "Missing or invalid source SHA-256");
  requireValue(typeof manifest.specificationSha256 === "string" && SHA256.test(manifest.specificationSha256),
    "INVALID_METADATA", "Missing or invalid specification SHA-256");

  const specificationBytes = files["specification.json"];
  requireValue(sha256(specificationBytes) === manifest.specificationSha256,
    "HASH_MISMATCH", "specification.json SHA-256 does not match manifest");
  const specification = readJson(specificationBytes, "specification.json");
  const parsed = validateAssemblySpec(specification);
  requireValue(parsed.success, "INVALID_SPECIFICATION",
    parsed.success ? "" : "Invalid assembly specification: " + parsed.error.message);
  const spec = parsed.data;
  requireValue(strFromU8(specificationBytes) === canonicalJson(spec),
    "NONCANONICAL_SPECIFICATION", "specification.json is not the canonical validated declaration");
  requireValue(manifest.units === spec.units && manifest.coordinateSystem === spec.coordinateSystem,
    "SPECIFICATION_MISMATCH", "Manifest units or coordinate system differ from specification");
  requireValue(canonicalJson(manifest.instances) === canonicalJson(spec.instances) &&
    canonicalJson(manifest.subassemblies) === canonicalJson(spec.subassemblies),
    "SPECIFICATION_MISMATCH", "Manifest instances or subassemblies differ from specification");

  requireValue(Array.isArray(manifest.parts) && manifest.parts.length === spec.parts.length,
    "PART_MISMATCH", "Manifest part inventory does not match specification");
  let sourceVerified = false;
  if (bundleSchemaVersion === 2) {
    const source = files["model.scad"];
    requireValue(source !== undefined, "MISSING_ENTRY", "Missing model.scad");
    requireValue(source.length <= MAX_SOURCE_BYTES, "ENTRY_SIZE", "model.scad exceeds the 2 MiB source limit");
    requireValue(sha256(source) === manifest.sourceSha256,
      "HASH_MISMATCH", "model.scad SHA-256 does not match manifest");
    requireValue(isUtf8(source), "INVALID_SOURCE_ENCODING", "model.scad must contain valid UTF-8");
    sourceVerified = true;
  }
  const expectedNames = new Set(bundleSchemaVersion === 2 ? [...requiredFiles, "model.scad"] : requiredFiles);
  const meshes = new Map<string, string>();
  const verifiedParts: VerifiedAssemblyBundle["parts"] = [];
  for (let i = 0; i < spec.parts.length; i++) {
    const declaration = spec.parts[i];
    const part = record(manifest.parts[i], "manifest part");
    const quantity = spec.instances.filter(instance => instance.partId === declaration.id).length;
    requireValue(part.id === declaration.id && part.name === declaration.name &&
      part.selector === declaration.selector && part.source === declaration.source &&
      part.quantity === quantity,
      "PART_MISMATCH", "Part identity or instance quantity differs: " + declaration.id);
    if (declaration.source === "purchased") {
      requireValue(part.fileName === null && part.artifactSha256 === null && part.triangleCount === null,
        "PART_MISMATCH", "Purchased part must not claim an exported STL: " + declaration.id);
      verifiedParts.push({ id: declaration.id, source: "purchased", quantity, triangleCount: null });
      continue;
    }
    const filename = declaration.id + ".stl";
    expectedNames.add(filename);
    requireValue(part.fileName === filename, "PART_MISMATCH", "Incorrect STL filename: " + declaration.id);
    requireValue(typeof part.artifactSha256 === "string" && SHA256.test(part.artifactSha256),
      "INVALID_METADATA", "Missing generated-part hash: " + declaration.id);
    const stl = files[filename];
    requireValue(stl !== undefined, "MISSING_ENTRY", "Missing part STL: " + filename);
    requireValue(sha256(stl) === part.artifactSha256,
      "HASH_MISMATCH", "Part STL hash mismatch: " + filename);
    meshes.set(declaration.id, part.artifactSha256);
    let triangles: number;
    try {
      triangles = readBinaryStl(Buffer.from(stl)).triangleCount;
    } catch {
      throw new AssemblyBundleVerificationError("INVALID_STL", "Invalid binary STL: " + filename);
    }
    requireValue(part.triangleCount === triangles, "PART_MISMATCH",
      "Part triangle count differs: " + filename);
    verifiedParts.push({ id: declaration.id, source: "generated", quantity, triangleCount: triangles });
  }
  const contract = record(manifest.contract, "manifest contract");
  requireValue(contract.evidenceCurrent === null || typeof contract.evidenceCurrent === "boolean",
    "INVALID_METADATA", "Invalid contract confirmation state");
  let toolAccessEvidenceSha256: string | undefined;
  if (manifest.toolAccessEvidence !== undefined) {
    requireValue(sourceVerified && Buffer.byteLength(JSON.stringify(manifest.toolAccessEvidence)) <= MAX_RECORD_BYTES,
      "INVALID_TOOL_ACCESS_EVIDENCE", "Tool-access evidence requires archived source and a bounded record");
    const evidence = parseToolAccessEvidence(manifest.toolAccessEvidence);
    const binding = record(contract.binding, "manifest contract binding");
    requireValue(evidence && evidence.sourceSha256 === manifest.sourceSha256 &&
      evidence.specSha256 === manifest.specificationSha256 &&
      evidence.contractSha256 === binding.sha256 &&
      evidence.confirmedRequirementCurrent === contract.evidenceCurrent &&
      matchesToolAccessMeshes(evidence, spec, meshes),
      "INVALID_TOOL_ACCESS_EVIDENCE", "Tool-access evidence digest or archive binding does not match");
    toolAccessEvidenceSha256 = evidence.evidenceSha256;
  }
  let gearEvidence: VerifiedAssemblyBundle["gearEvidence"];
  let verifiedGear: GearEvidence | null = null;
  if (manifest.gearEvidence !== undefined) {
    requireValue(sourceVerified && Buffer.byteLength(JSON.stringify(manifest.gearEvidence)) <= MAX_GEAR_RECORD_BYTES,
      "INVALID_GEAR_EVIDENCE", "Gear evidence requires archived source and a bounded record");
    const evidence = parseGearEvidence(manifest.gearEvidence);
    const binding = record(contract.binding, "manifest contract binding");
    requireValue(evidence && evidence.sourceSha256 === manifest.sourceSha256 &&
      evidence.specSha256 === manifest.specificationSha256 &&
      evidence.contractSha256 === binding.sha256 &&
      evidence.confirmedRequirementCurrent === contract.evidenceCurrent && matchesGearDeclaration(evidence, spec),
      "INVALID_GEAR_EVIDENCE", "Gear evidence digest or archive binding does not match");
    let verifiedMeshCount = 0;
    if (evidence.meshRetention === "COMPLETE") for (const mesh of evidence.meshes) {
      const path = gearMeshPath(evidence.binding, mesh);
      expectedNames.add(path);
      requireValue(files[path] && matchesGearMesh(mesh, files[path]),
        "INVALID_GEAR_MESH", "Gear evidence STL does not match: " + path);
      verifiedMeshCount++;
    }
    gearEvidence = { sha256: evidence.evidenceSha256, verifiedMeshCount };
    verifiedGear = evidence;
  }
  requireValue(Object.keys(files).length === expectedNames.size &&
    Object.keys(files).every(name => expectedNames.has(name)),
    "UNEXPECTED_ENTRY", "ZIP contains entries outside the declared part and evidence inventory");
  let gearRemeasurement: VerifiedAssemblyBundle["gearRemeasurement"];
  if (options.remeasureGear) {
    try {
      gearRemeasurement = remeasureVerifiedGearEvidence(verifiedGear, spec, files);
    } catch (error) {
      if (error instanceof GearRemeasurementMismatch) {
        throw new AssemblyBundleVerificationError("GEAR_REMEASUREMENT_MISMATCH", error.message);
      }
      throw new AssemblyBundleVerificationError("GEAR_REMEASUREMENT_FAILED",
        error instanceof Error ? error.message : "Could not remeasure gear evidence");
    }
  }
  const verification: VerifiedAssemblyBundle = {
    status: "PASS",
    ...(toolAccessEvidenceSha256 ? { toolAccessEvidenceSha256 } : {}),
    ...(gearEvidence ? { gearEvidence } : {}),
    ...(gearRemeasurement ? { gearRemeasurement } : {}),
    archiveSha256: sha256(bytes),
    sourceSha256: manifest.sourceSha256 as string,
    specificationSha256: manifest.specificationSha256 as string,
    bundleSchemaVersion,
    sourceVerified,
    partCount: verifiedParts.length,
    instanceCount: spec.instances.length,
    parts: verifiedParts,
    contractCurrent: contract.evidenceCurrent as boolean | null,
    limitations: [
      "Internal consistency only: anyone can modify an archive and recompute hashes; no signature or origin authentication.",
      ...(sourceVerified
        ? ["model.scad bytes match sourceSha256; this binds the archived source inside the ZIP but does not authenticate its origin."]
        : ["Legacy schema v1 has no model.scad, so sourceSha256 cannot be independently checked."]),
      "Declared poses and manifest evidence were not recomputed from assembly geometry.",
      ...(gearRemeasurement?.status === "PASS"
        ? ["The gear checker was rerun on the archived pose STLs."] : []),
      "Gear replay results are reported separately when requested. Other evidence layers remain as recorded.",
      "This check does not establish fit, collision clearance, motion, manufacturability or physical function.",
    ],
  };
  return { verification, spec, files, gearEvidence: verifiedGear };
}
