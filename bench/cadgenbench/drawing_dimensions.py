"""Explicit, file-axis overall dimensions of an independently read STEP artifact."""

import math


VERSION = "step-brep-extents/1"
SCOPE = "AXIS_ALIGNED_OVERALL_EXTENTS_ONLY"


class StepDimensionError(ValueError):
    def __init__(self, evidence):
        self.evidence = evidence
        super().__init__(f"STEP_DIMENSION_{evidence['status']}: {evidence['reason']}")


def bounds_mm(part):
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib

    box = Bnd_Box()
    # Do not use a triangulation, or enlarge the box by per-entity tolerances.
    BRepBndLib.AddOptimal_s(part.wrapped, box, False, False)
    if box.IsVoid() or box.IsOpen():
        raise ValueError("No closed, finite bounding box")
    x0, y0, z0, x1, y1, z1 = box.Get()
    return x1 - x0, y1 - y0, z1 - z0


def verify_dimensions(part, contract):
    evidence = {"version": VERSION, "scope": SCOPE, "frame": "STEP_XYZ", "units": "mm"}
    tolerances = contract.get("sizeToleranceMm")
    if tolerances is None:
        return {**evidence, "status": "NOT_RUN",
                "reason": "No explicit STEP extent tolerances supplied."}

    nominal = contract.get("size")
    if (not isinstance(tolerances, (list, tuple)) or not isinstance(nominal, (list, tuple))
            or len(tolerances) != 3 or len(nominal) != 3
            or not any(x is not None for x in nominal)
            or any((value is None) != (tol is None)
                   or (value is not None and not (
                       type(value) in (float, int) and type(tol) in (float, int)
                       and math.isfinite(value) and math.isfinite(tol) and value > 0 and tol > 0
                       and math.isfinite(value + tol)
                   )) for value, tol in zip(nominal, tolerances))):
        raise StepDimensionError({**evidence, "status": "INCONCLUSIVE",
                                  "reason": "Missing or invalid paired XYZ nominal and tolerance values."})

    try:
        measured = bounds_mm(part)
        if len(measured) != 3 or not all(math.isfinite(x) and x > 0 for x in measured):
            raise ValueError("Non-positive or non-finite STEP extent")
    except Exception as exc:
        # The failure is to obtain a measurement, not a measured contradiction.
        raise StepDimensionError({**evidence, "status": "INCONCLUSIVE",
                                  "reason": "Could not measure finite XYZ extents in the STEP readback."}) from exc

    axes = []
    bad = []
    for axis, want, allowed, got in zip("XYZ", nominal, tolerances, measured):
        row = {"axis": axis, "measuredMm": got, "status": "NOT_RUN"}
        if want is not None:
            lower, upper = want - allowed, want + allowed
            row.update(nominalMm=want, toleranceMm=allowed, lowerLimitMm=lower, upperLimitMm=upper,
                       absoluteErrorMm=abs(got - want), status="PASS" if lower <= got <= upper else "MISMATCH")
            if row["status"] == "MISMATCH":
                bad.append(f"{axis} measured {got:.9g} mm, expected {want:.9g} ± {allowed:.9g} mm")
        axes.append(row)
    result = {**evidence, "axes": axes,
              "checkedAxisCount": sum(row["status"] != "NOT_RUN" for row in axes)}
    if bad:
        raise StepDimensionError({**result, "status": "MISMATCH", "reason": "; ".join(bad)})
    return {**result, "status": "PASS"}
