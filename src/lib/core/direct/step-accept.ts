import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EvidenceEntry, OperationContext } from "../contracts";
import { stepVerificationSpec, type OperationInput } from "../contracts/operations";
import type { OperationOutcome } from "../handler";
import { readHostJson } from "./host-input";
import { sha256Of } from "../workspace/files";
import { isInside, resolveWorkspace, resolveWorkspacePath, workspaceRelative } from "../workspace/paths";
import {
  checkRetryLineage,
  guidanceForReason,
  normalizeFailureStage,
  specDigest,
  STEP_CHECKER_VERSION,
} from "./step-diagnostics";
import { stepCompareHandler, stepVerifyHandler } from "./step-verify";

export const STEP_ACCEPT_VERSION = "step-verify-accept/1";
export const MAX_ACCEPT_ATTEMPTS = 10;

export type StepVerificationSpec = ReturnType<typeof stepVerificationSpec.parse>;

export interface FrozenStepConstraints {
  version: typeof STEP_ACCEPT_VERSION;
  sourcePath: string;
  sourceSha256: string;
  spec: StepVerificationSpec;
  confirmedSpecSha256: string;
  permittedChangeBoxesMm: StepVerificationSpec["permittedChangeBoxesMm"];
  permittedChangeDirection: StepVerificationSpec["permittedChangeDirection"];
  frozenAt: string;
}

export interface StepFailureFeedback {
  checkId: string;
  status: EvidenceEntry["status"];
  failureStage: string;
  reasonCode: string;
  reason: string;
  expected?: unknown;
  observed?: unknown;
  unit?: string;
  tolerance?: number;
  witness?: Record<string, unknown>;
  guidance: string;
  retryAllowed: boolean;
}

export interface StepAcceptAttemptRecord {
  attempt: number;
  candidatePath: string;
  candidateSha256: string;
  compareSummary?: {
    extentsDeltaMm?: unknown;
    volumeDeltaMm3?: unknown;
    materialDiffStatus?: unknown;
  };
  verifyStatus: "PASS" | "FAIL" | "NOT_RUN" | "ERROR" | "CLARIFICATION_REQUIRED" | "REFUSED";
  evidence: EvidenceEntry[];
  blockingChecks: StepFailureFeedback[];
  nonRetryable: boolean;
  stopReason?: string;
  promoted: boolean;
  llmCalls: 0;
}

export interface StepCandidateProductionContext {
  attempt: number;
  maxAttempts: number;
  sourcePath: string;
  frozen: FrozenStepConstraints;
  previousAttempts: readonly StepAcceptAttemptRecord[];
  feedback: readonly StepFailureFeedback[];
}

export interface StepCandidateProposal {
  candidatePath: string;
  /** Optional echoed spec from candidate producer; any drift from frozen spec is refused. */
  proposedSpec?: unknown;
}

export type StepCandidateProducer = (
  ctx: StepCandidateProductionContext,
) => Promise<StepCandidateProposal | null>;

export interface StepVerifyAcceptOptions {
  workspace: string;
  sourcePath: string;
  spec: unknown;
  promoteTo: string;
  /** Optional backup path when explicitly replacing an existing promoted target. */
  backupTargetPath?: string;
  /** Allow replacing an existing non-source file at `promoteTo` (atomic rename). Default false (exclusive link). */
  overwriteTarget?: boolean;
  /** Allow replacing the original `sourcePath` itself (requires `backupTargetPath`). Default false. */
  allowOverwriteSource?: boolean;
  /** Maximum candidate generation/verification attempts (1..10). Default 3. */
  maxAttempts?: number;
  /** Run standalone `step.compare` observation alongside `step.verify` for every attempt. Default true. */
  includeCompare?: boolean;
  /** Optional externally precomputed spec digest; mismatch fails closed before any attempt. */
  expectedSpecSha256?: string;
  /** Require explicit permittedChangeBoxesMm for promotion (otherwise missing envelope stays NOT_RUN & blocks promotion). Default true. */
  requirePermittedEnvelope?: boolean;
  /** Candidate producer callback (untrusted; verifier never trusts its claims). */
  produceCandidate: StepCandidateProducer;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface StepVerifyAcceptResult {
  version: typeof STEP_ACCEPT_VERSION;
  checkerVersion: typeof STEP_CHECKER_VERSION;
  status: "ACCEPTED" | "REJECTED" | "REVIEW_REQUIRED" | "CLARIFICATION_REQUIRED" | "ERROR";
  promoted: boolean;
  promotedPath?: string;
  promotedSha256?: string;
  backupPath?: string;
  acceptedOriginalPreserved: boolean;
  sourcePath: string;
  sourceSha256: string;
  confirmedSpecSha256: string;
  nominalGeometryStatus: "PASS" | "FAIL" | "NOT_RUN" | "ERROR";
  preservationCoverage: "full-envelope-checked" | "incomplete-declared-checks-only";
  envelopeOptOut?: boolean;
  warnings?: string[];
  manufacturingCertification: "NOT_RUN";
  physicalFunctionCertification: "NOT_RUN";
  reviewRequired: boolean;
  stopReason?: string;
  blockingChecks: StepFailureFeedback[];
  attempts: StepAcceptAttemptRecord[];
  totalLlmCalls: 0;
}

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalPathKey(filePath: string): string {
  const normalized = path.normalize(path.resolve(filePath));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameFileStats(a: Stats | null, b: Stats | null): boolean {
  if (!a || !b) return false;
  return a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
}

async function lstatOrNull(filePath: string): Promise<Stats | null> {
  return fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function assertNoSymlinkInPath(workspaceRoot: string, rawTarget: string, label: string): Promise<void> {
  const normalizedRoot = path.resolve(workspaceRoot);
  const resolved = path.resolve(normalizedRoot, rawTarget);
  if (!isInside(normalizedRoot, resolved)) {
    throw new Error(`${label} escapes workspace: ${rawTarget}`);
  }
  const rel = path.relative(normalizedRoot, resolved);
  if (!rel) return;
  let current = normalizedRoot;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const stat = await lstatOrNull(current);
    if (stat?.isSymbolicLink()) {
      throw new Error(`${label} must not traverse or target a symlink/junction: ${rawTarget}`);
    }
  }
}

async function canonicalRealPath(filePath: string): Promise<string> {
  const existing = await lstatOrNull(filePath);
  if (existing) {
    return canonicalPathKey(await fs.realpath(filePath));
  }
  // Walk up to the nearest existing ancestor so aliases via symlinked or differently-cased dirs resolve identically.
  const parts: string[] = [];
  let current = path.resolve(filePath);
  while (true) {
    const stat = await lstatOrNull(current);
    if (stat) {
      const realBase = await fs.realpath(current);
      return canonicalPathKey(path.join(realBase, ...parts.reverse()));
    }
    const parent = path.dirname(current);
    if (parent === current) return canonicalPathKey(filePath);
    parts.push(path.basename(current));
    current = parent;
  }
}

async function pathsAlias(a: string, b: string): Promise<boolean> {
  if (canonicalPathKey(a) === canonicalPathKey(b)) return true;
  if (await canonicalRealPath(a) === await canonicalRealPath(b)) return true;
  const [statA, statB] = await Promise.all([lstatOrNull(a), lstatOrNull(b)]);
  return sameFileStats(statA, statB);
}

async function readRegularFileHash(resolvedPath: string): Promise<{ bytes: Buffer; sha256: string; stat: Stats }> {
  const stat = await fs.lstat(resolvedPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Expected a regular non-symlink file: ${resolvedPath}`);
  }
  const bytes = await fs.readFile(resolvedPath);
  return { bytes, sha256: sha256Buffer(bytes), stat };
}

async function ensureInsideWorkspace(ctx: OperationContext, rawPath: string, label: string): Promise<string> {
  await assertNoSymlinkInPath(ctx.workspace, rawPath, label);
  const resolved = await resolveWorkspacePath(ctx, rawPath);
  const { realRoot } = await resolveWorkspace(ctx.workspace);
  if (!isInside(realRoot, resolved)) {
    throw new Error(`${label} escapes workspace: ${rawPath}`);
  }
  await assertNoSymlinkInPath(realRoot, path.relative(realRoot, resolved), label);
  return resolved;
}

function checkVerifyProvenance(
  verifyOutcome: { result?: unknown; evidence?: readonly EvidenceEntry[] },
  expected: { sourceSha256: string; candidateSha256: string; specSha256: string },
): string | null {
  const result = (verifyOutcome.result ?? {}) as Record<string, unknown>;
  if (result.sourceSha256 !== expected.sourceSha256) {
    return `Verifier result sourceSha256 mismatch: expected ${expected.sourceSha256}, observed ${String(result.sourceSha256)}.`;
  }
  if (result.candidateSha256 !== expected.candidateSha256) {
    return `Verifier result candidateSha256 mismatch: expected ${expected.candidateSha256}, observed ${String(result.candidateSha256)}.`;
  }
  if (result.specSha256 !== expected.specSha256) {
    return `Verifier result specSha256 mismatch: expected ${expected.specSha256}, observed ${String(result.specSha256)}.`;
  }
  for (const entry of verifyOutcome.evidence ?? []) {
    const prov = entry.provenance;
    if (!prov) continue;
    if (prov.sourceSha256 !== expected.sourceSha256) {
      return `Evidence '${entry.id}' provenance sourceSha256 mismatch.`;
    }
    if (prov.artifactSha256 !== expected.candidateSha256) {
      return `Evidence '${entry.id}' provenance artifactSha256 mismatch.`;
    }
    if (prov.specSha256 !== undefined && prov.specSha256 !== expected.specSha256) {
      return `Evidence '${entry.id}' provenance specSha256 mismatch.`;
    }
  }
  return null;
}

async function verifyOriginalOnDisk(
  originalPath: string,
  expectedSha256: string,
  distinctFromPath?: string,
): Promise<boolean> {
  try {
    const current = await readRegularFileHash(originalPath);
    if (current.sha256 !== expectedSha256) return false;
    if (distinctFromPath) {
      const otherStat = await lstatOrNull(distinctFromPath);
      if (otherStat && sameFileStats(current.stat, otherStat)) return false;
      if (await pathsAlias(originalPath, distinctFromPath)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function checkFeedbackFromEntry(entry: EvidenceEntry): StepFailureFeedback {
  const details = (entry.details ?? {}) as Record<string, unknown>;
  const reasonCode = typeof details.reasonCode === "string"
    ? details.reasonCode
    : entry.status === "NOT_RUN"
      ? "EVIDENCE_NOT_RUN"
      : entry.status === "ERROR"
        ? "CHECKER_ERROR"
        : "CHECK_FAILED";
  const defaultGuidance = guidanceForReason(reasonCode);
  return {
    checkId: entry.id,
    status: entry.status,
    failureStage: typeof details.failureStage === "string"
      ? details.failureStage
      : normalizeFailureStage(reasonCode),
    reasonCode,
    reason: entry.reason ?? `${entry.id} reported ${entry.status}.`,
    ...(details.expected !== undefined ? { expected: details.expected } : {}),
    ...(details.observed !== undefined ? { observed: details.observed } : {}),
    ...(typeof details.unit === "string" ? { unit: details.unit } : {}),
    ...(typeof details.tolerance === "number" ? { tolerance: details.tolerance } : {}),
    ...(details.witness && typeof details.witness === "object" && !Array.isArray(details.witness)
      ? { witness: details.witness as Record<string, unknown> }
      : {}),
    guidance: typeof details.guidance === "string" ? details.guidance : defaultGuidance.guidance,
    retryAllowed: typeof details.retryAllowed === "boolean"
      ? details.retryAllowed
      : defaultGuidance.retryAllowed,
  };
}

function syntheticFeedback(
  checkId: string,
  status: EvidenceEntry["status"],
  reasonCode: string,
  reason: string,
  retryAllowed: boolean,
): StepFailureFeedback {
  return {
    checkId,
    status,
    failureStage: normalizeFailureStage(reasonCode),
    reasonCode,
    reason,
    guidance: guidanceForReason(reasonCode).guidance,
    retryAllowed,
  };
}

/**
 * Freeze already-confirmed edit constraints and permitted change region BEFORE
 * any candidate is generated. Fails closed if source hash or expected spec hash
 * disagrees with disk bytes.
 */
export async function freezeStepEditConstraints(params: {
  workspace: string;
  sourcePath: string;
  spec: unknown;
  expectedSpecSha256?: string;
}): Promise<FrozenStepConstraints> {
  const ctx: OperationContext = { workspace: path.resolve(params.workspace) };
  const resolvedSource = await resolveWorkspacePath(ctx, params.sourcePath, { mustExist: true });
  const { sha256: sourceSha256 } = await readRegularFileHash(resolvedSource);

  const rawInput = params.spec && typeof params.spec === "object"
    ? { ...(params.spec as Record<string, unknown>) }
    : params.spec;

  // Bind sourceSha256 if omitted by caller; reject if supplied and mismatched.
  if (rawInput && typeof rawInput === "object") {
    const record = rawInput as Record<string, unknown>;
    if (record.sourceSha256 !== undefined && record.sourceSha256 !== sourceSha256) {
      throw new Error(
        `Source STEP SHA-256 mismatch while freezing constraints: spec binds ${String(record.sourceSha256)}, measured ${sourceSha256}.`,
      );
    }
    record.sourceSha256 = sourceSha256;
  }

  const parsed = stepVerificationSpec.parse(rawInput);
  const confirmedSpecSha256 = specDigest(parsed);
  if (params.expectedSpecSha256 && params.expectedSpecSha256 !== confirmedSpecSha256) {
    throw new Error(
      `Confirmed spec SHA-256 mismatch while freezing constraints: expected ${params.expectedSpecSha256}, computed ${confirmedSpecSha256}.`,
    );
  }

  return {
    version: STEP_ACCEPT_VERSION,
    sourcePath: await workspaceRelative(ctx, resolvedSource),
    sourceSha256,
    spec: parsed,
    confirmedSpecSha256,
    permittedChangeBoxesMm: parsed.permittedChangeBoxesMm,
    permittedChangeDirection: parsed.permittedChangeDirection,
    frozenAt: new Date().toISOString(),
  };
}

/**
 * Evaluate verification evidence rows under strict fail-closed promotion rules.
 *
 * Promotion requires PASS on every applicable binding, frame, structural,
 * material, preservation, and confirmed requirement check, with ZERO FAIL,
 * ERROR, or required NOT_RUN rows.
 */
export function evaluatePromotionGate(
  evidence: readonly EvidenceEntry[],
  clarificationRequired: boolean,
  options: { requirePermittedEnvelope?: boolean } = {},
): {
  status: "PASS" | "FAIL" | "NOT_RUN" | "ERROR" | "CLARIFICATION_REQUIRED";
  nominalGeometryStatus: "PASS" | "FAIL" | "NOT_RUN" | "ERROR";
  preservationCoverage: "full-envelope-checked" | "incomplete-declared-checks-only";
  envelopeOptOut: boolean;
  blockingChecks: StepFailureFeedback[];
  nonRetryable: boolean;
} {
  const requireEnvelope = options.requirePermittedEnvelope !== false;
  const blockingChecks: StepFailureFeedback[] = [];
  let envelopeOptOut = false;

  const hasFullEnvelopePass = evidence.some(
    (entry) => entry.id === "preservation:permittedEnvelope" && entry.status === "PASS",
  );
  const preservationCoverage: "full-envelope-checked" | "incomplete-declared-checks-only" =
    hasFullEnvelopePass ? "full-envelope-checked" : "incomplete-declared-checks-only";

  if (evidence.length === 0) {
    blockingChecks.push(
      syntheticFeedback(
        "verify:empty",
        "ERROR",
        "CHECKER_WORKER_FAILED",
        "Verifier returned no evidence entries; refusing to promote.",
        false,
      ),
    );
    return {
      status: "ERROR",
      nominalGeometryStatus: "ERROR",
      preservationCoverage: "incomplete-declared-checks-only",
      envelopeOptOut: false,
      blockingChecks,
      nonRetryable: true,
    };
  }

  for (const entry of evidence) {
    if (entry.status === "PASS") continue;
    // Allow missing permittedChangeBoxesMm ONLY if caller explicitly opted out; keep preservationCoverage incomplete.
    if (
      !requireEnvelope
      && entry.id === "preservation:coverage"
      && entry.status === "NOT_RUN"
    ) {
      envelopeOptOut = true;
      continue;
    }
    if (entry.status === "SKIP") {
      blockingChecks.push(
        syntheticFeedback(
          entry.id,
          "NOT_RUN",
          "SKIPPED_REQUIRED_CHECK",
          `Required check '${entry.id}' reported SKIP; refusing to promote without PASS.`,
          false,
        ),
      );
      continue;
    }
    blockingChecks.push(checkFeedbackFromEntry(entry));
  }

  if (blockingChecks.length === 0 && !clarificationRequired) {
    return {
      status: "PASS",
      nominalGeometryStatus: "PASS",
      preservationCoverage,
      envelopeOptOut,
      blockingChecks: [],
      nonRetryable: false,
    };
  }

  const hasError = blockingChecks.some((c) => c.status === "ERROR");
  const hasFail = blockingChecks.some((c) => c.status === "FAIL");
  const hasAmbiguous = clarificationRequired || blockingChecks.some((c) => c.reasonCode === "AMBIGUOUS_TARGET");
  const nonRetryable = hasAmbiguous || blockingChecks.some((c) => !c.retryAllowed);

  const status = hasAmbiguous
    ? "CLARIFICATION_REQUIRED"
    : hasFail
      ? "FAIL"
      : hasError
        ? "ERROR"
        : "NOT_RUN";

  const nominalGeometryStatus = hasFail
    ? "FAIL"
    : hasError
      ? "ERROR"
      : "NOT_RUN";

  return {
    status,
    nominalGeometryStatus,
    preservationCoverage,
    envelopeOptOut,
    blockingChecks,
    nonRetryable,
  };
}

async function atomicWriteFile(
  targetPath: string,
  bytes: Buffer,
  options: {
    overwrite: boolean;
    expectedTargetSha256?: string;
    backupPath?: string;
    signal?: AbortSignal;
  },
): Promise<{ backupPath?: string; backupSha256?: string }> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });

  let createdBackupPath: string | undefined;
  let createdBackupSha256: string | undefined;
  if (options.backupPath) {
    options.signal?.throwIfAborted();
    if (await pathsAlias(options.backupPath, targetPath)) {
      throw new Error("Refusing backup: backupTargetPath aliases promotion target.");
    }
    const existingBackup = await lstatOrNull(options.backupPath);
    if (existingBackup) {
      throw new Error(`Refusing to overwrite existing backup path: ${options.backupPath}`);
    }
    const targetExists = await lstatOrNull(targetPath);
    if (targetExists) {
      const existing = await readRegularFileHash(targetPath);
      if (options.expectedTargetSha256 && existing.sha256 !== options.expectedTargetSha256) {
        throw new Error(
          `Target changed before backup: expected ${options.expectedTargetSha256}, observed ${existing.sha256}.`,
        );
      }
      const backupDir = path.dirname(options.backupPath);
      await fs.mkdir(backupDir, { recursive: true });
      const backupTmp = path.join(backupDir, `.agentscad-backup-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
      const bh = await fs.open(backupTmp, "wx");
      try {
        await bh.writeFile(existing.bytes);
        await bh.sync();
      } catch (error) {
        await bh.close().catch(() => undefined);
        await fs.unlink(backupTmp).catch(() => undefined);
        throw error;
      }
      await bh.close();
      try {
        // Exclusive hard link ensures backup creation can NEVER overwrite an existing file or target.
        await fs.link(backupTmp, options.backupPath);
        await fs.unlink(backupTmp);
      } catch (error) {
        await fs.unlink(backupTmp).catch(() => undefined);
        throw error;
      }
      const verifiedBackup = await readRegularFileHash(options.backupPath);
      if (verifiedBackup.sha256 !== existing.sha256 || sameFileStats(verifiedBackup.stat, existing.stat)) {
        throw new Error("Backup verification failed: backup digest or inode does not prove a separate copy.");
      }
      createdBackupPath = options.backupPath;
      createdBackupSha256 = verifiedBackup.sha256;
    }
  }

  options.signal?.throwIfAborted();
  const stageFile = path.join(dir, `.agentscad-promote-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  const handle = await fs.open(stageFile, "wx");
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.unlink(stageFile).catch(() => undefined);
    throw error;
  }
  await handle.close();

  try {
    const writtenSha = sha256Of(await fs.readFile(stageFile));
    const expectedSha = sha256Buffer(bytes);
    if (writtenSha !== expectedSha) {
      throw new Error("Staged promotion file digest mismatch after write.");
    }
    options.signal?.throwIfAborted();
    if (options.overwrite) {
      await fs.rename(stageFile, targetPath);
    } else {
      // Exclusive link guarantees we never clobber an existing file.
      await fs.link(stageFile, targetPath);
      await fs.unlink(stageFile);
    }
    return {
      ...(createdBackupPath ? { backupPath: createdBackupPath } : {}),
      ...(createdBackupSha256 ? { backupSha256: createdBackupSha256 } : {}),
    };
  } catch (error) {
    await fs.unlink(stageFile).catch(() => undefined);
    throw error;
  }
}

/**
 * Independent verify-before-accept loop for local STEP edits.
 *
 * - Freezes confirmed constraints and permitted change regions before any candidate is produced.
 * - Never trusts candidate producer claims; invokes standalone `step.verify` / `step.compare`
 *   on immutable staged copies (`llmCalls: 0` inside verifier).
 * - Refuses spec mutation, duplicate failing candidate hashes, and exhausted retry budgets.
 * - Atomically promotes ONLY when all required checks report PASS.
 * - Keeps original source preserved and explicitly distinguishes nominal geometry checks
 *   from manufacturing / physical function certification (`NOT_RUN`).
 */
export async function runStepVerifyAcceptLoop(
  options: StepVerifyAcceptOptions,
): Promise<StepVerifyAcceptResult> {
  const maxAttempts = Math.min(Math.max(1, Math.trunc(options.maxAttempts ?? 3)), MAX_ACCEPT_ATTEMPTS);
  const workspace = path.resolve(options.workspace);
  const ctx: OperationContext = {
    workspace,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.env ? { env: options.env } : {}),
  };

  // Validate paths and freeze source constraints BEFORE candidate generation.
  const resolvedSource = await ensureInsideWorkspace(ctx, options.sourcePath, "sourcePath");
  await readRegularFileHash(resolvedSource);
  const resolvedPromoteTo = await ensureInsideWorkspace(ctx, options.promoteTo, "promoteTo");
  const resolvedBackup = options.backupTargetPath
    ? await ensureInsideWorkspace(ctx, options.backupTargetPath, "backupTargetPath")
    : undefined;

  const promoteAliasesSource = await pathsAlias(resolvedPromoteTo, resolvedSource);
  if (resolvedBackup) {
    if (await pathsAlias(resolvedBackup, resolvedSource)) {
      throw new Error(
        `Refusing unsafe backupTargetPath: '${options.backupTargetPath}' aliases original sourcePath '${options.sourcePath}'.`,
      );
    }
    if (await pathsAlias(resolvedBackup, resolvedPromoteTo)) {
      throw new Error(
        `Refusing unsafe backupTargetPath: '${options.backupTargetPath}' aliases promotion target '${options.promoteTo}'.`,
      );
    }
    if (await lstatOrNull(resolvedBackup)) {
      throw new Error(
        `Refusing to overwrite existing backupTargetPath: '${options.backupTargetPath}'. Choose a new backup path.`,
      );
    }
  }

  if (promoteAliasesSource && (!options.allowOverwriteSource || !options.overwriteTarget || !resolvedBackup)) {
    throw new Error(
      "Refusing to overwrite original sourcePath without explicit allowOverwriteSource: true, overwriteTarget: true, and a distinct non-existing backupTargetPath.",
    );
  }
  if (!promoteAliasesSource && !options.overwriteTarget) {
    const exists = await lstatOrNull(resolvedPromoteTo);
    if (exists) {
      throw new Error(`Promotion target already exists: ${options.promoteTo}. Pass overwriteTarget: true or choose a new path.`);
    }
  }

  const frozen = await freezeStepEditConstraints({
    workspace,
    sourcePath: options.sourcePath,
    spec: options.spec,
    expectedSpecSha256: options.expectedSpecSha256,
  });

  const requirePermittedEnvelope = options.requirePermittedEnvelope !== false;
  const includeCompare = options.includeCompare !== false;
  const attempts: StepAcceptAttemptRecord[] = [];
  const previousCandidateSha256s: string[] = [];
  let lastFeedback: StepFailureFeedback[] = [];
  let finalStopReason: string | undefined;

  const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-accept-"));
  const wsStageDir = await fs.mkdtemp(path.join(workspace, ".agentscad-accept-stage-"));
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      options.signal?.throwIfAborted();

      const proposal = await options.produceCandidate({
        attempt,
        maxAttempts,
        sourcePath: frozen.sourcePath,
        frozen,
        previousAttempts: attempts,
        feedback: lastFeedback,
      });

      if (!proposal) {
        finalStopReason = `Candidate producer stopped before attempt ${attempt}.`;
        break;
      }

      // Guard against producer mutating/weakening the frozen spec.
      if (proposal.proposedSpec !== undefined) {
        const proposedDigest = specDigest(proposal.proposedSpec);
        if (proposedDigest !== frozen.confirmedSpecSha256) {
          const fb = syntheticFeedback(
            "binding:confirmedSpec",
            "FAIL",
            "CONFIRMED_SPEC_MUTATED",
            `Candidate producer attempted to alter frozen confirmed spec (expected ${frozen.confirmedSpecSha256}, proposed ${proposedDigest}).`,
            false,
          );
          attempts.push({
            attempt,
            candidatePath: proposal.candidatePath,
            candidateSha256: "",
            verifyStatus: "REFUSED",
            evidence: [],
            blockingChecks: [fb],
            nonRetryable: true,
            stopReason: fb.reason,
            promoted: false,
            llmCalls: 0,
          });
          lastFeedback = [fb];
          finalStopReason = fb.reason;
          break;
        }
      }

      // Snapshot candidate into an immutable staging copy inside the workspace so
      // verification and promotion operate on the exact same verified bytes.
      const resolvedCandidate = await ensureInsideWorkspace(ctx, proposal.candidatePath, "candidatePath");
      if (resolvedBackup && await pathsAlias(resolvedBackup, resolvedCandidate)) {
        const fb = syntheticFeedback(
          "binding:backupTargetPath",
          "FAIL",
          "UNSAFE_BACKUP_PATH",
          `Refusing candidate: backupTargetPath '${options.backupTargetPath}' aliases candidatePath '${proposal.candidatePath}'.`,
          false,
        );
        attempts.push({
          attempt,
          candidatePath: proposal.candidatePath,
          candidateSha256: "",
          verifyStatus: "REFUSED",
          evidence: [],
          blockingChecks: [fb],
          nonRetryable: true,
          stopReason: fb.reason,
          promoted: false,
          llmCalls: 0,
        });
        lastFeedback = [fb];
        finalStopReason = fb.reason;
        break;
      }
      const { bytes: candidateBytes, sha256: candidateSha256 } = await readRegularFileHash(resolvedCandidate);
      const stagedRelative = path.join(path.basename(wsStageDir), `attempt-${attempt}.step`);
      const stagedPath = path.join(workspace, stagedRelative);
      await fs.writeFile(stagedPath, candidateBytes, { flag: "wx" });

      // Copy a private backup in temp dir solely for double-checking digest on promote.
      const backupCopy = path.join(stagingDir, `attempt-${attempt}.step`);
      await fs.writeFile(backupCopy, candidateBytes, { flag: "wx" });
      if (resolvedBackup && (await pathsAlias(resolvedBackup, stagedPath) || await pathsAlias(resolvedBackup, backupCopy))) {
        throw new Error("Refusing backup: backupTargetPath aliases staging path.");
      }

      const lineage = checkRetryLineage(
        {
          attempt,
          maxAttempts,
          previousCandidateSha256s,
          confirmedSpecSha256: frozen.confirmedSpecSha256,
          parentCandidateSha256: previousCandidateSha256s.at(-1),
        },
        frozen.confirmedSpecSha256,
        candidateSha256,
      );
      if (!lineage.ok) {
        const code = lineage.specHashMismatch
          ? "CONFIRMED_SPEC_MUTATED"
          : lineage.duplicateCandidate
            ? "DUPLICATE_CANDIDATE_HASH"
            : "RETRY_BUDGET_EXHAUSTED";
        const fb = syntheticFeedback(
          "lineage:retry",
          "FAIL",
          code,
          lineage.reason ?? "Retry lineage check refused candidate.",
          false,
        );
        attempts.push({
          attempt,
          candidatePath: proposal.candidatePath,
          candidateSha256,
          verifyStatus: "REFUSED",
          evidence: [],
          blockingChecks: [fb],
          nonRetryable: true,
          stopReason: fb.reason,
          promoted: false,
          llmCalls: 0,
        });
        lastFeedback = [fb];
        finalStopReason = fb.reason;
        break;
      }

      previousCandidateSha256s.push(candidateSha256);

      // Optional read-only comparison observations.
      let compareSummary: StepAcceptAttemptRecord["compareSummary"];
      if (includeCompare) {
        const compareOutcome = await stepCompareHandler(
          { sourcePath: frozen.sourcePath, candidatePath: stagedRelative },
          ctx,
        );
        const cmpResult = (compareOutcome.result ?? {}) as Record<string, unknown>;
        const mat = cmpResult.materialDiff as Record<string, unknown> | undefined;
        compareSummary = {
          extentsDeltaMm: cmpResult.extentsDeltaMm,
          volumeDeltaMm3: cmpResult.volumeDeltaMm3,
          materialDiffStatus: mat?.status,
        };
      }

      // Independent standalone verification with immutable frozen spec and zero model trust.
      const verifyInput: OperationInput<"step.verify"> = {
        sourcePath: frozen.sourcePath,
        candidatePath: stagedRelative,
        spec: frozen.spec,
        retryContext: {
          attempt,
          maxAttempts,
          confirmedSpecSha256: frozen.confirmedSpecSha256,
          previousCandidateSha256s: previousCandidateSha256s.slice(0, -1),
          parentCandidateSha256: previousCandidateSha256s.at(-2),
        },
      };
      const verifyOutcome = await stepVerifyHandler(verifyInput, ctx);

      // Fail closed if staged candidate or private copy mutated during verification.
      const [stagedAfter, backupCopyAfter] = await Promise.all([
        readRegularFileHash(stagedPath),
        readRegularFileHash(backupCopy),
      ]);
      if (stagedAfter.sha256 !== candidateSha256 || backupCopyAfter.sha256 !== candidateSha256) {
        const fb = syntheticFeedback(
          "binding:stagedCandidate",
          "ERROR",
          "CANDIDATE_HASH_MISMATCH",
          "Staged candidate STEP mutated during verification; refusing to promote.",
          false,
        );
        attempts.push({
          attempt,
          candidatePath: proposal.candidatePath,
          candidateSha256,
          compareSummary,
          verifyStatus: "REFUSED",
          evidence: verifyOutcome.evidence ?? [],
          blockingChecks: [fb],
          nonRetryable: true,
          stopReason: fb.reason,
          promoted: false,
          llmCalls: 0,
        });
        lastFeedback = [fb];
        finalStopReason = fb.reason;
        break;
      }

      if (verifyOutcome.status === "FAILED") {
        const firstErr = verifyOutcome.errors?.[0];
        const reasonCode = typeof firstErr?.details?.reasonCode === "string"
          ? firstErr.details.reasonCode
          : firstErr?.code ?? "CHECKER_FAILED";
        const fb = syntheticFeedback(
          "verify:runtime",
          "ERROR",
          reasonCode,
          firstErr?.message ?? "Standalone STEP verification failed.",
          false,
        );
        attempts.push({
          attempt,
          candidatePath: proposal.candidatePath,
          candidateSha256,
          compareSummary,
          verifyStatus: "ERROR",
          evidence: verifyOutcome.evidence ?? [],
          blockingChecks: [fb],
          nonRetryable: true,
          stopReason: fb.reason,
          promoted: false,
          llmCalls: 0,
        });
        lastFeedback = [fb];
        finalStopReason = fb.reason;
        break;
      }

      const provenanceError = checkVerifyProvenance(verifyOutcome, {
        sourceSha256: frozen.sourceSha256,
        candidateSha256,
        specSha256: frozen.confirmedSpecSha256,
      });
      if (provenanceError) {
        const fb = syntheticFeedback(
          "binding:provenance",
          "ERROR",
          "PROVENANCE_MISMATCH",
          provenanceError,
          false,
        );
        attempts.push({
          attempt,
          candidatePath: proposal.candidatePath,
          candidateSha256,
          compareSummary,
          verifyStatus: "REFUSED",
          evidence: verifyOutcome.evidence ?? [],
          blockingChecks: [fb],
          nonRetryable: true,
          stopReason: fb.reason,
          promoted: false,
          llmCalls: 0,
        });
        lastFeedback = [fb];
        finalStopReason = fb.reason;
        break;
      }

      const gate = evaluatePromotionGate(
        verifyOutcome.evidence ?? [],
        verifyOutcome.status === "CLARIFICATION_REQUIRED",
        { requirePermittedEnvelope },
      );

      if (gate.status === "PASS") {
        options.signal?.throwIfAborted();
        // Re-verify immutable source AND staged candidate bytes immediately before promotion.
        const currentSource = await readRegularFileHash(resolvedSource);
        if (currentSource.sha256 !== frozen.sourceSha256) {
          const fb = syntheticFeedback(
            "binding:sourceSha256",
            "FAIL",
            "SOURCE_HASH_MISMATCH",
            "Original source STEP changed during verification; refusing to promote candidate.",
            false,
          );
          attempts.push({
            attempt,
            candidatePath: proposal.candidatePath,
            candidateSha256,
            compareSummary,
            verifyStatus: "REFUSED",
            evidence: verifyOutcome.evidence ?? [],
            blockingChecks: [fb],
            nonRetryable: true,
            stopReason: fb.reason,
            promoted: false,
            llmCalls: 0,
          });
          return {
            version: STEP_ACCEPT_VERSION,
            checkerVersion: STEP_CHECKER_VERSION,
            status: "ERROR",
            promoted: false,
            acceptedOriginalPreserved: false,
            sourcePath: frozen.sourcePath,
            sourceSha256: frozen.sourceSha256,
            confirmedSpecSha256: frozen.confirmedSpecSha256,
            nominalGeometryStatus: "ERROR",
            preservationCoverage: gate.preservationCoverage,
            manufacturingCertification: "NOT_RUN",
            physicalFunctionCertification: "NOT_RUN",
            reviewRequired: true,
            stopReason: fb.reason,
            blockingChecks: [fb],
            attempts,
            totalLlmCalls: 0,
          };
        }

        const verifiedStaged = await readRegularFileHash(stagedPath);
        const verifiedBytes = await readRegularFileHash(backupCopy);
        if (verifiedStaged.sha256 !== candidateSha256 || verifiedBytes.sha256 !== candidateSha256) {
          throw new Error("Staged candidate bytes changed prior to atomic promotion.");
        }

        const promotedInfo = await atomicWriteFile(resolvedPromoteTo, verifiedStaged.bytes, {
          overwrite: Boolean(options.overwriteTarget),
          expectedTargetSha256: promoteAliasesSource ? frozen.sourceSha256 : undefined,
          backupPath: resolvedBackup,
          signal: options.signal,
        });

        // Prove promoted target AND original preservation directly from disk after promotion.
        const promotedOnDisk = await readRegularFileHash(resolvedPromoteTo);
        if (promotedOnDisk.sha256 !== candidateSha256) {
          throw new Error(
            `Post-promotion target digest mismatch: expected ${candidateSha256}, observed ${promotedOnDisk.sha256}.`,
          );
        }
        if (promotedInfo.backupPath && promotedInfo.backupSha256) {
          const backupOk = await verifyOriginalOnDisk(
            promotedInfo.backupPath,
            promotedInfo.backupSha256,
            resolvedPromoteTo,
          );
          if (!backupOk) {
            throw new Error(
              "Post-promotion backup verification failed: backup digest or inode mismatch.",
            );
          }
        }
        const preservedPath = promoteAliasesSource ? promotedInfo.backupPath : resolvedSource;
        const originalPreserved = Boolean(
          preservedPath && await verifyOriginalOnDisk(preservedPath, frozen.sourceSha256, resolvedPromoteTo),
        );
        if (!originalPreserved) {
          throw new Error(
            "Post-promotion original preservation check failed: backup or source digest/inode mismatch.",
          );
        }

        const warnings: string[] = [];
        if (gate.envelopeOptOut || gate.preservationCoverage !== "full-envelope-checked") {
          warnings.push(
            "Global non-target material preservation was NOT verified (incomplete-declared-checks-only).",
          );
        }

        attempts.push({
          attempt,
          candidatePath: proposal.candidatePath,
          candidateSha256,
          compareSummary,
          verifyStatus: "PASS",
          evidence: verifyOutcome.evidence ?? [],
          blockingChecks: [],
          nonRetryable: false,
          promoted: true,
          llmCalls: 0,
        });

        return {
          version: STEP_ACCEPT_VERSION,
          checkerVersion: STEP_CHECKER_VERSION,
          status: "ACCEPTED",
          promoted: true,
          promotedPath: await workspaceRelative(ctx, resolvedPromoteTo),
          promotedSha256: candidateSha256,
          ...(promotedInfo.backupPath
            ? { backupPath: await workspaceRelative(ctx, promotedInfo.backupPath) }
            : {}),
          acceptedOriginalPreserved: originalPreserved,
          sourcePath: frozen.sourcePath,
          sourceSha256: frozen.sourceSha256,
          confirmedSpecSha256: frozen.confirmedSpecSha256,
          nominalGeometryStatus: "PASS",
          preservationCoverage: gate.preservationCoverage,
          ...(gate.envelopeOptOut ? { envelopeOptOut: true } : {}),
          ...(warnings.length ? { warnings } : {}),
          manufacturingCertification: "NOT_RUN",
          physicalFunctionCertification: "NOT_RUN",
          reviewRequired: false,
          blockingChecks: [],
          attempts,
          totalLlmCalls: 0,
        };
      }

      attempts.push({
        attempt,
        candidatePath: proposal.candidatePath,
        candidateSha256,
        compareSummary,
        verifyStatus: gate.status,
        evidence: verifyOutcome.evidence ?? [],
        blockingChecks: gate.blockingChecks,
        nonRetryable: gate.nonRetryable,
        stopReason: gate.nonRetryable ? gate.blockingChecks[0]?.reason : undefined,
        promoted: false,
        llmCalls: 0,
      });
      lastFeedback = gate.blockingChecks;

      if (gate.nonRetryable) {
        finalStopReason = gate.blockingChecks[0]?.reason ?? "Non-retryable verification failure.";
        break;
      }
      if (attempt === maxAttempts) {
        finalStopReason = `Retry budget exhausted after ${maxAttempts} attempt(s).`;
      }
    }

    const last = attempts.at(-1);
    const hasFail = last?.blockingChecks.some((c) => c.status === "FAIL") ?? false;
    const hasError = last?.blockingChecks.some((c) => c.status === "ERROR") ?? false;
    const hasAmbiguous = last?.verifyStatus === "CLARIFICATION_REQUIRED"
      || (last?.blockingChecks.some((c) => c.reasonCode === "AMBIGUOUS_TARGET") ?? false);

    const status: StepVerifyAcceptResult["status"] = hasAmbiguous
      ? "CLARIFICATION_REQUIRED"
      : hasError
        ? "ERROR"
        : hasFail
          ? "REJECTED"
          : "REVIEW_REQUIRED";

    const nominalGeometryStatus: StepVerifyAcceptResult["nominalGeometryStatus"] = hasFail
      ? "FAIL"
      : hasError
        ? "ERROR"
        : "NOT_RUN";

    const sourceStillPreserved = await verifyOriginalOnDisk(resolvedSource, frozen.sourceSha256);

    return {
      version: STEP_ACCEPT_VERSION,
      checkerVersion: STEP_CHECKER_VERSION,
      status,
      promoted: false,
      acceptedOriginalPreserved: sourceStillPreserved,
      sourcePath: frozen.sourcePath,
      sourceSha256: frozen.sourceSha256,
      confirmedSpecSha256: frozen.confirmedSpecSha256,
      nominalGeometryStatus,
      preservationCoverage: "incomplete-declared-checks-only",
      manufacturingCertification: "NOT_RUN",
      physicalFunctionCertification: "NOT_RUN",
      reviewRequired: true,
      stopReason: finalStopReason,
      blockingChecks: last?.blockingChecks ?? [],
      attempts,
      totalLlmCalls: 0,
    };
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(wsStageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function stepVerifyAcceptHandler(
  input: OperationInput<"step.verifyAccept">,
  ctx: OperationContext,
): Promise<OperationOutcome<StepVerifyAcceptResult>> {
  const rawSpec = input.spec ?? await readHostJson(input.specPath!, ctx);
  const candidates = input.candidatePaths;
  const result = await runStepVerifyAcceptLoop({
    workspace: ctx.workspace,
    sourcePath: input.sourcePath,
    promoteTo: input.promoteTo,
    spec: rawSpec,
    expectedSpecSha256: input.expectedSpecSha256,
    backupTargetPath: input.backupTargetPath,
    overwriteTarget: input.overwriteTarget,
    allowOverwriteSource: input.allowOverwriteSource,
    maxAttempts: Math.min(input.maxAttempts ?? candidates.length, candidates.length, MAX_ACCEPT_ATTEMPTS),
    includeCompare: input.includeCompare,
    requirePermittedEnvelope: input.requirePermittedEnvelope,
    signal: ctx.signal,
    timeoutMs: ctx.timeoutMs,
    env: ctx.env as NodeJS.ProcessEnv | undefined,
    produceCandidate: async ({ attempt }) => {
      const candidatePath = candidates[attempt - 1];
      return candidatePath ? { candidatePath } : null;
    },
  });
  const lastAttempt = result.attempts.at(-1);
  return {
    status: result.status === "CLARIFICATION_REQUIRED" ? "CLARIFICATION_REQUIRED" : "COMPLETED",
    result,
    evidence: lastAttempt?.evidence ?? [],
    backend: "native",
    llmCalls: 0,
    ...(result.promoted && result.promotedPath
      ? { artifacts: [{ type: "accepted-step", path: result.promotedPath, sha256: result.promotedSha256, contentType: "model/step" }] }
      : {}),
  };
}
