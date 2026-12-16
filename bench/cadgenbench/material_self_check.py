"""A read-only control for the global Boolean comparator, not an edit certificate."""
import math

BUDGET_MM3 = 0.001


def require_consistent_pair(first, second, first_only, second_only, first_mass, second_mass):
    from edit import ProofInconclusive

    if abs(first_mass - second_mass - (first_only - second_only)) > BUDGET_MM3:
        raise ProofInconclusive("Two-way material accounting does not close")
    lo, hi = first.bounding_box(), second.bounding_box()
    spans = [max(u, v) - min(i, j) for u, v, i, j in zip(lo.max, hi.max, lo.min, hi.min)]
    cap = math.prod(spans)
    if (not math.isfinite(cap) or
            max(first_only + second_mass, second_only + first_mass) > cap + BUDGET_MM3):
        raise ProofInconclusive("Implied material union exceeds the joint bounding box")

def compare_material(first, second):
    from edit import ProofInconclusive, material_mass, strict_material_cut

    result = {"version": "step-material-self-check/1", "budgetMm3": BUDGET_MM3,
              "verification": "strict-native-two-way-material", "candidateVerified": False}
    try:
        if any(len(part.solids()) != 1 or not part.is_valid for part in (first, second)):
            raise ProofInconclusive("Control requires two valid single-solid imports")
        first_mass, second_mass = material_mass(first), material_mass(second)
        a = material_mass(strict_material_cut(first, second))
        b = material_mass(strict_material_cut(second, first))
        require_consistent_pair(first, second, a, b, first_mass, second_mass)
    except (ProofInconclusive, RuntimeError, ValueError) as exc:
        return {**result, "status": "inconclusive", "reason": str(exc)}
    return {**result, "status": "pass" if a + b <= BUDGET_MM3 else "measuredDifference",
            "firstOnlyMm3": a, "secondOnlyMm3": b}


def check_identical_source(source, first, digest, eligible):
    from build123d import import_step
    from edit import sha256_file

    if not eligible:
        return {"version": "step-material-self-check/1", "budgetMm3": BUDGET_MM3,
                "candidateVerified": False, "status": "notRun",
                "reason": "Control requires one valid original solid"}
    second = import_step(source)
    if sha256_file(source) != digest:
        return {"version": "step-material-self-check/1", "budgetMm3": BUDGET_MM3,
                "candidateVerified": False, "status": "inconclusive",
                "reason": "Source changed during the independent no-edit readback"}
    result = compare_material(first, second)
    from plate_proof import compare as compare_plate
    result["analyticPlate"] = compare_plate(first, second)
    # Any measured difference on independently imported identical bytes is
    # a failed control, not a measured edit or an acceptable approximation.
    if result["status"] == "measuredDifference":
        result.update(status="inconclusive",
                      reason="Identical source imports did not yield zero material difference")
    return result
