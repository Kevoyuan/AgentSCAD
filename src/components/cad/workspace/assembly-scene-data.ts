import { unzipSync } from "fflate";
import { validateAssemblySpec, validateRigidTransform } from "@/lib/assembly/assembly-spec";

const SHA = /^[a-f0-9]{64}$/;
const PART_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 512;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_PART_TRIANGLES = 500_000;
const MAX_RENDERED_TRIANGLES = 2_000_000;

export type AssemblyScenePart = {
  partId: string;
  name: string;
  stl: Uint8Array;
  sha256: string;
  triangleCount: number;
};

export type AssemblySceneInstance = {
  instanceId: string;
  partId: string;
  matrix: number[];
};

export type AssemblySceneAllowedContact = {
  connectionId: string;
  a: string;
  b: string;
  allowedContact: string[];
};

export type AssemblyScene = {
  parts: AssemblyScenePart[];
  instances: AssemblySceneInstance[];
  allowedContacts: AssemblySceneAllowedContact[];
  sourceSha256: string;
  specificationSha256: string;
  archiveSha256: string;
};

function requireScene(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function sha256(bytes: Uint8Array): Promise<string> {
  requireScene(typeof crypto !== "undefined" && !!crypto.subtle, "Web Crypto is unavailable; cannot verify scene hashes.");
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}

function object(input: unknown, label: string): Record<string, unknown> {
  requireScene(input !== null && typeof input === "object" && !Array.isArray(input), "Invalid " + label);
  return input as Record<string, unknown>;
}

function jsonEntry(bytes: Uint8Array | undefined, label: string): unknown {
  requireScene(bytes !== undefined && bytes.length > 0 && bytes.length <= MAX_METADATA_BYTES,
    "Missing or oversized " + label);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Invalid " + label);
  }
}

function isKnownEntryPath(path: string): boolean {
  if (path === "manifest.json" || path === "specification.json" || path === "model.scad" || path === "README.txt") {
    return true;
  }
  if (path === "evidence/source.scad" || path === "evidence/requirements.json" ||
      path === "evidence/source-poses.json") {
    return true;
  }
  if (/^evidence\/source-poses\/\d{4}\.stl$/.test(path)) return true;
  return /^[A-Za-z][A-Za-z0-9_-]{0,63}\.stl$/.test(path);
}

function entryLimit(path: string): number {
  if (path === "manifest.json" || path === "specification.json" ||
      path === "evidence/requirements.json" || path === "evidence/source-poses.json") {
    return MAX_METADATA_BYTES;
  }
  if (path === "model.scad" || path === "evidence/source.scad") return 2 * 1024 * 1024;
  if (path === "README.txt") return MAX_METADATA_BYTES;
  return MAX_ENTRY_BYTES;
}

function binaryStlTriangleCount(bytes: Uint8Array): number | null {
  if (bytes.length < 84) return null;
  const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
  return count > 0 && 84 + count * 50 === bytes.length ? count : null;
}

/**
 * Verify every byte needed to place a complete generated-part assembly.
 * Source-pose evidence may remain in the authenticated bundle but is never
 * inflated by this parser.
 */
export async function prepareAssemblyScene(
  archive: Uint8Array,
  sourceSha256: string,
  specificationSha256: string,
): Promise<AssemblyScene> {
  requireScene(SHA.test(sourceSha256) && SHA.test(specificationSha256), "Missing current source/specification hashes.");
  requireScene(archive.length > 0 && archive.length <= MAX_ARCHIVE_BYTES,
    "Assembly ZIP exceeds the 128 MiB scene limit.");

  let entryCount = 0;
  let totalInflated = 0;
  const present = new Set<string>();
  let extracted: Record<string, Uint8Array>;
  try {
    extracted = unzipSync(archive, {
      filter(entry) {
        requireScene(entry.name.length > 0 && entry.name.length <= 240 && !entry.name.includes("\0"),
          "Invalid assembly ZIP entry name.");
        requireScene(!present.has(entry.name), "Duplicate assembly ZIP entry.");
        present.add(entry.name);
        entryCount++;
        requireScene(entryCount <= MAX_ENTRIES, "Assembly ZIP has too many entries.");
        requireScene(isKnownEntryPath(entry.name), "Unexpected assembly ZIP entry.");
        requireScene(Number.isSafeInteger(entry.originalSize) && entry.originalSize >= 0 &&
          entry.originalSize <= entryLimit(entry.name), "Oversized assembly ZIP entry.");
        totalInflated += entry.originalSize;
        requireScene(totalInflated <= MAX_TOTAL_BYTES, "Assembly ZIP exceeds its uncompressed budget.");
        return entry.name === "manifest.json" || entry.name === "specification.json";
      },
    });
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : "Invalid assembly ZIP.");
  }

  const manifest = object(jsonEntry(extracted["manifest.json"], "manifest"), "manifest");
  const specBytes = extracted["specification.json"];
  const parsed = validateAssemblySpec(jsonEntry(specBytes, "specification"));
  requireScene(parsed.success, "Invalid assembly specification.");
  requireScene(await sha256(specBytes) === specificationSha256,
    "Specification bytes do not match the requested version.");
  requireScene(manifest.sourceSha256 === sourceSha256 &&
    manifest.specificationSha256 === specificationSha256,
    "Assembly ZIP belongs to another source/specification.");

  const instances = new Map(parsed.data.instances.map(instance => [instance.id, instance]));
  const parts = new Map(parsed.data.parts.map(part => [part.id, part]));
  const unavailable = parsed.data.instances.filter(instance => parts.get(instance.partId)?.source !== "generated");
  requireScene(unavailable.length === 0,
    "Complete assembly scene requires generated geometry for every instance.");
  const placedPartIds = new Set(parsed.data.instances.map(instance => instance.partId));
  const generatedDeclarations = parsed.data.parts.filter(part => part.source === "generated");

  const inventory = Array.isArray(manifest.parts) ? manifest.parts : [];
  requireScene(inventory.length === parsed.data.parts.length,
    "Assembly ZIP part inventory differs from the specification.");
  const inventoryById = new Map<string, Record<string, unknown>>();
  for (const item of inventory) {
    const record = object(item, "part inventory record");
    requireScene(typeof record.id === "string" && PART_ID.test(record.id), "Invalid part inventory id.");
    requireScene(!inventoryById.has(record.id), "Duplicate part inventory id.");
    inventoryById.set(record.id, record);
  }

  const expectedStlFiles = new Set<string>();
  for (const part of generatedDeclarations) {
    const record = inventoryById.get(part.id);
    requireScene(record, "Declared part is absent from the ZIP inventory.");
    requireScene(record.fileName === part.id + ".stl", "Part inventory filename does not match its declaration.");
    requireScene(typeof record.artifactSha256 === "string" && SHA.test(record.artifactSha256),
      "Part inventory lacks a valid artifact hash.");
    requireScene(Number.isSafeInteger(record.triangleCount) && Number(record.triangleCount) > 0,
      "Part inventory lacks a valid triangle count.");
    expectedStlFiles.add(part.id + ".stl");
  }
  const presentRootStls = [...present].filter(path => /^[A-Za-z][A-Za-z0-9_-]{0,63}\.stl$/.test(path));
  requireScene(presentRootStls.length === expectedStlFiles.size &&
    presentRootStls.every(path => expectedStlFiles.has(path)),
    "Assembly ZIP contains missing or undeclared root STL files.");

  let stlEntries: Record<string, Uint8Array>;
  try {
    stlEntries = unzipSync(archive, { filter: entry => expectedStlFiles.has(entry.name) });
  } catch {
    throw new Error("Assembly part STLs could not be inflated.");
  }
  extracted = { ...extracted, ...stlEntries };

  const sceneParts: AssemblyScenePart[] = [];
  for (const part of generatedDeclarations) {
    const record = inventoryById.get(part.id)!;
    const bytes = extracted[part.id + ".stl"];
    requireScene(bytes !== undefined, "Generated part STL is missing.");
    requireScene(await sha256(bytes) === record.artifactSha256,
      "Generated part STL differs from its inventory hash.");
    const triangleCount = binaryStlTriangleCount(bytes);
    requireScene(triangleCount !== null && triangleCount === record.triangleCount,
      "Generated part STL is invalid.");
    requireScene(triangleCount <= MAX_PART_TRIANGLES,
      "Generated part exceeds the full-scene triangle limit.");
    if (placedPartIds.has(part.id)) {
      sceneParts.push({
        partId: part.id,
        name: part.name,
        stl: bytes,
        sha256: record.artifactSha256 as string,
        triangleCount,
      });
    }
  }

  const sceneInstances: AssemblySceneInstance[] = parsed.data.instances.map(instance => {
    const transform = validateRigidTransform(instance.transform);
    requireScene(transform.success, "Assembly instance has an invalid rigid transform.");
    requireScene(instances.has(instance.id) && parts.has(instance.partId), "Assembly instance is invalid.");
    return {
      instanceId: instance.id,
      partId: instance.partId,
      matrix: Array.from(transform.data),
    };
  });
  const instanceCountByPart = new Map<string, number>();
  for (const instance of sceneInstances) {
    instanceCountByPart.set(instance.partId, (instanceCountByPart.get(instance.partId) ?? 0) + 1);
  }
  const renderedTriangles = sceneParts.reduce(
    (total, part) => total + part.triangleCount * (instanceCountByPart.get(part.partId) ?? 0),
    0,
  );
  requireScene(renderedTriangles <= MAX_RENDERED_TRIANGLES,
    "Placed assembly exceeds the 2,000,000-triangle full-scene budget.");

  return {
    parts: sceneParts,
    instances: sceneInstances,
    allowedContacts: parsed.data.connections
      .filter(connection => connection.allowedContact.length > 0)
      .map(connection => ({
        connectionId: connection.id,
        a: connection.a,
        b: connection.b,
        allowedContact: [...connection.allowedContact],
      })),
    sourceSha256,
    specificationSha256,
    archiveSha256: await sha256(archive),
  };
}

type Request = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Explicit user action. No download flag is sent, so this is not an export. */
export async function fetchAssemblyScene(
  jobId: string,
  sourceSha256: string,
  specificationSha256: string,
  request: Request = fetch,
): Promise<AssemblyScene> {
  requireScene(SHA.test(sourceSha256) && SHA.test(specificationSha256),
    "Current source/specification hashes required.");
  const query = new URLSearchParams({ sourceSha256, specSha256: specificationSha256 });
  const response = await request(
    "/api/jobs/" + encodeURIComponent(jobId) + "/assembly/bundle?" + query,
    { credentials: "include", cache: "no-store" },
  );
  if (response.status === 409) throw new Error("Assembly changed or is processing; inspect the current assembly again.");
  if (response.status === 422) throw new Error("Assembly geometry is incomplete and cannot be placed as a full scene.");
  requireScene(response.ok, "Could not obtain the current assembly scene.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actualHash = await sha256(bytes);
  requireScene(response.headers.get("X-AgentSCAD-Bundle-SHA256") === actualHash,
    "Assembly ZIP bytes do not match the authenticated response.");
  return prepareAssemblyScene(bytes, sourceSha256, specificationSha256);
}
