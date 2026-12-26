/**
 * A requirement contract is what the user asked for, frozen into machine-readable
 * assertions. It is deliberately separate from the assembly declaration (what the
 * model proposes) and from observations (what a tool measured).
 *
 * Derivation is deterministic and conservative: only explicit statements become
 * requirements. Anything mentioned but not machine-checkable becomes an unknown
 * with the question that must be answered, never a guessed number.
 */
import { z } from "zod";

export const REQUIREMENT_LAYERS = ["intent", "parts", "assembly", "motion", "physical", "performance"] as const;
export type RequirementLayer = (typeof REQUIREMENT_LAYERS)[number];

/** Layers that can be settled without manufacturing a part. */
export const DIGITAL_LAYERS: ReadonlySet<RequirementLayer> = new Set(["intent", "parts", "assembly", "motion", "performance"]);

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const finite = z.number().finite();
const expected = z.union([
  z.object({ kind: z.literal("equals"), value: z.union([z.string().max(500), finite, z.boolean()]) }).strict(),
  z.object({ kind: z.literal("range"), min: finite, max: finite, unit: z.string().trim().min(1).max(20) }).strict(),
  /**
   * "At least this much", e.g. a rotation that must reach ±45°. An interval
   * cannot express it: a mechanism that turns further would fail for turning
   * further, which is not what the request asked.
   */
  z.object({ kind: z.literal("atLeast"), min: finite, unit: z.string().trim().min(1).max(20) }).strict(),
]).refine((value) => value.kind !== "range" || value.min <= value.max, "Range min must not exceed max");

export const ContractRequirementSchema = z.object({
  id,
  layer: z.enum(REQUIREMENT_LAYERS),
  required: z.boolean(),
  applicable: z.boolean(),
  expected,
  /** `default` means the pipeline asserted this, not the user. */
  provenance: z.enum(["request", "confirmed", "default"]),
  /** Exact request substring, or null when the assertion is a pipeline default. */
  statement: z.string().max(500).nullable(),
}).strict();

export const RequirementContractSchema = z.object({
  schemaVersion: z.literal(1),
  id,
  revision: z.number().int().min(1).max(1_000_000),
  /** Binds the contract to the exact request text it was derived from. */
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  capturedAt: z.string().datetime(),
  /** `digital` stops before manufacturing; `physical` additionally asserts real-world function. */
  targetLevel: z.enum(["digital", "physical"]),
  intent: z.object({
    kind: z.enum(["single-part", "revolute-hinge", "threaded", "gear-train", "crank-slider", "multi-cylinder", "assembly"]),
    summary: z.string().trim().min(1).max(500),
  }).strict(),
  requirements: z.array(ContractRequirementSchema).max(200),
  unknowns: z.array(z.object({
    id,
    question: z.string().trim().min(1).max(500),
    affects: z.array(z.enum(REQUIREMENT_LAYERS)).max(6),
  }).strict()).max(100),
  assumptions: z.array(z.string().trim().min(1).max(500)).max(100),
}).strict().superRefine((contract, ctx) => {
  const ids = new Set<string>();
  contract.requirements.forEach((requirement, index) => {
    if (ids.has(requirement.id)) ctx.addIssue({ code: "custom", path: ["requirements", index, "id"], message: `Duplicate requirement ID: ${requirement.id}` });
    ids.add(requirement.id);
  });
  const unknownIds = new Set<string>();
  contract.unknowns.forEach((unknown, index) => {
    if (unknownIds.has(unknown.id)) ctx.addIssue({ code: "custom", path: ["unknowns", index, "id"], message: `Duplicate unknown ID: ${unknown.id}` });
    unknownIds.add(unknown.id);
  });
});

export type ContractRequirement = z.infer<typeof ContractRequirementSchema>;
export type RequirementContract = z.infer<typeof RequirementContractSchema>;

export function validateRequirementContract(input: unknown) {
  return RequirementContractSchema.safeParse(input);
}

/** Requirements that belong to the contract's target level. */
export function requirementsInScope(contract: RequirementContract): ContractRequirement[] {
  if (contract.targetLevel === "physical") return [...contract.requirements];
  return contract.requirements.filter((requirement) => DIGITAL_LAYERS.has(requirement.layer));
}

/** Unknowns are not observations, but they must prevent an in-scope success claim. */
export function unknownsInScope(contract: RequirementContract): RequirementContract["unknowns"] {
  return contract.targetLevel === "physical"
    ? contract.unknowns
    : contract.unknowns.filter((unknown) => unknown.affects.some((layer) => DIGITAL_LAYERS.has(layer)));
}

/** Recover unresolved derived conditions omitted by an older confirmed record. */
export function withDerivedUnknowns(contract: RequirementContract, derived: RequirementContract): RequirementContract {
  const submittedUnknowns = new Set(contract.unknowns.map(item => item.id));
  const answered = new Map(contract.requirements.map(item => [item.id, item]));
  const derivedIds = new Set(derived.unknowns.map(item => item.id));
  return { ...contract, unknowns: [
    ...contract.unknowns.filter(item => !derivedIds.has(item.id)),
    ...derived.unknowns.filter(item => submittedUnknowns.has(item.id)
      || !answered.has(item.id) || !item.affects.includes(answered.get(item.id)!.layer)),
  ] };
}
