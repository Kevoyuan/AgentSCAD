/**
 * Process exit codes for the unified `agentscad` CLI.
 *
 * `bun run verify` keeps its historical codes (0 / 1 / 2 / 3) unchanged; the
 * unified CLI uses this table and documents the difference.
 */
export const EXIT_CODE = {
  OK: 0,
  EXECUTION_FAILED: 1,
  INVALID_INPUT: 2,
  MISSING_DEPENDENCY: 3,
  RENDER_FAILED: 4,
  VALIDATION_FAILED: 5,
  EVIDENCE_MISSING: 6,
  TIMEOUT: 7,
  AUTH_FAILED: 8,
  CANCELLED: 9,
  CLARIFICATION_REQUIRED: 10,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

export const EXIT_CODE_DESCRIPTIONS: Record<ExitCode, string> = {
  0: "Operation completed successfully",
  1: "General execution failure",
  2: "Invalid arguments or input",
  3: "Missing runtime dependency",
  4: "Compilation or rendering failure",
  5: "Validation failure",
  6: "Missing required evidence in strict mode",
  7: "Timeout",
  8: "Authentication failure",
  9: "Cancelled",
  10: "Human clarification required",
};
