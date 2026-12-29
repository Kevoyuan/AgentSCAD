import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { AgentScadError } from "@/lib/core/contracts";
import {
  MODEL_EVAL_CONTRACT_VERSION,
  type ModelArtifactRecord,
  type ModelDependencyDigest,
  type ModelEvidenceManifest,
  type ModelRuntimeIdentity,
  type ModelStateHead,
} from "@/lib/core/contracts/model-eval";
import { sha256Of } from "@/lib/core/workspace/files";
import { ensureDirectory, isInside, resolveWorkspace } from "@/lib/core/workspace/paths";

const REVISION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const LOCK_STALE_MS = 60_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

interface CacheEntry {
  digest: string;
  revisionId: string;
  manifestSha256: string;
  artifactHashes: Record<string, string>;
  createdAt: string;
}

export interface DigestParts {
  schemaVersion: string;
  contractVersion: string;
  sourceSha256: string;
  normalizedParams: Record<string, unknown>;
  units: string;
  backendIdentity: string;
  outputs: string[];
  constraints: unknown;
  strict: boolean;
  stepSchema?: string;
  stepClosedSolids?: string | number;
  productName?: string;
  basename?: string;
  compactStep?: boolean;
  runtimeIdentity: ModelRuntimeIdentity;
  dependencies: ModelDependencyDigest[];
  libraryEnvHash?: string;
}

function assertValidRevisionId(revisionId: string): void {
  if (!REVISION_ID_PATTERN.test(revisionId) || revisionId === "." || revisionId === "..") {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "version",
      message: `Invalid revision id: ${revisionId}`,
      recoverable: true,
    });
  }
}

function assertSafeFilename(name: string): void {
  if (!SAFE_FILENAME_PATTERN.test(name) || name === "." || name === "..") {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "version",
      message: `Invalid artifact filename: ${name}`,
      recoverable: true,
    });
  }
}

function normalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalizeValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = normalizeValue(entry);
  }
  return out;
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(normalizeValue(value));
}

export function computeModelEvalDigest(parts: DigestParts): string {
  const sortedOutputs = [...new Set(parts.outputs)].sort();
  return sha256Of(
    canonicalizeJson({
      ...parts,
      outputs: sortedOutputs,
    }),
  );
}

export function modelStateRoot(workspace: string): string {
  return path.join(path.resolve(workspace), ".agentscad", "model-state");
}

function headPath(root: string): string {
  return path.join(root, "head.json");
}

function revisionsDir(root: string): string {
  return path.join(root, "revisions");
}

function revisionDir(root: string, revisionId: string): string {
  assertValidRevisionId(revisionId);
  const dir = path.join(revisionsDir(root), revisionId);
  if (!isInside(revisionsDir(root), dir)) {
    throw new AgentScadError({
      code: "PATH_OUTSIDE_WORKSPACE",
      stage: "version",
      message: "Revision path escapes model-state directory.",
      recoverable: false,
    });
  }
  return dir;
}

function acceptedDir(root: string): string {
  return path.join(root, "accepted");
}

function stagingRoot(root: string): string {
  return path.join(root, "staging");
}

function cacheDir(root: string): string {
  return path.join(root, "cache");
}

function cacheEntryPath(root: string, digest: string): string {
  if (!DIGEST_PATTERN.test(digest)) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "version",
      message: "Invalid content digest.",
      recoverable: true,
    });
  }
  return path.join(cacheDir(root), `${digest}.json`);
}

function toPosixRelative(workspaceRealRoot: string, absolutePath: string): string {
  const relative = path.relative(workspaceRealRoot, absolutePath);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}

/**
 * Windows-safe atomic file replacement: write sibling temp file, fsync,
 * close, then rename into place.
 */
async function writeFileAtomic(targetPath: string, content: Buffer | string): Promise<void> {
  await ensureDirectory(path.dirname(targetPath));
  const tempPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await fs.open(tempPath, "w");
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function copyFileVerified(sourcePath: string, targetPath: string): Promise<{ bytes: number; sha256: string }> {
  await ensureDirectory(path.dirname(targetPath));
  const sourceBytes = await fs.readFile(sourcePath);
  const expectedSha = sha256Of(sourceBytes);
  await writeFileAtomic(targetPath, sourceBytes);
  const writtenBytes = await fs.readFile(targetPath);
  const actualSha = sha256Of(writtenBytes);
  if (actualSha !== expectedSha) {
    await fs.rm(targetPath, { force: true }).catch(() => {});
    throw new AgentScadError({
      code: "IO_ERROR",
      stage: "version",
      message: `Integrity check failed while writing ${path.basename(targetPath)}.`,
      recoverable: true,
    });
  }
  return { bytes: writtenBytes.length, sha256: actualSha };
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function assertInsideStateRoot(root: string, target: string, label: string): void {
  if (!isInside(root, target)) {
    throw new AgentScadError({
      code: "PATH_OUTSIDE_WORKSPACE",
      stage: "version",
      message: `${label} escapes model-state directory.`,
      recoverable: false,
    });
  }
}

async function assertRealInsideRoot(root: string, target: string, label: string): Promise<string> {
  const realRoot = await fs.realpath(root);
  let realTarget: string;
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) {
      throw new AgentScadError({
        code: "PATH_OUTSIDE_WORKSPACE",
        stage: "version",
        message: `${label} must not be a symlink.`,
        recoverable: false,
      });
    }
    realTarget = await fs.realpath(target);
  } catch (error) {
    if (error instanceof AgentScadError) throw error;
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return target;
    throw error;
  }
  assertInsideStateRoot(realRoot, realTarget, label);
  return realTarget;
}

/**
 * Advisory exclusive lock using `wx` file creation. Cleans up strictly in
 * `finally` and breaks stale locks only when the owning PID is dead and the
 * observed token has not changed immediately before unlink.
 */
export async function withWorkspaceLock<T>(
  workspace: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const { realRoot } = await resolveWorkspace(workspace);
  const root = modelStateRoot(realRoot);
  await ensureDirectory(root);
  await assertRealInsideRoot(realRoot, root, "model-state root");
  const lockFile = path.join(root, ".lock");
  const token = `${process.pid}:${randomUUID()}:${Date.now()}`;
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);

  for (;;) {
    try {
      const handle = await fs.open(lockFile, "wx");
      try {
        await handle.writeFile(token, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw error;

      // Check for stale lock from a crashed process.
      try {
        const observed = await fs.readFile(lockFile, "utf8");
        const stat = await fs.stat(lockFile);
        const [pidRaw] = observed.split(":");
        const pid = Number(pidRaw);
        const ageMs = Date.now() - stat.mtimeMs;
        const staleMissingPid = (!Number.isInteger(pid) || pid <= 0) && ageMs > LOCK_STALE_MS;
        const staleDeadPid = Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pidIsAlive(pid) && ageMs > 5_000;
        if (staleMissingPid || staleDeadPid) {
          // Re-verify token immediately before unlink to avoid removing a fresh winner's lock.
          const current = await fs.readFile(lockFile, "utf8").catch(() => null);
          if (current === observed) {
            await fs.rm(lockFile, { force: true }).catch(() => {});
            continue;
          }
        }
      } catch {
        // Lock disappeared between EEXIST and inspection; retry immediately.
        continue;
      }

      if (Date.now() >= deadline) {
        throw new AgentScadError({
          code: "CONFLICT",
          stage: "version",
          message: "Timed out waiting for model-state workspace lock.",
          recoverable: true,
          suggestions: ["Retry after the concurrent writer completes."],
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = await fs.readFile(lockFile, "utf8");
      if (current === token) await fs.rm(lockFile, { force: true });
    } catch {
      // Lock file already removed.
    }
  }
}

export async function createStagingDir(workspace: string): Promise<{ txId: string; dir: string }> {
  const { realRoot } = await resolveWorkspace(workspace);
  const txId = `tx-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const dir = path.join(stagingRoot(modelStateRoot(realRoot)), txId);
  await ensureDirectory(dir);
  return { txId, dir };
}

export async function cleanupStagingDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

export async function recoverStaleStaging(workspace: string): Promise<string[]> {
  const { realRoot } = await resolveWorkspace(workspace);
  const root = stagingRoot(modelStateRoot(realRoot));
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith("tx-")) continue;
    await fs.rm(path.join(root, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

export async function readRevisionManifest(
  workspace: string,
  revisionId: string,
): Promise<{ manifest: ModelEvidenceManifest; manifestSha256: string; revisionPath: string }> {
  const { realRoot } = await resolveWorkspace(workspace);
  const root = modelStateRoot(realRoot);
  const dir = revisionDir(root, revisionId);
  const manifestFile = path.join(dir, "manifest.json");
  let raw: string;
  try {
    const realManifest = await fs.realpath(manifestFile);
    if (!isInside(root, realManifest)) {
      throw new AgentScadError({
        code: "PATH_OUTSIDE_WORKSPACE",
        stage: "version",
        message: "Revision manifest symlink escapes model-state root.",
        recoverable: false,
      });
    }
    raw = await fs.readFile(realManifest, "utf8");
  } catch (error) {
    if (error instanceof AgentScadError) throw error;
    throw new AgentScadError({
      code: "IO_ERROR",
      stage: "version",
      message: `Revision "${revisionId}" not found.`,
      recoverable: true,
      details: { revisionId },
      cause: error,
    });
  }
  const manifestSha256 = sha256Of(raw);
  let parsed: ModelEvidenceManifest;
  try {
    parsed = JSON.parse(raw) as ModelEvidenceManifest;
  } catch (error) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "version",
      message: `Revision "${revisionId}" manifest is corrupt JSON.`,
      recoverable: false,
      details: { revisionId },
      cause: error,
    });
  }
  if (
    parsed.contractVersion !== MODEL_EVAL_CONTRACT_VERSION ||
    parsed.revisionId !== revisionId
  ) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "version",
      message: `Revision "${revisionId}" manifest failed identity validation.`,
      recoverable: false,
      details: { revisionId },
    });
  }
  return { manifest: parsed, manifestSha256, revisionPath: dir };
}

export async function readHead(workspace: string): Promise<ModelStateHead | null> {
  const { realRoot } = await resolveWorkspace(workspace);
  const root = modelStateRoot(realRoot);
  const file = headPath(root);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
  let head: ModelStateHead;
  try {
    head = JSON.parse(raw) as ModelStateHead;
  } catch (error) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "version",
      message: "Accepted model-state head.json is corrupt JSON.",
      recoverable: false,
      cause: error,
    });
  }
  if (
    head.contractVersion !== MODEL_EVAL_CONTRACT_VERSION ||
    typeof head.revisionId !== "string" ||
    !DIGEST_PATTERN.test(head.manifestSha256)
  ) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "version",
      message: "Accepted model-state head.json failed schema validation.",
      recoverable: false,
    });
  }
  const { manifestSha256 } = await readRevisionManifest(realRoot, head.revisionId);
  if (manifestSha256 !== head.manifestSha256) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "version",
      message: `Accepted revision "${head.revisionId}" manifest hash does not match head.json.`,
      recoverable: false,
      details: { expected: head.manifestSha256, actual: manifestSha256 },
    });
  }
  return head;
}

export async function readRevisionSource(workspace: string, revisionId: string): Promise<string> {
  const { realRoot } = await resolveWorkspace(workspace);
  const root = modelStateRoot(realRoot);
  const dir = revisionDir(root, revisionId);
  const sourceFile = path.join(dir, "source.scad");
  const realSource = await assertRealInsideRoot(root, sourceFile, "Revision source.scad");
  return fs.readFile(realSource, "utf8");
}

export async function verifyRevisionIntegrity(
  workspace: string,
  revisionId: string,
): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  const { realRoot } = await resolveWorkspace(workspace);
  const root = modelStateRoot(realRoot);
  let loaded: Awaited<ReturnType<typeof readRevisionManifest>>;
  try {
    loaded = await readRevisionManifest(realRoot, revisionId);
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }

  for (const artifact of loaded.manifest.artifacts) {
    const abs = path.resolve(realRoot, artifact.path);
    if (!isInside(root, abs)) {
      errors.push(`Artifact path escapes model-state root: ${artifact.path}`);
      continue;
    }
    try {
      const real = await fs.realpath(abs);
      if (!isInside(root, real)) {
        errors.push(`Artifact symlink escapes model-state root: ${artifact.path}`);
        continue;
      }
      const bytes = await fs.readFile(real);
      const actualSha = sha256Of(bytes);
      if (actualSha !== artifact.sha256) {
        errors.push(`Artifact SHA-256 mismatch for ${artifact.path}: expected ${artifact.sha256}, got ${actualSha}`);
      }
      if (bytes.length !== artifact.bytes) {
        errors.push(`Artifact size mismatch for ${artifact.path}: expected ${artifact.bytes}, got ${bytes.length}`);
      }
    } catch {
      errors.push(`Missing artifact file: ${artifact.path}`);
    }
  }

  // Verify immutable dependency snapshots when present.
  for (const dep of loaded.manifest.dependencies ?? []) {
    const depsRoot = path.join(loaded.revisionPath, "deps");
    const abs = path.resolve(depsRoot, dep.path);
    if (!isInside(depsRoot, abs)) {
      errors.push(`Dependency path escapes revision deps directory: ${dep.path}`);
      continue;
    }
    try {
      const real = await fs.realpath(abs);
      if (!isInside(depsRoot, real)) {
        errors.push(`Dependency symlink escapes revision deps directory: ${dep.path}`);
        continue;
      }
      const bytes = await fs.readFile(real);
      const actualSha = sha256Of(bytes);
      if (actualSha !== dep.sha256) {
        errors.push(`Dependency SHA-256 mismatch for ${dep.path}: expected ${dep.sha256}, got ${actualSha}`);
      }
    } catch {
      errors.push(`Missing committed dependency snapshot: ${dep.path}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Look up a content-addressed cache entry. Fails closed: on any missing file,
 * hash mismatch, invalid JSON, or digest mismatch, deletes the stale cache
 * entry and returns null so the caller recomputes fresh geometry.
 */
export async function lookupVerifiedCache(
  workspace: string,
  digest: string,
): Promise<{ manifest: ModelEvidenceManifest; manifestSha256: string } | null> {
  const { realRoot } = await resolveWorkspace(workspace);
  const root = modelStateRoot(realRoot);
  const file = cacheEntryPath(root, digest);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return null;
  }

  const dropStale = async () => {
    await fs.rm(file, { force: true }).catch(() => {});
  };

  let entry: CacheEntry;
  try {
    entry = JSON.parse(raw) as CacheEntry;
  } catch {
    await dropStale();
    return null;
  }

  if (
    entry.digest !== digest ||
    typeof entry.revisionId !== "string" ||
    !REVISION_ID_PATTERN.test(entry.revisionId) ||
    !DIGEST_PATTERN.test(entry.manifestSha256) ||
    typeof entry.artifactHashes !== "object" ||
    entry.artifactHashes === null
  ) {
    await dropStale();
    return null;
  }

  let loaded: Awaited<ReturnType<typeof readRevisionManifest>>;
  try {
    loaded = await readRevisionManifest(realRoot, entry.revisionId);
  } catch {
    await dropStale();
    return null;
  }

  if (
    loaded.manifestSha256 !== entry.manifestSha256 ||
    loaded.manifest.contentDigest !== digest ||
    loaded.manifest.verdict !== "PASS"
  ) {
    await dropStale();
    return null;
  }

  const integrity = await verifyRevisionIntegrity(realRoot, entry.revisionId);
  if (!integrity.ok) {
    await dropStale();
    return null;
  }

  for (const artifact of loaded.manifest.artifacts) {
    if (entry.artifactHashes[artifact.format] && entry.artifactHashes[artifact.format] !== artifact.sha256) {
      await dropStale();
      return null;
    }
  }

  return { manifest: loaded.manifest, manifestSha256: loaded.manifestSha256 };
}

async function syncAcceptedDirectory(
  root: string,
  revisionPath: string,
  sourceFilename: string,
  artifactFilenames: string[],
): Promise<void> {
  const targetDir = acceptedDir(root);
  await ensureDirectory(targetDir);
  await assertRealInsideRoot(root, targetDir, "accepted directory");
  const keep = new Set<string>([sourceFilename, ...artifactFilenames]);

  // Write/replace all target files atomically first.
  const srcTarget = path.join(targetDir, sourceFilename);
  await assertRealInsideRoot(root, srcTarget, "accepted source file");
  await copyFileVerified(path.join(revisionPath, sourceFilename), srcTarget);
  for (const filename of artifactFilenames) {
    assertSafeFilename(filename);
    const dest = path.join(targetDir, filename);
    await assertRealInsideRoot(root, dest, "accepted artifact file");
    await copyFileVerified(
      path.join(revisionPath, "artifacts", filename),
      dest,
    );
  }

  // Remove stale files from prior revisions that are absent in this revision.
  const existing = await fs.readdir(targetDir, { withFileTypes: true }).catch(() => []);
  for (const entry of existing) {
    if (entry.isFile() && !entry.isSymbolicLink() && !keep.has(entry.name) && !entry.name.includes(".tmp-")) {
      const candidate = path.join(targetDir, entry.name);
      await assertRealInsideRoot(root, candidate, "stale accepted file");
      await fs.rm(candidate, { force: true }).catch(() => {});
    }
  }
}

export interface StagedArtifactInput {
  format: string;
  filename: string;
  stagedPath: string;
  role: ModelArtifactRecord["role"];
}

export interface StagedDependencyCommitInput {
  relPath: string;
  content: Buffer;
  sha256: string;
}

export async function commitRevision(options: {
  workspace: string;
  expectedParentRevision?: string | null;
  manifest: Omit<ModelEvidenceManifest, "revisionId" | "parentRevisionId" | "createdAt" | "artifacts">;
  sourceText: string;
  stagedArtifacts: StagedArtifactInput[];
  stagedDependencies?: StagedDependencyCommitInput[];
  cacheDigest?: string;
}): Promise<{ manifest: ModelEvidenceManifest; manifestSha256: string; artifacts: ModelArtifactRecord[] }> {
  const { realRoot } = await resolveWorkspace(options.workspace);
  return withWorkspaceLock(realRoot, async () => {
    const root = modelStateRoot(realRoot);
    await ensureDirectory(revisionsDir(root));
    const currentHead = await readHead(realRoot);
    const parentRevisionId = currentHead?.revisionId ?? null;

    if (
      options.expectedParentRevision !== undefined &&
      options.expectedParentRevision !== parentRevisionId
    ) {
      throw new AgentScadError({
        code: "CONFLICT",
        stage: "version",
        message: `Stale parent revision: expected ${String(options.expectedParentRevision)}, current head is ${String(parentRevisionId)}.`,
        recoverable: true,
        details: { expected: options.expectedParentRevision, current: parentRevisionId },
        suggestions: ["Re-read head/evidence and retry against the current accepted revision."],
      });
    }

    const revisionId = `rev-${Date.now()}-${options.manifest.contentDigest.slice(0, 8)}-${randomUUID().slice(0, 4)}`;
    const revPath = revisionDir(root, revisionId);
    const artifactsPath = path.join(revPath, "artifacts");
    await ensureDirectory(artifactsPath);

    let headPublished = false;
    try {
      const sourceTarget = path.join(revPath, "source.scad");
      await writeFileAtomic(sourceTarget, options.sourceText);
      const sourceBytes = await fs.readFile(sourceTarget);
      const artifacts: ModelArtifactRecord[] = [
        {
          format: "scad",
          path: toPosixRelative(realRoot, sourceTarget),
          bytes: sourceBytes.length,
          sha256: sha256Of(sourceBytes),
          role: "source",
        },
      ];

      const artifactFilenames: string[] = [];
      for (const staged of options.stagedArtifacts) {
        assertSafeFilename(staged.filename);
        const dest = path.join(artifactsPath, staged.filename);
        const verified = await copyFileVerified(staged.stagedPath, dest);
        artifactFilenames.push(staged.filename);
        artifacts.push({
          format: staged.format,
          path: toPosixRelative(realRoot, dest),
          bytes: verified.bytes,
          sha256: verified.sha256,
          role: staged.role,
        });
      }

      // Store immutable snapshots of exact hashed dependency bytes.
      if (options.stagedDependencies && options.stagedDependencies.length > 0) {
        const depsRoot = path.join(revPath, "deps");
        await ensureDirectory(depsRoot);
        for (const dep of options.stagedDependencies) {
          const dest = path.resolve(depsRoot, dep.relPath);
          if (!isInside(depsRoot, dest)) {
            throw new AgentScadError({
              code: "PATH_OUTSIDE_WORKSPACE",
              stage: "version",
              message: `Dependency snapshot escapes revision deps directory: ${dep.relPath}`,
              recoverable: false,
            });
          }
          await writeFileAtomic(dest, dep.content);
          const readBack = await fs.readFile(dest);
          if (sha256Of(readBack) !== dep.sha256) {
            throw new AgentScadError({
              code: "IO_ERROR",
              stage: "version",
              message: `Integrity check failed while storing dependency ${dep.relPath}.`,
              recoverable: true,
            });
          }
        }
      }

      const fullManifest: ModelEvidenceManifest = {
        ...options.manifest,
        revisionId,
        parentRevisionId,
        createdAt: new Date().toISOString(),
        artifacts,
      };
      const manifestJson = JSON.stringify(fullManifest, null, 2) + "\n";
      const manifestSha256 = sha256Of(manifestJson);
      await writeFileAtomic(path.join(revPath, "manifest.json"), manifestJson);

      // Publish immutable head.json FIRST so a failure before this point leaves
      // prior accepted state untouched, and a failure after never deletes head's target.
      const nextHead: ModelStateHead = {
        schemaVersion: "1.0",
        contractVersion: MODEL_EVAL_CONTRACT_VERSION,
        revisionId,
        manifestSha256,
        updatedAt: fullManifest.createdAt,
      };
      await writeFileAtomic(headPath(root), JSON.stringify(nextHead, null, 2) + "\n");
      headPublished = true;

      await syncAcceptedDirectory(root, revPath, "source.scad", artifactFilenames);

      if (options.cacheDigest && fullManifest.verdict === "PASS") {
        // Cache is an acceleration index only; a write error must never corrupt
        // or delete the already-committed immutable revision.
        try {
          const artifactHashes: Record<string, string> = {};
          for (const item of artifacts) artifactHashes[item.format] = item.sha256;
          const cacheEntry: CacheEntry = {
            digest: options.cacheDigest,
            revisionId,
            manifestSha256,
            artifactHashes,
            createdAt: fullManifest.createdAt,
          };
          await writeFileAtomic(
            cacheEntryPath(root, options.cacheDigest),
            JSON.stringify(cacheEntry, null, 2) + "\n",
          );
        } catch {
          // Best-effort cache index update.
        }
      }

      return { manifest: fullManifest, manifestSha256, artifacts };
    } catch (error) {
      // Partial snapshot must never linger if head.json was not yet published.
      if (!headPublished) {
        await fs.rm(revPath, { recursive: true, force: true }).catch(() => {});
      }
      throw error;
    }
  });
}

export async function rollbackRevision(options: {
  workspace: string;
  targetRevisionId: string;
  expectedCurrentRevision?: string | null;
}): Promise<{
  previousRevisionId: string | null;
  manifest: ModelEvidenceManifest;
  manifestSha256: string;
  restoredArtifacts: ModelArtifactRecord[];
}> {
  assertValidRevisionId(options.targetRevisionId);
  const { realRoot } = await resolveWorkspace(options.workspace);
  return withWorkspaceLock(realRoot, async () => {
    const root = modelStateRoot(realRoot);
    const currentHead = await readHead(realRoot);
    const previousRevisionId = currentHead?.revisionId ?? null;

    if (
      options.expectedCurrentRevision !== undefined &&
      options.expectedCurrentRevision !== previousRevisionId
    ) {
      throw new AgentScadError({
        code: "CONFLICT",
        stage: "version",
        message: `Current revision mismatch: expected ${String(options.expectedCurrentRevision)}, actual ${String(previousRevisionId)}.`,
        recoverable: true,
      });
    }

    const { manifest, manifestSha256, revisionPath } = await readRevisionManifest(
      realRoot,
      options.targetRevisionId,
    );
    const integrity = await verifyRevisionIntegrity(realRoot, options.targetRevisionId);
    if (!integrity.ok) {
      throw new AgentScadError({
        code: "CONFLICT",
        stage: "version",
        message: `Cannot roll back to "${options.targetRevisionId}": integrity check failed.`,
        recoverable: false,
        details: { errors: integrity.errors },
      });
    }

    const artifactFilenames = manifest.artifacts
      .filter((a) => a.role !== "source")
      .map((a) => path.basename(a.path));

    // Publish head.json first after target integrity passed, then mirror accepted/.
    const nextHead: ModelStateHead = {
      schemaVersion: "1.0",
      contractVersion: MODEL_EVAL_CONTRACT_VERSION,
      revisionId: options.targetRevisionId,
      manifestSha256,
      updatedAt: new Date().toISOString(),
    };
    await writeFileAtomic(headPath(root), JSON.stringify(nextHead, null, 2) + "\n");
    await syncAcceptedDirectory(root, revisionPath, "source.scad", artifactFilenames);

    return {
      previousRevisionId,
      manifest,
      manifestSha256,
      restoredArtifacts: manifest.artifacts,
    };
  });
}
