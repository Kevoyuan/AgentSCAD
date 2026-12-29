"""Standalone read-only STEP comparison and requirement verification.

Reuses existing native B-rep readback, material accounting, bore/planar
inventories, and exact exterior boundary proof without mutating inputs or
executing arbitrary scripts.
"""

from __future__ import annotations

import hashlib
import math
import re
from pathlib import Path
from typing import Any

CHECKER_VERSION = "step-verify/1"
COMPARE_VERSION = "step-compare/1"
DEFAULT_LINEAR_TOL_MM = 1e-4
DEFAULT_VOLUME_TOL_MM3 = 0.001
DEFAULT_AREA_TOL_MM2 = 0.01
MAX_WITNESSES = 16
AXES = "XYZ"


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _detect_step_units(path: Path) -> str:
    """Best-effort detection of declared STEP length unit from file header/data."""
    try:
        text = path.read_text(encoding="latin-1", errors="ignore")
    except OSError:
        return "unknown"
    # Match explicit SI length unit entries (e.g. SI_UNIT(.MILLI.,.METRE.))
    if re.search(r"SI_UNIT\s*\(\s*\.MILLI\.\s*,\s*\.METRE\.\s*\)", text, re.IGNORECASE):
        return "mm"
    if re.search(r"CONVERSION_BASED_UNIT\s*\(\s*'INCH'", text, re.IGNORECASE):
        return "in"
    if re.search(r"SI_UNIT\s*\(\s*\$\s*,\s*\.METRE\.\s*\)", text, re.IGNORECASE):
        return "m"
    if re.search(r"SI_UNIT\s*\(\s*\.CENTI\.\s*,\s*\.METRE\.\s*\)", text, re.IGNORECASE):
        return "cm"
    return "unknown"


def _shape_witnesses(compound, *, limit: int = MAX_WITNESSES) -> list[dict[str, Any]]:
    from edit import material_mass

    solids = list(compound.solids()) if compound else []
    out: list[dict[str, Any]] = []
    for index, solid in enumerate(solids[:limit]):
        box = solid.bounding_box()
        lo = [round(float(x), 6) for x in box.min]
        hi = [round(float(x), 6) for x in box.max]
        center = [round((a + b) / 2.0, 6) for a, b in zip(lo, hi)]
        try:
            vol = round(float(material_mass(solid)), 6)
        except Exception:
            vol = None
        out.append({
            "index": index,
            "volumeMm3": vol,
            "minMm": lo,
            "maxMm": hi,
            "centerMm": center,
        })
    return out


def _box_intersection_volume(shape, region_box: list[list[float]]) -> float:
    from build123d import Solid
    from edit import ProofInconclusive, material_mass, strict_material_boolean

    lo, hi = region_box
    dx, dy, dz = (hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
    if dx <= 0 or dy <= 0 or dz <= 0:
        raise ProofInconclusive("Invalid protected region bounds")
    box = Solid.make_box(dx, dy, dz).translate(tuple(lo))
    overlap = strict_material_boolean(shape, box, "common")
    return float(material_mass(overlap))


def _subtract_boxes(shape, boxes: list[list[list[float]]]):
    from build123d import Solid
    from edit import ProofInconclusive, strict_material_cut

    remaining = shape
    for box_bounds in boxes:
        lo, hi = box_bounds
        dx, dy, dz = (hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
        if dx <= 0 or dy <= 0 or dz <= 0:
            raise ProofInconclusive("Invalid permitted change box bounds")
        box = Solid.make_box(dx, dy, dz).translate(tuple(lo))
        if not remaining or not remaining.solids():
            break
        remaining = strict_material_cut(remaining, box)
    return remaining


def _find_corresponding_bore(bores: list[dict[str, Any]], source_bore: dict[str, Any], tol: float) -> list[dict[str, Any]]:
    axis = source_bore["axis"]
    idx = AXES.index(axis)
    matches = []
    for cand in bores:
        if cand.get("axis") != axis:
            continue
        if all(
            k == idx or abs(float(cand["center"][k]) - float(source_bore["center"][k])) <= max(tol, 0.05)
            for k in range(3)
        ):
            matches.append(cand)
    return matches


def _find_corresponding_planar_face(
    faces: list[dict[str, Any]],
    source_face: dict[str, Any],
    tol: float,
) -> list[dict[str, Any]]:
    axis = source_face.get("axis")
    direction = source_face.get("direction")
    s_center = source_face.get("centerMm") or source_face.get("center")
    if axis not in AXES or direction is None or not s_center:
        return []
    idx = AXES.index(axis)
    matches = []
    for cand in faces:
        c_center = cand.get("centerMm") or cand.get("center")
        if cand.get("axis") != axis or cand.get("direction") != direction or not c_center:
            continue
        if all(
            k == idx or abs(float(c_center[k]) - float(s_center[k])) <= max(tol, 0.05)
            for k in range(3)
        ):
            matches.append(cand)
    return matches


def _measure_solid(path: Path) -> dict[str, Any]:
    from build123d import import_step
    from edit import axis_planar_faces, extreme_planes, inspect_features, material_mass
    from step_edit_preflight import axial_bounds
    from workspace import inspect_source_status

    digest = _sha256_file(path)
    units = _detect_step_units(path)
    info: dict[str, Any] = {
        "sha256": digest,
        "units": units,
        "frame": "native",
        "valid": False,
        "solidCount": 0,
        "shellCount": 0,
        "closedShells": False,
        "status": None,
        "extentsMm": None,
        "boundsMm": None,
        "volumeMm3": None,
        "bores": [],
        "planarFaces": [],
        "extremeFaces": [],
        "shape": None,
    }
    try:
        shape = import_step(path)
    except Exception as exc:
        info["status"] = {"status": "parseFailed", "error": str(exc)[:300]}
        return info

    valid = bool(shape.is_valid)
    solids = shape.solids()
    shells = shape.shells()
    solid_count = len(solids)
    shell_count = len(shells)
    status = inspect_source_status(path, valid, solid_count)
    closed_shells = False
    if shell_count > 0:
        try:
            from OCP.BRepCheck import BRepCheck_NoError, BRepCheck_Shell

            closed_shells = all(BRepCheck_Shell(s.wrapped).Closed() == BRepCheck_NoError for s in shells)
        except Exception:
            closed_shells = False

    info.update({
        "valid": valid,
        "solidCount": solid_count,
        "shellCount": shell_count,
        "closedShells": closed_shells,
        "status": status,
        "shape": shape,
    })

    if solid_count > 0:
        try:
            lo, hi = axial_bounds(shape)
            info["boundsMm"] = {
                "min": [round(float(x), 6) for x in lo],
                "max": [round(float(x), 6) for x in hi],
            }
            info["extentsMm"] = [round(float(b - a), 6) for a, b in zip(lo, hi)]
        except Exception:
            pass
        try:
            info["volumeMm3"] = round(float(material_mass(shape)), 6)
        except Exception:
            pass
        try:
            features = inspect_features(shape)
            info["bores"] = [f for f in features if f.get("kind") == "bore"]
        except Exception:
            pass
        try:
            info["planarFaces"] = [entry for _, entry in axis_planar_faces(shape)]
        except Exception:
            pass
        try:
            extremes = []
            for axis in AXES:
                for direction in (-1, 1):
                    pos, targets = extreme_planes(shape, axis, direction)
                    extremes.append({
                        "axis": axis,
                        "direction": direction,
                        "positionMm": pos,
                        "planarFaceCount": len(targets),
                    })
            info["extremeFaces"] = extremes
        except Exception:
            pass
    return info


def _public_solid_summary(info: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in info.items() if k != "shape"}


def _compute_material_diff(src_info: dict[str, Any], cand_info: dict[str, Any], volume_tol: float) -> dict[str, Any]:
    from edit import ProofInconclusive, material_mass, strict_material_cut
    from material_self_check import require_consistent_pair

    result: dict[str, Any] = {
        "status": "notRun",
        "budgetMm3": volume_tol,
        "addedMm3": None,
        "removedMm3": None,
        "netDeltaMm3": None,
        "addedWitnesses": [],
        "removedWitnesses": [],
        "reason": None,
        "_addedShape": None,
        "_removedShape": None,
    }
    src = src_info["shape"]
    cand = cand_info["shape"]
    if (
        src is None
        or cand is None
        or not src_info["valid"]
        or not cand_info["valid"]
        or src_info["solidCount"] != 1
        or cand_info["solidCount"] != 1
        or not src_info["closedShells"]
        or not cand_info["closedShells"]
    ):
        result["reason"] = "Two-way Boolean material diff requires two valid single-solid closed shapes."
        return result

    try:
        src_mass = float(material_mass(src))
        cand_mass = float(material_mass(cand))
        added_shape = strict_material_cut(cand, src)
        removed_shape = strict_material_cut(src, cand)
        added = float(material_mass(added_shape))
        removed = float(material_mass(removed_shape))
        require_consistent_pair(cand, src, added, removed, cand_mass, src_mass)
        result.update({
            "status": "measured",
            "addedMm3": round(added, 6),
            "removedMm3": round(removed, 6),
            "netDeltaMm3": round(added - removed, 6),
            "addedWitnesses": _shape_witnesses(added_shape),
            "removedWitnesses": _shape_witnesses(removed_shape),
            "_addedShape": added_shape,
            "_removedShape": removed_shape,
        })
    except (ProofInconclusive, RuntimeError, ValueError) as exc:
        result.update({
            "status": "inconclusive",
            "reason": str(exc)[:300],
        })
    return result


def compare_steps(
    source_path: Path,
    candidate_path: Path,
    *,
    volume_tol_mm3: float = DEFAULT_VOLUME_TOL_MM3,
) -> dict[str, Any]:
    """Compare two STEP files read-only and emit observations only."""
    src_info = _measure_solid(source_path)
    cand_info = _measure_solid(candidate_path)
    material = _compute_material_diff(src_info, cand_info, volume_tol_mm3)

    extents_delta = None
    if src_info["extentsMm"] is not None and cand_info["extentsMm"] is not None:
        extents_delta = [round(c - s, 6) for s, c in zip(src_info["extentsMm"], cand_info["extentsMm"])]

    volume_delta = None
    if src_info["volumeMm3"] is not None and cand_info["volumeMm3"] is not None:
        volume_delta = round(cand_info["volumeMm3"] - src_info["volumeMm3"], 6)

    units_match = (
        src_info["units"] == cand_info["units"]
        if src_info["units"] != "unknown" and cand_info["units"] != "unknown"
        else None
    )

    public_material = {k: v for k, v in material.items() if not k.startswith("_")}

    return {
        "version": COMPARE_VERSION,
        "observationsOnly": True,
        "candidateVerified": False,
        "source": _public_solid_summary(src_info),
        "candidate": _public_solid_summary(cand_info),
        "sourceSha256": src_info["sha256"],
        "candidateSha256": cand_info["sha256"],
        "unitsMatch": units_match,
        "frame": "native",
        "extentsDeltaMm": extents_delta,
        "volumeDeltaMm3": volume_delta,
        "materialDiff": public_material,
        "evidence": [],
        "warnings": (
            ["Material difference was inconclusive; do not treat as zero change."]
            if public_material["status"] == "inconclusive"
            else []
        ),
        "_internal": {
            "src": src_info,
            "cand": cand_info,
            "material": material,
        },
    }


def _select_bores(bores: list[dict[str, Any]], selector: dict[str, Any], tol: float) -> list[dict[str, Any]]:
    candidates = list(bores)
    axis = selector.get("axis")
    if axis is not None:
        candidates = [b for b in candidates if b.get("axis") == axis]

    diameter = selector.get("diameterMm")
    if diameter is not None:
        candidates = [b for b in candidates if abs(float(b["diameter"]) - float(diameter)) <= max(tol, 0.01)]

    coord = selector.get("coordinateMm") or {}
    for axis_name, value in coord.items():
        idx = AXES.index(axis_name)
        candidates = [b for b in candidates if abs(float(b["center"][idx]) - float(value)) <= max(tol, 0.05)]

    rank = selector.get("rank")
    if rank and candidates:
        by = rank["by"]
        order = rank["order"]

        def key_fn(item: dict[str, Any]) -> float:
            if by == "diameter":
                return float(item["diameter"])
            return float(item["center"][AXES.index(by)])

        target_val = min(key_fn(c) for c in candidates) if order == "min" else max(key_fn(c) for c in candidates)
        candidates = [c for c in candidates if abs(key_fn(c) - target_val) <= max(tol, 1e-4)]

    return candidates


def _select_planar_faces(
    faces: list[dict[str, Any]],
    selector: dict[str, Any],
    tol: float,
    area_tol: float,
) -> list[dict[str, Any]]:
    axis = selector.get("axis")
    direction = selector.get("direction")
    idx = AXES.index(axis) if axis in AXES else None

    def face_normal_matches(face: dict[str, Any]) -> bool:
        if axis is not None and face.get("axis") is not None:
            if face.get("axis") != axis:
                return False
            if direction is not None and face.get("direction") is not None:
                return int(face.get("direction")) == int(direction)
        normal = face.get("normal")
        if not normal or idx is None or direction is None:
            return True
        return abs(float(normal[idx]) - float(direction)) <= 1e-3

    def face_center(face: dict[str, Any]):
        return face.get("centerMm") or face.get("center")

    def face_area(face: dict[str, Any]):
        return face.get("areaMm2") if face.get("areaMm2") is not None else face.get("area")

    candidates = [f for f in faces if face_normal_matches(f)]
    coord = selector.get("coordinateMm") or {}
    for axis_name, value in coord.items():
        cidx = AXES.index(axis_name)
        candidates = [
            f for f in candidates
            if face_center(f) and abs(float(face_center(f)[cidx]) - float(value)) <= max(tol, 0.05)
        ]

    area = selector.get("areaMm2")
    if area is not None:
        candidates = [f for f in candidates if face_area(f) is not None and abs(float(face_area(f)) - float(area)) <= max(area_tol, 0.05)]

    rank = selector.get("rank")
    if rank and candidates:
        by = rank["by"]
        order = rank["order"]

        def key_fn(item: dict[str, Any]) -> float:
            if by == "area":
                return float(face_area(item))
            return float(face_center(item)[AXES.index(by)])

        target_val = min(key_fn(c) for c in candidates) if order == "min" else max(key_fn(c) for c in candidates)
        candidates = [c for c in candidates if abs(key_fn(c) - target_val) <= max(tol, 1e-4)]

    return candidates


def verify_steps(
    source_path: Path,
    candidate_path: Path,
    spec: dict[str, Any],
    *,
    spec_sha256: str,
) -> dict[str, Any]:
    """Verify candidate STEP against immutable source and explicit confirmed requirements."""
    tolerances = spec.get("tolerances") or {}
    linear_tol = float(tolerances.get("linearMm", DEFAULT_LINEAR_TOL_MM))
    volume_tol = float(tolerances.get("volumeMm3", DEFAULT_VOLUME_TOL_MM3))
    area_tol = float(tolerances.get("areaMm2", DEFAULT_AREA_TOL_MM2))

    comparison = compare_steps(source_path, candidate_path, volume_tol_mm3=volume_tol)
    internal = comparison.pop("_internal")
    src_info = internal["src"]
    cand_info = internal["cand"]
    material = internal["material"]

    evidence: list[dict[str, Any]] = []
    warnings: list[str] = list(comparison.get("warnings", []))
    clarification_required = False

    # 1. Immutable SHA-256 bindings
    if src_info["sha256"] != spec.get("sourceSha256"):
        evidence.append({
            "id": "binding:sourceSha256",
            "layer": "binding",
            "status": "FAIL",
            "scope": "immutable source bytes",
            "reason": "Source STEP SHA-256 does not match the specification.",
            "measurement": {
                "value": src_info["sha256"],
                "expected": spec.get("sourceSha256"),
            },
            "details": {"reasonCode": "SOURCE_HASH_MISMATCH"},
        })
    else:
        evidence.append({
            "id": "binding:sourceSha256",
            "layer": "binding",
            "status": "PASS",
            "scope": "immutable source bytes",
            "measurement": {"value": src_info["sha256"], "expected": spec.get("sourceSha256")},
        })

    if spec.get("candidateSha256"):
        ok = cand_info["sha256"] == spec["candidateSha256"]
        evidence.append({
            "id": "binding:candidateSha256",
            "layer": "binding",
            "status": "PASS" if ok else "FAIL",
            "scope": "immutable candidate bytes",
            "reason": None if ok else "Candidate STEP SHA-256 does not match the specification.",
            "measurement": {"value": cand_info["sha256"], "expected": spec["candidateSha256"]},
            "details": {} if ok else {"reasonCode": "CANDIDATE_HASH_MISMATCH"},
        })

    # 2. Units and coordinate frame (check BOTH source and candidate)
    expected_units = spec.get("units", "mm")
    src_units = src_info["units"]
    cand_units = cand_info["units"]
    if (
        (src_units != "unknown" and src_units != expected_units)
        or (cand_units != "unknown" and cand_units != expected_units)
        or (src_units != "unknown" and cand_units != "unknown" and src_units != cand_units)
    ):
        evidence.append({
            "id": "frame:units",
            "layer": "frame",
            "status": "FAIL",
            "scope": "source and candidate STEP length unit metadata",
            "reason": f"Unit mismatch: expected {expected_units}, source={src_units}, candidate={cand_units}.",
            "measurement": {"value": {"source": src_units, "candidate": cand_units}, "expected": expected_units},
            "details": {
                "reasonCode": "UNIT_MISMATCH",
                "expected": expected_units,
                "observed": {"source": src_units, "candidate": cand_units},
            },
        })
    elif src_units == "unknown" or cand_units == "unknown":
        evidence.append({
            "id": "frame:units",
            "layer": "frame",
            "status": "NOT_RUN",
            "scope": "source and candidate STEP length unit metadata",
            "reason": f"Unambiguous length unit header missing (source={src_units}, candidate={cand_units}).",
            "measurement": {"value": {"source": src_units, "candidate": cand_units}, "expected": expected_units},
            "details": {"reasonCode": "UNIT_UNKNOWN", "observed": {"source": src_units, "candidate": cand_units}},
        })
    else:
        evidence.append({
            "id": "frame:units",
            "layer": "frame",
            "status": "PASS",
            "scope": "source and candidate STEP length unit metadata",
            "measurement": {"value": {"source": src_units, "candidate": cand_units}, "expected": expected_units},
        })

    # 3. Structural validity
    expected_solids = spec.get("expectedSolidCount")
    struct_ok = (
        cand_info["valid"]
        and cand_info["solidCount"] > 0
        and cand_info["closedShells"]
        and (expected_solids is None or cand_info["solidCount"] == expected_solids)
    )
    if not struct_ok:
        code = "STEP_NO_SOLID" if cand_info["solidCount"] == 0 else (
            "STEP_OPEN_SHELL" if not cand_info["closedShells"] else (
                "STEP_SOLID_COUNT_MISMATCH" if expected_solids is not None and cand_info["solidCount"] != expected_solids
                else "STEP_INVALID_BREP"
            )
        )
        evidence.append({
            "id": "structural:candidate",
            "layer": "structural",
            "status": "FAIL",
            "scope": "B-rep validity, solid count, and shell closure",
            "reason": f"Candidate failed structural validity ({code}).",
            "measurement": {
                "value": {
                    "valid": cand_info["valid"],
                    "solidCount": cand_info["solidCount"],
                    "closedShells": cand_info["closedShells"],
                },
                "expected": {
                    "valid": True,
                    "solidCount": expected_solids if expected_solids is not None else ">=1",
                    "closedShells": True,
                },
            },
            "details": {"reasonCode": code},
        })
    else:
        evidence.append({
            "id": "structural:candidate",
            "layer": "structural",
            "status": "PASS",
            "scope": "B-rep validity, solid count, and shell closure",
            "measurement": {
                "value": {"valid": True, "solidCount": cand_info["solidCount"], "closedShells": True},
                "expected": {"valid": True, "solidCount": expected_solids if expected_solids is not None else ">=1", "closedShells": True},
            },
        })

    # 4. Two-way Boolean material diff & no-op check
    change_required = bool(spec.get("changeRequired", True)) and not bool(spec.get("acceptUnchanged", False))
    if material["status"] == "measured":
        total_change = float(material["addedMm3"]) + float(material["removedMm3"])
        if change_required and total_change <= volume_tol:
            evidence.append({
                "id": "material:changeRequired",
                "layer": "material",
                "status": "FAIL",
                "scope": "two-way Boolean material difference",
                "reason": f"No-op candidate refused: total material change {total_change} mm³ <= {volume_tol} mm³ while changeRequired is true.",
                "measurement": {"value": total_change, "unit": "mm3", "expected": f"> {volume_tol}", "tolerance": volume_tol},
                "details": {"reasonCode": "NO_OP_CANDIDATE"},
            })
        else:
            evidence.append({
                "id": "material:twoWayDiff",
                "layer": "material",
                "status": "PASS",
                "scope": "two-way Boolean material difference (necessary, not sufficient for semantics)",
                "measurement": {
                    "value": {"addedMm3": material["addedMm3"], "removedMm3": material["removedMm3"]},
                    "unit": "mm3",
                    "tolerance": volume_tol,
                },
            })
    else:
        evidence.append({
            "id": "material:twoWayDiff",
            "layer": "material",
            "status": "NOT_RUN" if material["status"] == "notRun" else "ERROR",
            "scope": "two-way Boolean material difference",
            "reason": material.get("reason") or "Material difference did not complete.",
            "details": {"reasonCode": "BOOLEAN_INCONCLUSIVE"},
        })

    # 4b. Permitted-change envelope & explicit preservation coverage
    permitted_boxes = spec.get("permittedChangeBoxesMm")
    permitted_direction = spec.get("permittedChangeDirection", "both")
    preservation_coverage = "incomplete-declared-checks-only"
    if permitted_boxes:
        if material["status"] != "measured":
            evidence.append({
                "id": "preservation:permittedEnvelope",
                "layer": "preservation",
                "status": "NOT_RUN",
                "scope": "two-way material difference outside declared permitted-change boxes",
                "reason": "Cannot verify permitted-change envelope because two-way Boolean material diff did not complete.",
                "details": {"reasonCode": "BOOLEAN_INCONCLUSIVE"},
            })
        else:
            from edit import material_mass

            try:
                out_added_shape = _subtract_boxes(material["_addedShape"], permitted_boxes)
                out_removed_shape = _subtract_boxes(material["_removedShape"], permitted_boxes)
                added_out = float(material_mass(out_added_shape)) if out_added_shape and out_added_shape.solids() else 0.0
                removed_out = float(material_mass(out_removed_shape)) if out_removed_shape and out_removed_shape.solids() else 0.0
                outside_total = round(added_out + removed_out, 6)
                direction_ok = True
                if permitted_direction == "remove" and float(material["addedMm3"]) > volume_tol:
                    direction_ok = False
                elif permitted_direction == "add" and float(material["removedMm3"]) > volume_tol:
                    direction_ok = False

                if outside_total > volume_tol:
                    witnesses = [
                        *[{"kind": "added", **w} for w in _shape_witnesses(out_added_shape)],
                        *[{"kind": "removed", **w} for w in _shape_witnesses(out_removed_shape)],
                    ]
                    evidence.append({
                        "id": "preservation:permittedEnvelope",
                        "layer": "preservation",
                        "status": "FAIL",
                        "scope": "two-way material difference outside declared permitted-change boxes",
                        "reason": (
                            f"Unintended material change outside permitted-change envelope: "
                            f"addedOutside={round(added_out, 6)} mm³, removedOutside={round(removed_out, 6)} mm³ "
                            f"(limit {volume_tol} mm³)."
                        ),
                        "measurement": {"value": outside_total, "expected": 0, "unit": "mm3", "tolerance": volume_tol},
                        "details": {
                            "reasonCode": "UNINTENDED_CHANGE_OUTSIDE_PERMITTED_REGION",
                            "expected": 0,
                            "observed": outside_total,
                            "unit": "mm3",
                            "witness": {
                                "addedOutsideMm3": round(added_out, 6),
                                "removedOutsideMm3": round(removed_out, 6),
                                "permittedChangeBoxesMm": permitted_boxes,
                                "witnesses": witnesses[:MAX_WITNESSES],
                            },
                        },
                    })
                    preservation_coverage = "full-envelope-checked"
                elif not direction_ok:
                    evidence.append({
                        "id": "preservation:permittedEnvelope",
                        "layer": "preservation",
                        "status": "FAIL",
                        "scope": "two-way material direction within declared permitted-change boxes",
                        "reason": (
                            f"Unexpected material direction: permitted='{permitted_direction}', "
                            f"added={material['addedMm3']} mm³, removed={material['removedMm3']} mm³."
                        ),
                        "measurement": {
                            "value": {"addedMm3": material["addedMm3"], "removedMm3": material["removedMm3"]},
                            "expected": permitted_direction,
                            "unit": "mm3",
                            "tolerance": volume_tol,
                        },
                        "details": {
                            "reasonCode": "UNEXPECTED_MATERIAL_DIRECTION",
                            "expected": permitted_direction,
                            "observed": {"addedMm3": material["addedMm3"], "removedMm3": material["removedMm3"]},
                        },
                    })
                    preservation_coverage = "full-envelope-checked"
                else:
                    evidence.append({
                        "id": "preservation:permittedEnvelope",
                        "layer": "preservation",
                        "status": "PASS",
                        "scope": "two-way material difference outside declared permitted-change boxes (necessary, not sufficient for semantics)",
                        "measurement": {"value": outside_total, "expected": 0, "unit": "mm3", "tolerance": volume_tol},
                        "details": {
                            "permittedChangeDirection": permitted_direction,
                            "permittedChangeBoxesMm": permitted_boxes,
                        },
                    })
                    preservation_coverage = "full-envelope-checked"
            except Exception as exc:
                evidence.append({
                    "id": "preservation:permittedEnvelope",
                    "layer": "preservation",
                    "status": "ERROR",
                    "scope": "two-way material difference outside declared permitted-change boxes",
                    "reason": f"Permitted-change envelope check failed: {str(exc)[:200]}",
                    "details": {"reasonCode": "BOOLEAN_INCONCLUSIVE"},
                })
    else:
        evidence.append({
            "id": "preservation:coverage",
            "layer": "preservation",
            "status": "NOT_RUN",
            "scope": "global non-target material preservation",
            "reason": (
                "No permittedChangeBoxesMm envelope was declared. Passing target and protected-feature "
                "checks alone does not prove all non-target material is preserved."
            ),
            "details": {
                "reasonCode": "PRESERVATION_COVERAGE_INCOMPLETE",
                "guidance": "Declare permittedChangeBoxesMm (and optionally permittedChangeDirection) to check all material outside the intended edit region.",
            },
        })

    # 5. Explicit confirmed requirements
    for req in spec.get("requirements", []):
        req_id = req["id"]
        kind = req.get("kind")

        if kind == "bore":
            tol = float(req.get("toleranceMm", linear_tol))
            candidate_only = bool(req.get("candidateOnly", False))
            bound_source = None
            if candidate_only:
                matches = _select_bores(cand_info["bores"], req["selector"], tol)
                scope_label = "candidate-only observation; source target not bound"
            else:
                src_sel = req.get("sourceSelector") or req["selector"]
                src_matches = _select_bores(src_info["bores"], src_sel, tol)
                if len(src_matches) == 0:
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "requirement",
                        "status": "FAIL",
                        "scope": "source-bound straight through-bore measurement",
                        "reason": f"No source bore matched selector for requirement '{req_id}'.",
                        "details": {"reasonCode": "SOURCE_TARGET_NOT_FOUND", "target": req_id},
                    })
                    continue
                if len(src_matches) > 1:
                    clarification_required = True
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "requirement",
                        "status": "NOT_RUN",
                        "scope": "source-bound straight through-bore measurement",
                        "reason": f"Ambiguous source target: {len(src_matches)} source bores matched selector for '{req_id}'.",
                        "details": {"reasonCode": "AMBIGUOUS_TARGET", "target": req_id, "candidates": src_matches[:8]},
                    })
                    continue
                bound_source = src_matches[0]
                matches = _find_corresponding_bore(cand_info["bores"], bound_source, tol)
                scope_label = "source-bound straight through-bore measurement"

            if len(matches) == 0:
                evidence.append({
                    "id": f"req:{req_id}",
                    "layer": "requirement",
                    "status": "FAIL",
                    "scope": scope_label,
                    "reason": f"No corresponding bore matched on candidate for requirement '{req_id}'.",
                    "details": {
                        "reasonCode": "TARGET_NOT_FOUND",
                        "target": req_id,
                        **({"candidateOnly": True} if candidate_only else {"sourceTarget": bound_source}),
                    },
                })
            elif len(matches) > 1:
                clarification_required = True
                evidence.append({
                    "id": f"req:{req_id}",
                    "layer": "requirement",
                    "status": "NOT_RUN",
                    "scope": scope_label,
                    "reason": f"Ambiguous target: {len(matches)} candidate bores matched for '{req_id}'.",
                    "details": {
                        "reasonCode": "AMBIGUOUS_TARGET",
                        "target": req_id,
                        "candidates": matches[:8],
                        **({"candidateOnly": True} if candidate_only else {"sourceTarget": bound_source}),
                    },
                })
            else:
                bore = matches[0]
                exp_d = float(req["expectedDiameterMm"])
                obs_d = float(bore["diameter"])
                ok = abs(obs_d - exp_d) <= tol
                reason_parts = []
                if not ok:
                    reason_parts.append(f"diameter observed {obs_d} mm != expected {exp_d} mm (±{tol} mm)")
                if req.get("expectedStartMm") is not None and abs(float(bore["start"]) - float(req["expectedStartMm"])) > tol:
                    ok = False
                    reason_parts.append(f"start observed {bore['start']} mm != expected {req['expectedStartMm']} mm (±{tol} mm)")
                if req.get("expectedEndMm") is not None and abs(float(bore["end"]) - float(req["expectedEndMm"])) > tol:
                    ok = False
                    reason_parts.append(f"end observed {bore['end']} mm != expected {req['expectedEndMm']} mm (±{tol} mm)")
                base_details = {"candidateOnly": True} if candidate_only else {"sourceTarget": bound_source}
                evidence.append({
                    "id": f"req:{req_id}",
                    "layer": "requirement",
                    "status": "PASS" if ok else "FAIL",
                    "scope": scope_label,
                    "reason": None if ok else "; ".join(reason_parts),
                    "measurement": {"value": obs_d, "expected": exp_d, "unit": "mm", "tolerance": tol},
                    "details": base_details if ok else {
                        **base_details,
                        "reasonCode": "BORE_DIAMETER_MISMATCH",
                        "target": req_id,
                        "expected": exp_d,
                        "observed": obs_d,
                        "unit": "mm",
                        "witness": {"centerMm": bore["center"], "axis": bore["axis"], "startMm": bore["start"], "endMm": bore["end"]},
                    },
                })

        elif kind == "planarBoundary":
            tol = float(req.get("toleranceMm", linear_tol))
            candidate_only = bool(req.get("candidateOnly", False))
            bound_source = None
            if candidate_only:
                matches = _select_planar_faces(cand_info["planarFaces"], req["selector"], tol, area_tol)
                scope_label = "candidate-only observation; source target not bound"
            else:
                src_sel = req.get("sourceSelector") or req["selector"]
                src_matches = _select_planar_faces(src_info["planarFaces"], src_sel, tol, area_tol)
                if len(src_matches) == 0:
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "requirement",
                        "status": "FAIL",
                        "scope": "source-bound axis-aligned planar face boundary",
                        "reason": f"No source planar face matched selector for requirement '{req_id}'.",
                        "details": {"reasonCode": "SOURCE_TARGET_NOT_FOUND", "target": req_id},
                    })
                    continue
                if len(src_matches) > 1:
                    clarification_required = True
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "requirement",
                        "status": "NOT_RUN",
                        "scope": "source-bound axis-aligned planar face boundary",
                        "reason": f"Ambiguous source target: {len(src_matches)} source planar faces matched selector for '{req_id}'.",
                        "details": {"reasonCode": "AMBIGUOUS_TARGET", "target": req_id, "candidates": src_matches[:8]},
                    })
                    continue
                bound_source = src_matches[0]
                matches = _find_corresponding_planar_face(cand_info["planarFaces"], bound_source, tol)
                scope_label = "source-bound axis-aligned planar face boundary"

            if len(matches) == 0:
                evidence.append({
                    "id": f"req:{req_id}",
                    "layer": "requirement",
                    "status": "FAIL",
                    "scope": scope_label,
                    "reason": f"No corresponding planar face matched on candidate for requirement '{req_id}'.",
                    "details": {
                        "reasonCode": "TARGET_NOT_FOUND",
                        "target": req_id,
                        **({"candidateOnly": True} if candidate_only else {"sourceTarget": bound_source}),
                    },
                })
            elif len(matches) > 1:
                clarification_required = True
                evidence.append({
                    "id": f"req:{req_id}",
                    "layer": "requirement",
                    "status": "NOT_RUN",
                    "scope": scope_label,
                    "reason": f"Ambiguous target: {len(matches)} candidate planar faces matched for '{req_id}'.",
                    "details": {
                        "reasonCode": "AMBIGUOUS_TARGET",
                        "target": req_id,
                        "candidates": matches[:8],
                        **({"candidateOnly": True} if candidate_only else {"sourceTarget": bound_source}),
                    },
                })
            else:
                face = matches[0]
                axis_idx = AXES.index(req["selector"]["axis"])
                f_center = face.get("centerMm") or face.get("center")
                f_area = face.get("areaMm2") if face.get("areaMm2") is not None else face.get("area")
                obs_pos = float(f_center[axis_idx])
                exp_pos = float(req["expectedPositionMm"])
                ok = abs(obs_pos - exp_pos) <= tol
                reasons = []
                if not ok:
                    reasons.append(f"position observed {obs_pos} mm != expected {exp_pos} mm (±{tol} mm)")
                if req.get("expectedAreaMm2") is not None:
                    obs_area = float(f_area)
                    exp_area = float(req["expectedAreaMm2"])
                    if abs(obs_area - exp_area) > area_tol:
                        ok = False
                        reasons.append(f"area observed {obs_area} mm² != expected {exp_area} mm² (±{area_tol} mm²)")
                base_details = {"candidateOnly": True} if candidate_only else {"sourceTarget": bound_source}
                evidence.append({
                    "id": f"req:{req_id}",
                    "layer": "requirement",
                    "status": "PASS" if ok else "FAIL",
                    "scope": scope_label,
                    "reason": None if ok else "; ".join(reasons),
                    "measurement": {"value": obs_pos, "expected": exp_pos, "unit": "mm", "tolerance": tol},
                    "details": base_details if ok else {
                        **base_details,
                        "reasonCode": "PLANAR_POSITION_MISMATCH",
                        "target": req_id,
                        "expected": exp_pos,
                        "observed": obs_pos,
                        "unit": "mm",
                        "witness": {"centerMm": f_center, "areaMm2": f_area, "axis": face.get("axis"), "direction": face.get("direction")},
                    },
                })

        elif kind == "protectedRegion":
            vol_tol = float(req.get("volumeToleranceMm3", volume_tol))
            box = req["regionBoxMm"]
            require_exact = bool(req.get("requireExactExterior", False))
            if require_exact:
                if not permitted_boxes:
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": "NOT_RUN",
                        "scope": "exact trimmed-face exterior boundary certificate",
                        "reason": (
                            "requireExactExterior=true requires explicit permittedChangeBoxesMm to define "
                            "the disjoint edit region whose exterior must remain exactly unchanged."
                        ),
                        "details": {"reasonCode": "EXACT_EXTERIOR_REQUIRES_PERMITTED_BOXES", "target": req_id},
                    })
                    continue
                from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside

                try:
                    cert = verify_unchanged_boundary_outside(src_info["shape"], cand_info["shape"], permitted_boxes)
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": "PASS",
                        "scope": "exact trimmed-face exterior boundary certificate outside permittedChangeBoxesMm",
                        "measurement": {"value": cert, "expected": "exact-match"},
                        "details": {"requireExactExterior": True, "target": req_id},
                    })
                except BoundaryProofError as exc:
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": "NOT_RUN",
                        "scope": "exact trimmed-face exterior boundary certificate outside permittedChangeBoxesMm",
                        "reason": f"Exact exterior proof not established: {str(exc)[:240]}",
                        "details": {"reasonCode": "EXACT_EXTERIOR_INCONCLUSIVE", "requireExactExterior": True, "target": req_id},
                    })
                continue

            if material["status"] != "measured":
                evidence.append({
                    "id": f"req:{req_id}",
                    "layer": "protected",
                    "status": "NOT_RUN",
                    "scope": "protected region material invariance",
                    "reason": "Cannot verify protected region because two-way Boolean material diff did not complete.",
                    "details": {"reasonCode": "BOOLEAN_INCONCLUSIVE", "target": req_id},
                })
            else:
                try:
                    added_in = _box_intersection_volume(material["_addedShape"], box)
                    removed_in = _box_intersection_volume(material["_removedShape"], box)
                    changed_in = round(added_in + removed_in, 6)
                    ok = changed_in <= vol_tol
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": "PASS" if ok else "FAIL",
                        "scope": "protected region material invariance",
                        "reason": None if ok else f"Protected region '{req_id}' changed by {changed_in} mm³ (limit {vol_tol} mm³).",
                        "measurement": {"value": changed_in, "expected": 0, "unit": "mm3", "tolerance": vol_tol},
                        "details": {} if ok else {
                            "reasonCode": "PROTECTED_REGION_CHANGED",
                            "target": req_id,
                            "expected": 0,
                            "observed": changed_in,
                            "unit": "mm3",
                            "witness": {"regionBoxMm": box, "addedMm3": round(added_in, 6), "removedMm3": round(removed_in, 6)},
                        },
                    })
                except Exception as exc:
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": "ERROR",
                        "scope": "protected region material invariance",
                        "reason": f"Protected region check failed: {str(exc)[:200]}",
                        "details": {"reasonCode": "BOOLEAN_INCONCLUSIVE", "target": req_id},
                    })

        elif kind == "protectedFeature":
            tol = float(req.get("toleranceMm", linear_tol))
            ftype = req["featureType"]
            if ftype == "bore":
                src_matches = _select_bores(src_info["bores"], req["selector"], tol)
                cand_matches = _select_bores(cand_info["bores"], req["selector"], tol)
                if len(src_matches) != 1 or len(cand_matches) != 1:
                    if len(src_matches) > 1 or len(cand_matches) > 1:
                        clarification_required = True
                        code, status_val = "AMBIGUOUS_TARGET", "NOT_RUN"
                    else:
                        code, status_val = "PROTECTED_FEATURE_CHANGED", "FAIL"
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": status_val,
                        "scope": "protected bore invariance",
                        "reason": f"Protected bore '{req_id}' matched {len(src_matches)} on source and {len(cand_matches)} on candidate.",
                        "details": {"reasonCode": code, "target": req_id},
                    })
                else:
                    sb, cb = src_matches[0], cand_matches[0]
                    ok = (
                        abs(float(sb["diameter"]) - float(cb["diameter"])) <= tol
                        and abs(float(sb["start"]) - float(cb["start"])) <= tol
                        and abs(float(sb["end"]) - float(cb["end"])) <= tol
                    )
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": "PASS" if ok else "FAIL",
                        "scope": "protected bore invariance",
                        "reason": None if ok else f"Protected bore '{req_id}' changed dimensions.",
                        "measurement": {"value": float(cb["diameter"]), "expected": float(sb["diameter"]), "unit": "mm", "tolerance": tol},
                        "details": {} if ok else {
                            "reasonCode": "PROTECTED_FEATURE_CHANGED",
                            "target": req_id,
                            "expected": float(sb["diameter"]),
                            "observed": float(cb["diameter"]),
                            "unit": "mm",
                            "witness": {"source": sb, "candidate": cb},
                        },
                    })
            else:
                src_matches = _select_planar_faces(src_info["planarFaces"], req["selector"], tol, area_tol)
                cand_matches = _select_planar_faces(cand_info["planarFaces"], req["selector"], tol, area_tol)
                if len(src_matches) != 1 or len(cand_matches) != 1:
                    if len(src_matches) > 1 or len(cand_matches) > 1:
                        clarification_required = True
                        code, status_val = "AMBIGUOUS_TARGET", "NOT_RUN"
                    else:
                        code, status_val = "PROTECTED_FEATURE_CHANGED", "FAIL"
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": status_val,
                        "scope": "protected planar boundary invariance",
                        "reason": f"Protected planar boundary '{req_id}' matched {len(src_matches)} on source and {len(cand_matches)} on candidate.",
                        "details": {"reasonCode": code, "target": req_id},
                    })
                else:
                    sf, cf = src_matches[0], cand_matches[0]
                    axis_idx = AXES.index(req["selector"]["axis"])
                    sf_center = sf.get("centerMm") or sf.get("center")
                    cf_center = cf.get("centerMm") or cf.get("center")
                    sf_area = sf.get("areaMm2") if sf.get("areaMm2") is not None else sf.get("area")
                    cf_area = cf.get("areaMm2") if cf.get("areaMm2") is not None else cf.get("area")
                    ok = (
                        abs(float(sf_center[axis_idx]) - float(cf_center[axis_idx])) <= tol
                        and abs(float(sf_area) - float(cf_area)) <= area_tol
                    )
                    evidence.append({
                        "id": f"req:{req_id}",
                        "layer": "protected",
                        "status": "PASS" if ok else "FAIL",
                        "scope": "protected planar boundary invariance",
                        "reason": None if ok else f"Protected planar boundary '{req_id}' shifted or changed area.",
                        "measurement": {
                            "value": float(cf_center[axis_idx]),
                            "expected": float(sf_center[axis_idx]),
                            "unit": "mm",
                            "tolerance": tol,
                        },
                        "details": {} if ok else {
                            "reasonCode": "PROTECTED_FEATURE_CHANGED",
                            "target": req_id,
                            "witness": {"source": sf, "candidate": cf},
                        },
                    })

        else:
            # Unsupported or unrecognized requirement: NEVER PASS.
            evidence.append({
                "id": f"req:{req_id}",
                "layer": "requirement",
                "status": "NOT_RUN",
                "scope": "unsupported requirement",
                "reason": req.get("description") or f"Requirement kind '{kind}' is not supported by {CHECKER_VERSION}.",
                "details": {"reasonCode": "UNSUPPORTED_REQUIREMENT", "target": req_id},
            })

    return {
        **comparison,
        "version": CHECKER_VERSION,
        "observationsOnly": False,
        "candidateVerified": False,
        "preservationCoverage": preservation_coverage,
        "semanticCertification": "not-claimed",
        "specSha256": spec_sha256,
        "tolerances": {"linearMm": linear_tol, "volumeMm3": volume_tol, "areaMm2": area_tol},
        "clarificationRequired": clarification_required,
        "evidence": evidence,
        "warnings": warnings,
    }
