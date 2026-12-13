import { AGENTSCAD_SCHEMA_VERSION } from "./schema-version";
import {
  exitCodeForErrorCode,
  toAgentScadError,
  type AgentScadErrorShape,
  type AgentScadStage,
} from "./errors";
import { EXIT_CODE, type ExitCode } from "./exit-codes";
import { summarizeEvidence, type EvidenceEntry } from "./evidence";

export const OPERATION_STATUSES = [
  "COMPLETED",
  "FAILED",
  "PARTIAL",
  "CLARIFICATION_REQUIRED",
  "CANCELLED",
  "TIMEOUT",
] as const;

export type OperationStatus = (typeof OPERATION_STATUSES)[number];

export interface ArtifactRef {
  type: string;
  path?: string;
  url?: string;
  bytes?: number;
  sha256?: string;
  contentType?: string;
}

export type ExecutionBackend = "native" | "wasm" | "daemon" | "none";

export interface ExecutionInfo {
  backend: ExecutionBackend;
  durationMs: number;
  llmCalls: number;
  startedAt?: string;
  workspace?: string;
  dryRun?: boolean;
}

/**
 * The single response shape for every interface.
 *
 * `success` says that the operation executed and produced a result. It is not
 * a geometry verdict: a completed validation that measured a FAIL is
 * `success: true` with a `FAIL` evidence entry. Callers read `evidence`,
 * `status` and the exit code for verdicts.
 */
export interface AgentScadResponse<T = unknown> {
  schemaVersion: typeof AGENTSCAD_SCHEMA_VERSION;
  operation: string;
  success: boolean;
  status: OperationStatus;
  execution: ExecutionInfo;
  result: T | null;
  artifacts: ArtifactRef[];
  evidence: EvidenceEntry[];
  warnings: string[];
  errors: AgentScadErrorShape[];
}

export interface CreateResponseInit<T> {
  operation: string;
  status?: OperationStatus;
  result?: T | null;
  artifacts?: ArtifactRef[];
  evidence?: EvidenceEntry[];
  warnings?: string[];
  errors?: AgentScadErrorShape[];
  execution?: Partial<ExecutionInfo>;
}

export function createResponse<T>(init: CreateResponseInit<T>): AgentScadResponse<T> {
  const errors = init.errors ?? [];
  const status = init.status ?? (errors.length > 0 ? "FAILED" : "COMPLETED");
  return {
    schemaVersion: AGENTSCAD_SCHEMA_VERSION,
    operation: init.operation,
    success: status === "COMPLETED" && errors.length === 0,
    status,
    execution: { backend: "none", durationMs: 0, llmCalls: 0, ...init.execution },
    result: init.result ?? null,
    artifacts: init.artifacts ?? [],
    evidence: init.evidence ?? [],
    warnings: init.warnings ?? [],
    errors,
  };
}

export function failureResponse(
  operation: string,
  error: unknown,
  stage: AgentScadStage,
  execution: Partial<ExecutionInfo> = {},
): AgentScadResponse<null> {
  const structured = toAgentScadError(error, stage);
  const status = structured.code === "CANCELLED"
    ? "CANCELLED"
    : structured.code === "TIMEOUT" || structured.code === "RENDER_TIMEOUT"
      ? "TIMEOUT"
      : structured.code === "CLARIFICATION_REQUIRED"
        ? "CLARIFICATION_REQUIRED"
        : "FAILED";
  return createResponse<null>({
    operation,
    status,
    errors: [structured.toShape()],
    execution,
  });
}

/** Drop empty collections so machine output stays compact by default. */
export function compactResponse<T>(response: AgentScadResponse<T>): AgentScadResponse<T> {
  const compacted: AgentScadResponse<T> = { ...response };
  if (compacted.artifacts.length === 0) delete (compacted as Partial<AgentScadResponse<T>>).artifacts;
  if (compacted.evidence.length === 0) delete (compacted as Partial<AgentScadResponse<T>>).evidence;
  if (compacted.warnings.length === 0) delete (compacted as Partial<AgentScadResponse<T>>).warnings;
  if (compacted.errors.length === 0) delete (compacted as Partial<AgentScadResponse<T>>).errors;
  return compacted;
}

/**
 * Exit code for a response.
 *
 * - a structured error decides the code;
 * - a measured FAIL is a validation failure (5);
 * - an ERROR evidence row means a checker could not complete (1), not a measured failure;
 * - in strict mode any NOT_RUN is missing evidence (6).
 */
export function exitCodeForResponse(
  response: AgentScadResponse<unknown>,
  options: { strict?: boolean } = {},
): ExitCode {
  if (response.errors.length > 0) return exitCodeForErrorCode(response.errors[0].code);
  const summary = summarizeEvidence(response.evidence);
  if (summary.fail > 0) return EXIT_CODE.VALIDATION_FAILED;
  if (summary.error > 0) return EXIT_CODE.EXECUTION_FAILED;
  if (options.strict && summary.notRun > 0) return EXIT_CODE.EVIDENCE_MISSING;
  if (response.status === "FAILED") return EXIT_CODE.EXECUTION_FAILED;
  return EXIT_CODE.OK;
}
