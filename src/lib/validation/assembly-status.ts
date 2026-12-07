/**
 * Pure status algebra for assembly evidence.
 *
 * The assembly validator gathers several kinds of evidence: selected layers,
 * per-part connectivity, requirement assertions, unresolved requirements and
 * requirements with no automatic assertion. This helper makes the composition
 * rule explicit and testable without rendering geometry.
 *
 * Priority is deliberate:
 *   FAIL      a measured contradiction exists;
 *   ERROR     no measurement completed;
 *   NOT_RUN   the evidence is incomplete or unexecuted;
 *   PASS      only when every selected layer and assertion passed.
 */
export type AssemblyEvidenceStatus = "PASS" | "FAIL" | "ERROR" | "NOT_RUN";

export interface AssemblyStatusInput {
  /** Statuses of the selected evidence layers. */
  selectedStatuses: readonly string[];
  /** Number of layers the contract says must be present. */
  expectedLayerCount: number;
  /** Part-connectivity rows measured as FAIL. */
  disconnectedCount: number;
  /** Part-connectivity rows that are not PASS (FAIL is handled first). */
  unresolvedPartCount: number;
  /** Requirements with no confirmed answer. */
  unresolvedRequirementCount: number;
  /** Required assertions that have no automatic implementation. */
  uncheckedRequirementCount: number;
  /** Statuses of requirement assertions. */
  assertionStatuses: readonly string[];
}

export function composeAssemblyStatus(input: AssemblyStatusInput): AssemblyEvidenceStatus {
  const assertionFailed = input.assertionStatuses.some((status) => status === "FAIL");
  if (input.selectedStatuses.some((status) => status === "FAIL")
    || input.disconnectedCount > 0
    || assertionFailed) {
    return "FAIL";
  }

  const assertionErrored = input.assertionStatuses.some((status) => status === "ERROR");
  if (input.selectedStatuses.some((status) => status === "ERROR") || assertionErrored) {
    return "ERROR";
  }

  const incomplete = input.selectedStatuses.length !== input.expectedLayerCount
    || input.selectedStatuses.some((status) => status !== "PASS")
    || input.assertionStatuses.some((status) => status !== "PASS")
    || input.unresolvedPartCount > 0
    || input.unresolvedRequirementCount > 0
    || input.uncheckedRequirementCount > 0;
  return incomplete ? "NOT_RUN" : "PASS";
}
