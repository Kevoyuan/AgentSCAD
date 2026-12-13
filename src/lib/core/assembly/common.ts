import fs from "node:fs/promises";
import path from "node:path";
import {
  AgentScadError,
  evidenceStatusFromValidation,
  type EvidenceEntry,
  type OperationContext,
} from "@/lib/core/contracts";
import { resolveWorkspacePath, workspaceRelative } from "@/lib/core/workspace/paths";
import { sha256Of } from "@/lib/core/workspace/files";
import { validateAssemblySpec, type AssemblySpec } from "@/lib/assembly/assembly-spec";
import { assemblySpecificationHash } from "@/lib/assembly/spec-hash";
import { validateBundleShape, type VerifyBundle } from "@/lib/verify/verify-bundle";
import { readBinaryStl } from "@/lib/geometry/stl-mesh";

/**
 * Shared loading for the assembly group.
 *
 * Every path is resolved through the workspace boundary, every input is size
 * capped before it is read, and a malformed specification or mesh is an input
 * error rather than a silent NOT_RUN. The checkers themselves stay untouched:
 * this module only prepares the bytes they already accept.
 */

/** A specification is JSON; 16 MiB is far above any valid declaration. */
export const MAX_SPEC_BYTES = 16 * 1024 * 1024;
/** The collision and fit checkers refuse a part mesh above 64 MiB. */
export const MAX_PART_MESH_BYTES = 64 * 1024 * 1024;
export const MAX_ASSEMBLY_MESH_BYTES = 256 * 1024 * 1024;
/** The bundle checker refuses an archive above 256 MiB. */
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_SOURCE_BYTES = 4_000_000;
export const MAX_REASON_CHARS = 2_000;
export const MAX_SCOPE_CHARS = 4_000;

export interface AssemblyFileInput {
  specPath: string;
  partsDir?: string;
  parts?: Record<string, string>;
}

export interface LoadedAssemblySpec {
  spec: AssemblySpec;
  specSha256: string;
  bundle: VerifyBundle;
  specPath: string;
  baseDir: string;
  /** Source text for provenance only; it is never compiled or rendered. */
  source?: string;
  warnings: string[];
}

export interface PartPathResolution {
  paths: Record<string, string>;
  missing: Array<{ partId: string; reason: string }>;
}

export interface LoadedPartMeshes {
  meshes: Record<string, Buffer>;
  paths: Record<string, string>;
  triangles: Record<string, number>;
}

export function bounded(text: string, limit = MAX_REASON_CHARS): string {
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function invalidAssemblyInput(
  message: string,
  details?: Record<string, unknown>,
  suggestions?: string[],
): AgentScadError {
  return new AgentScadError({
    code: "INVALID_INPUT",
    stage: "verify",
    message: bounded(message, 4_000),
    recoverable: true,
    ...(details ? { details } : {}),
    ...(suggestions && suggestions.length > 0 ? { suggestions } : {}),
  });
}

/**
 * The scope a checker declared for itself: its coverage sentence and its list
 * of unknowns. A sampled result has to say so wherever it is reported.
 */
export function scopeFrom(value: unknown): string | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const parts: string[] = [];
  if (typeof record.coverage === "string" && record.coverage.trim().length > 0) {
    parts.push(record.coverage.trim());
  }
  if (Array.isArray(record.unknowns)) {
    for (const unknown of record.unknowns) {
      if (typeof unknown === "string" && unknown.trim().length > 0) parts.push(unknown.trim());
    }
  }
  const text = parts.join(" ").trim();
  return text.length > 0 ? bounded(text, MAX_SCOPE_CHARS) : undefined;
}

export interface EvidenceEntryInit {
  id: string;
  layer?: string | undefined;
  status: unknown;
  reason?: string | undefined;
  scope?: string | undefined;
  measurement?: EvidenceEntry["measurement"] | undefined;
  provenance?: EvidenceEntry["provenance"] | undefined;
  details?: Record<string, unknown> | undefined;
}

/** Build an evidence entry. A missing or unknown status becomes NOT_RUN, never a pass. */
export function evidenceEntry(init: EvidenceEntryInit): EvidenceEntry {
  return {
    id: init.id,
    ...(init.layer ? { layer: init.layer } : {}),
    status: evidenceStatusFromValidation(init.status),
    ...(init.reason ? { reason: bounded(init.reason) } : {}),
    ...(init.scope ? { scope: bounded(init.scope, MAX_SCOPE_CHARS) } : {}),
    ...(init.measurement ? { measurement: init.measurement } : {}),
    ...(init.provenance ? { provenance: init.provenance } : {}),
    ...(init.details ? { details: init.details } : {}),
  };
}

async function readBoundedText(
  ctx: OperationContext,
  candidate: string,
  limit: number,
  label: string,
): Promise<string> {
  const filePath = await resolveWorkspacePath(ctx, candidate, { mustExist: true });
  const stat = await fs.stat(filePath);
  if (stat.size > limit) {
    throw invalidAssemblyInput(label + " is " + stat.size + " bytes; the limit is " + limit + ".", {
      bytes: stat.size,
      limit,
    });
  }
  return fs.readFile(filePath, "utf8");
}

/**
 * Read and validate the specification file. The file is either a verify bundle
 * ("spec" plus an optional "parts" map) or a raw AssemblySpec.
 */
export async function loadAssemblySpec(
  ctx: OperationContext,
  input: AssemblyFileInput & { sourceFile?: string },
): Promise<LoadedAssemblySpec> {
  const specPath = await resolveWorkspacePath(ctx, input.specPath, { mustExist: true });
  const stat = await fs.stat(specPath);
  if (stat.size > MAX_SPEC_BYTES) {
    throw invalidAssemblyInput(
      "Specification file is " + stat.size + " bytes; the limit is " + MAX_SPEC_BYTES + ".",
      { bytes: stat.size, limit: MAX_SPEC_BYTES },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(specPath, "utf8"));
  } catch (error) {
    throw invalidAssemblyInput(
      "Cannot read or parse " + (await workspaceRelative(ctx, specPath)) + ": "
        + (error instanceof Error ? error.message : String(error)),
    );
  }
  const bundle = validateBundleShape(parsed);
  const checked = validateAssemblySpec(bundle.spec);
  if (!checked.success) {
    throw invalidAssemblyInput(
      "Invalid assembly specification: " + checked.error.message,
      {
        issues: checked.error.issues.slice(0, 20).map((issue) => ({ path: issue.path, message: issue.message })),
      },
    );
  }
  const spec = checked.data;
  const baseDir = path.dirname(specPath);
  const warnings: string[] = [];
  let source: string | undefined;
  if (input.sourceFile !== undefined) {
    source = await readBoundedText(ctx, input.sourceFile, MAX_SOURCE_BYTES, "Source file");
    if (bundle.source !== undefined || bundle.sourceFile !== undefined) {
      warnings.push("The operation's sourceFile overrides the bundle's source declaration. The source is used for provenance only.");
    }
  } else if (bundle.source !== undefined) {
    source = bundle.source;
  } else if (bundle.sourceFile !== undefined) {
    source = await readBoundedText(ctx, path.resolve(baseDir, bundle.sourceFile), MAX_SOURCE_BYTES, "Source file");
  }
  return {
    spec,
    specSha256: assemblySpecificationHash(spec),
    bundle,
    specPath,
    baseDir,
    ...(source !== undefined ? { source } : {}),
    warnings,
  };
}

/**
 * Resolve one STL path per generated part.
 *
 * Precedence: the operation's "parts" map (workspace-relative), then the
 * bundle's "parts" map (relative to partsDir, or to the bundle directory),
 * then partsDir/<partId>.stl. With allowMissing, a part that cannot be
 * resolved is reported instead of rejected; a path outside the workspace is
 * always rejected.
 */
export async function resolvePartPaths(
  ctx: OperationContext,
  loaded: LoadedAssemblySpec,
  input: AssemblyFileInput,
  options: { allowMissing?: boolean } = {},
): Promise<PartPathResolution> {
  const generated = new Set(
    loaded.spec.parts.filter((part) => part.source === "generated").map((part) => part.id),
  );
  const unexpected = Object.keys(input.parts ?? {}).filter((partId) => !generated.has(partId));
  if (unexpected.length > 0) {
    throw invalidAssemblyInput(
      "An STL path was supplied for unknown or purchased part(s): " + unexpected.join(", ") + ".",
      { parts: unexpected },
    );
  }
  let partsDir: string | null = null;
  if (input.partsDir !== undefined) {
    partsDir = await resolveWorkspacePath(ctx, input.partsDir, { mustExist: true });
    if (!(await fs.stat(partsDir)).isDirectory()) {
      throw invalidAssemblyInput("partsDir is not a directory: " + (await workspaceRelative(ctx, partsDir)));
    }
  }
  const paths: Record<string, string> = {};
  const missing: Array<{ partId: string; reason: string }> = [];
  for (const partId of generated) {
    const explicit = input.parts?.[partId];
    const declared = loaded.bundle.parts?.[partId];
    const candidate = explicit !== undefined
      ? explicit
      : declared !== undefined
        ? path.resolve(partsDir ?? loaded.baseDir, declared)
        : partsDir !== null
          ? path.join(partsDir, partId + ".stl")
          : null;
    if (candidate === null) {
      const reason = "No STL path for part \"" + partId + "\". Add it to the bundle's \"parts\" map, pass parts, or pass partsDir.";
      if (!options.allowMissing) {
        throw invalidAssemblyInput(reason, { partId }, [
          "Pass partsDir with one <partId>.stl per generated part.",
          "Or add a parts map to the bundle, or pass parts.",
        ]);
      }
      missing.push({ partId, reason });
      continue;
    }
    try {
      paths[partId] = await resolveWorkspacePath(ctx, candidate, { mustExist: true });
    } catch (error) {
      if (!options.allowMissing || (error instanceof AgentScadError && error.code === "PATH_OUTSIDE_WORKSPACE")) {
        throw error;
      }
      missing.push({ partId, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { paths, missing };
}

/** Read every generated part mesh and prove that each one is a binary STL. */
export async function loadPartMeshes(
  ctx: OperationContext,
  loaded: LoadedAssemblySpec,
  input: AssemblyFileInput,
): Promise<LoadedPartMeshes> {
  const resolution = await resolvePartPaths(ctx, loaded, input);
  if (resolution.missing.length > 0) {
    const first = resolution.missing[0];
    throw invalidAssemblyInput(first.reason, { partId: first.partId }, [
      "Pass partsDir with one <partId>.stl per generated part.",
      "Or add a parts map to the bundle, or pass parts.",
    ]);
  }
  const meshes: Record<string, Buffer> = {};
  const triangles: Record<string, number> = {};
  for (const [partId, filePath] of Object.entries(resolution.paths)) {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_PART_MESH_BYTES) {
      throw invalidAssemblyInput(
        "STL for part \"" + partId + "\" is " + stat.size + " bytes; the checker limit is " + MAX_PART_MESH_BYTES + ".",
        { partId, bytes: stat.size, limit: MAX_PART_MESH_BYTES },
      );
    }
    const buffer = await fs.readFile(filePath);
    try {
      triangles[partId] = readBinaryStl(buffer).triangleCount;
    } catch (error) {
      throw invalidAssemblyInput(
        "Invalid binary STL for part \"" + partId + "\": " + (error instanceof Error ? error.message : String(error)),
        { partId },
      );
    }
    meshes[partId] = buffer;
  }
  return { meshes, paths: resolution.paths, triangles };
}

/** The complete-assembly mesh at the declared pose, when one is declared or requested. */
export async function loadAssemblyMesh(
  ctx: OperationContext,
  loaded: LoadedAssemblySpec,
  requested?: string,
): Promise<{ stl: Buffer; sha256: string } | null> {
  const candidate = requested
    ?? (loaded.bundle.assemblyMesh !== undefined ? path.resolve(loaded.baseDir, loaded.bundle.assemblyMesh) : undefined);
  if (candidate === undefined) return null;
  const filePath = await resolveWorkspacePath(ctx, candidate, { mustExist: true });
  const stat = await fs.stat(filePath);
  if (stat.size > MAX_ASSEMBLY_MESH_BYTES) {
    throw invalidAssemblyInput(
      "Assembly mesh is " + stat.size + " bytes; the limit is " + MAX_ASSEMBLY_MESH_BYTES + ".",
      { bytes: stat.size, limit: MAX_ASSEMBLY_MESH_BYTES },
    );
  }
  const stl = await fs.readFile(filePath);
  try {
    readBinaryStl(stl);
  } catch (error) {
    throw invalidAssemblyInput("Invalid binary assembly STL: " + (error instanceof Error ? error.message : String(error)));
  }
  return { stl, sha256: sha256Of(stl) };
}

export function unknownConnection(spec: AssemblySpec, connectionId: string): AgentScadError {
  return invalidAssemblyInput(
    "Unknown connection \"" + connectionId + "\".",
    { connectionId, available: spec.connections.map((connection) => connection.id).slice(0, 50) },
    ["Use a connection id declared in the specification."],
  );
}
