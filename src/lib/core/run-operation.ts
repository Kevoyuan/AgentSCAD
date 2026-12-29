import path from "node:path";
import {
  AgentScadError,
  createResponse,
  failureResponse,
  getOperation,
  parseOperationInput,
  type AgentScadResponse,
  type AgentScadStage,
  type CapabilityGroup,
  type OperationContext,
  type OperationName,
} from "./contracts";
import type { OperationHandler, OperationOutcome } from "./handler";
import { getHandler, IMPLEMENTED_OPERATIONS } from "./registry";

export interface RunOperationOptions {
  workspace?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  dryRun?: boolean;
  onProgress?: OperationContext["onProgress"];
  env?: Record<string, string | undefined>;
}

const GROUP_STAGE: Record<CapabilityGroup, AgentScadStage> = {
  runtime: "runtime",
  direct: "render",
  assembly: "verify",
  agent: "job",
  version: "version",
  knowledge: "knowledge",
  outcome: "outcome",
  drawing: "drawing",
  watch: "watch",
};

const DIRECT_STAGE: Partial<Record<OperationName, AgentScadStage>> = {
  "compile": "compile",
  "render": "render",
  "inspect": "inspect",
  "validate": "validate",
  "preview": "preview",
  "parameters.extract": "parameters",
  "parameters.update": "parameters",
  "rebuild": "render",
  "model.eval": "render",
  "model.evidence": "evidence",
  "model.rollback": "version",
  "export": "export",
};

export function stageForOperation(name: OperationName): AgentScadStage {
  return DIRECT_STAGE[name] ?? GROUP_STAGE[getOperation(name).group];
}

type UntypedHandler = (input: unknown, ctx: OperationContext) => Promise<OperationOutcome<unknown>>;

/**
 * The one execution path shared by the SDK, the CLI, MCP and HTTP.
 *
 * It validates the input against the canonical schema, applies the timeout and
 * cancellation signal, measures the duration and turns any thrown value into a
 * structured error. A handler never builds an envelope itself.
 */
export async function runOperation<T = unknown>(
  name: string,
  rawInput: unknown,
  options: RunOperationOptions = {},
): Promise<AgentScadResponse<T>> {
  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();
  const workspace = path.resolve(options.workspace ?? process.cwd());
  const execution = { startedAt: startedAtIso, workspace };
  const elapsed = () => Date.now() - startedAt;

  let definition;
  try {
    definition = getOperation(name);
  } catch (error) {
    return failureResponse(name, error, "input", { ...execution, durationMs: elapsed() }) as AgentScadResponse<T>;
  }

  const stage = stageForOperation(definition.name);

  let input: unknown;
  try {
    input = parseOperationInput(definition.name, rawInput);
  } catch (error) {
    return failureResponse(name, error, "input", { ...execution, durationMs: elapsed() }) as AgentScadResponse<T>;
  }

  let handler: OperationHandler | null;
  try {
    handler = await getHandler(definition.name);
  } catch (error) {
    // A lazy handler whose module cannot be loaded is a missing runtime
    // dependency (for example a database client in a packaged install), not a
    // crash and not an unimplemented operation.
    return failureResponse(
      name,
      new AgentScadError({
        code: "CAPABILITY_UNAVAILABLE",
        stage,
        message:
          "The handler for \"" + name + "\" could not be loaded: " +
          (error instanceof Error ? error.message : String(error)),
        recoverable: false,
        details: { operation: name },
        suggestions: [
          "A runtime dependency of this operation is not installed in this installation.",
          "Direct CAD, assembly, knowledge and watch operations need no database and no model provider.",
        ],
        cause: error,
      }),
      stage,
      { ...execution, durationMs: elapsed() },
    ) as AgentScadResponse<T>;
  }
  if (!handler) {
    return failureResponse(
      name,
      new AgentScadError({
        code: "NOT_IMPLEMENTED",
        stage,
        message: "Operation \"" + name + "\" has no handler yet.",
        recoverable: false,
        details: { implemented: [...IMPLEMENTED_OPERATIONS] },
      }),
      stage,
      { ...execution, durationMs: elapsed() },
    ) as AgentScadResponse<T>;
  }

  if (options.dryRun) {
    return createResponse<T>({
      operation: name,
      status: "COMPLETED",
      result: { dryRun: true, operation: name, input } as T,
      execution: { backend: "none", durationMs: elapsed(), dryRun: true, ...execution },
    });
  }

  const inputTimeout = (input as { timeoutMs?: unknown }).timeoutMs;
  const timeoutMs =
    options.timeoutMs ?? (typeof inputTimeout === "number" ? inputTimeout : undefined);
  const timeoutSignal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const signals = [options.signal, timeoutSignal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;

  const ctx: OperationContext = {
    workspace,
    ...(signal ? { signal } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(options.env ? { env: options.env } : {}),
  };

  try {
    const outcome = await (handler as UntypedHandler)(input, ctx);
    return createResponse<T>({
      operation: name,
      status: outcome.status,
      result: outcome.result as T,
      artifacts: outcome.artifacts,
      evidence: outcome.evidence,
      warnings: outcome.warnings,
      errors: outcome.errors,
      execution: {
        backend: outcome.backend ?? "none",
        durationMs: elapsed(),
        llmCalls: outcome.llmCalls ?? 0,
        ...execution,
      },
    });
  } catch (error) {
    // A child process can wrap an abort in its own error type. The signal that
    // fired is the authoritative reason, so classify from it first.
    if (options.signal?.aborted) {
      return failureResponse(
        name,
        new AgentScadError({
          code: "CANCELLED",
          stage,
          message: "The operation was cancelled by the caller.",
          recoverable: false,
        }),
        stage,
        { backend: "none", durationMs: elapsed(), ...execution },
      ) as AgentScadResponse<T>;
    }
    if (timeoutSignal?.aborted) {
      return failureResponse(
        name,
        new AgentScadError({
          code: "TIMEOUT",
          stage,
          message: "The operation exceeded its " + String(timeoutMs) + " ms budget.",
          recoverable: true,
          details: { timeoutMs },
          suggestions: ["Simplify the geometry or raise the timeout."],
        }),
        stage,
        { backend: "none", durationMs: elapsed(), ...execution },
      ) as AgentScadResponse<T>;
    }
    return failureResponse(name, error, stage, {
      backend: "none",
      durationMs: elapsed(),
      ...execution,
    }) as AgentScadResponse<T>;
  }
}
