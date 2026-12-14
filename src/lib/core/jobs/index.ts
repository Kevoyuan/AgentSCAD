import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Prisma } from "@prisma/client";
import {
  AGENTSCAD_SCHEMA_VERSION,
  AgentScadError,
  evidenceStatusFromValidation,
  type EvidenceEntry,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { assertTargetsWritable } from "@/lib/core/workspace/files";
import { workspaceRelative } from "@/lib/core/workspace/paths";
import { headlessOwner, loadDb, parseJsonColumn, requireJob } from "./access";

/**
 * Managed jobs, versions, outcomes and evidence.
 *
 * Every handler here is database-backed and loads Prisma through `loadDb`, so
 * no direct operation can reach this module. Nothing in this file reimplements
 * pipeline logic: the web routes and these handlers call the same library
 * functions (`appendLog`, `updateJobParameters`, `executeCadJob`,
 * `recordJobOutcome`, `trackVersion`).
 */

const CANCELABLE_STATES = ["NEW", "SCAD_GENERATED", "RENDERED", "VALIDATED", "DEBUGGING", "REPAIRING"];
const EDITABLE_STATES = [
  "NEW",
  "CANCELLED",
  "DELIVERED",
  "HUMAN_REVIEW",
  "GEOMETRY_FAILED",
  "RENDER_FAILED",
  "VALIDATION_FAILED",
];
const MAX_LOG_EVENTS = 200;
const MAX_DIFF_LINES = 400;

/** Internal JobVersion rows: execution lock, assembly records and evidence stores. */
const INTERNAL_VERSION_FIELDS = [
  "__execution_lock",
  "assembly_spec",
  "assembly_revision",
  "assembly_evidence_replay_archive",
  "slider_crank_pending",
  "slider_crank_pending_replay",
  "slider_crank_evidence",
  "slider_crank_evidence_replay",
  "tool_access_evidence",
  "tool_access_mesh",
  "gear_evidence",
  "gear_mesh",
];

function internalFields(): string[] {
  return INTERNAL_VERSION_FIELDS;
}

function publicJob<T extends object>(job: T): T {
  const { browserSessionId: _owner, ...rest } = job as T & { browserSessionId?: string | null };
  const renderLog = (job as { renderLog?: string | null }).renderLog;
  if (!renderLog) return rest as T;
  try {
    const parsed = JSON.parse(renderLog) as Record<string, unknown>;
    delete parsed.artifact_pathnames;
    return { ...rest, renderLog: JSON.stringify(parsed) } as T;
  } catch {
    return rest as T;
  }
}

interface LogEvent {
  timestamp?: string;
  event?: string;
  message?: string;
  [key: string]: unknown;
}

function logEvents(raw: string | null | undefined, limit = MAX_LOG_EVENTS): LogEvent[] {
  const parsed = parseJsonColumn<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.slice(-limit) as LogEvent[];
}

export interface JobSummary {
  id: string;
  state: string;
  inputRequest: string;
  modelId: string | null;
  partFamily: string | null;
  retryCount: number;
  maxRetries: number;
  repairRound: number;
  llmCallCount: number;
  hasScadSource: boolean;
  stlPath: string | null;
  pngPath: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

function summarize(job: {
  id: string;
  state: string;
  inputRequest: string;
  modelId: string | null;
  partFamily: string | null;
  retryCount: number;
  maxRetries: number;
  repairRound: number;
  llmCallCount: number;
  scadSource: string | null;
  stlPath: string | null;
  pngPath: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}): JobSummary {
  return {
    id: job.id,
    state: job.state,
    inputRequest: job.inputRequest,
    modelId: job.modelId,
    partFamily: job.partFamily,
    retryCount: job.retryCount,
    maxRetries: job.maxRetries,
    repairRound: job.repairRound,
    llmCallCount: job.llmCallCount,
    hasScadSource: Boolean(job.scadSource),
    stlPath: job.stlPath,
    pngPath: job.pngPath,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    completedAt: job.completedAt ? job.completedAt.toISOString() : null,
  };
}

// ---------------------------------------------------------------- job.create

export interface JobCreateResult {
  job: JobSummary;
  owner: string;
  requestedModel: string;
  requestedProvider: string | null;
  requestedReasoningEffort: string | null;
  maxRepairs: number;
  noWeb: boolean;
  notes: string[];
}

export async function jobCreateHandler(
  input: OperationInput<"job.create">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobCreateResult>> {
  const db = await loadDb();
  const owner = headlessOwner(ctx);
  const request = input.request.trim();
  const { resolveModelSelection } = await import("./model-selection");
  const selection = await resolveModelSelection({
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.provider === undefined ? {} : { provider: input.provider }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  });
  const modelId = selection.modelId;
  const maxRepairs = input.maxRepairs ?? 3;
  const noWeb = input.noWeb === true;

  const created = await db.job.create({
    data: {
      browserSessionId: owner,
      inputRequest: request,
      modelId,
      state: "NEW",
      maxRetries: maxRepairs,
      executionLogs: JSON.stringify([
        {
          timestamp: new Date().toISOString(),
          event: "JOB_CREATED",
          message:
            "Job created by a headless caller: " +
            request.slice(0, 100) +
            " (model: " +
            modelId +
            ")",
          modelId,
          maxRepairs,
          noWeb,
          ...(selection.providerId ? { provider: selection.providerId } : {}),
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
          owner,
        },
      ]),
    },
  });

  return {
    result: {
      job: summarize(created),
      owner,
      requestedModel: modelId,
      requestedProvider: selection.providerId,
      requestedReasoningEffort: selection.reasoningEffort,
      maxRepairs,
      noWeb,
      notes: [
        "Creating a job does not call a model. Pass source to job.process for local execution.",
        "maxRepairs is the job's own repair budget: job.process and job.repair both stop at it.",
        ...(noWeb ? ["noWeb is recorded on the job: both research paths (the pre-intake stage and the combined-turn research tool) are disabled for every run of this job."] : []),
        ...selection.notes,
      ],
    },
    backend: "none",
  };
}

// ------------------------------------------------------------------- job.get

export interface JobGetResult {
  job: JobSummary;
  scadSource: string | null;
  parameterSchema: unknown;
  parameterValues: unknown;
  validationResults: unknown;
  notes: string | null;
  executionProgress: unknown;
}

export async function jobGetHandler(
  input: OperationInput<"job.get">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobGetResult>> {
  const db = await loadDb();
  const { recoverStaleJobExecution, readExecutionProgress } = await import(
    "@/lib/pipeline/job-execution"
  );
  const found = await requireJob(db, ctx, input.jobId, "job");
  const job = await recoverStaleJobExecution(found);
  return {
    result: {
      job: summarize(job),
      scadSource: job.scadSource,
      parameterSchema: parseJsonColumn<unknown>(job.parameterSchema, null),
      parameterValues: parseJsonColumn<unknown>(job.parameterValues, null),
      validationResults: parseJsonColumn<unknown>(job.validationResults, null),
      notes: job.notes,
      executionProgress: await readExecutionProgress(job),
    },
    backend: "none",
  };
}

// ------------------------------------------------------------------ job.list

export interface JobListResult {
  jobs: JobSummary[];
  count: number;
  owner: string;
}

export async function jobListHandler(
  input: OperationInput<"job.list">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobListResult>> {
  const db = await loadDb();
  const owner = headlessOwner(ctx);
  const limit = input.limit ?? 50;
  const where = {
    browserSessionId: owner,
    ...(input.state ? { state: input.state } : {}),
  };
  const [jobs, count] = await Promise.all([
    db.job.findMany({ where, orderBy: { createdAt: "desc" }, take: limit }),
    db.job.count({ where }),
  ]);
  return { result: { jobs: jobs.map(summarize), count, owner }, backend: "none" };
}

// ---------------------------------------------------------------- job.cancel

export interface JobCancelResult {
  job: JobSummary;
  cancelled: true;
}

export async function jobCancelHandler(
  input: OperationInput<"job.cancel">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobCancelResult>> {
  const db = await loadDb();
  const { appendLog } = await import("@/lib/stores/job-store");
  const job = await requireJob(db, ctx, input.jobId, "job");
  if (!CANCELABLE_STATES.includes(job.state)) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "job",
      message: "This job is not running, so there is nothing to cancel.",
      recoverable: true,
      details: { state: job.state },
    });
  }
  const updated = await db.job.updateMany({
    where: {
      id: job.id,
      browserSessionId: headlessOwner(ctx),
      state: { in: CANCELABLE_STATES },
    },
    data: {
      state: "CANCELLED",
      completedAt: new Date(),
      executionLogs: appendLog(
        job.executionLogs,
        "CANCELLED",
        "Stopped by a headless caller before the part was finished.",
      ),
    },
  });
  if (updated.count !== 1) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "job",
      message: "The job state changed before the cancellation was applied.",
      recoverable: true,
    });
  }
  const after = await db.job.findUniqueOrThrow({ where: { id: job.id } });
  return { result: { job: summarize(after), cancelled: true }, backend: "none" };
}

// ------------------------------------------------------------------ job.logs

export interface JobLogsResult {
  jobId: string;
  state: string;
  events: LogEvent[];
  repairHistory: unknown[];
  truncated: boolean;
}

export async function jobLogsHandler(
  input: OperationInput<"job.logs">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobLogsResult>> {
  const db = await loadDb();
  const job = await requireJob(db, ctx, input.jobId, "job");
  const limit = input.limit ?? MAX_LOG_EVENTS;
  const all = logEvents(job.executionLogs, Number.MAX_SAFE_INTEGER);
  const events = all.slice(-limit);
  const repairHistory = parseJsonColumn<unknown[]>(job.repairHistory, []);
  return {
    result: {
      jobId: job.id,
      state: job.state,
      events,
      repairHistory: Array.isArray(repairHistory) ? repairHistory : [],
      truncated: events.length < all.length,
    },
    backend: "none",
  };
}

// ------------------------------------------------------------- job.artifacts

export interface JobArtifactEntry {
  type: "scad" | "stl" | "png";
  available: boolean;
  path: string | null;
  bytes: number | null;
  sha256: string | null;
  note?: string;
}

export interface JobArtifactsResult {
  jobId: string;
  state: string;
  artifacts: JobArtifactEntry[];
}

async function localArtifact(
  ctx: OperationContext,
  type: "stl" | "png",
  stored: string | null,
): Promise<JobArtifactEntry> {
  if (!stored) return { type, available: false, path: null, bytes: null, sha256: null };
  const absolute = path.resolve(ctx.workspace, stored);
  try {
    const buffer = await fs.readFile(absolute);
    return {
      type,
      available: true,
      path: await workspaceRelative(ctx, absolute),
      bytes: buffer.length,
      sha256: createHash("sha256").update(buffer).digest("hex"),
    };
  } catch {
    return {
      type,
      available: false,
      path: stored,
      bytes: null,
      sha256: null,
      note: "The stored path does not resolve to a readable file inside this workspace.",
    };
  }
}

export async function jobArtifactsHandler(
  input: OperationInput<"job.artifacts">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobArtifactsResult>> {
  const db = await loadDb();
  const job = await requireJob(db, ctx, input.jobId, "job");
  const entries: JobArtifactEntry[] = [];
  if (!input.type || input.type === "scad") {
    entries.push(
      job.scadSource
        ? {
            type: "scad",
            available: true,
            path: null,
            bytes: Buffer.byteLength(job.scadSource, "utf8"),
            sha256: createHash("sha256").update(job.scadSource).digest("hex"),
            note: "Source is stored in the job record; read it with job.get.",
          }
        : { type: "scad", available: false, path: null, bytes: null, sha256: null },
    );
  }
  if (!input.type || input.type === "stl") entries.push(await localArtifact(ctx, "stl", job.stlPath));
  if (!input.type || input.type === "png") entries.push(await localArtifact(ctx, "png", job.pngPath));
  return { result: { jobId: job.id, state: job.state, artifacts: entries }, backend: "none" };
}

// ---------------------------------------------------------------- job.events

export interface JobEventsResult {
  jobId: string;
  state: string;
  progress: unknown;
  recentEvents: LogEvent[];
  note: string;
}

export async function jobEventsHandler(
  input: OperationInput<"job.events">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobEventsResult>> {
  const db = await loadDb();
  const { readExecutionProgress } = await import("@/lib/pipeline/job-execution");
  const job = await requireJob(db, ctx, input.jobId, "job");
  return {
    result: {
      jobId: job.id,
      state: job.state,
      progress: await readExecutionProgress(job),
      recentEvents: logEvents(job.executionLogs, 50),
      note:
        "This is a snapshot of the execution state and the most recent log events, not a live stream. " +
        "Run job.process with onProgress to follow a run.",
    },
    backend: "none",
  };
}

// --------------------------------------------------------------- job.process

export interface JobProcessResult {
  jobId: string;
  state: string;
  events: LogEvent[];
  llmCalls: number;
}

export async function jobProcessHandler(
  input: OperationInput<"job.process">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobProcessResult>> {
  const db = await loadDb();
  const executionModule = await import("@/lib/pipeline/job-execution");
  const { canProcessJobState, executeCadJob, processableJobStatesMessage } = await import(
    "@/lib/pipeline/execute-cad-job"
  );

  const found = await requireJob(db, ctx, input.jobId, "job");
  const job = await executionModule.recoverStaleJobExecution(found);

  if (job.state === "HUMAN_REVIEW" && job.generationPath === "intent_clarification") {
    throw new AgentScadError({
      code: "CLARIFICATION_REQUIRED",
      stage: "job",
      message: "This job is paused for an intent clarification and cannot be processed yet.",
      recoverable: true,
      suggestions: ["Resolve the clarification in the web workspace, or create a job with a more specific request."],
    });
  }
  if (!canProcessJobState(job.state)) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "job",
      message:
        "Job cannot be processed in state " +
        job.state +
        ". It must be in one of: " +
        processableJobStatesMessage() +
        ".",
      recoverable: true,
      details: { state: job.state },
    });
  }

  if (input.source || input.sourcePath) {
    const { applyHostRevision } = await import("./host");
    const updated = await applyHostRevision(job, input, ctx);
    if (updated) return {
      result: { jobId: updated.id, state: updated.state, events: [], llmCalls: 0 },
      llmCalls: 0, warnings: ["Host source rebuilt locally. Inspect the new artifacts and validation results."],
    };
  }
  const events: LogEvent[] = [];
  const send = (payload: Record<string, unknown>): void => {
    events.push(payload as LogEvent);
    ctx.onProgress?.({
      operation: "job.process",
      stage: String(payload.step ?? "job"),
      message: String(payload.message ?? payload.step ?? ""),
      timestamp: new Date().toISOString(),
      data: payload,
    });
  };

  const execution = await executionModule.claimJobExecution(job, "DEBUGGING");
  try {
    await executeCadJob(job.id, send, execution);
  } finally {
    await execution.release();
  }

  const after = await db.job.findUniqueOrThrow({ where: { id: job.id } });
  const llmCalls = after.llmCallCount;
  const failure = events.find((event) => event.step === "error");
  return {
    result: { jobId: after.id, state: after.state, events: events.slice(-MAX_LOG_EVENTS), llmCalls },
    backend: "none",
    llmCalls,
    ...(failure
      ? {
          status: "FAILED" as const,
          errors: [
            {
              code: "MODEL_REQUEST_FAILED" as const,
              stage: "job" as const,
              message: String(failure.message ?? "Processing failed."),
              recoverable: true,
            },
          ],
        }
      : {}),
  };
}

// ------------------------------------------------------------------ job.edit

export interface JobEditResult {
  job: JobSummary;
  updatedParameters: string[];
  recheck: boolean;
}

export async function jobEditHandler(
  input: OperationInput<"job.edit">,
  ctx: OperationContext,
): Promise<OperationOutcome<JobEditResult>> {
  if (!input.parameters) {
    throw new AgentScadError({
      code: "NOT_IMPLEMENTED",
      stage: "job",
      message: "A natural-language edit needs the managed agent pipeline; job.edit applies parameter values.",
      recoverable: true,
      suggestions: ["Pass parameters, or use job.process to re-run the managed agent."],
    });
  }
  const db = await loadDb();
  const { updateJobParameters, ParameterValidationError } = await import(
    "@/lib/pipeline/update-job-parameters"
  );
  const job = await requireJob(db, ctx, input.jobId, "job");
  if (input.recheck && (Object.keys(input.parameters).length > 0 || !job.scadSource)) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "job",
      message: "A recheck needs existing source and no parameter edits.",
      recoverable: true,
    });
  }
  if (!EDITABLE_STATES.includes(job.state)) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "job",
      message: "Job cannot be edited in state " + job.state + ".",
      recoverable: true,
      details: { state: job.state },
    });
  }
  try {
    const updated = await updateJobParameters(job, input.parameters, input.recheck === true);
    return {
      result: {
        job: summarize(updated.job),
        updatedParameters: Object.keys(input.parameters),
        recheck: input.recheck === true,
      },
      backend: "none",
      warnings: ["The edit re-renders and re-validates the job; previous evidence describes the previous artifact."],
    };
  } catch (error) {
    if (error instanceof ParameterValidationError) {
      throw new AgentScadError({
        code: "PARAMETER_INVALID",
        stage: "parameters",
        message: error.message,
        recoverable: true,
        details: { validationErrors: error.validationErrors },
        cause: error,
      });
    }
    throw error;
  }
}

// ---------------------------------------------------------------- version.*

export interface VersionSummary {
  id: string;
  field: string;
  changedBy: string;
  createdAt: string;
  oldValue: string | null;
  newValue: string | null;
}

function versionSummary(row: {
  id: string;
  field: string;
  changedBy: string;
  createdAt: Date;
  oldValue: string | null;
  newValue: string | null;
}): VersionSummary {
  return {
    id: row.id,
    field: row.field,
    changedBy: row.changedBy,
    createdAt: row.createdAt.toISOString(),
    oldValue: row.oldValue,
    newValue: row.newValue,
  };
}

export interface VersionListResult {
  jobId: string;
  versions: VersionSummary[];
  count: number;
}

export async function versionListHandler(
  input: OperationInput<"version.list">,
  ctx: OperationContext,
): Promise<OperationOutcome<VersionListResult>> {
  const db = await loadDb();
  const job = await requireJob(db, ctx, input.jobId, "version");
  const where = { jobId: job.id, field: { notIn: internalFields() } };
  const [rows, count] = await Promise.all([
    db.jobVersion.findMany({ where, orderBy: { createdAt: "desc" }, take: input.limit ?? 50 }),
    db.jobVersion.count({ where }),
  ]);
  return { result: { jobId: job.id, versions: rows.map(versionSummary), count }, backend: "none" };
}

async function requireVersion(
  db: Awaited<ReturnType<typeof loadDb>>,
  ctx: OperationContext,
  jobId: string,
  versionId: string,
) {
  const job = await requireJob(db, ctx, jobId, "version");
  const row = await db.jobVersion.findFirst({
    where: { id: versionId, jobId: job.id, field: { notIn: internalFields() } },
  });
  if (!row) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "version",
      message: "No version " + versionId + " on job " + jobId + ".",
      recoverable: true,
    });
  }
  return { job, row };
}

export interface VersionGetResult {
  jobId: string;
  version: VersionSummary;
}

export async function versionGetHandler(
  input: OperationInput<"version.get">,
  ctx: OperationContext,
): Promise<OperationOutcome<VersionGetResult>> {
  const db = await loadDb();
  const { job, row } = await requireVersion(db, ctx, input.jobId, input.versionId);
  return { result: { jobId: job.id, version: versionSummary(row) }, backend: "none" };
}

export interface DiffHunk {
  type: "context" | "added" | "removed";
  line: string;
}

function lineDiff(a: string, b: string): { hunks: DiffHunk[]; truncated: boolean } {
  const left = a.split(/\r?\n/);
  const right = b.split(/\r?\n/);
  if (left.length > MAX_DIFF_LINES || right.length > MAX_DIFF_LINES) {
    return { hunks: [], truncated: true };
  }
  // Longest common subsequence over lines; both sides are bounded.
  const table: number[][] = Array.from({ length: left.length + 1 }, () =>
    new Array<number>(right.length + 1).fill(0),
  );
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i][j] = left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const hunks: DiffHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      hunks.push({ type: "context", line: left[i] });
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      hunks.push({ type: "removed", line: left[i] });
      i += 1;
    } else {
      hunks.push({ type: "added", line: right[j] });
      j += 1;
    }
  }
  while (i < left.length) {
    hunks.push({ type: "removed", line: left[i] });
    i += 1;
  }
  while (j < right.length) {
    hunks.push({ type: "added", line: right[j] });
    j += 1;
  }
  return { hunks: hunks.slice(0, 2_000), truncated: hunks.length > 2_000 };
}

export interface VersionCompareResult {
  jobId: string;
  a: VersionSummary;
  b: VersionSummary;
  sameField: boolean;
  valuesEqual: boolean;
  added: number;
  removed: number;
  diff: DiffHunk[];
  diffTruncated: boolean;
}

export async function versionCompareHandler(
  input: OperationInput<"version.compare">,
  ctx: OperationContext,
): Promise<OperationOutcome<VersionCompareResult>> {
  const db = await loadDb();
  const first = await requireVersion(db, ctx, input.jobId, input.a);
  const second = await requireVersion(db, ctx, input.jobId, input.b);
  const left = first.row.newValue ?? "";
  const right = second.row.newValue ?? "";
  const diff = lineDiff(left, right);
  return {
    result: {
      jobId: first.job.id,
      a: versionSummary(first.row),
      b: versionSummary(second.row),
      sameField: first.row.field === second.row.field,
      valuesEqual: left === right,
      added: diff.hunks.filter((hunk) => hunk.type === "added").length,
      removed: diff.hunks.filter((hunk) => hunk.type === "removed").length,
      diff: diff.hunks,
      diffTruncated: diff.truncated,
    },
    backend: "none",
  };
}

const RESTORABLE_FIELDS: Record<string, "scadSource" | "parameterValues" | "notes"> = {
  scadSource: "scadSource",
  parameterValues: "parameterValues",
  parameters: "parameterValues",
  notes: "notes",
};

export interface VersionRestoreResult {
  jobId: string;
  job: JobSummary;
  restoredField: string;
  restoredFrom: string;
  staleEvidence: true;
  note: string;
}

export async function versionRestoreHandler(
  input: OperationInput<"version.restore">,
  ctx: OperationContext,
): Promise<OperationOutcome<VersionRestoreResult>> {
  const db = await loadDb();
  const { appendLog } = await import("@/lib/stores/job-store");
  const { trackVersion } = await import("@/lib/version-tracker");
  const { job, row } = await requireVersion(db, ctx, input.jobId, input.versionId);

  const column = RESTORABLE_FIELDS[row.field];
  if (!column) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "version",
      message: "Field " + row.field + " cannot be restored.",
      recoverable: true,
      details: { restorable: Object.keys(RESTORABLE_FIELDS) },
    });
  }
  if (!EDITABLE_STATES.includes(job.state)) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "version",
      message: "Job cannot be restored in state " + job.state + ".",
      recoverable: true,
      details: { state: job.state },
    });
  }
  if (row.newValue === null) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "version",
      message: "This version records a deletion and has no content to restore.",
      recoverable: true,
    });
  }

  const current = job[column];
  await trackVersion(job.id, row.field, current, row.newValue, "agent:restore");
  const invalidated = column !== "notes";
  const data: Record<string, unknown> = { [column]: row.newValue };
  if (invalidated) {
    data.validationResults = null;
    data.validationReportJson = null;
    data.qualityScore = null;
    data.visualRepairReportJson = null;
    if (job.state === "DELIVERED") {
      data.state = "HUMAN_REVIEW";
      data.completedAt = null;
    }
  }
  const updated = await db.job.update({
    where: { id: job.id },
    data: {
      ...(data as Prisma.JobUpdateInput),
      executionLogs: appendLog(
        job.executionLogs,
        "VERSION_RESTORED",
        "Restored " + row.field + " from version " + row.id + (invalidated ? "; stored validation evidence was cleared because it no longer describes the job." : ""),
      ),
    },
  });

  return {
    result: {
      jobId: updated.id,
      job: summarize(updated),
      restoredField: row.field,
      restoredFrom: row.id,
      staleEvidence: true,
      note:
        "The restore writes a new history entry and never deletes one. Stored validation evidence was cleared; re-run job.edit or job.process to produce fresh evidence.",
    },
    backend: "none",
  };
}

// ---------------------------------------------------------------- outcome.*

export interface OutcomeResult {
  jobId: string;
  outcome: {
    id: string;
    kind: string;
    source: string;
    detail: string | null;
    artifactVersionId: string | null;
    createdAt: string;
  };
  summary: unknown;
}

async function recordDecision(
  jobId: string,
  kind: "accepted" | "rejected",
  detail: string | undefined,
  ctx: OperationContext,
): Promise<OperationOutcome<OutcomeResult>> {
  const db = await loadDb();
  const { listJobOutcomes, recordJobOutcome, summarizeJobOutcomes, JOB_OUTCOME_MAX_LIMIT } =
    await import("@/lib/outcome/job-outcome");
  const { latestArtifactVersionId } = await import("@/lib/artifacts/artifact-version");
  await requireJob(db, ctx, jobId, "outcome");

  const outcome = await recordJobOutcome({
    jobId,
    kind,
    source: "user",
    detail: { ...(detail === undefined ? {} : { detail }), recordedBy: "external-agent" },
  });
  const outcomes = await listJobOutcomes(jobId, JOB_OUTCOME_MAX_LIMIT);
  return {
    result: {
      jobId,
      outcome: {
        id: outcome.id,
        kind: outcome.kind,
        source: outcome.source,
        detail: outcome.detail,
        artifactVersionId: outcome.artifactVersionId,
        createdAt: outcome.createdAt.toISOString(),
      },
      summary: summarizeJobOutcomes(outcomes, await latestArtifactVersionId(jobId)),
    },
    backend: "none",
    warnings: [
      "The ledger records who made the decision: this entry was written by an external agent on an explicit instruction.",
    ],
  };
}

export async function outcomeAcceptHandler(
  input: OperationInput<"outcome.accept">,
  ctx: OperationContext,
): Promise<OperationOutcome<OutcomeResult>> {
  return recordDecision(input.jobId, "accepted", input.detail, ctx);
}

export async function outcomeRejectHandler(
  input: OperationInput<"outcome.reject">,
  ctx: OperationContext,
): Promise<OperationOutcome<OutcomeResult>> {
  return recordDecision(input.jobId, "rejected", input.detail, ctx);
}

// --------------------------------------------------------------- evidence.*

function evidenceFromValidation(
  validationResults: unknown,
  jobId: string,
  state: string,
): EvidenceEntry[] {
  if (!Array.isArray(validationResults)) return [];
  return validationResults.map((raw, index) => {
    const row = (raw ?? {}) as Record<string, unknown>;
    const id = typeof row.rule_id === "string" ? row.rule_id : "validation:" + index;
    const status =
      typeof row.status === "string"
        ? evidenceStatusFromValidation(row.status)
        : row.passed === true
          ? "PASS"
          : row.passed === false
            ? "FAIL"
            : "NOT_RUN";
    return {
      id,
      ...(typeof row.level === "string" ? { layer: row.level } : {}),
      status,
      ...(typeof row.message === "string" ? { reason: row.message } : {}),
      scope:
        "Stored validation result of job " +
        jobId +
        " in state " +
        state +
        ". It describes the artifact that was current when it was written.",
      ...(typeof row.rule_name === "string" ? { details: { ruleName: row.rule_name } } : {}),
    } satisfies EvidenceEntry;
  });
}

export interface EvidenceGetResult {
  jobId: string;
  state: string;
  evidence: EvidenceEntry[];
  validationReport: unknown;
  outcomes: unknown;
  artifactVersions: Array<{
    id: string;
    scadHash: string;
    createdAt: string;
  }>;
  stale: boolean;
  notes: string[];
}

async function collectEvidence(jobId: string, ctx: OperationContext) {
  const db = await loadDb();
  const { listJobOutcomes, summarizeJobOutcomes } = await import("@/lib/outcome/job-outcome");
  const { latestArtifactVersionId } = await import("@/lib/artifacts/artifact-version");
  const job = await requireJob(db, ctx, jobId, "evidence");
  const validationResults = parseJsonColumn<unknown>(job.validationResults, null);
  const evidence = evidenceFromValidation(validationResults, job.id, job.state);
  const artifactVersions = await db.jobArtifactVersion.findMany({
    where: { jobId: job.id },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, scadHash: true, createdAt: true },
  });
  const currentScadHash = job.scadSource
    ? createHash("sha256").update(job.scadSource).digest("hex")
    : null;
  const latest = artifactVersions[0];
  const stale = Boolean(
    evidence.length > 0 && latest && currentScadHash && latest.scadHash !== currentScadHash,
  );
  const outcomes = await listJobOutcomes(job.id);
  return {
    job,
    evidence: evidence.map((entry) => (stale ? { ...entry, stale: true } : entry)),
    validationReport: parseJsonColumn<unknown>(job.validationReportJson, null),
    outcomes: {
      events: outcomes,
      summary: summarizeJobOutcomes(outcomes, await latestArtifactVersionId(job.id)),
    },
    artifactVersions: artifactVersions.map((row) => ({
      id: row.id,
      scadHash: row.scadHash,
      createdAt: row.createdAt.toISOString(),
    })),
    stale,
  };
}

export async function evidenceGetHandler(
  input: OperationInput<"evidence.get">,
  ctx: OperationContext,
): Promise<OperationOutcome<EvidenceGetResult>> {
  const collected = await collectEvidence(input.jobId, ctx);
  const notes = [
    "Acceptance is a separate fact from delivery: read the outcome ledger, not the job state.",
    "A job without stored validation results reports no evidence rows; nothing is inferred.",
  ];
  if (collected.stale) {
    notes.push("The stored evidence describes an older source revision and is marked stale.");
  }
  return {
    result: {
      jobId: collected.job.id,
      state: collected.job.state,
      evidence: collected.evidence,
      validationReport: collected.validationReport,
      outcomes: collected.outcomes,
      artifactVersions: collected.artifactVersions,
      stale: collected.stale,
      notes,
    },
    evidence: collected.evidence,
    backend: "none",
  };
}

export interface EvidenceExportResult {
  jobId: string;
  path: string;
  bytes: number;
  sha256: string;
  evidenceCount: number;
  stale: boolean;
}

export async function evidenceExportHandler(
  input: OperationInput<"evidence.export">,
  ctx: OperationContext,
): Promise<OperationOutcome<EvidenceExportResult>> {
  const collected = await collectEvidence(input.jobId, ctx);
  const target = input.outputPath
    ? path.resolve(ctx.workspace, input.outputPath)
    : path.join(ctx.workspace, ".agentscad", "evidence", collected.job.id + ".json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await assertTargetsWritable(ctx, [target], input.overwrite, "evidence");

  const bundle = {
    schemaVersion: AGENTSCAD_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    job: publicJob(collected.job),
    evidence: collected.evidence,
    validationReport: collected.validationReport,
    outcomes: collected.outcomes,
    artifactVersions: collected.artifactVersions,
    stale: collected.stale,
    notes: [
      "This bundle is a copy of stored job evidence. It contains no recomputed geometry and no signature.",
      "Delivery, validation and user acceptance are separate facts and are reported separately here.",
    ],
  };
  const text = JSON.stringify(bundle, null, 2) + "\n";
  await fs.writeFile(target, text, "utf8");
  return {
    result: {
      jobId: collected.job.id,
      path: await workspaceRelative(ctx, target),
      bytes: Buffer.byteLength(text, "utf8"),
      sha256: createHash("sha256").update(text).digest("hex"),
      evidenceCount: collected.evidence.length,
      stale: collected.stale,
    },
    evidence: collected.evidence,
    artifacts: [
      {
        type: "evidence",
        path: await workspaceRelative(ctx, target),
        bytes: Buffer.byteLength(text, "utf8"),
        sha256: createHash("sha256").update(text).digest("hex"),
        contentType: "application/json",
      },
    ],
    backend: "none",
  };
}
