import type {
  AgentScadErrorShape,
  ArtifactRef,
  EvidenceEntry,
  ExecutionBackend,
  OperationContext,
  OperationStatus,
} from "./contracts";

/**
 * What a handler produced. Handlers never build the envelope themselves: the
 * shared runner adds timing, status, error mapping and the exit code.
 */
export interface OperationOutcome<T = unknown> {
  result: T;
  artifacts?: ArtifactRef[];
  evidence?: EvidenceEntry[];
  warnings?: string[];
  status?: OperationStatus;
  backend?: ExecutionBackend;
  llmCalls?: number;
  /**
   * Structured errors for an operation that ran and still produced a result.
   * A thrown error is the normal failure path; this covers "the work completed
   * but the measured outcome is a failure".
   */
  errors?: AgentScadErrorShape[];
}

/**
 * A handler receives input that the shared runner already validated against the
 * canonical schema. The parameter is typed `never` so a handler with a concrete
 * input type is assignable; the runner performs the single cast.
 */
export type OperationHandler = (
  input: never,
  ctx: OperationContext,
) => Promise<OperationOutcome<unknown>>;
