import { canonicalJson, sha256Hex } from "../canonical-json";
import type { ContractRequirement, RequirementContract } from "./requirement-schema";

// Browser validation imports the schema directly, without the Node hashing runtime.
export * from "./requirement-schema";

/**
 * Hash covers the meaning of the contract, not when it was captured or how many
 * times it was revised. Re-deriving the same request therefore yields the same
 * hash, which is what staleness checks rely on.
 */
export function requirementContractHash(contract: RequirementContract): string {
  return sha256Hex(canonicalJson({
    schemaVersion: contract.schemaVersion,
    id: contract.id,
    requestSha256: contract.requestSha256,
    targetLevel: contract.targetLevel,
    intent: contract.intent,
    requirements: contract.requirements,
    unknowns: contract.unknowns,
    assumptions: contract.assumptions,
  }));
}

/**
 * A contract is stale when the request it was frozen against is no longer the
 * current request. Evidence produced under a stale contract must not be shown
 * as current.
 */
export function isContractStale(contract: RequirementContract, currentRequest: string): boolean {
  return contract.requestSha256 !== sha256Hex(currentRequest.trim());
}

/** A contract operation that must be refused for a reason the caller can explain. */
export class RequirementContractError extends Error {
  constructor(message: string, readonly status: 409 | 400 = 409) {
    super(message);
    this.name = "RequirementContractError";
  }
}

const confirmationShape = (requirement: ContractRequirement) => canonicalJson({
  layer: requirement.layer,
  required: requirement.required,
  applicable: requirement.applicable,
  expected: requirement.expected,
  statement: requirement.statement,
});

/**
 * Recomputes provenance and rejects omissions when a user confirms a contract.
 *
 * Confirmation is where a contract becomes binding, so it is also where a
 * contract is most easily weakened by accident. Two rules apply:
 *
 * - A required assertion cannot disappear. Removing it is only accepted by
 *   keeping it with `required: false` or `applicable: false`, which records the
 *   waiver instead of erasing the requirement.
 * - Provenance is recomputed, never trusted. Anything differing from a fresh
 *   derivation is `confirmed` because a human changed it, and a value the
 *   request never stated can never be presented as coming from the request.
 *
 * The layer is locked because it decides which evidence is allowed to settle
 * the assertion; reclassifying a physical requirement as a digital one would
 * lower the bar without changing any visible number.
 */
export function normalizeConfirmedContract(submitted: RequirementContract, derived: RequirementContract): RequirementContract {
  const derivedById = new Map(derived.requirements.map((requirement) => [requirement.id, requirement]));
  const submittedIds = new Set(submitted.requirements.map((requirement) => requirement.id));

  for (const original of derived.requirements) {
    if (!original.required || submittedIds.has(original.id)) continue;
    throw new RequirementContractError(
      `Requirement "${original.id}" is required by the request. To drop it, keep it in the contract with required=false or applicable=false so the waiver is recorded.`,
    );
  }

  const submittedUnknownIds = new Set(submitted.unknowns.map((unknown) => unknown.id));
  for (const unknown of derived.unknowns) {
    if (!submittedUnknownIds.has(unknown.id) && !submittedIds.has(unknown.id)) {
      throw new RequirementContractError(
        `Unknown "${unknown.id}" cannot disappear without an explicit matching requirement or waiver.`,
      );
    }
    const retained = submitted.unknowns.find(item => item.id === unknown.id);
    if (retained && canonicalJson(retained) !== canonicalJson(unknown)) {
      throw new RequirementContractError(`Unknown "${unknown.id}" cannot be changed silently; record an explicit requirement or waiver.`, 409);
    }
    const replacement = submitted.requirements.find(item => item.id === unknown.id);
    if (!retained && replacement && !unknown.affects.includes(replacement.layer)) {
      throw new RequirementContractError(`Unknown "${unknown.id}" cannot be resolved in an unrelated layer.`, 409);
    }
  }

  const requirements = submitted.requirements.map((requirement) => {
    const original = derivedById.get(requirement.id);
    if (!original) return { ...requirement, provenance: "confirmed" as const };
    if (original.layer !== requirement.layer) {
      throw new RequirementContractError(
        `Requirement "${requirement.id}" cannot change layer from ${original.layer} to ${requirement.layer}: the layer decides which evidence is allowed to settle it.`,
      );
    }
    if (confirmationShape(original) === confirmationShape(requirement)) return { ...requirement, provenance: original.provenance };
    return { ...requirement, provenance: "confirmed" as const };
  });

  return { ...submitted, requirements };
}
