import { z } from "zod";
import { isOpenScadTimeoutError } from "@/lib/tools/scad-timeout";
import { EXIT_CODE, type ExitCode } from "./exit-codes";

export const AGENTSCAD_ERROR_CODES = [
  "INVALID_ARGUMENTS",
  "INVALID_INPUT",
  "PATH_OUTSIDE_WORKSPACE",
  "PARAMETER_INVALID",
  "MISSING_DEPENDENCY",
  "CAPABILITY_UNAVAILABLE",
  "NOT_IMPLEMENTED",
  "COMPILE_FAILED",
  "RENDER_FAILED",
  "RENDER_TIMEOUT",
  "PREVIEW_FAILED",
  "EXPORT_FAILED",
  "GEOMETRY_VALIDATION_FAILED",
  "PLAN_FAILED",
  "VERIFICATION_FAILED",
  "CHECKER_FAILED",
  "EVIDENCE_MISSING",
  "CLARIFICATION_REQUIRED",
  "CANCELLED",
  "TIMEOUT",
  "AUTH_FAILED",
  "CONFLICT",
  "MODEL_REQUEST_FAILED",
  "IO_ERROR",
  "INTERNAL",
] as const;

export type AgentScadErrorCode = (typeof AGENTSCAD_ERROR_CODES)[number];

export const AGENTSCAD_STAGES = [
  "input",
  "runtime",
  "compile",
  "render",
  "preview",
  "inspect",
  "plan",
  "validate",
  "verify",
  "parameters",
  "export",
  "drawing",
  "job",
  "version",
  "knowledge",
  "outcome",
  "evidence",
  "watch",
  "transport",
] as const;

export type AgentScadStage = (typeof AGENTSCAD_STAGES)[number];

export interface AgentScadErrorShape {
  code: AgentScadErrorCode;
  stage: AgentScadStage;
  message: string;
  /** True when a different input or a retry can plausibly succeed. */
  recoverable: boolean;
  details?: Record<string, unknown>;
  suggestions?: string[];
}

const CODE_TO_EXIT: Record<AgentScadErrorCode, ExitCode> = {
  INVALID_ARGUMENTS: EXIT_CODE.INVALID_INPUT,
  INVALID_INPUT: EXIT_CODE.INVALID_INPUT,
  PATH_OUTSIDE_WORKSPACE: EXIT_CODE.INVALID_INPUT,
  PARAMETER_INVALID: EXIT_CODE.INVALID_INPUT,
  MISSING_DEPENDENCY: EXIT_CODE.MISSING_DEPENDENCY,
  CAPABILITY_UNAVAILABLE: EXIT_CODE.MISSING_DEPENDENCY,
  NOT_IMPLEMENTED: EXIT_CODE.EXECUTION_FAILED,
  COMPILE_FAILED: EXIT_CODE.RENDER_FAILED,
  RENDER_FAILED: EXIT_CODE.RENDER_FAILED,
  RENDER_TIMEOUT: EXIT_CODE.TIMEOUT,
  PREVIEW_FAILED: EXIT_CODE.RENDER_FAILED,
  EXPORT_FAILED: EXIT_CODE.RENDER_FAILED,
  GEOMETRY_VALIDATION_FAILED: EXIT_CODE.VALIDATION_FAILED,
  // Keep the historical STEP refusal exit family; the code and stage distinguish it.
  PLAN_FAILED: EXIT_CODE.VALIDATION_FAILED,
  VERIFICATION_FAILED: EXIT_CODE.VALIDATION_FAILED,
  CHECKER_FAILED: EXIT_CODE.EXECUTION_FAILED,
  EVIDENCE_MISSING: EXIT_CODE.EVIDENCE_MISSING,
  CLARIFICATION_REQUIRED: EXIT_CODE.CLARIFICATION_REQUIRED,
  CANCELLED: EXIT_CODE.CANCELLED,
  TIMEOUT: EXIT_CODE.TIMEOUT,
  AUTH_FAILED: EXIT_CODE.AUTH_FAILED,
  CONFLICT: EXIT_CODE.EXECUTION_FAILED,
  MODEL_REQUEST_FAILED: EXIT_CODE.EXECUTION_FAILED,
  IO_ERROR: EXIT_CODE.EXECUTION_FAILED,
  INTERNAL: EXIT_CODE.EXECUTION_FAILED,
};

export function exitCodeForErrorCode(code: AgentScadErrorCode): ExitCode {
  return CODE_TO_EXIT[code];
}

export interface AgentScadErrorInit {
  code: AgentScadErrorCode;
  stage: AgentScadStage;
  message: string;
  recoverable?: boolean;
  details?: Record<string, unknown>;
  suggestions?: string[];
  cause?: unknown;
}

export class AgentScadError extends Error {
  readonly code: AgentScadErrorCode;
  readonly stage: AgentScadStage;
  readonly recoverable: boolean;
  readonly details?: Record<string, unknown>;
  readonly suggestions?: string[];

  constructor(init: AgentScadErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "AgentScadError";
    this.code = init.code;
    this.stage = init.stage;
    this.recoverable = init.recoverable ?? false;
    this.details = init.details;
    this.suggestions = init.suggestions;
  }

  toShape(): AgentScadErrorShape {
    return {
      code: this.code,
      stage: this.stage,
      message: this.message,
      recoverable: this.recoverable,
      ...(this.details ? { details: this.details } : {}),
      ...(this.suggestions && this.suggestions.length > 0 ? { suggestions: this.suggestions } : {}),
    };
  }

  get exitCode(): ExitCode {
    return exitCodeForErrorCode(this.code);
  }
}

/**
 * Existing error classes recognised by constructor name. Name matching keeps
 * this module free of imports from database-backed modules.
 */
const NAME_TO_CODE: Record<string, { code: AgentScadErrorCode; recoverable: boolean }> = {
  VerifyInputError: { code: "INVALID_INPUT", recoverable: true },
  VerifyRuntimeError: { code: "CHECKER_FAILED", recoverable: false },
  AssemblyBundleVerificationError: { code: "INVALID_INPUT", recoverable: true },
  AssemblyReconstructionError: { code: "CHECKER_FAILED", recoverable: false },
  AssemblyIdentityError: { code: "INVALID_INPUT", recoverable: true },
  ParameterValidationError: { code: "PARAMETER_INVALID", recoverable: true },
  JobOutcomeValidationError: { code: "INVALID_INPUT", recoverable: true },
  JobExecutionConflict: { code: "CONFLICT", recoverable: true },
  JobExecutionStopped: { code: "CANCELLED", recoverable: false },
  AssemblyExportRejection: { code: "CONFLICT", recoverable: true },
  AssemblyVerificationConflict: { code: "CONFLICT", recoverable: true },
  ClarificationRequired: { code: "CLARIFICATION_REQUIRED", recoverable: true },
  CadToolError: { code: "INTERNAL", recoverable: false },
  ModelRequestError: { code: "MODEL_REQUEST_FAILED", recoverable: false },
  CadGenerationFormatError: { code: "MODEL_REQUEST_FAILED", recoverable: true },
  GeneratedScadCompileError: { code: "COMPILE_FAILED", recoverable: true },
  SourcePoseDeadlineExceeded: { code: "TIMEOUT", recoverable: true },
  SourcePoseLeaseAborted: { code: "CANCELLED", recoverable: false },
  StepInputError: { code: "INVALID_INPUT", recoverable: true },
  StepWriteError: { code: "EXPORT_FAILED", recoverable: true },
};

const MAX_MESSAGE_LENGTH = 8_000;

function boundedMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > MAX_MESSAGE_LENGTH ? `${raw.slice(0, MAX_MESSAGE_LENGTH)}…` : raw;
}

function constructorName(error: unknown): string {
  if (error === null || typeof error !== "object") return "";
  const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === "string" ? name : "";
}

function errnoCode(error: unknown): string | null {
  if (error === null || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function timeoutStage(stage: AgentScadStage, error: unknown): AgentScadStage {
  const inner = (error as { stage?: unknown }).stage;
  if (inner === "validation") return "compile";
  if (inner === "preview") return "preview";
  if (inner === "render") return "render";
  return stage;
}

/**
 * Convert any thrown value into a structured error. Unknown values become
 * `INTERNAL`; callers that know better should throw {@link AgentScadError}.
 */
export function toAgentScadError(
  error: unknown,
  stage: AgentScadStage,
  fallbackCode: AgentScadErrorCode = "INTERNAL",
): AgentScadError {
  if (error instanceof AgentScadError) return error;

  if (error instanceof z.ZodError) {
    return new AgentScadError({
      code: "INVALID_INPUT",
      stage,
      message: `Input validation failed: ${error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`,
      recoverable: true,
      details: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message, code: issue.code })) },
      cause: error,
    });
  }

  if (isOpenScadTimeoutError(error)) {
    return new AgentScadError({
      code: "RENDER_TIMEOUT",
      stage: timeoutStage(stage, error),
      message: error.message,
      recoverable: true,
      details: { timeoutMs: error.timeoutMs, elapsedMs: error.elapsedMs },
      suggestions: ["Simplify the geometry.", "Raise AGENTSCAD_OPENSCAD_TIMEOUT_MS or pass --timeout."],
      cause: error,
    });
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new AgentScadError({
      code: error.name === "TimeoutError" ? "TIMEOUT" : "CANCELLED",
      stage,
      message: error.message || "The operation was cancelled.",
      recoverable: false,
      cause: error,
    });
  }

  const named = NAME_TO_CODE[constructorName(error)];
  if (named) {
    return new AgentScadError({
      code: named.code,
      stage,
      message: boundedMessage(error),
      recoverable: named.recoverable,
      cause: error,
    });
  }

  const errno = errnoCode(error);
  if (errno === "ENOENT" || errno === "EACCES" || errno === "EISDIR" || errno === "ENOTDIR") {
    return new AgentScadError({
      code: "IO_ERROR",
      stage,
      message: boundedMessage(error),
      recoverable: true,
      details: { errno },
      cause: error,
    });
  }

  return new AgentScadError({
    code: fallbackCode,
    stage,
    message: boundedMessage(error),
    recoverable: false,
    details: { errorName: constructorName(error) || typeof error },
    cause: error,
  });
}
