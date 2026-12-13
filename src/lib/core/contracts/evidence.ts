/**
 * Shared evidence contract.
 *
 * The five states of the existing evidence model are preserved exactly.
 * `WARN` is an existing validation-layer state (a benign compile warning) and
 * is carried through unchanged; it is not a pass and not a failure.
 */
export const EVIDENCE_STATUSES = ["PASS", "FAIL", "ERROR", "SKIP", "NOT_RUN", "WARN"] as const;

export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export function isEvidenceStatus(value: unknown): value is EvidenceStatus {
  return typeof value === "string" && (EVIDENCE_STATUSES as readonly string[]).includes(value);
}

export interface EvidenceMeasurement {
  value: number | number[] | string | boolean | null;
  unit?: string;
  expected?: unknown;
  tolerance?: number;
}

export interface EvidenceProvenance {
  checker?: string;
  checkerVersion?: string;
  backend?: string;
  sourceSha256?: string;
  artifactSha256?: string;
  specSha256?: string;
  parameters?: Record<string, unknown>;
}

export interface EvidenceEntry {
  /** Stable identifier, for example "compile", "bbox" or "verify:fit:pin-bore". */
  id: string;
  layer?: string;
  status: EvidenceStatus;
  reason?: string;
  /** What the measurement actually covers. A sampled result says so here. */
  scope?: string;
  measurement?: EvidenceMeasurement;
  provenance?: EvidenceProvenance;
  stale?: boolean;
  details?: Record<string, unknown>;
}

export interface EvidenceSummary {
  pass: number;
  fail: number;
  error: number;
  skip: number;
  notRun: number;
  warn: number;
}

export function summarizeEvidence(entries: readonly EvidenceEntry[]): EvidenceSummary {
  const summary: EvidenceSummary = { pass: 0, fail: 0, error: 0, skip: 0, notRun: 0, warn: 0 };
  for (const entry of entries) {
    if (entry.status === "PASS") summary.pass += 1;
    else if (entry.status === "FAIL") summary.fail += 1;
    else if (entry.status === "ERROR") summary.error += 1;
    else if (entry.status === "SKIP") summary.skip += 1;
    else if (entry.status === "NOT_RUN") summary.notRun += 1;
    else if (entry.status === "WARN") summary.warn += 1;
  }
  return summary;
}

/** Map a validation-layer status onto the shared states without promoting anything. */
export function evidenceStatusFromValidation(value: unknown): EvidenceStatus {
  if (value === "PASS" || value === "FAIL" || value === "ERROR" || value === "SKIP" || value === "NOT_RUN" || value === "WARN") {
    return value;
  }
  // A missing status is an unknown, never a pass.
  return "NOT_RUN";
}
