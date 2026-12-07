import type { ValidationResult } from "@/lib/mesh-validator";

export type ValidationProfile = "standard" | "cadam-visual" | "printable" | "functional";

const CADAM_VISUAL_NOT_APPLICABLE = new Set(["R001", "R002", "A001", "M001", "M002"]);

/**
 * The CADAM-style benchmark asks whether a prompt became a compilable,
 * renderable, parametric, visually matching model. It does not claim
 * printability or functional assembly. Manufacturing and functional rules are
 * therefore reported as not applicable rather than failed.
 *
 * This is a policy profile, not a loosening of a real measurement: the original
 * measured value and message stay in the row, but it cannot block this profile.
 */
export function resolveValidationProfile(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ValidationProfile {
  const raw = env.AGENTSCAD_VALIDATION_PROFILE?.trim().toLowerCase();
  if (raw === "cadam-visual") return "cadam-visual";
  if (raw === "printable") return "printable";
  if (raw === "functional") return "functional";
  return "standard";
}

export function applyValidationProfile(
  results: readonly ValidationResult[],
  profile: ValidationProfile = resolveValidationProfile(),
): ValidationResult[] {
  if (profile !== "cadam-visual") return [...results];
  return results.map((result) => {
    if (!CADAM_VISUAL_NOT_APPLICABLE.has(result.rule_id)) return result;
    // Idempotence: a second application must not prepend the explanation again.
    if (result.status === "SKIP"
      && result.passed === true
      && result.is_critical === false
      && result.message.startsWith("Skipped — not applicable to the CADAM visual profile.")) {
      return result;
    }
    return {
      ...result,
      passed: true,
      status: "SKIP",
      is_critical: false,
      message: `Skipped — not applicable to the CADAM visual profile. ${result.message}`,
    };
  });
}

export function isCadamVisualProfile(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return resolveValidationProfile(env) === "cadam-visual";
}
