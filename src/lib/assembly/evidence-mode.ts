export const ASSEMBLY_EVIDENCE_MODES = [
  "sampled",
  "continuous-translation",
] as const;

export type AssemblyEvidenceMode = (typeof ASSEMBLY_EVIDENCE_MODES)[number];

/** A missing query value keeps the historical sampled-only behavior. */
export function parseAssemblyEvidenceMode(value: string | null): AssemblyEvidenceMode | null {
  if (value === null || value === "" || value === "sampled") return "sampled";
  if (value === "continuous-translation") return "continuous-translation";
  return null;
}

export function requiresContinuousTranslation(mode: AssemblyEvidenceMode): boolean {
  return mode === "continuous-translation";
}
