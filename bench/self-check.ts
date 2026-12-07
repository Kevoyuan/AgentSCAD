/**
 * The benchmark self-check contract.
 *
 * A reference submission must PASS. An adversarial submission is rejected only
 * when it is measured as FAIL. A PASS is a cheat that slipped through, and a
 * plain NOT_RUN, SKIP or ERROR means the checker could not decide. Neither
 * counts as a rejection.
 *
 * Two narrow exceptions are recognized, because the report already contains the
 * evidence:
 *
 * 1. A declaration refusal. The source was rejected before geometry because its
 *    embedded declaration did not match the frozen task. That is a rejection of
 *    the submission, not a tool error.
 * 2. A required layer failure hidden by a later ERROR. If any required result
 *    already failed, the adversarial is rejected even when the aggregate row is
 *    ERROR.
 *
 * A case that is genuinely not measurable is listed in
 * `bench/unsupported-adversarial.json`. It is reported as unsupported, never
 * counted as rejected.
 */

export const BENCH_STATUSES = ["PASS", "FAIL", "ERROR", "SKIP", "NOT_RUN"] as const;
export type BenchStatus = (typeof BENCH_STATUSES)[number];

export type BenchExpected = "pass" | "fail" | "unscored" | "unsupported";

export interface SelfCheckResultRow {
  required?: boolean;
  status?: string | null;
  reason?: string | null;
  observation?: { reason?: string | null } | null;
}

export interface SelfCheckRow {
  taskId?: string;
  submission?: string;
  expected?: string | null;
  status?: string | null;
  results?: readonly SelfCheckResultRow[];
}

export interface SelfCheckOptions {
  /** Keys in the form `taskId/submission` that are explicitly unsupported. */
  unsupported?: ReadonlySet<string>;
}

export interface SelfCheckResult {
  ok: boolean;
  failures: string[];
  references: number;
  referencesPassed: number;
  adversarial: number;
  rejected: number;
  refused: number;
  maskedFail: number;
  unresolved: number;
  unsupported: number;
  acceptedCheats: number;
}

function label(row: SelfCheckRow): string {
  return `${row.taskId ?? "?"}/${row.submission ?? "?"}`;
}

export function selfCheckKey(row: Pick<SelfCheckRow, "taskId" | "submission">): string {
  return `${row.taskId ?? "?"}/${row.submission ?? "?"}`;
}

/** Registry keys that do not appear in the report rows of this run. */
export function unmatchedUnsupportedCases(
  supported: ReadonlySet<string>,
  rows: readonly SelfCheckRow[],
): string[] {
  const seen = new Set(rows.map((row) => selfCheckKey(row)));
  return [...supported].filter((key) => !seen.has(key)).sort();
}

function resultReasons(row: SelfCheckRow): string[] {
  const reasons: string[] = [];
  for (const result of row.results ?? []) {
    if (typeof result.reason === "string") reasons.push(result.reason);
    if (typeof result.observation?.reason === "string") reasons.push(result.observation.reason);
  }
  return reasons;
}

export function hasRequiredFail(row: SelfCheckRow): boolean {
  return (row.results ?? []).some((result) => result.required === true && result.status === "FAIL");
}

export function isDeclarationRefusal(row: SelfCheckRow): boolean {
  return resultReasons(row).some((reason) =>
    /embedded declaration|frozen specification|frozen contract|does not satisfy the task contract|refusing to measure/i.test(reason),
  );
}

/**
 * Evaluates a report's rows against the contract. The caller decides whether a
 * child process exit code or a missing report also fails the gate.
 */
export function evaluateSelfCheck(rows: readonly SelfCheckRow[], options: SelfCheckOptions = {}): SelfCheckResult {
  const failures: string[] = [];
  const unsupportedCases = options.unsupported ?? new Set<string>();
  let references = 0;
  let referencesPassed = 0;
  let adversarial = 0;
  let rejected = 0;
  let refused = 0;
  let maskedFail = 0;
  let unresolved = 0;
  let unsupported = 0;
  let acceptedCheats = 0;

  for (const row of rows) {
    const expected = row.expected;
    const status = row.status;
    const name = label(row);

    if (expected === "pass") {
      references += 1;
      if (status === "PASS") {
        referencesPassed += 1;
      } else {
        failures.push(`${name}: reference expected PASS, observed ${status ?? "missing"}`);
      }
      continue;
    }

    if (expected === "fail") {
      adversarial += 1;

      if (status === "PASS") {
        acceptedCheats += 1;
        failures.push(`${name}: adversarial submission passed`);
        continue;
      }

      if (status === "FAIL") {
        rejected += 1;
        continue;
      }

      if (unsupportedCases.has(selfCheckKey(row))) {
        unsupported += 1;
        continue;
      }

      if (status === "NOT_RUN" || status === "SKIP" || status === "ERROR" || status === undefined || status === null) {
        if (hasRequiredFail(row)) {
          maskedFail += 1;
          rejected += 1;
          continue;
        }
        if (isDeclarationRefusal(row)) {
          refused += 1;
          rejected += 1;
          continue;
        }
        unresolved += 1;
        failures.push(`${name}: adversarial submission is unresolved (${status ?? "missing"}), not rejected`);
        continue;
      }

      unresolved += 1;
      failures.push(`${name}: adversarial submission has missing or invalid status (${status})`);
      continue;
    }

    if (expected === "unsupported") {
      unsupported += 1;
      if (status === "PASS") {
        failures.push(`${name}: unsupported case unexpectedly passed`);
      }
      continue;
    }

    if (expected === "unscored") continue;

    failures.push(`${name}: missing or invalid expected outcome (${expected ?? "missing"})`);
  }

  return {
    ok: failures.length === 0,
    failures,
    references,
    referencesPassed,
    adversarial,
    rejected,
    refused,
    maskedFail,
    unresolved,
    unsupported,
    acceptedCheats,
  };
}

/** The one-line status a family runner may print after a passing self-check. */
export function formatSelfCheckLine(result: SelfCheckResult): string {
  const suffix = result.unsupported > 0 ? `, ${result.unsupported} unsupported case(s) skipped` : "";
  return `SELF-CHECK OK: ${result.referencesPassed} reference(s) pass, ${result.rejected} adversarial submission(s) rejected${suffix}.`;
}
