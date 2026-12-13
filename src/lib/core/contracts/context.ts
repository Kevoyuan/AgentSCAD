/**
 * Per-operation execution context shared by every core service.
 */
export interface ProgressEvent {
  operation: string;
  stage: string;
  message: string;
  timestamp: string;
  data?: Record<string, unknown>;
}

export interface OperationContext {
  /** Absolute workspace root. Every path an operation touches stays inside it. */
  workspace: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  dryRun?: boolean;
  onProgress?: (event: ProgressEvent) => void;
  env?: Record<string, string | undefined>;
}

export type OperationContextInit = Partial<OperationContext>;

export function createOperationContext(init: OperationContextInit = {}): OperationContext {
  return {
    workspace: init.workspace ?? process.cwd(),
    signal: init.signal,
    timeoutMs: init.timeoutMs,
    dryRun: init.dryRun,
    onProgress: init.onProgress,
    env: init.env,
  };
}

export function emitProgress(
  ctx: OperationContext,
  operation: string,
  stage: string,
  message: string,
  data?: Record<string, unknown>,
): void {
  ctx.onProgress?.({
    operation,
    stage,
    message,
    timestamp: new Date().toISOString(),
    ...(data ? { data } : {}),
  });
}

export function throwIfAborted(ctx: OperationContext): void {
  ctx.signal?.throwIfAborted();
}
