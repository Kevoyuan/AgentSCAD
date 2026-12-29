import { sha256Of } from "../workspace/files";

/**
 * Actionable diagnostics and constrained-repair lineage helpers for STEP
 * comparison and verification.
 *
 * All guidance strings are structured hints for host agents — never executable
 * shell commands or arbitrary scripts.
 */

export const STEP_CHECKER_VERSION = "step-verify/1";
export const STEP_COMPARE_VERSION = "step-compare/1";

export const FAILURE_STAGES = [
  "intent_selection",
  "preflight",
  "build_kernel",
  "readback_verification",
  "tool_runtime",
] as const;

export type NormalizedFailureStage = (typeof FAILURE_STAGES)[number];

export interface RetryLineageCheck {
  ok: boolean;
  code?: "CONFLICT" | "INVALID_INPUT";
  reason?: string;
  guidance?: string;
  attempt?: number;
  maxAttempts?: number;
  duplicateCandidate?: boolean;
  specHashMismatch?: boolean;
}

export interface RetryContextInput {
  attempt: number;
  maxAttempts: number;
  previousCandidateSha256s?: readonly string[];
  confirmedSpecSha256?: string;
  parentCandidateSha256?: string;
}

export interface NormalizedDiagnostic {
  failureStage: NormalizedFailureStage;
  target?: string;
  expected?: unknown;
  observed?: unknown;
  unit?: string;
  tolerance?: number;
  witness?: Record<string, unknown>;
  scope: string;
  reason: string;
  guidance: string;
  retryAllowed: boolean;
}

/** Deterministic canonical JSON stringification with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + canonicalJson(v)).join(",") + "}";
}

/** Immutable SHA-256 commitment for a confirmed requirement specification. */
export function specDigest(spec: unknown): string {
  return sha256Of(canonicalJson(spec));
}

/**
 * Guard retries against:
 * - exceeding the explicit attempt budget,
 * - mutating/weakening/dropping the confirmed requirement specification,
 * - re-submitting the exact same failing candidate bytes.
 */
export function checkRetryLineage(
  retry: RetryContextInput | undefined,
  actualSpecSha256: string,
  actualCandidateSha256: string,
): RetryLineageCheck {
  if (!retry) return { ok: true };

  if (retry.confirmedSpecSha256 && retry.confirmedSpecSha256 !== actualSpecSha256) {
    return {
      ok: false,
      code: "CONFLICT",
      specHashMismatch: true,
      attempt: retry.attempt,
      maxAttempts: retry.maxAttempts,
      reason: "Confirmed requirement specification hash changed across retry attempts.",
      guidance: "Restore the original confirmed requirements specification; do not relax, drop, or invent criteria during retry.",
    };
  }

  if (retry.attempt > retry.maxAttempts) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      attempt: retry.attempt,
      maxAttempts: retry.maxAttempts,
      reason: `Retry budget exhausted (attempt ${retry.attempt} exceeds maxAttempts ${retry.maxAttempts}).`,
      guidance: "Stop retrying automatically and escalate the latest verification report to the user for review.",
    };
  }

  if (retry.previousCandidateSha256s?.includes(actualCandidateSha256)) {
    return {
      ok: false,
      code: "CONFLICT",
      duplicateCandidate: true,
      attempt: retry.attempt,
      maxAttempts: retry.maxAttempts,
      reason: "Candidate STEP SHA-256 matches a previously evaluated failing candidate.",
      guidance: "Produce a genuinely modified candidate STEP rather than re-submitting an identical artifact.",
    };
  }

  return {
    ok: true,
    attempt: retry.attempt,
    maxAttempts: retry.maxAttempts,
  };
}

/** Map an evidence row or error code to a normalized diagnostic failure stage. */
export function normalizeFailureStage(reasonCode: string | undefined): NormalizedFailureStage {
  if (!reasonCode) return "readback_verification";
  const upper = reasonCode.toUpperCase();
  if (upper.includes("AMBIGUOUS") || upper.includes("CLARIFICATION") || upper.includes("MULTIPLE_MATCH")) {
    return "intent_selection";
  }
  if (upper.includes("HASH") || upper.includes("UNIT") || upper.includes("FRAME") || upper.includes("PREFLIGHT") || upper.includes("INVALID_INPUT")) {
    return "preflight";
  }
  if (upper.includes("OPEN_SHELL") || upper.includes("INVALID_BREP") || upper.includes("NO_SOLID") || upper.includes("SOLID_COUNT") || upper.includes("BOOLEAN") || upper.includes("KERNEL")) {
    return "build_kernel";
  }
  if (upper.includes("TIMEOUT") || upper.includes("DEPENDENCY") || upper.includes("RUNTIME") || upper.includes("CANCEL")) {
    return "tool_runtime";
  }
  return "readback_verification";
}

/** Build non-executable structured guidance for a failure class. */
export function guidanceForReason(reasonCode: string | undefined): { guidance: string; retryAllowed: boolean } {
  const upper = (reasonCode ?? "").toUpperCase();
  if (upper.includes("AMBIGUOUS") || upper.includes("CLARIFICATION")) {
    return {
      guidance: "Multiple features matched the selector; ask the user to disambiguate coordinates, axis, or rank before modifying geometry.",
      retryAllowed: false,
    };
  }
  if (upper.includes("UNSUPPORTED")) {
    return {
      guidance: "This requirement cannot be verified deterministically by the current checker; report review required instead of claiming PASS or retrying blindly.",
      retryAllowed: false,
    };
  }
  if (upper.includes("PRESERVATION_COVERAGE") || upper.includes("COVERAGE_INCOMPLETE")) {
    return {
      guidance: "Declare explicit permittedChangeBoxesMm (and optionally permittedChangeDirection) before regenerating; a missing envelope cannot be fixed by retrying the candidate alone.",
      retryAllowed: false,
    };
  }
  if (upper.includes("INCONCLUSIVE")) {
    return {
      guidance: "The exact Boolean material comparison did not complete cleanly; inspect the geometry directly and keep this check NOT_RUN.",
      retryAllowed: false,
    };
  }
  if (upper.includes("NO_OP")) {
    return {
      guidance: "Candidate material matches the source while a change is required; regenerate the candidate with the requested modification applied.",
      retryAllowed: true,
    };
  }
  if (upper.includes("PROTECTED") || upper.includes("OUTSIDE")) {
    return {
      guidance: "Material changed outside the intended edit region or on a protected feature; restore the source state in that region and reapply only the target edit.",
      retryAllowed: true,
    };
  }
  if (upper.includes("UNIT") || upper.includes("FRAME")) {
    return {
      guidance: "Candidate units or coordinate frame do not match the confirmed specification; re-export the candidate in the required units and native frame.",
      retryAllowed: true,
    };
  }
  if (upper.includes("OPEN_SHELL") || upper.includes("INVALID_BREP") || upper.includes("NO_SOLID") || upper.includes("SOLID_COUNT")) {
    return {
      guidance: "Candidate failed structural B-rep validity; repair topology/solid closure before re-running verification.",
      retryAllowed: true,
    };
  }
  if (upper.includes("MISMATCH") || upper.includes("DIAMETER") || upper.includes("POSITION") || upper.includes("AREA")) {
    return {
      guidance: "Measured geometry differs from the confirmed target; adjust the candidate dimensions to match expected within tolerance while preserving untouched features.",
      retryAllowed: true,
    };
  }
  if (upper.includes("TIMEOUT")) {
    return {
      guidance: "Verification exceeded its time budget; simplify redundant topology or allocate a larger bounded timeout.",
      retryAllowed: false,
    };
  }
  return {
    guidance: "Inspect the measured values and witness bounds in evidence details; keep the original source and confirmed specification unchanged.",
    retryAllowed: false,
  };
}
