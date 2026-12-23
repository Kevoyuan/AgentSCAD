"""Constrained STEP edits. All lengths are in millimetres."""

import hashlib
import json
import math
import re
import sys
import tempfile
import time
from contextlib import nullcontext
from pathlib import Path

from build123d import GeomType, Plane, Solid, export_step, import_step
from cylinder_support import CylinderEvidenceError, cylinder_support
from bore_spacing_evidence import SpacingConflict, matching_pairs, parse_spacing
from build123d.topology.shape_core import SkipClean
from outer_instruction import OuterSelectionConflict, compile_outer_shrink
from review_checkpoint import record_readback_checkpoint
from step_edit_preflight import axial_bounds

AXES = "XYZ"
EPS = 1e-4


def cylinders(shape):
    groups = {}
    for face in shape.faces().filter_by(GeomType.CYLINDER):
        axis, radius = cylinder_support(face)
        i = max(range(3), key=lambda j: abs(tuple(axis.direction)[j]))
        if abs(tuple(axis.direction)[i]) < 1 - 1e-9:
            continue
        center = list(axis.position)
        center[i] = 0
        box = face.bounding_box()
        lo, hi = tuple(box.min)[i], tuple(box.max)[i]
        area = face.area
        if not all(math.isfinite(x) for x in (lo, hi, area)) or hi <= lo or area <= 0:
            raise CylinderEvidenceError("CYLINDER_TRIM_UNVERIFIED: invalid axial extent or face area")
        if hi - lo < EPS:
            continue
        sense = (face.position_at(0.5, 0.5) - axis.position).dot(face.normal_at())
        if not math.isfinite(sense) or sense == 0:
            raise CylinderEvidenceError("CYLINDER_TRIM_UNVERIFIED: invalid wall orientation")
        inside = sense < 0
        key = (i, inside, *(round(x, 5) for x in [*center, lo, hi, radius]))
        item = groups.setdefault(
            key,
            {
                "axis": AXES[i],
                "center": center,
                "start": lo,
                "end": hi,
                "diameter": radius * 2,
                "inside": inside,
                "coverage": 0,
            },
        )
        item["coverage"] += area / (math.tau * radius * (hi - lo))
    for item in groups.values():
        full = abs(item["coverage"] - 1) < 1e-4
        item["kind"] = (
            ("bore" if item["inside"] else "boss") if full else "partial cylinder"
        )
    return list(groups.values())


def faceted_bores(shape):
    """Match opposite regular polygon openings in a planar STEP mesh."""
    from build123d import Face

    if any(face.geom_type != GeomType.PLANE for face in shape.faces()):
        return
    caps = {}
    for face in shape.clean().faces():
        normal = list(face.normal_at())
        i = max(range(3), key=lambda j: abs(normal[j]))
        if abs(normal[i]) < 1 - 1e-9:
            continue
        for wire in face.inner_wires():
            points = [list(v.center()) for v in wire.vertices()]
            n = len(points)
            if n < 12 or len(wire.edges().filter_by(GeomType.LINE)) != n:
                continue
            center = [sum(values) / n for values in zip(*points)]
            radius = math.dist(points[0], center)
            chord = 2 * radius * math.sin(math.pi / n)
            if any(abs(math.dist(v, center) - radius) > EPS for v in points) or any(
                abs(e.length - chord) > EPS for e in wire.edges()
            ):
                continue
            level = center[i]
            center[i] = 0
            key = (
                i,
                tuple(
                    sorted(
                        tuple(round(x, 5) for j, x in enumerate(v) if j != i)
                        for v in points
                    )
                ),
            )
            caps.setdefault(key, []).append((level, normal[i], wire, center, radius))
    for (i, _), ends in caps.items():
        if len(ends) != 2:
            continue
        (lo, lower, wire, center, radius), (hi, upper, *_) = sorted(
            ends, key=lambda e: e[0]
        )
        if lower >= 0 or upper <= 0 or hi - lo < EPS:
            continue
        direction = [0, 0, 0]
        direction[i] = hi - lo
        prism = Solid.extrude(Face(wire), direction)
        if volume(shape.intersect(prism)) > EPS:
            continue
        yield (
            {
                "kind": "bore",
                "axis": AXES[i],
                "diameter": radius * 2,
                "center": center,
                "start": lo,
                "end": hi,
                "facets": len(wire.edges()),
            },
            prism,
        )


def inspect_features(shape):
    return cylinders(shape) + [feature for feature, _ in faceted_bores(shape)]


def slot_openings(shape):
    """Recognize planar capsule openings with tangent straight sides."""
    for face in shape.faces().filter_by(GeomType.PLANE):
        for wire in face.inner_wires():
            edges = wire.edges()
            # STEP producers may partition a single line or circular arc into
            # several co-domain edges. Canonicalize only the detached opening
            # wire used for recognition; never alter the source solid.
            if len(edges) > 4:
                if any(e.geom_type not in (GeomType.LINE, GeomType.CIRCLE) for e in edges):
                    continue
                from build123d import Wire
                from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
                from OCP.TopoDS import TopoDS
                try:
                    unify = ShapeUpgrade_UnifySameDomain(wire.wrapped, True, False, False)
                    unify.SetSafeInputMode(True)
                    # Imported analytic side fragments can straddle OCCT's
                    # default angular comparison at STEP decimal precision.
                    # This recognition-only angular bound is smaller than the
                    # selector's directional comparison; material acceptance,
                    # original source topology and linear tolerance stay intact.
                    unify.SetAngularTolerance(1e-10)
                    unify.Build()
                    merged = Wire(TopoDS.Wire_s(unify.Shape()))
                    if (not merged.is_valid or not merged.is_closed
                            or abs(wire.length - merged.length) > EPS):
                        continue
                    edges = merged.edges()
                except (ValueError, RuntimeError):
                    continue
            arcs = edges.filter_by(GeomType.CIRCLE)
            sides = edges.filter_by(GeomType.LINE)
            if len(edges) != 4 or len(arcs) != 2 or len(sides) != 2:
                continue
            radius = arcs[0].radius
            centers = [arc.arc_center for arc in arcs]
            span = (centers[0] - centers[1]).length
            if any(
                abs(a.radius - radius) > EPS or abs(a.length - math.pi * radius) > EPS
                for a in arcs
            ):
                continue
            if any(abs(edge.length - span) > EPS for edge in sides):
                continue
            yield {
                "kind": "slot opening",
                "width": 2 * radius,
                "length": span + 2 * radius,
                "centers": [list(c) for c in centers],
                "normal": list(face.normal_at()),
            }


def tube(feature, diameter):
    i = AXES.index(feature["axis"])
    origin = feature["center"].copy()
    origin[i] = feature["start"]
    direction = [0, 0, 0]
    direction[i] = 1
    return Solid.make_cylinder(
        diameter / 2,
        feature["end"] - feature["start"],
        Plane(origin=origin, z_dir=direction),
    )


class AmbiguousTarget(ValueError):
    pass


class VisualBoreCandidates(AmbiguousTarget):
    def __init__(self, candidates):
        super().__init__(f"Expected one measured bore stage, found {len(candidates)}")
        self.eligible = tuple(candidates)


class AmbiguousRibDatum(AmbiguousTarget):
    def __init__(self, message, candidates):
        super().__init__(message)
        self.candidates = candidates


class AmbiguousBoreDatum(AmbiguousTarget):
    def __init__(self, message, choices, features, basis):
        super().__init__(message)
        self.eligible = tuple(choices)
        self.basis = basis
        self.candidates = self.original_candidates(features)

    def original_candidates(self, features):
        choice_keys = {id(f) for f in self.eligible}
        return [dict(f, id=i, basis=self.basis)
                for i, f in enumerate(features) if id(f) in choice_keys][:32]


class AmbiguousCentralBore(AmbiguousBoreDatum):
    pass


class AmbiguousExtremeGrowth(AmbiguousTarget):
    def __init__(self, message, candidates):
        super().__init__(message)
        self.candidates = candidates[:32]


class AmbiguousMountingDatum(AmbiguousTarget):
    def __init__(self, message, candidates):
        super().__init__(message)
        self.candidates = candidates[:32]


class AmbiguousAnnularSpans(AmbiguousTarget):
    def __init__(self, message, candidates):
        super().__init__(message)
        self.candidates = candidates[:32]


def unique(items):
    if len(items) != 1:
        raise AmbiguousTarget(f"Expected one feature, found {len(items)}")
    return items[0]


def extreme_planes(shape, axis, sign):
    i = AXES.index(axis)
    def extreme(part):
        bounds = part.bounding_box()
        return tuple(bounds.max if sign > 0 else bounds.min)[i]
    before = extreme(shape)
    return before, [
        f for f in shape.faces().filter_by(GeomType.PLANE)
        if tuple(f.normal_at())[i] * sign > 1 - 1e-8 and abs(extreme(f) - before) < EPS
    ]


def extend(shape, axis, sign, distance, *, expected_position=None, disc=None,
           preserve_faces=False, disc_target=None):
    before, faces = extreme_planes(shape, axis, sign)
    if expected_position is not None and abs(before - expected_position) >= EPS:
        raise ValueError("Selected face position changed; inspect the original STEP again")
    face = unique(faces)
    if disc is not None:
        center = tuple(face.center())
        axis_index = AXES.index(axis)
        if (
            len(face.wires()) != 1
            or {edge.geom_type for edge in face.outer_wire().edges()} != {GeomType.CIRCLE}
            or any(abs(center[j] - disc["center"][j]) >= EPS for j in range(3) if j != axis_index)
            or not math.isclose(face.area, math.pi * (disc["diameter"] / 2) ** 2, rel_tol=1e-6, abs_tol=EPS)
        ):
            raise ValueError("The chosen cylinder does not end at a complete planar disc")
        lo, hi = exact_outer_cylinder_limits(shape, disc)
        old_plane, fixed = (hi, lo) if sign > 0 else (lo, hi)
        if abs(old_plane - center[axis_index]) >= EPS:
            raise ProofInconclusive("The cylindrical shoulder does not reach the stated end disc")
        exact_old = hi - lo
        target = exact_old + distance if disc_target is None else disc_target
        result, region, report = extend_planar_faces(shape, [{
            "axis": axis, "direction": sign, "expectedCenterMm": list(center),
            "expectedAreaMm2": face.area, "distanceMm": target - exact_old,
        }], single=True)
        report.update(discOriginalThicknessMm=exact_old, discFixedPlaneMm=fixed, targetDiscThicknessMm=target)
        return result, region, report
    region = Solid.extrude(face, face.normal_at() * distance)
    if preserve_faces:
        # A cap at the global extreme can only touch the new prism at the
        # attachment plane. Preserve those coincident faces for proof below.
        with SkipClean():
            result = shape.fuse(region)
    else:
        result = shape.fuse(region)
    return (
        result,
        region,
        {
            "operation": "extend",
            "axis": axis,
            "before": before,
            "expected": before + sign * distance,
            "volumeDelta": face.area * distance,
            **({"addOnly": True} if preserve_faces else {}),
        },
    )


def same_cylinder_axis(a, b):
    return a["axis"] == b["axis"] and math.dist(a["center"], b["center"]) < EPS


def central_bore_candidates(shape, features, bores):
    """Distinguish a bounding-box center from evidence for an off-center sleeve."""
    center = list(shape.bounding_box().center())
    centered = [
        f for f in bores
        if all(abs(f["center"][j] - center[j]) < EPS
               for j in range(3) if j != AXES.index(f["axis"]))
    ]
    if centered:
        return centered, "bounding-box-axis", True

    stages = [f for f in bores if "facets" not in f]
    exterior = [f for f in features if f["kind"] in ("boss", "partial cylinder")
                and f.get("inside") is False]
    # Require >=2 measured bore stages, with a larger coaxial exterior face
    # overlapping at least one stage. Do not equate coaxiality with continuity.
    anchors = [
        f for f in stages
        if any(other is not f and abs(f["diameter"] - other["diameter"]) >= EPS
               and same_cylinder_axis(f, other) for other in stages)
        and any(same_cylinder_axis(f, outer) and outer["diameter"] - f["diameter"] > EPS
                and min(f["end"], outer["end"]) - max(f["start"], outer["start"]) > EPS
                for outer in exterior)
    ]
    # A stage must match an anchor directly; do not chain nearly equal axes.
    alternatives = [f for f in stages if any(same_cylinder_axis(f, a) for a in anchors)]
    one_axis = bool(alternatives) and all(
        same_cylinder_axis(a, b) for a in alternatives for b in alternatives
    )
    return alternatives, "coaxial-exterior-overlap", one_axis


def resize_source_diameter(text, delta, absolute):
    """Bind supported dimension forms; never drop an unrecognized measurement."""
    amounts = list(re.finditer(rf"\b(by|to)\s+({MM_TOKEN})\s*mm\b", text))
    if (len(amounts) != 1 or (amounts[0][1] == "to") != absolute
            or float(amounts[0][2]) != abs(delta)):
        raise ValueError("Bind exactly one bore change amount or use a source-bound plan")
    amount = amounts[0]
    before, after = text[:amount.start()], text[amount.end():]
    source = []
    explicit = re.search(
        rf"\bfrom\s+(?:ø\s*)?({MM_TOKEN})\s*mm(?:\s+(?:in\s+)?diameter)?\s*$",
        before,
    )
    if re.search(r"\bfrom\b", text):
        if not explicit or not absolute or len(re.findall(r"\bfrom\b", text)) != 1:
            raise ValueError("Specify exactly one bore change as 'from <source> mm to <target> mm'")
        source.append(float(explicit[1]))
        before = before[:explicit.start()]
    nominal = re.compile(
        rf"(?:ø\s*({MM_TOKEN})\s*mm\b|\b({MM_TOKEN})\s*mm\s+(?:in\s+)?diameter\b"
        rf"|\bdiameter\s+(?:of|is)\s+({MM_TOKEN})\s*mm\b)"
    )

    def collect(match):
        source.append(float(next(value for value in match.groups() if value is not None)))
        return " "

    before = nominal.sub(collect, before)
    # After the change amount, require explicit original-state wording; a
    # dimension of an unrelated protected hole must never bind this bore.
    after = re.sub(
        rf"\b(?:currently|originally)\s+(?:ø\s*)?({MM_TOKEN})\s*mm"
        rf"(?:\s+(?:in\s+)?diameter)?\b",
        collect, after,
    )
    if len(set(source)) > 1 or any(not math.isfinite(x) or x <= 0 for x in source):
        raise ValueError("Confirm one source diameter for the original bore")
    residue = re.sub(rf"\bcrossing [xyz]\s*=\s*[+-]?{MM_TOKEN}\s*mm\b", " ", before + " " + after)
    if re.search(rf"(?:[ø⌀]\s*{MM_TOKEN}|{MM_TOKEN}\s*(?:mm|cm|inches?|in|m)\b"
                 rf"|\b(?:greater|smaller|higher|lower)\s+[xyz]\s+coordinate\b)", residue):
        raise ValueError("Cannot bind an additional bore dimension or locator; use a source-bound measured plan")
    return source[0] if source else None


def resize(shape, features, text, delta, *, absolute=False, selected=False, catalog=None):
    bores = [f for f in features if f["kind"] == "bore"]
    try:
        source_diameter = resize_source_diameter(text, delta, absolute)
    except ValueError as exc:
        raise AmbiguousBoreDatum(str(exc), bores, features, "measured-bore") from exc
    mismatch = False
    if (source_diameter is not None and not selected
            and not any(abs(f["diameter"] - source_diameter) < EPS for f in bores)):
        from bore_relations import bore_relations

        graph = bore_relations(shape, features)
        interrupted = [features[stage["featureId"]] for passage in graph["bores"]
                       for stage in passage["stages"] if stage["profile"] == "interruptedCylinder"]
        mismatch = not any(abs(f["diameter"] - source_diameter) < EPS for f in interrupted)
        if mismatch:
            # Short concave arcs can be blends. Only accept more than half a cylinder.
            bores.extend(f for f in interrupted if f["coverage"] > 0.5)
            if graph["truncated"] or any(features[i].get("inside") for i in graph["ungroupedFeatureIds"]):
                raise AmbiguousBoreDatum("Incomplete bore catalog", bores, features, "measured-bore")
    axes = set(re.findall(r"\b([xyz])\s+axis\b", text))
    orientations = set(re.findall(r"\b(horizontal|vertical)\b", text))
    up = set(re.findall(r"\b([xyz])[- ]up\b", text))
    assume_z = bool(mismatch and orientations and not up)
    if assume_z:
        up = {"z"}
    if len(axes) > 1 or (orientations and (len(orientations) != 1 or len(up) != 1)):
        raise AmbiguousBoreDatum(
            "Specify one bore axis and, for horizontal or vertical, one up axis (e.g. Z-up)",
            bores, features, "measured-bore",
        )
    allowed = {axis.upper() for axis in axes} if axes else set(AXES)
    if orientations:
        vertical = {next(iter(up)).upper()}
        allowed &= vertical if "vertical" in orientations else set(AXES) - vertical
    aligned = [f for f in bores if f["axis"] in allowed]
    if mismatch:
        if len(aligned) != 1:
            raise AmbiguousBoreDatum(
                f"No bore matches source Ø{source_diameter:g} mm; found {len(aligned)} orientation matches",
                aligned or bores, features, "measured-bore")
        measured_diameter = aligned[0]["diameter"]
        target = abs(delta) if absolute else measured_diameter + delta
        if not math.isfinite(target) or target <= 0 or abs(target - measured_diameter) < EPS:
            raise AmbiguousBoreDatum("Expected a positive changed target diameter",
                                     aligned, features, "measured-bore")
        requested_diameter, source_diameter = source_diameter, measured_diameter
    if (axes or orientations) and not aligned:
        raise AmbiguousBoreDatum(
            "No complete bore matches the requested orientation",
            bores, features, "measured-bore",
        )
    bores = aligned
    scope = [f for f in (features if catalog is None else catalog)
             if f["kind"] == "bore" and f["axis"] in allowed]
    station = None
    if re.search(r"\bcrossing\b", text):
        stations = list(re.finditer(rf"\bcrossing ([xyz])\s*=\s*([+-]?{MM_TOKEN})\s*mm\b", text))
        if len(stations) != 1 or len(re.findall(r"\bcrossing\b", text)) != 1:
            raise AmbiguousBoreDatum("Specify one axial station as 'crossing Z=8 mm'",
                                     bores, features, "measured-bore")
        axis, level = stations[0][1].upper(), float(stations[0][2])
        if not math.isfinite(level):
            raise AmbiguousBoreDatum("Expected a finite axial station", bores, features, "measured-bore")
        station = {"axis": axis, "positionMm": level}
    def at_requested_station(feature):
        return station is None or (
            feature["axis"] == station["axis"]
            and feature["start"] + EPS < station["positionMm"] < feature["end"] - EPS
        )
    opening_direction = None
    if re.search(r"\bopening toward\b", text):
        from bore_relations import bore_relations

        directions = list(re.finditer(r"\bopening toward\s+([+-])([xyz])\b", text))
        if len(directions) != 1 or len(re.findall(r"\bopening toward\b", text)) != 1:
            raise AmbiguousBoreDatum("Specify one signed opening direction, e.g. 'opening toward +Z'",
                                     bores, features, "measured-bore")
        sign, axis = directions[0][1], directions[0][2].upper()
        opening_direction = sign + axis
        graph_features = features if catalog is None else catalog
        graph = bore_relations(shape, graph_features)
        if graph["truncated"]:
            raise AmbiguousBoreDatum("Could not exhaustively verify the requested opening toward " + opening_direction,
                                     bores, features, "measured-opening")
        eligible_ids = {end["featureId"] for passage in graph["bores"] for end in passage["ends"]
                        if end["kind"] == "planarOpening" and "featureId" in end
                        and end.get("face", {}).get("axis") == axis
                        and end["face"].get("direction") == (1 if sign == "+" else -1)}
        eligible_keys = {id(graph_features[i]) for i in eligible_ids}
        opened = [f for f in bores if id(f) in eligible_keys]
        if not opened:
            raise AmbiguousBoreDatum("No verified bore stage has an opening toward " + opening_direction,
                                     bores, features, "measured-opening")
        bores = opened
        scope = [f for f in scope if id(f) in eligible_keys]
    if "largest" in text and scope:
        eligible = [f for f in scope if at_requested_station(f)]
        if eligible:
            largest = max(f["diameter"] for f in eligible)
            size_matched = [f for f in bores if abs(f["diameter"] - largest) < EPS]
            if not size_matched:
                raise AmbiguousBoreDatum(
                    "Selected bore is not the largest in the requested source scope",
                    eligible, catalog if catalog is not None else features, "measured-bore",
                )
            bores = size_matched
    if "central" in text and not selected:
        choices, basis, one_axis = central_bore_candidates(shape, features, bores)
        if not choices:
            raise AmbiguousTarget("No proven central bore target")
        # Only a plain, explicit original measurement may disambiguate a stage.
        matched = [f for f in choices if at_requested_station(f) and
                   (source_diameter is None or abs(f["diameter"] - source_diameter) < EPS)]
        if station is not None and not matched:
            raise AmbiguousBoreDatum("No matching central bore stage crosses the requested axial station",
                                     choices, features, basis)
        # Do not let a relative size adjective choose a stage on an inferred axis.
        if len(matched) != 1 or not one_axis or (
                basis != "bounding-box-axis" and source_diameter is None and station is None):
            raise AmbiguousCentralBore(
                "Central bore is not uniquely bound; confirm the original diameter and axial range",
                choices, features, basis,
            )
        bore = matched[0]
    else:
        if station is not None:
            at_station = [f for f in bores if at_requested_station(f) and
                          (source_diameter is None or abs(f["diameter"] - source_diameter) < EPS)]
            if not at_station:
                raise AmbiguousBoreDatum("No matching bore stage crosses the requested axial station",
                                         bores, features, "measured-bore")
            bores = at_station
        if source_diameter is not None:
            measured = [f for f in bores if abs(f["diameter"] - source_diameter) < EPS]
            if len(measured) != 1:
                reason = "orientation and size qualifiers" if not measured else "axis, center and axial range"
                raise AmbiguousBoreDatum(
                    f"Expected one bore matching source Ø{source_diameter:g} mm, found {len(measured)}; "
                    f"confirm the {reason}",
                    measured or bores, features, "measured-bore",
                )
            bores = measured
        elif orientations and len(bores) != 1:
            raise AmbiguousBoreDatum(
                f"Expected one bore matching the requested orientation, found {len(bores)}",
                bores, features, "measured-bore",
            )
        if len(bores) > 1:
            if opening_direction:
                raise AmbiguousBoreDatum(f"Multiple verified openings toward {opening_direction}; confirm a stage",
                                         bores, features, "measured-opening")
            raise VisualBoreCandidates(bores)
        if not bores:
            raise AmbiguousBoreDatum("No complete measured bore matches the request",
                                     bores, features, "measured-bore")
        bore = bores[0]
    old = bore["diameter"]
    if absolute:
        target = abs(delta)
        if not mismatch and (target - old) * delta <= 0:
            raise ValueError("Target diameter conflicts with requested direction")
        delta = target - old
    if bore["kind"] == "partial cylinder":
        result, region, report = resize_interrupted(shape, features, graph, bore, old + delta)
    else:
        result, region, report = resize_bore(shape, bore, old + delta)
    if mismatch:
        report.setdefault("warnings", []).append({
            "code": "SOURCE_DIMENSION_MISMATCH_UNIQUE_MATCH",
            "message": f"Requested Ø{requested_diameter:g} mm. Using the unique {bore['axis']}-axis "
                       f"bore measured at Ø{old:g} mm." + (" Assumed Z-up." if assume_z else ""),
            "requestedDiameterMm": requested_diameter, "measuredDiameterMm": old,
            "axis": bore["axis"], "assumedUpAxis": "Z" if assume_z else None,
            "upAxis": next(iter(up)).upper() if up else None,
        })
    if source_diameter is not None:
        report["sourceDiameterConstraintMm"] = source_diameter
    if station is not None:
        report["boreAxialStation"] = station
    if opening_direction is not None:
        report["boreOpeningDirection"] = opening_direction
    if orientations:
        report["boreOrientation"] = next(iter(orientations))
        report["upAxis"] = next(iter(up)).upper()
    return result, region, report


def _coaxial_end_chamfers(shape, bore):
    """Find coaxial conical end chamfers directly meeting a cylindrical bore's ends."""
    from OCP.Bnd import Bnd_Box
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepBndLib import BRepBndLib
    from OCP.GeomAbs import GeomAbs_Cone
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    ax_i = AXES.index(bore["axis"])
    r_old = bore["diameter"] / 2.0
    center = bore["center"]
    found = []
    exp = TopExp_Explorer(shape.wrapped, TopAbs_FACE)
    while exp.More():
        face = TopoDS.Face_s(exp.Current())
        surf = BRepAdaptor_Surface(face)
        if surf.GetType() == GeomAbs_Cone:
            cone = surf.Cone()
            c_dir = cone.Axis().Direction().Coord()
            if abs(c_dir[ax_i]) > 1 - 1e-6:
                c_loc = cone.Axis().Location().Coord()
                trans_dist = math.sqrt(
                    sum((c_loc[j] - center[j]) ** 2 for j in range(3) if j != ax_i)
                )
                if trans_dist <= 0.05:
                    bb = Bnd_Box()
                    BRepBndLib.AddOptimal_s(face, bb, True, False)
                    bounds = bb.Get()
                    z0, z1 = bounds[ax_i], bounds[ax_i + 3]
                    h = z1 - z0
                    if h > EPS:
                        semi = abs(cone.SemiAngle())
                        dr = h * math.tan(semi)
                        # Sample actual radial span on the face using its optimal box
                        # along the two transverse axes (accurate for full 360-deg chamfers).
                        radii = []
                        for j in range(3):
                            if j != ax_i:
                                radii.append(0.5 * (bounds[j + 3] - bounds[j]))
                        r_outer_est = max(radii)
                        r_inner_est = r_outer_est - dr
                        end_side = None
                        if abs(z0 - bore["end"]) <= 0.05 and abs(r_inner_est - r_old) <= 0.05:
                            end_side = "end"
                        elif abs(z1 - bore["start"]) <= 0.05 and abs(r_inner_est - r_old) <= 0.05:
                            end_side = "start"
                        if end_side is not None:
                            found.append({
                                "side": end_side,
                                "innerCoordMm": z0 if end_side == "end" else z1,
                                "outerCoordMm": z1 if end_side == "end" else z0,
                                "heightMm": h,
                                "radialDeltaMm": dr,
                                "oldInnerRadiusMm": r_old,
                                "oldOuterRadiusMm": r_old + dr,
                            })
        exp.Next()
    return found


def _make_chamfer_cone(bore, inner_coord, outer_coord, r_inner, r_outer, *, mouth_pad=0.0):
    from build123d import Solid

    ax_i = AXES.index(bore["axis"])
    sign = 1.0 if outer_coord > inner_coord else -1.0
    h = abs(outer_coord - inner_coord)
    if mouth_pad > 0:
        slope = (r_outer - r_inner) / h
        outer_coord = outer_coord + sign * mouth_pad
        r_outer = r_outer + slope * mouth_pad
        h = h + mouth_pad
    origin = bore["center"].copy()
    origin[ax_i] = inner_coord
    direction = [0, 0, 0]
    direction[ax_i] = sign
    return Solid.make_cone(r_inner, r_outer, h, Plane(origin=origin, z_dir=direction))


def resize_interrupted(shape, features, graph, bore, new):
    """Limit the annulus to material away from connected transverse drillings."""
    faces = shape.faces()
    feature_id = features.index(bore)
    passage = next((p for p in graph["bores"] if p["stageIds"] == [feature_id]), None)
    if not passage:
        raise AmbiguousBoreDatum("Confirm interrupted bore ends", [bore], features, "measured-bore")
    wall = passage["stages"][0]
    edges = {edge for i in wall["nativeWallFaceIds"] for edge in faces[i].edges()}
    old = bore["diameter"]
    # Use measured end planes instead of the tolerance-expanded wall bounds.
    planar = [end for end in passage["ends"] if "face" in end]
    limits = [end["face"]["positionMm"] for end in planar]
    curved = passage["access"] not in ("through", "blind")
    if curved:
        if (new >= old or len(planar) != 1 or planar[0]["kind"] != "planarOpening"
                or not any(e["kind"] == "unresolved" for e in passage["ends"])):
            raise AmbiguousBoreDatum("Confirm interrupted bore ends", [bore], features, "measured-bore")
        side = planar[0]["side"]
        bound = "start" if side > 0 else "end"
        limits.append(bore[bound])
    span = dict(bore, start=min(limits), end=max(limits))
    region = tube(span, max(old, new)).cut(tube(span, min(old, new)))
    accounted = set(wall["nativeWallFaceIds"]) | {end["face"]["id"] for end in planar}
    crossings = []
    for other in graph["bores"]:
        if other["axis"] == bore["axis"]:
            continue
        for stage in other["stages"]:
            if not any(edge in edges for i in stage["nativeWallFaceIds"] for edge in faces[i].edges()):
                continue
            cross = features[stage["featureId"]]
            level = bore["center"][AXES.index(cross["axis"])]
            # Extend each adjoining wall into the void up to the bore axis.
            tool = dict(cross, start=min(level, cross["start"]), end=max(level, cross["end"]))
            region = region.cut(tube(tool, cross["diameter"]))
            crossings.append(stage["featureId"])
            accounted.update(stage["nativeWallFaceIds"])
    if any(i not in accounted and any(edge in edges for edge in face.edges())
           for i, face in enumerate(faces)):
        raise AmbiguousBoreDatum("Unresolved interruption in the bore wall", [bore], features, "measured-bore")
    if not crossings:
        raise AmbiguousBoreDatum("No verified intersecting drilling", [bore], features, "measured-bore")
    readback = {}
    if curved:
        # A perpendicular larger drilling terminates the wall on a curved rim.
        # Its axial extremum moves inward as the selected radius shrinks.
        i = AXES.index(bore["axis"])
        cross = features[crossings[0]]
        j = AXES.index(cross["axis"])
        k = 3 - i - j
        offset = abs(cross["center"][k] - bore["center"][k])
        radius = cross["diameter"] / 2
        def rim(diameter):
            return cross["center"][i] + side * math.sqrt(radius**2 - (offset + diameter / 2)**2)
        if (len(crossings) != 1 or radius <= offset + old / 2
                or cross["start"] > bore["center"][j] - old / 2
                or cross["end"] < bore["center"][j] + old / 2
                or abs(rim(old) - bore[bound]) >= EPS):
            raise AmbiguousBoreDatum("Unverified transverse bore termination", [bore], features, "measured-bore")
        readback = {"expectedWallBounds": {bound: rim(new)}}
    shrinking = new < old
    if not shrinking:
        region = region.intersect(shape)
    result = shape.fuse(region) if shrinking else shape.cut(region)
    return result, region, {
        "operation": "resize", "target": bore, "expected": new,
        "volumeDelta": material_mass(region) * (1 if shrinking else -1),
        "crossingFeatureIds": crossings, **readback,
    }


def resize_bore(shape, bore, new, *, preserve_end_chamfers=False):
    old = bore["diameter"]
    delta = new - old
    if new <= 0:
        raise ValueError("Nonpositive target diameter")
    cutter = tube(bore, new)
    region = tube(bore, max(new, old))
    old_area = math.pi * old**2 / 4
    expected_delta = (old_area - math.pi * new**2 / 4) * (bore["end"] - bore["start"])
    chamfers = []
    if preserve_end_chamfers and "facets" not in bore and delta > 0:
        chamfers = _coaxial_end_chamfers(shape, bore)
    if "facets" in bore:
        prism = unique(
            [tool for feature, tool in faceted_bores(shape) if feature == bore]
        )
        old_area = prism.volume / (bore["end"] - bore["start"])
        expected_delta = (old_area - math.pi * new**2 / 4) * (bore["end"] - bore["start"])
        result = shape.fuse(prism).cut(cutter)
    elif chamfers:
        r_old, r_new = old / 2.0, new / 2.0
        d_r = r_new - r_old
        with SkipClean():
            new_tool = cutter
            old_tool = tube(bore, old)
            for ch in chamfers:
                dr = ch["radialDeltaMm"]
                h = ch["heightMm"]
                new_cone = _make_chamfer_cone(
                    bore, ch["innerCoordMm"], ch["outerCoordMm"], r_new, r_new + dr, mouth_pad=0.01
                )
                old_cone = _make_chamfer_cone(
                    bore, ch["innerCoordMm"], ch["outerCoordMm"], r_old, r_old + dr, mouth_pad=0.01
                )
                new_tool = new_tool.fuse(new_cone)
                old_tool = old_tool.fuse(old_cone)
                r_avg = r_old + dr / 2.0
                expected_delta -= math.pi * h * d_r * (2.0 * r_avg + d_r)
                ch["targetInnerRadiusMm"] = r_new
                ch["targetOuterRadiusMm"] = r_new + dr
            region = new_tool.cut(old_tool)
            result = shape.cut(region)
    elif delta > 0:
        # A counterbore can enclose a recessed boss. Remove only the radial
        # increment. Preserve shared faces for the exact pre-export differences.
        with SkipClean():
            region = cutter.cut(tube(bore, old))
            result = shape.cut(region)
    else:
        result = shape.fuse(region.cut(cutter))
    report = {
        "operation": "resize",
        "target": bore,
        "expected": new,
        "volumeDelta": expected_delta,
    }
    if preserve_end_chamfers:
        report["preserveEndChamfers"] = True
        if chamfers:
            report["endChamfers"] = chamfers
    return result, region, report


def _far_plate_datum(shape, features, request, pairs, selected):
    """Only a two-bore rectangular plate has a supported positive-end datum."""
    far = request["requestedFarAxis"]
    axis = request["requestedBoreAxis"]
    k, j = AXES.index(far), AXES.index(axis)
    planes = list(axis_planar_faces(shape))
    bb = shape.bounding_box()
    lo, hi = tuple(bb.min), tuple(bb.max)
    def conflict():
        raise SpacingConflict("Confirm the far-end datum, bore pair and original spacing in the STEP frame")
    if (selected or len(features) != 2 or len(pairs) != 1 or len(shape.faces()) != 8
            or len(planes) != 6 or {(m["axis"], m["direction"]) for _,m in planes}
            != {(a,d) for a in AXES for d in (-1, 1)}):
        conflict()
    # Full rectangular sides, a unique opposite pair of planar hosts and no
    # steps, branches or extra openings; do not rank holes by a bounding box.
    for face, entry in planes:
        i = AXES.index(entry["axis"])
        bound = lo[i] if entry["direction"] < 0 else hi[i]
        if (abs(entry["centerMm"][i] - bound) >= EPS
                or entry["wireCount"] != (3 if i == j else 1)
                or len(face.outer_wire().edges()) != 4
                or any(e.geom_type != GeomType.LINE for e in face.outer_wire().edges())):
            conflict()
    for f in features:
        if (abs(f["start"] - lo[j]) >= EPS or abs(f["end"] - hi[j]) >= EPS
                or hi[k] - f["center"][k] >= f["center"][k] - lo[k] - EPS):
            conflict()
    return {"axis": far, "nearEndMm": lo[k], "farEndMm": hi[k],
            "rowPositionMm": features[0]["center"][k], "basis": "two-bore-rectangular-plate"}


def spacing(shape, features, request, selected):
    new = request["targetSpacingMm"]
    report = {"operation": "spacing", "expected": new, "volumeDelta": 0}
    if "fixedSide" in request:
        # In-memory preview shares the exact binding and target calculation.
        # Deliverable STEP edits use the source-preserving executor instead.
        from relocate_bore_pair import _bind, compile_fixed
        operation = compile_fixed(features, request, selected)
        pair, shifted = _bind(shape, features, operation, selected)
        report["instructionOperation"] = operation
    else:
        pairs = list(matching_pairs(features, request, EPS))
        line = request["requestedSpacingAxis"]
        if len(pairs) == 1 and request["requestedFarAxis"]:
            try:
                report["spacingDatum"] = _far_plate_datum(shape, features, request, pairs, selected)
            except SpacingConflict:
                if selected:
                    raise
                pairs = []
        if not pairs and not selected:
            from bore_spacing_evidence import planar_witnesses, unique_spacing_warning

            evidence = planar_witnesses(shape, features, request, EPS)
            warning = unique_spacing_warning(evidence, request, EPS, far_conflict=bool(request["requestedFarAxis"]))
            if warning is None:
                raise SpacingConflict("Confirm the source spacing and axes of one measured pair")
            report["warnings"] = [warning]
            witness, = evidence["pairs"]
            line = witness["spacingAxis"]
            pairs = [sorted(witness["featureIds"], key=lambda i: features[i]["center"][AXES.index(line)])]
            members = []
            for idx in witness["featureIds"]:
                f = features[idx]
                members.append(dict(featureId=idx, axis=f["axis"], centerMm=f["center"],
                                    expectedStartMm=f["start"], expectedEndMm=f["end"],
                                    expectedDiameterMm=f["diameter"]))
            report["instructionOperation"] = dict(kind="relocateBorePair", members=members, spacingAxis=line,
                                                  expectedSpacingMm=witness["centerSpacingMm"], targetSpacingMm=new)
        if len(pairs) != 1:
            raise SpacingConflict("Confirm one measured bore pair and its original spacing")
        pair = [features[i] for i in unique(pairs)]
        if new <= max(f["diameter"] for f in pair):
            raise ValueError("Target holes would overlap")
        idx = AXES.index(line)
        midpoint = sum(f["center"][idx] for f in pair) / 2
        shifted = []
        for bore, sign in zip(pair, (-1, 1)):
            center = bore["center"].copy()
            center[idx] = midpoint + sign * new / 2
            shifted.append({**bore, "center": center})
    tools = []
    result = shape
    moving = [(a, b) for a,b in zip(pair, shifted, strict=True) if a["center"] != b["center"]]
    for bore, _ in moving:
        tool = tube(bore, bore["diameter"])
        result = result.fuse(tool)
        tools.append(tool)
    for _, bore in moving:
        tool = tube(bore, bore["diameter"])
        result = result.cut(tool)
        tools.append(tool)
    report["targets"] = shifted
    return result, tools, report


def _spacing_conflict(source, shape, features, description, folder, exc):
    from step_edit_preflight import preflight
    message = str(exc)
    try:
        advisory = preflight(source, shape, instruction=description)
        if advisory is not None:
            (folder / "step-edit-intent-preflight.json").write_text(json.dumps(advisory, indent=2))
            if advisory["reason"] == "BORE_PAIR_SOURCE_SPACING_CONFLICT":
                message = "Measured starting spacing conflicts with request. " + advisory["message"]
    except Exception:
        # Optional evidence never overrides a failed constraint.
        pass
    (folder / "ambiguous.json").write_text(json.dumps({
        "conflicts": [message],
        "candidates": [dict(f, id=i) for i, f in enumerate(features) if f["kind"] == "bore"][:128],
    }))
    raise SpacingConflict(message) from exc


def matching(features, target):
    return unique(
        [
            f
            for f in features
            if (f["kind"] == "bore" or (target.get("kind") == "partial cylinder" and f.get("inside")))
            and f["axis"] == target["axis"]
            and math.dist(f["center"], target["center"]) < EPS
            and all(abs(f[k] - target[k]) < EPS for k in ("start", "end"))
        ]
    )


def select_extreme_holes(shape, features, axis, sign, count):
    box = shape.bounding_box()
    negative = sign < 0
    limit = tuple(box.min if negative else box.max)[AXES.index(axis)]
    targets = [
        f
        for f in features
        if f["kind"] == "bore"
        and f["axis"] == axis
        and abs(f["start" if negative else "end"] - limit) < EPS
    ]
    if len(targets) != count or not targets:
        raise ValueError(
            f"Expected {count} openings on the extreme face, found {len(targets)}"
        )
    return targets


def remove_holes(shape, features, direction, count):
    axis = direction[2].upper()
    targets = select_extreme_holes(shape, features, axis, -1 if direction[1] == "-" else 1, count)
    tools = [tube(f, f["diameter"]) for f in targets]
    return (
        shape.fuse(*tools),
        tools,
        {
            "operation": "remove",
            "targets": targets,
            "expected": 0,
            "volumeDelta": sum(volume(tool) for tool in tools),
        },
    )


# Deliberately narrow convenience grammar. Generic intent/constraints still
# go through inspection and a source-bound plan supplied by the host agent.
MM_TOKEN = r"(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)"
ANNULAR_LENGTH = re.compile(
    r"(?:increase the length of|extend the length of|lengthen) "
    r"(?:(?:the|all) )?(?:(?P<count>[1-8]|one|two|three|four|five|six|seven|eight) )?"
    r"(?:(?:annular|hollow|mounting|tubular|cylindrical) )*(?P<name>boss(?:es)?) "
    r"(?P<diameter>.*?) "
    rf"from (?P<before>{MM_TOKEN})\s*mm to (?P<after>{MM_TOKEN})\s*mm "
    r"(?:symmetrically|by equal amounts at both ends)"
    r"(?: along (?:the (?P<axis>[xyz]) axis|(?:its|their) (?:common )?axis))?\.?"
)
ANNULAR_DIAMETER = re.compile(
    rf"(?:with (?P<first>{MM_TOKEN})\s*mm (?:outer )?diameter"
    rf"|with (?:a |an )?(?:outer )?diameter of (?P<second>{MM_TOKEN})\s*mm"
    rf"|of (?:outer )?diameter (?P<third>{MM_TOKEN})\s*mm"
    rf"|ø\s*(?P<symbol>{MM_TOKEN})\s*mm)"
)


def route_annular_length(shape, features, text, *, selected):
    phrase = ANNULAR_LENGTH.fullmatch(text)
    if not phrase:
        return None
    d = ANNULAR_DIAMETER.fullmatch(phrase["diameter"])
    if not d:
        return None
    if selected:
        raise ValueError("For annular face selectors, use a measured STEP plan, not --features")
    outer = float(next(x for x in d.groups() if x is not None))
    before = float(phrase["before"])
    after = float(phrase["after"])
    if not all(0 < x <= 100000 for x in (outer, before, after)) or after - before <= 2 * EPS:
        raise ValueError("Expected positive nominal dimensions and an increased annular span")
    axis = phrase["axis"].upper() if phrase["axis"] else None
    def matches(f, diameter, span):
        return ((not axis or f["axis"] == axis)
                and abs(diameter - outer) < EPS and abs(span - before) < EPS)
    catalogue = list(annular_spans(shape))
    hits = [f for f in catalogue if matches(f, f["outerDiameterMm"], f["spanMm"])]
    n = phrase["count"]
    names = {name: i for i, name in enumerate(
        ("one", "two", "three", "four", "five", "six", "seven", "eight"), 1)}
    count = (names.get(n) or int(n)) if n else (1 if phrase["name"] == "boss" else None)
    if count is not None and (count == 1) != (phrase["name"] == "boss"):
        raise ValueError("The boss count conflicts with the singular or plural target")
    count_label = str(count) if count else "two to eight"
    if (count is not None and len(hits) != count) or (count is None and not 2 <= len(hits) <= 8):
        raise AmbiguousAnnularSpans(
            f"Expected {count_label} matching annular boss spans, found {len(hits)}",
            hits or catalogue,
        )
    first = hits[0]
    if any(f["axis"] != first["axis"] or abs(f["innerDiameterMm"] - first["innerDiameterMm"]) >= EPS
           for f in hits):
        raise AmbiguousAnnularSpans("Matching boss spans differ in axis or inner diameters", hits)
    if any(f["kind"] == "boss" and matches(f, f["diameter"], f["end"] - f["start"])
           and not any(g["axis"] == f["axis"]
                       and all(abs(g["ends"][0]["centerMm"][i] - f["center"][i]) < EPS
                               for i in range(3) if i != AXES.index(f["axis"]))
                       and abs(g["ends"][0]["centerMm"][AXES.index(f["axis"])] - f["start"]) < EPS
                       for g in hits)
           for f in features):
        raise AmbiguousAnnularSpans("Matching outside cylinders also include a non-identified boss", hits)
    operation = {
        "kind": "extendAnnularSpans", "axis": first["axis"], "expectedCount": len(hits),
        "expectedInnerDiameterMm": first["innerDiameterMm"], "expectedOuterDiameterMm": outer,
        "expectedSpanMm": before, "targetSpanMm": after,
    }
    result, region, report = from_structured_plan(shape, features, operation)
    report["instructionOperation"] = operation
    return result, region, report


DIRECTIONAL_GROWTH_PREFIX = (
    r"(?:thicken|extend) (?:the )?(?:part|body|solid) in (?:the )?([+-])([xyz]) direction"
)
DIRECTIONAL_GROWTH = re.compile(DIRECTIONAL_GROWTH_PREFIX + rf" by ({MM_TOKEN})\s*mm\.?")


def route_directional_growth(shape, features, text, *, selected=False):
    """Grow one unique external cap in a requested signed part coordinate."""
    match = DIRECTIONAL_GROWTH.fullmatch(text)
    if not match:
        if re.match(DIRECTIONAL_GROWTH_PREFIX + r"\b", text):
            raise ValueError("Unsupported compound directional growth; specify a single dimension")
        return None
    if selected:
        raise ValueError("Use a source-bound planar face plan instead of cylindrical feature IDs")
    sign, axis, distance = (1 if match[1] == "+" else -1), match[2].upper(), float(match[3])
    if not EPS < distance <= 100000:
        raise ValueError("Expected finite positive directional growth in millimetres")
    _, faces = extreme_planes(shape, axis, sign)
    if len(faces) != 1:
        choices = [{"axis": axis, "direction": sign, "centerMm": list(face.center()),
                    "areaMm2": face.area} for face in faces[:32]]
        raise AmbiguousExtremeGrowth(
            f"Directional growth needs one outward planar cap; found {len(faces)}", choices
        )
    face = faces[0]
    operation = {"kind": "extendPlanarFace", "axis": axis, "direction": sign,
                 "expectedCenterMm": list(face.center()), "expectedAreaMm2": face.area,
                 "distanceMm": distance}
    result, region, report = from_structured_plan(shape, features, operation)
    report["instructionOperation"] = operation
    return result, region, report


SIGNED_END_DISC = re.compile(
    rf"(?:the )?(?:part|body|solid) has (?:a|an) ({MM_TOKEN})\s*mm thick (?:solid )?dis[ck]"
    r"(?: of material)? at its (?:furthest|outermost) (?:point|end) in (?:the )?([+-])([xyz]) direction[.;]\s*"
    rf"thicken (?:the|that) dis[ck] to ({MM_TOKEN})\s*mm\.?"
)


def route_end_disc_growth(shape, features, text, *, selected=False):
    """Grow a unique complete extreme disc outward, keeping its attachment fixed."""
    match = SIGNED_END_DISC.fullmatch(text)
    if not match:
        return None
    if selected:
        raise ValueError("Use a source-bound end disc plan")
    old, new = float(match[1]), float(match[4])
    if not 0 < old < new <= 100000 or new - old <= EPS:
        raise ValueError("End disc growth needs a larger positive thickness")
    sign, axis = (1 if match[2] == "+" else -1), match[3].upper()
    extremum, faces = extreme_planes(shape, axis, sign)
    end_key = "end" if sign > 0 else "start"
    options = [
        (idx, f) for idx, f in enumerate(features)
        if f["kind"] == "boss" and f["axis"] == axis
        and abs(f[end_key] - extremum) < EPS and abs(f["end"] - f["start"] - old) < EPS
    ]
    if len(faces) != 1 or len(options) != 1:
        raise AmbiguousExtremeGrowth("No unique complete end disc at the signed extreme",
                                     [dict(f, id=idx) for idx, f in options])
    idx, target = options[0]
    operation = {"kind": "thickenEndDisc", "axis": axis, "direction": sign,
                 "featureId": idx, "centerMm": target["center"],
                 "expectedThicknessMm": old, "targetThicknessMm": new}
    result, region, report = from_structured_plan(shape, features, operation)
    report["instructionOperation"] = operation
    report["datumPolicy"] = "fixed-disc-attachment-grow-toward-signed-extreme"
    return result, region, report


RELATIONAL_ANNULAR_GROWTH = re.compile(
    r"(?:increase the length of|extend the length of|lengthen) "
    r"the only (?:annular |hollow )?boss(?: in (?:the model|the part))? "
    r"(?:with no fillet|without a fillet) (?:on|at) its mounting face "
    r"(?:such that it is|until it is|to be) flush with "
    r"the (?:next )?nearest (?:other )?mounting hole\.?"
)


def opening_datums(shape):
    from relative_opening import scan_opening_datums

    return scan_opening_datums(shape, axis_planar_faces(shape), EPS)


def plane_distance(axis, a, b):
    i = AXES.index(axis)
    return math.dist([n for j, n in enumerate(a) if j != i], [n for j, n in enumerate(b) if j != i])


def route_relational_annular_growth(shape, features, text, *, selected=False):
    if not RELATIONAL_ANNULAR_GROWTH.fullmatch(text):
        return None
    if selected:
        raise ValueError("Provide a source-bound face and reference-opening plan")
    datums = opening_datums(shape)
    caps = datums["sharpAnnularCaps"]
    if len(caps) != 1:
        raise AmbiguousMountingDatum("Expected one sharp annular mounting cap", caps)
    cap = caps[0]
    axis, direction = cap["axis"], cap["direction"]
    alternatives = [
        (d, mouth) for mouth in datums["roundOpenings"]
        if mouth["axis"] == axis and mouth["direction"] == direction
        and (d := plane_distance(axis, cap["centerMm"], mouth["centerMm"])) > EPS
    ]
    if not alternatives:
        raise AmbiguousMountingDatum("No separate round opening faces the same direction", [])
    minimum = min(d for d, _ in alternatives)
    closest = [m for d, m in alternatives if abs(d - minimum) <= EPS]
    if len(closest) != 1:
        raise AmbiguousMountingDatum("Nearest same-facing opening distance is tied", closest)
    datum = closest[0]
    if not datum["straightInwardWall"]:
        raise AmbiguousMountingDatum("Nearest circular rim is not proved to have a straight bore wall", [datum])
    i = AXES.index(axis)
    if (datum["centerMm"][i] - cap["centerMm"][i]) * direction <= EPS:
        raise AmbiguousMountingDatum("Nearest same-facing opening is not ahead of the cap", [datum])
    op = {"kind": "extendAnnularCapToOpening", "axis": axis, "direction": direction,
          "capCenterMm": cap["centerMm"], "outwardDiameterMm": cap["outwardDiameterMm"],
          "boreDiameterMm": cap["boreDiameterMm"], "referenceCenterMm": datum["centerMm"],
          "referenceDiameterMm": datum["diameterMm"]}
    result, region, report = from_structured_plan(shape, features, op, measured_openings=datums)
    report["instructionOperation"] = op
    report["datumPolicy"] = "unique-sharp-end-to-nearest-same-facing-circular-opening"
    report["referenceProjectedDistanceMm"] = minimum
    return result, region, report


def plan(shape, features, description, *, selected=False, catalog=None):
    text = " ".join(description.lower().split())
    from flange_intent import FlangeIntentError, looks_like_instruction as is_flange_instruction

    if is_flange_instruction(description):
        raise FlangeIntentError("Use source-bound STEP edit for flange construction and readback verification.")
    request = parse_spacing(text)
    if request is not None:
        return spacing(shape, features, request, selected)
    relational = route_relational_annular_growth(shape, features, text, selected=selected)
    if relational is not None:
        return relational
    directional = route_directional_growth(shape, features, text, selected=selected)
    if directional is not None:
        return directional
    end_disc = route_end_disc_growth(shape, features, text, selected=selected)
    if end_disc is not None:
        return end_disc
    outer_plan = compile_outer_shrink(features, text, EPS)
    if outer_plan is not None:
        if selected:
            raise ValueError("Use a source-bound exterior cylinder plan, not unbound feature IDs")
        result, region, report = from_structured_plan(shape, features, outer_plan)
        report["instructionOperation"] = outer_plan
        return result, region, report
    if "do not share the main" in text and re.search(r"\bcylindrical (?:segments|stages)\b", text):
        raise ValueError("Provide one unambiguous exterior cylinder reduction or a source-bound plan")
    if re.search(r"\bribs?\b", text):
        from itertools import islice
        from rib_datum import rib_request, sampled_pairs

        request = rib_request(text, MM_TOKEN)
        if request:
            if selected:
                raise ValueError("Use measured rib faces, not cylindrical --features")
            old, new = request
            candidates = [] if old is None else list(islice(
                sampled_pairs(shape, axis_planar_faces(shape), old, new, EPS), 32
            ))
            raise AmbiguousRibDatum(
                ("Specify the original thickness. " if old is None else "")
                + "Confirm the rib side faces and which side or midplane stays fixed. "
                "Sampled plane pairs are partial hints, not identified ribs. "
                "Use a source-bound measured plan after confirmation.",
                candidates,
            )
    direction = re.search(r"([+-])([xyz])\s+direction", text)
    removal = re.search(
        r"remove (?:these |the )?(one|two|three|four|\d+) holes?\b", text
    )
    if removal and direction and "furthest" in text:
        words = {"one": 1, "two": 2, "three": 3, "four": 4}
        count = words[removal[1]] if removal[1] in words else int(removal[1])
        return remove_holes(shape, features, direction, count)
    annular = route_annular_length(shape, features, text, selected=selected)
    if annular is not None:
        return annular
    amount = re.search(r"\b(by|to)\s+(\d+(?:\.\d+)?)\s*mm\b", text)
    if not amount or float(amount[2]) <= 0:
        raise ValueError("Expected an explicit positive length in mm")
    distance = float(amount[2])
    if amount[1] == "by" and direction and re.search(r"\b(extend|thicken)\b", text) and "furthest" in text:
        return extend(
            shape, direction[2].upper(), 1 if direction[1] == "+" else -1, distance
        )
    if ("bore" in text or "hole" in text) and "diameter" in text:
        if re.search(r"\b(shrink|decrease|reduce)\b", text):
            distance = -distance
        elif not re.search(r"\b(widen|increase|enlarge)\b", text):
            raise ValueError("Specify the direction of the diameter change")
        return resize(shape, features, text, distance, absolute=amount[1] == "to",
                      selected=selected, catalog=catalog)
    raise ValueError("Unsupported STEP edit instruction")


def sha256_file(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def axis_planar_faces(shape):
    """Geometry-based selection survives import ordering; no face IDs are required."""
    for face in shape.faces().filter_by(GeomType.PLANE):
        normal = tuple(face.normal_at())
        i = max(range(3), key=lambda j: abs(normal[j]))
        if any(abs(normal[j]) > 1e-8 for j in range(3) if j != i):
            continue
        yield face, {
            "axis": AXES[i], "direction": 1 if normal[i] > 0 else -1,
            "centerMm": list(face.center()), "areaMm2": face.area,
            "wireCount": len(face.wires()),
        }


def annular_spans(shape):
    """Find opposed concentric end rings, not necessarily through bores.

    Require complete circular boundaries (possibly split into arcs), opposing
    face normals and two unique ends. The shape between the ends can include
    ribs, interrupted outer walls or two coaxial blind holes.
    """
    rings = []
    for face, entry in axis_planar_faces(shape):
        if entry["wireCount"] != 2:
            continue
        radii = []
        for wire in face.wires():
            edges = wire.edges()
            if not edges or any(e.geom_type != GeomType.CIRCLE for e in edges):
                break
            radius = edges[0].radius
            if (any(abs(e.radius - radius) >= EPS
                    or math.dist(tuple(e.arc_center), entry["centerMm"]) >= EPS
                    for e in edges)
                    or abs(sum(e.length for e in edges) - math.tau * radius) >= EPS):
                break
            radii.append(radius)
        if len(radii) != 2:
            continue
        inner, outer = sorted(radii)
        if (outer - inner <= EPS
                or not math.isclose(entry["areaMm2"], math.pi * (outer**2 - inner**2),
                                    abs_tol=EPS, rel_tol=1e-8)):
            continue
        rings.append({**entry, "innerDiameterMm": 2 * inner, "outerDiameterMm": 2 * outer})

    for low in rings:
        if low["direction"] != -1:
            continue
        i = AXES.index(low["axis"])
        group = [r for r in rings if r["axis"] == low["axis"]
                 and all(abs(low[k] - r[k]) < EPS for k in ("innerDiameterMm", "outerDiameterMm"))
                 and all(abs(low["centerMm"][j] - r["centerMm"][j]) < EPS
                         for j in range(3) if j != i)]
        if len(group) != 2:
            continue
        high = next((r for r in group if r["direction"] == 1), None)
        if high is None:
            continue
        span = high["centerMm"][i] - low["centerMm"][i]
        if span > EPS:
            yield {"axis": low["axis"], "outerDiameterMm": low["outerDiameterMm"],
                   "innerDiameterMm": low["innerDiameterMm"], "spanMm": span,
                   "ends": [low, high]}


def extend_annular_spans(shape, operation, number):
    axis, count = operation.get("axis"), operation.get("expectedCount")
    if axis not in tuple(AXES) or type(count) is not int or not 1 <= count <= 8:
        raise ValueError("Expected an axis and one to eight annular spans")
    outer, inner, span, target = (number(k, True) for k in (
        "expectedOuterDiameterMm", "expectedInnerDiameterMm", "expectedSpanMm", "targetSpanMm"))
    if inner >= outer or target - span <= 2 * EPS:
        raise ValueError("Expected ordered diameters and an increased span")
    hits = [r for r in annular_spans(shape)
            if r["axis"] == axis and abs(r["outerDiameterMm"] - outer) < EPS
            and abs(r["innerDiameterMm"] - inner) < EPS and abs(r["spanMm"] - span) < EPS]
    if len(hits) != count:
        raise AmbiguousTarget(f"Expected {count} matching annular spans, found {len(hits)}")
    plans = [{"axis": axis, "direction": end["direction"], "expectedCenterMm": end["centerMm"],
              "expectedAreaMm2": end["areaMm2"], "distanceMm": (target - pair["spanMm"]) / 2}
             for pair in hits for end in pair["ends"]]
    result, sweeps, report = extend_planar_faces(shape, plans)
    report["annularSpans"] = hits
    report["targetSpanMm"] = target
    return result, sweeps, report


def verify_annular_spans(after, report):
    found = list(annular_spans(after))
    spans = []
    for pair in report["annularSpans"]:
        def midpoint(p):
            lo, hi = p["ends"]
            return [(x + y) / 2 for x, y in zip(lo["centerMm"], hi["centerMm"])]
        measured = unique([r for r in found if r["axis"] == pair["axis"]
                           and math.dist(midpoint(r), midpoint(pair)) < EPS
                           and all(abs(r[k] - pair[k]) < EPS
                                   for k in ("outerDiameterMm", "innerDiameterMm"))])
        if abs(measured["spanMm"] - report["targetSpanMm"]) >= EPS:
            raise ValueError("Annular span readback did not match the target")
        spans.append(measured["spanMm"])
    return spans


def find_planar_face(shape, axis, sign, center, area, wire_count=None, catalog=None):
    matches = [
        face for face, entry in (axis_planar_faces(shape) if catalog is None else catalog)
        if entry["axis"] == axis and entry["direction"] == sign
        and math.dist(entry["centerMm"], center) < EPS
        and math.isclose(entry["areaMm2"], area, rel_tol=1e-8, abs_tol=EPS)
        and (wire_count is None or wire_count == entry["wireCount"])
    ]
    if len(matches) != 1:
        raise AmbiguousTarget(f"Expected one measured planar face, found {len(matches)}")
    return matches[0]


def planar_face_sweep(shape, axis, sign, center, area, distance, catalog=None):
    """Extend from one measured cap, only into free space."""
    from build123d import Compound
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Section

    face = find_planar_face(shape, axis, sign, center, area, catalog=catalog)
    i = AXES.index(axis)
    center = list(face.center())
    target = center.copy()
    target[i] += sign * distance
    sweep = Solid.extrude(face, face.normal_at() * distance)
    if volume(shape.intersect(sweep)) > 0.001:
        raise ValueError("Selected cap sweep touches unrelated source geometry")

    # A volume-only intersection misses exact contact with a neighboring wall.
    # An unblocked sweep intersects existing boundaries only in its base plane.
    op = BRepAlgoAPI_Section(shape.wrapped, sweep.wrapped, False)
    op.Build()
    if not op.IsDone() or op.Shape().IsNull():
        raise ValueError("Unable to verify selected cap sweep clearance")
    section = Compound.cast(op.Shape())
    if not section or (not section.edges() and not section.vertices()):
        raise ValueError("Unable to witness the selected cap attachment boundary")
    bounds = section.bounding_box()
    if any(abs(tuple(point)[i] - center[i]) >= EPS for point in (bounds.min, bounds.max)):
        raise ValueError("Selected cap sweep touches unrelated source geometry")

    return sweep, {
        "axis": axis, "direction": sign, "targetCenterMm": target,
        "sourcePositionMm": center[i],
        "targetAreaMm2": face.area, "targetWireCount": len(face.wires()),
        "volumeDelta": face.area * distance,
    }


def extend_planar_faces(shape, plans, *, single=False):
    sweeps, caps = [], []
    catalog = list(axis_planar_faces(shape))
    for plan in plans:
        if not isinstance(plan, dict):
            raise ValueError("Expected a measured planar face selector")
        axis, sign = plan.get("axis"), plan.get("direction")
        center = plan.get("expectedCenterMm")
        area, distance = plan.get("expectedAreaMm2"), plan.get("distanceMm")
        if (
            axis not in tuple(AXES) or type(sign) is not int or sign not in (-1, 1)
            or not isinstance(center, list) or len(center) != 3
            or any(type(x) not in (int, float) or not math.isfinite(x) for x in center)
            or type(area) not in (int, float) or not 0 < area <= 1e10
            or type(distance) not in (int, float) or not EPS < distance <= 100000
        ):
            raise ValueError("Invalid measured planar face selector or extension distance")
        sweep, cap = planar_face_sweep(shape, axis, sign, center, area, distance, catalog)
        if any(sweep.distance_to(previous) < EPS for previous in sweeps):
            raise ValueError("Selected sweeps intersect or touch each other")
        sweeps.append(sweep)
        caps.append(cap)
    with SkipClean():
        result = shape.fuse(*sweeps)
    if single:
        cap = caps[0]
        return result, sweeps[0], {
            "operation": "localPlanarExtend", **cap, "addOnly": True,
            "expected": cap["targetCenterMm"][AXES.index(cap["axis"])],
        }
    return result, sweeps, {
        "operation": "localPlanarExtends", "targetCaps": caps,
        "expected": len(caps), "volumeDelta": sum(cap["volumeDelta"] for cap in caps),
        "addOnly": True,
    }


def readback_local_cap(shape, face, catalog=None):
    axis = face["axis"]
    matched = find_planar_face(shape, axis, face["direction"],
                               face["targetCenterMm"], face["targetAreaMm2"],
                               face["targetWireCount"], catalog=catalog)
    return tuple(matched.center())[AXES.index(axis)]


def trim_to_axial_bounds(shape, axis, expected, target, preserve_blends=False):
    """Remove only material outside two explicit, source-bound coordinate planes."""
    i = AXES.index(axis)
    low, high = axial_bounds(shape)
    if any(abs(a - b) >= EPS for a, b in zip((low[i], high[i]), expected)):
        raise ValueError("Measured source bounds do not match the plan")
    new_lo, new_hi = target
    if (
        new_hi - new_lo <= EPS or new_lo < low[i] - EPS or new_hi > high[i] + EPS
        or (new_lo - low[i] <= EPS and high[i] - new_hi <= EPS)
    ):
        raise ValueError("Target bounds must retain a nonempty strict subset of the source interval")
    # Keep untouched extrema exactly as imported. The cutters cover the full
    # transverse section and extend past the source, not past the target planes.
    base = [v - 1 for v in low]
    span = [b - a + 2 for a, b in zip(low, high)]
    slabs = []
    cuts = []
    if new_lo - low[i] > EPS:
        cuts.append((low[i] - 1, new_lo))
    if high[i] - new_hi > EPS:
        cuts.append((new_hi, high[i] + 1))
    for a, b in cuts:
        origin, dimensions = base.copy(), span.copy()
        origin[i], dimensions[i] = a, b - a
        slabs.append(Solid.make_box(*dimensions, Plane(origin=origin)))
    removed = sum(volume(shape.intersect(slab)) for slab in slabs)
    if removed <= 0.001:
        raise ValueError("Axial trim would not remove measurable material")
    if preserve_blends:
        from axial_trim_blends import capture_end_wire_blends, reapply_end_wire_blends

        trimmed_ends = []
        if new_lo - low[i] > EPS:
            trimmed_ends.append((new_lo, -1, capture_end_wire_blends(shape, i, low[i], -1)))
        if high[i] - new_hi > EPS:
            trimmed_ends.append((new_hi, 1, capture_end_wire_blends(shape, i, high[i], 1)))
    result = shape.cut(*slabs)
    # build123d can return a ShapeList instead of a solid on disconnection.
    if not getattr(result, "is_valid", False) or len(result.solids()) != 1:
        raise ValueError("Axial trim changed topology or produced an invalid solid")
    report = {
        "operation": "axialTrim", "axis": axis, "targetBoundsMm": target,
        "expected": new_hi - new_lo, "volumeDelta": -removed, "removeOnly": True,
    }
    if preserve_blends:
        result, blend_summary = reapply_end_wire_blends(result, i, trimmed_ends)
        report.update(preserveEndEdgeBlends=True, endBlendSummary=blend_summary,
                      volumeDelta=volume(result) - volume(shape))
    return result, slabs, report


def counterbores(features):
    """Candidate coaxial cylindrical stages sharing a shoulder, not rounded blends."""
    bores = [(i, f) for i, f in enumerate(features)
             if f["kind"] == "bore" and "facets" not in f]
    pairs = []
    for i, outer in bores:
        for j, pilot in bores:
            if (outer["axis"] != pilot["axis"]
                    or outer["diameter"] - pilot["diameter"] <= EPS
                    or math.dist(outer["center"], pilot["center"]) >= EPS):
                continue
            if abs(outer["start"] - pilot["end"]) < EPS:
                direction = 1
            elif abs(outer["end"] - pilot["start"]) < EPS:
                direction = -1
            else:
                continue
            pairs.append(dict(featureId=i, pilotFeatureId=j, axis=outer["axis"],
                              centerMm=outer["center"], direction=direction,
                              expectedDepthMm=outer["end"] - outer["start"],
                              expectedDiameterMm=outer["diameter"],
                              expectedPilotDiameterMm=pilot["diameter"]))
    return pairs


def set_counterbore_depth(shape, features, operation, number):
    for key in ("featureId", "pilotFeatureId", "direction"):
        if type(operation.get(key)) is not int:
            raise ValueError("Invalid counterbore selector")
    pair = unique([p for p in counterbores(features)
                   if all(p[k] == operation[k] for k in ("featureId", "pilotFeatureId", "direction"))])
    for key in ("expectedDiameterMm", "expectedPilotDiameterMm", "expectedDepthMm"):
        if abs(number(key, True) - pair[key]) >= EPS:
            raise ValueError("Measured counterbore does not match the source plan")
    target = number("targetDepthMm", True)
    delta = target - pair["expectedDepthMm"]
    outer, pilot = (features[pair[key]] for key in ("featureId", "pilotFeatureId"))
    if target <= EPS or abs(delta) <= EPS or delta >= pilot["end"] - pilot["start"] - EPS:
        raise ValueError("Depth must change and retain both cylindrical stages")
    shoulder_key, pilot_key = ("start", "end") if pair["direction"] > 0 else ("end", "start")
    old = outer[shoulder_key]
    new = old - pair["direction"] * delta
    span = dict(outer, start=min(old, new), end=max(old, new))
    ring = tube(span, outer["diameter"]).cut(tube(span, pilot["diameter"]))
    result = shape.cut(ring) if delta > 0 else shape.fuse(ring)
    return result, ring, {
        "operation": "setCounterboreDepth", "expected": target,
        "outer": {**outer, shoulder_key: new}, "pilot": {**pilot, pilot_key: new},
        "volumeDelta": -delta * math.pi * (outer["diameter"]**2 - pilot["diameter"]**2) / 4,
        "shoulderBeforeMm": old, "shoulderAfterMm": new,
    }


def exact_outer_cylinder_limits(shape, target):
    """Use complete circular boundary edges, not tolerance-padded BRep bounds."""
    i = AXES.index(target["axis"])
    matches = []
    for face in shape.faces().filter_by(GeomType.CYLINDER):
        axis, radius = cylinder_support(face)
        center = list(axis.position)
        center[i] = 0
        if (
            abs(tuple(axis.direction)[i]) < 1 - 1e-9
            or math.dist(center, target["center"]) >= EPS
            or abs(radius * 2 - target["diameter"]) >= EPS
        ):
            continue
        limits = (target["start"], target["end"])
        ends = [[], []]
        for edge in face.edges().filter_by(GeomType.CIRCLE):
            arc = list(edge.arc_center)
            axial = arc[i]
            arc[i] = 0
            if math.dist(arc, center) >= EPS or abs(edge.radius - radius) >= EPS:
                continue
            for j, limit in enumerate(limits):
                if abs(axial - limit) < EPS:
                    ends[j].append((axial, edge.length))
        if not all(
            group
            and max(a for a, _ in group) - min(a for a, _ in group) < EPS
            and abs(sum(length for _, length in group) - math.tau * radius) < EPS
            for group in ends
        ):
            continue
        # A nonplanar trim cannot define a cylindrical shoulder.
        a, b = [group[0][0] for group in ends]
        if b - a > EPS:
            matches.append((a, b))
    if len(matches) != 1:
        raise ProofInconclusive("An exterior segment needs two unambiguous full circular boundaries")
    return matches[0]


def resize_outer_cylinders(shape, features, operation, number):
    from build123d import Compound
    from itertools import combinations

    old, new = number("expectedDiameterMm", True), number("targetDiameterMm", True)
    if abs(new - old) <= EPS:
        raise ValueError("Target exterior cylinder diameter must differ from the original diameter")
    expanding = new > old
    reference = operation.get("referenceFeatureId")
    ids = operation.get("featureIds")
    if reference is not None and (type(reference) is not int or not 0 <= reference < len(features)):
        raise ValueError("Invalid exterior reference feature ID")
    if (not isinstance(ids, list) or not 1 <= len(ids) <= 8
            or any(type(i) is not int or not 0 <= i < len(features) for i in ids)
            or len(set(ids)) != len(ids)):
        raise ValueError("Expected 1 to 8 distinct exterior feature IDs")

    def verify_original(record, *, allow_partial=False):
        allowed_kinds = ("boss", "partial cylinder") if allow_partial else ("boss",)
        if record.get("kind") not in allowed_kinds or record.get("inside") is not False:
            raise ValueError("Exterior resize requires an outward cylindrical face")
        if abs(record["diameter"] - old) >= EPS:
            raise ValueError("Exterior cylinder does not match the measured original diameter")
        return record

    if reference is not None:
        anchor = verify_original(features[reference])
        exact_outer_cylinder_limits(shape, anchor)
    else:
        anchor = None

    selected = []
    for idx in ids:
        target = verify_original(features[idx], allow_partial=expanding and reference is None)
        if anchor is not None and (
            target["axis"] != anchor["axis"] or math.dist(target["center"], anchor["center"]) < EPS
        ):
            raise ValueError("Exterior targets must be parallel to and off the reference axis")
        if anchor is None:
            anchor = target
        elif target["axis"] != anchor["axis"]:
            raise ValueError("Exterior targets must share the same axis")
        if target["kind"] == "boss":
            lo, hi = exact_outer_cylinder_limits(shape, target)
        else:
            lo, hi = target["start"], target["end"]
            if hi - lo <= EPS:
                raise ProofInconclusive("Partial exterior cylinder has zero axial span")
        selected.append({**target, "featureId": idx, "start": lo, "end": hi})

    # Do not let one full-diameter tool touch a second operation in the same
    # axial interval. Disjoint cylinders also make intended material additive.
    max_d = max(old, new)
    for a, b in combinations(selected, 2):
        overlap = min(a["end"], b["end"]) - max(a["start"], b["start"])
        if overlap > 0 and math.dist(a["center"], b["center"]) <= max_d + EPS:
            raise ValueError("Selected exterior edit regions overlap")

    if expanding:
        ext_dir = operation.get("baseExtendDirection")
        ext_mm = operation.get("baseExtendMm")
        if (ext_dir is not None) != (ext_mm is not None):
            raise ValueError("Provide baseExtendDirection and baseExtendMm together")
        if ext_mm is not None:
            if type(ext_dir) is not int or ext_dir not in (-1, 1):
                raise ValueError("baseExtendDirection must be -1 or +1")
            ext_mm = number("baseExtendMm", True)
            for target in selected:
                target.setdefault("origStart", target["start"])
                target.setdefault("origEnd", target["end"])
                if ext_dir < 0:
                    target["start"] -= ext_mm
                else:
                    target["end"] += ext_mm
        rings = [
            strict_material_cut(tube(target, new), tube(target, target["diameter"]))
            for target in selected
        ]
        # Verify any coaxial inner bore/thread cavity is strictly inside old radius.
        for target in selected:
            for f in features:
                if (f.get("inside") is True and f["axis"] == target["axis"]
                        and math.dist(f["center"], target["center"]) < EPS
                        and min(f["end"], target["end"]) - max(f["start"], target["start"]) > EPS):
                    if f["diameter"] >= old - EPS:
                        raise MaterialMismatch("Coaxial inner cavity touches or exceeds the outer cylinder wall")
        intended = Compound(rings)
        expected_delta = sum(
            math.pi * (new**2 - target["diameter"]**2) / 4 * (target["end"] - target["start"])
            for target in selected
        )
        if not intended.is_valid or any(len(ring.solids()) != 1 for ring in rings):
            raise ProofInconclusive("Could not construct all requested exterior expansion annuli")
        if abs(material_mass(intended) - expected_delta) > 0.001:
            raise ProofInconclusive("Expected exterior expansion annulus accounting does not close")
        result = shape.fuse(intended)
        if not result.is_valid or len(result.solids()) != 1:
            from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
            from OCP.BRepCheck import BRepCheck_Analyzer
            from OCP.TopTools import TopTools_ListOfShape

            args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
            args.Append(shape.wrapped)
            tools.Append(intended.wrapped)
            op_f = BRepAlgoAPI_Fuse()
            op_f.SetArguments(args)
            op_f.SetTools(tools)
            op_f.SetNonDestructive(True)
            op_f.SetFuzzyValue(1e-4)
            op_f.Build()
            if not op_f.IsDone() or op_f.Shape().IsNull() or not BRepCheck_Analyzer(op_f.Shape()).IsValid():
                raise MaterialMismatch("Exterior expansion failed to produce a single valid solid")
            result = Compound.cast(op_f.Shape())
            if len(result.solids()) != 1 or len(result.shells()) != 1:
                raise MaterialMismatch("Exterior expansion failed to produce a single valid solid")
        preserved = [
            {**f, "featureId": idx} for idx, f in enumerate(features)
            if idx not in ids and f.get("kind") == "boss" and f["axis"] == anchor["axis"]
            and abs(f["diameter"] - old) < EPS
        ]
        return result, intended, {
            "operation": "resizeOuterCylinders", "axis": anchor["axis"],
            "targets": selected, "preservedOuterCylinders": preserved,
            "referenceFeatureId": reference, "expected": new, "volumeDelta": expected_delta,
            "addOnly": True, "expanding": True,
        }

    rings = [
        strict_material_cut(tube(target, target["diameter"]), tube(target, new))
        for target in selected
    ]
    intended = Compound(rings)
    expected_removed = sum(
        math.pi * (target["diameter"]**2 - new**2) / 4 * (target["end"] - target["start"])
        for target in selected
    )
    if not intended.is_valid or any(len(ring.solids()) != 1 for ring in rings):
        raise ProofInconclusive("Could not construct all requested exterior annuli")
    if abs(material_mass(intended) - expected_removed) > 0.001:
        raise ProofInconclusive("Expected exterior annulus accounting does not close")

    result = strict_material_cut(shape, intended)
    if len(result.solids()) != 1:
        raise MaterialMismatch("Exterior shrink disconnected the source body")

    preserved = [
        {**f, "featureId": idx} for idx, f in enumerate(features)
        if idx not in ids and f.get("kind") == "boss" and f["axis"] == anchor["axis"]
        and abs(f["diameter"] - old) < EPS
    ]
    return result, intended, {
        "operation": "resizeOuterCylinders", "axis": anchor["axis"],
        "targets": selected, "preservedOuterCylinders": preserved,
        "referenceFeatureId": reference, "expected": new, "volumeDelta": -expected_removed,
        "removeOnly": True, "expanding": False,
    }


def _outer_target_box(target, new_diameter, pad=0.5):
    r = max(target["diameter"], new_diameter) / 2.0 + pad
    ax_idx = AXES.index(target["axis"])
    c = target["center"]
    lo = [c[i] - r for i in range(3)]
    hi = [c[i] + r for i in range(3)]
    lo[ax_idx] = target["start"] - pad
    hi[ax_idx] = target["end"] + pad
    return (tuple(lo), tuple(hi))


def _merge_boxes(boxes, sep=1e-4):
    """Merge overlapping or touching AABBs so step_boundary receives strictly disjoint boxes."""
    merged = [[list(lo), list(hi)] for lo, hi in boxes]
    changed = True
    while changed:
        changed = False
        i = 0
        while i < len(merged):
            j = i + 1
            while j < len(merged):
                a_lo, a_hi = merged[i]
                b_lo, b_hi = merged[j]
                if all(a_hi[k] + sep >= b_lo[k] and b_hi[k] + sep >= a_lo[k] for k in range(3)):
                    merged[i] = [[min(a_lo[k], b_lo[k]) for k in range(3)],
                                 [max(a_hi[k], b_hi[k]) for k in range(3)]]
                    merged.pop(j)
                    changed = True
                else:
                    j += 1
            i += 1
    return [(tuple(lo), tuple(hi)) for lo, hi in merged]


def _verify_exterior_faces_geometrically(source, reference, candidate, boxes, *, tol=1e-3):
    """Verify untouched exterior faces and STEP roundtrip face invariants geometrically.

    Used when STEP re-serialization alters byte-level BRepTools face signatures on
    complex curved hosts even though every surface, area, center, and bounding box
    matches within tolerance.
    """
    from step_boundary import BoundaryProofError

    for shape in (source, reference, candidate):
        if not shape.is_valid or len(shape.solids()) != 1 or len(shape.shells()) < 1:
            raise BoundaryProofError(
                "Geometric exterior certificate requires valid single-solid shapes with closed shells"
            )
    shell_counts = (len(source.shells()), len(reference.shells()), len(candidate.shells()))
    if len(set(shell_counts)) != 1:
        raise BoundaryProofError(
            f"Geometric exterior certificate shell count mismatch: {shell_counts}"
        )

    def touches_box(bound):
        return any(
            all(a <= d and c <= b for a, b, c, d in zip(lo, hi, bound.min, bound.max))
            for lo, hi in boxes
        )

    def face_record(face):
        bb = face.bounding_box()
        c = face.center()
        return (
            str(face.geom_type),
            float(face.area),
            float(c.X), float(c.Y), float(c.Z),
            float(bb.min.X), float(bb.min.Y), float(bb.min.Z),
            float(bb.max.X), float(bb.max.Y), float(bb.max.Z),
        )

    def sort_key(rec):
        return (rec[0],) + tuple(round(v, 3) for v in rec[1:])

    def close_record(a, b):
        if a[0] != b[0]:
            return False
        area_tol = max(tol, 1e-5 * max(abs(a[1]), abs(b[1])))
        if abs(a[1] - b[1]) > area_tol:
            return False
        return all(abs(x - y) <= tol for x, y in zip(a[2:], b[2:]))

    def assert_match(recs_a, recs_b, label):
        if len(recs_a) != len(recs_b):
            raise BoundaryProofError(f"{label} face count mismatch: {len(recs_a)} vs {len(recs_b)}")
        sa = sorted(recs_a, key=sort_key)
        sb = sorted(recs_b, key=sort_key)
        unmatched_a, unmatched_b = [], []
        for ra, rb in zip(sa, sb):
            if not close_record(ra, rb):
                unmatched_a.append(ra)
                unmatched_b.append(rb)
        if unmatched_a:
            used = [False] * len(unmatched_b)
            for ra in unmatched_a:
                found = False
                for idx, rb in enumerate(unmatched_b):
                    if not used[idx] and close_record(ra, rb):
                        used[idx] = True
                        found = True
                        break
                if not found:
                    raise BoundaryProofError(f"{label} unmatched face outside edit box: {ra[0]} area={ra[1]:.4f}")

    src_ext = [face_record(f) for f in source.faces() if not touches_box(f.bounding_box())]
    ref_ext = [face_record(f) for f in reference.faces() if not touches_box(f.bounding_box())]
    cand_ext = [face_record(f) for f in candidate.faces() if not touches_box(f.bounding_box())]
    assert_match(src_ext, cand_ext, "source-vs-candidate exterior")
    assert_match(src_ext, ref_ext, "source-vs-reference exterior")

    ref_all = [face_record(f) for f in reference.faces()]
    cand_all = [face_record(f) for f in candidate.faces()]
    assert_match(ref_all, cand_all, "reference-vs-candidate full")

    mass_diff = abs(material_mass(candidate) - material_mass(reference))
    if mass_diff > 0.001:
        raise BoundaryProofError(
            f"Candidate vs reference whole-solid mass diff {mass_diff:.6f} mm^3 exceeds 0.001 mm^3"
        )
    if not src_ext:
        raise BoundaryProofError("No exterior faces remained outside the local edit boxes")
    return {
        "exteriorVerification": "geometric-face-invariants",
        "unchangedExteriorFaces": len(src_ext),
        "verifiedFullRoundtripFaces": len(ref_all),
        "wholeSolidRoundtripMassDiffMm3": mass_diff,
    }


def _box_solid(low, high):
    return Solid.make_box(high[0] - low[0], high[1] - low[1], high[2] - low[2],
                          Plane(origin=tuple(low)))


def verify_outer_resize(source, reference, after, region, report, mark, *, readback_path=None):
    # The source sum of two whole-solid volumes is not a predicate for a
    # local edit: parameterizations and integration error can change at cut
    # time. Certify the directional sets against the exact annuli instead.
    target_diameter = report["expected"]
    expanding = bool(report.get("expanding", False))
    catalog = cylinders(after)
    measurements = []
    for records, is_target in ((report["targets"], True), (report["preservedOuterCylinders"], False)):
        for f in records:
            diameter = target_diameter if is_target else f["diameter"]
            allowed_kinds = ("boss", "partial cylinder") if (is_target and f["kind"] == "partial cylinder") else ("boss",)
            matches = [
                g for g in catalog if g["kind"] in allowed_kinds and g["inside"] is False
                and g["axis"] == f["axis"]
                and math.dist(g["center"], f["center"]) < EPS
                and (
                    all(abs(g[key] - f[key]) < EPS for key in ("start", "end"))
                    if f["kind"] == "boss"
                    else (
                        g["start"] <= f.get("origStart", f["start"]) + 1e-2
                        and g["start"] >= f["start"] - 1e-2
                        and g["end"] >= f.get("origEnd", f["end"]) - 1e-2
                        and g["end"] <= f["end"] + 1e-2
                    )
                )
                and abs(g["diameter"] - diameter) < EPS
            ]
            if is_target and f["kind"] == "partial cylinder" and len(matches) >= 1:
                matches = [max(matches, key=lambda g: g.get("coverage", 0.0))]
            if len(matches) != 1:
                reason = "Target exterior cylinder" if is_target else "Protected exterior cylinder"
                raise MaterialMismatch(f"{reason} no longer matches both axial planes and required diameter")
            if is_target:
                measurements.append(matches[0]["diameter"])
    if readback_path is not None:
        # This is only a target/readback measurement, not a material verdict.
        readback = {
            **report, "measured": measurements[0], "measuredDiametersMm": measurements,
            "outsideChangeMm3": None,
        }
        readback_path.write_text(json.dumps(readback, indent=2))
        record_readback_checkpoint(readback_path.parent, readback, EPS)
    budget = 0.001
    if expanding:
        mark("outer_expand_directed_differences")
        added = strict_material_cut(reference, source)
        added_mass = material_mass(added)
        removed_mass = material_mass(strict_material_cut(source, reference))
        outside = material_mass(strict_material_cut(added, region))
        missing = material_mass(strict_material_cut(region, added))
        # For partial bosses intersecting a curved parent, intended annulus may overlap existing parent.
        partial = any(t["kind"] == "partial cylinder" for t in report["targets"])
        if not partial:
            if abs(added_mass - report["volumeDelta"] - (outside - missing)) > budget:
                raise ProofInconclusive("Exterior expansion material differences do not agree with the planned annuli")
            if removed_mass + outside + missing > budget:
                raise MaterialMismatch("Exterior expansion changed protected material or missed part of a target")
        else:
            if removed_mass + outside > budget:
                raise MaterialMismatch("Exterior expansion removed protected material or exceeded the target annulus")
        try:
            if partial and len(reference.faces()) > 200:
                raise ProofInconclusive("Use local edit-box roundtrip proof for partial curved-host boss")
            plus = material_mass(strict_material_cut(after, reference))
            minus = material_mass(strict_material_cut(reference, after))
            accounting = material_mass(after) - material_mass(reference) - (plus - minus)
            if abs(accounting) > budget:
                raise ProofInconclusive("Exterior expansion STEP roundtrip material accounting does not close")
            if plus + minus > budget:
                raise MaterialMismatch("Exterior expansion STEP differs from the verified in-memory material")
            report.update(
                measured=measurements[0], measuredDiametersMm=measurements,
                measuredVolumeDelta=added_mass - removed_mass + plus - minus,
                missingIntendedMm3=0.0 if partial else missing,
                outsideChangeMm3=removed_mass + outside + plus + minus,
                roundtripProof={"addedMm3": plus, "missingMm3": minus},
                verification="exact-annular-expansion-and-two-way-step-readback",
            )
            return
        except ProofInconclusive:
            # Localized edit-box fallback for complex curved hosts or non-analytic interiors.
            from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside

            mark("outer_expand_local_edit_box")
            chosen_pad = None
            boxes = None
            clipped_sets = None
            last_exc = None
            for pad in (0.5, 1.0, 2.0):
                cand_boxes = _merge_boxes([_outer_target_box(t, target_diameter, pad=pad) for t in report["targets"]])
                try:
                    sets = []
                    for lo, hi in cand_boxes:
                        bx = _box_solid(lo, hi)
                        sets.append((
                            strict_material_boolean(source, bx, "common"),
                            strict_material_boolean(reference, bx, "common"),
                            strict_material_boolean(after, bx, "common"),
                        ))
                    chosen_pad = pad
                    boxes = cand_boxes
                    clipped_sets = sets
                    break
                except ProofInconclusive as exc:
                    last_exc = exc
            if clipped_sets is None or boxes is None:
                raise last_exc or ProofInconclusive("Exterior expansion local edit-box clipping failed")
            try:
                if len(boxes) == 1:
                    boundary = _verify_boundary_outside_box(source, after, boxes[0])
                else:
                    boundary = verify_unchanged_boundary_outside(source, after, boxes)
            except BoundaryProofError:
                try:
                    boundary = _verify_exterior_faces_geometrically(source, reference, after, boxes)
                except BoundaryProofError as exc:
                    raise ProofInconclusive(f"Exterior expansion local boundary proof failed: {exc}") from exc
            total_added = total_removed = total_outside = 0.0
            total_rt_plus = total_rt_minus = 0.0
            for src_b, ref_b, aft_b in clipped_sets:
                total_rt_plus += material_mass(strict_material_cut(aft_b, ref_b))
                total_rt_minus += material_mass(strict_material_cut(ref_b, aft_b))
                add_b = strict_material_cut(aft_b, src_b)
                rem_b = strict_material_cut(src_b, aft_b)
                am, rm = material_mass(add_b), material_mass(rem_b)
                out_b = material_mass(strict_material_cut(add_b, region))
                total_added += am
                total_removed += rm
                total_outside += out_b + rm
            if total_rt_plus + total_rt_minus > budget:
                raise MaterialMismatch("Exterior expansion local STEP roundtrip differed from reference")
            if total_outside > budget or total_added <= budget:
                raise MaterialMismatch("Exterior expansion local edit-box proof detected protected or missing change")
            if abs(total_added - added_mass) > budget:
                raise ProofInconclusive(
                    f"Exterior expansion local added volume {total_added:.6f} disagrees with "
                    f"in-memory added volume {added_mass:.6f} mm^3"
                )
            report.update(
                measured=measurements[0], measuredDiametersMm=measurements,
                measuredVolumeDelta=total_added - total_removed,
                missingIntendedMm3=0.0,
                outsideChangeMm3=total_outside + total_rt_plus + total_rt_minus,
                roundtripProof={
                    **boundary,
                    "localAddedMm3": total_added,
                    "localRemovedMm3": total_removed,
                    "localRoundtripAddedMm3": total_rt_plus,
                    "localRoundtripMissingMm3": total_rt_minus,
                    "boxPadMm": chosen_pad,
                },
                verification="local-edit-box-annular-expansion-and-exact-exterior",
            )
            return
    mark("outer_intent_directed_differences")
    added = material_mass(strict_material_cut(reference, source))
    removed = strict_material_cut(source, reference)
    removed_mass = material_mass(removed)
    mark("outer_compare_annuli")
    outside = material_mass(strict_material_cut(removed, region))
    missing = material_mass(strict_material_cut(region, removed))
    if abs(removed_mass + report["volumeDelta"] - (outside - missing)) > budget:
        raise ProofInconclusive("Exterior material differences do not agree with the planned annuli")
    if added + outside + missing > budget:
        raise MaterialMismatch("Exterior shrink changed protected material or missed part of a target")
    mark("outer_roundtrip_differences")
    plus = material_mass(strict_material_cut(after, reference))
    minus = material_mass(strict_material_cut(reference, after))
    accounting = material_mass(after) - material_mass(reference) - (plus - minus)
    if abs(accounting) > budget:
        raise ProofInconclusive("Exterior STEP roundtrip material accounting does not close")
    if added + outside + missing + plus + minus > budget:
        raise MaterialMismatch("Exterior shrink STEP differs from the verified in-memory material")
    report.update(
        measured=measurements[0], measuredDiametersMm=measurements,
        measuredVolumeDelta=added - removed_mass + plus - minus, missingIntendedMm3=missing,
        outsideChangeMm3=added + outside + plus + minus,
        roundtripProof={"addedMm3": plus, "missingMm3": minus},
        verification="exact-annular-removal-and-two-way-step-readback",
    )


def toward_opening_relation(datums, axis, sign, cap_center, outer, bore, reference, diameter):
    caps = [c for c in datums["sharpAnnularCaps"]
            if c["axis"] == axis and c["direction"] == sign
            and math.dist(c["centerMm"], cap_center) < EPS
            and abs(c["outwardDiameterMm"] - outer) < EPS
            and abs(c["boreDiameterMm"] - bore) < EPS]
    openings = [c for c in datums["roundOpenings"]
                if c["axis"] == axis and c["direction"] == sign and c["straightInwardWall"]
                and math.dist(c["centerMm"], reference) < EPS and abs(c["diameterMm"] - diameter) < EPS]
    return caps, openings


def extend_annular_cap_to_opening(shape, operation, number, datums=None):
    axis, sign = operation.get("axis"), operation.get("direction")
    if axis not in tuple(AXES) or type(sign) is not int or sign not in (-1, 1):
        raise ValueError("Expected a signed opening axis")
    centers = [operation.get(k) for k in ("capCenterMm", "referenceCenterMm")]
    if any(not isinstance(c, list) or len(c) != 3 or
           any(type(n) not in (int, float) or not math.isfinite(n) for n in c) for c in centers):
        raise ValueError("Expected two measured opening centers")
    outer, bore, diameter = (number(k, True) for k in (
        "outwardDiameterMm", "boreDiameterMm", "referenceDiameterMm"))
    if outer - bore <= EPS or plane_distance(axis, *centers) <= EPS:
        raise ValueError("Expected an annular cap and a separate bore as the datum")
    if datums is None:
        datums = opening_datums(shape)
    caps, openings = toward_opening_relation(datums, axis, sign, centers[0], outer, bore,
                                              centers[1], diameter)
    if len(caps) != 1 or len(openings) != 1:
        raise AmbiguousMountingDatum("Source does not uniquely bind the sharp cap and same-facing bore", caps + openings)
    cap, ref = caps[0], openings[0]
    i = AXES.index(axis)
    travel = (ref["centerMm"][i] - cap["centerMm"][i]) * sign
    if travel <= EPS:
        raise ValueError("Reference opening must be ahead of the cap for outward extension")
    result, sweep, report = extend_planar_faces(shape, [{
        "axis": axis, "direction": sign, "expectedCenterMm": cap["centerMm"],
        "expectedAreaMm2": cap["areaMm2"], "distanceMm": travel,
    }], single=True)
    report["inspectionDatum"] = {
        "capCenterMm": cap["centerMm"], "referenceCenterMm": ref["centerMm"],
        "outwardDiameterMm": cap["outwardDiameterMm"], "boreDiameterMm": cap["boreDiameterMm"],
        "referenceDiameterMm": ref["diameterMm"], "travelMm": travel,
    }
    return result, sweep, report


def verify_opening_datum_readback(after, report):
    datum = report["inspectionDatum"]
    axis, sign = report["axis"], report["direction"]
    measures = opening_datums(after)
    caps = [c for c in measures["sharpAnnularCaps"] if c["axis"] == axis and c["direction"] == sign
            and math.dist(c["centerMm"], report["targetCenterMm"]) < EPS]
    refs = [c for c in measures["roundOpenings"] if c["axis"] == axis and c["direction"] == sign
            and c["straightInwardWall"] and math.dist(c["centerMm"], datum["referenceCenterMm"]) < EPS]
    if len(caps) != 1 or len(refs) != 1:
        raise ProofInconclusive("STEP readback could not uniquely rebind the annulus and reference bore")
    i = AXES.index(axis)
    if (abs(caps[0]["centerMm"][i] - refs[0]["centerMm"][i]) >= EPS
            or any(abs(caps[0][key] - datum[key]) >= EPS for key in ("outwardDiameterMm", "boreDiameterMm"))
            or abs(refs[0]["diameterMm"] - datum["referenceDiameterMm"]) >= EPS):
        raise MaterialMismatch("STEP readback did not preserve the annular profile and same-plane reference bore")
    report["measuredReferencePlaneMm"] = refs[0]["centerMm"][i]


def from_structured_plan(shape, features, operation, *, measured_openings=None):
    """Execute a typed edit against measured geometry, never through the prose matcher."""
    def number(key, positive=False):
        value = operation.get(key)
        if type(value) not in (int, float) or not math.isfinite(value) or (
            positive and not (0 < value <= 100000)
        ):
            raise ValueError(f"Invalid plan value: {key}")
        return value

    kind = operation.get("kind")
    if kind == "extendAnnularCapToOpening":
        return extend_annular_cap_to_opening(shape, operation, number, measured_openings)
    if kind == "resizeOuterCylinders":
        return resize_outer_cylinders(shape, features, operation, number)
    if kind == "extendAnnularSpans":
        return extend_annular_spans(shape, operation, number)
    if kind == "extendPlanarFace":
        return extend_planar_faces(shape, [operation], single=True)
    if kind == "extendPlanarFaces":
        plans = operation.get("faces")
        if not isinstance(plans, list) or not 2 <= len(plans) <= 16:
            raise ValueError("Expected between 2 and 16 separately measured planar faces")
        return extend_planar_faces(shape, plans)
    axis = operation.get("axis")
    if not isinstance(axis, str) or len(axis) != 1 or axis not in AXES:
        raise ValueError("The plan requires a STEP coordinate axis X, Y, or Z")
    sign = operation.get("direction")
    if kind in ("extendExtremeFace", "thickenEndDisc") and (type(sign) is not int or sign not in (-1, 1)):
        raise ValueError("The plan requires a direction of +1 or -1")
    if kind == "extendExtremeFace":
        return extend(shape, axis, sign, number("distanceMm", True),
                      expected_position=number("expectedPositionMm"), preserve_faces=True)
    if kind == "trimToAxialBounds":
        if not isinstance(operation.get("preserveEndEdgeBlends", False), bool):
            raise ValueError("preserveEndEdgeBlends must be a boolean")
        return trim_to_axial_bounds(shape, axis,
                                   [number("expectedMinMm"), number("expectedMaxMm")],
                                   [number("targetMinMm"), number("targetMaxMm")],
                                   preserve_blends=bool(operation.get("preserveEndEdgeBlends", False)))
    if kind not in ("resizeBore", "thickenEndDisc", "setCounterboreDepth"):
        raise ValueError("This structured STEP operation is not implemented")
    idx = operation.get("featureId")
    if type(idx) is not int or not 0 <= idx < len(features):
        raise ValueError("Invalid source feature ID; inspect the original STEP again")
    feature = features[idx]
    center = operation.get("centerMm")
    if not isinstance(center, list) or len(center) != 3 or any(
        type(x) not in (int, float) or not math.isfinite(x) for x in center
    ):
        raise ValueError("The plan requires the measured feature center from STEP inspection")
    if feature["axis"] != axis or math.dist(center, feature["center"]) >= EPS:
        raise ValueError("Feature geometry no longer matches the plan")
    if kind == "setCounterboreDepth":
        return set_counterbore_depth(shape, features, operation, number)
    if kind == "resizeBore":
        old, new = number("expectedDiameterMm", True), number("targetDiameterMm", True)
        if not isinstance(operation.get("preserveEndChamfers", False), bool):
            raise ValueError("preserveEndChamfers must be a boolean")
        if feature["kind"] != "bore" or abs(feature["diameter"] - old) >= EPS:
            raise ValueError("Selected bore does not match the measured original diameter")
        if abs(new - old) < EPS:
            raise ValueError("Target bore diameter is unchanged")
        return resize_bore(shape, feature, new,
                           preserve_end_chamfers=bool(operation.get("preserveEndChamfers", False)))
    old, new = number("expectedThicknessMm", True), number("targetThicknessMm", True)
    end = feature["end" if sign > 0 else "start"]
    if feature["kind"] != "boss" or abs(feature["end"] - feature["start"] - old) >= EPS or new - old < EPS:
        raise ValueError("The plan requires a measured cylindrical end disc and a thickness increase")
    return extend(shape, axis, sign, new - old, expected_position=end, disc=feature,
                  preserve_faces=True, disc_target=new)


def volume(shape):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    props = GProp_GProps()
    if isinstance(shape, list):
        return sum(volume(piece) for piece in shape)
    if not shape:
        return 0
    BRepGProp.VolumeProperties_s(shape.wrapped, props, 1e-9, True)
    return props.Mass()


def verified_cut(left, right, report, *, coincident=False):
    if not coincident:
        try:
            return left.cut(right)
        except ValueError as exc:
            if "Null TopoDS_Shape" not in str(exc):
                raise
    from build123d import Compound
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
    from OCP.TopTools import TopTools_ListOfShape

    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(left.wrapped)
    tools.Append(right.wrapped)
    op = BRepAlgoAPI_Cut()
    op.SetArguments(args)
    op.SetTools(tools)
    op.SetNonDestructive(True)
    if coincident:
        from OCP.BOPAlgo import BOPAlgo_GlueEnum

        op.SetRunParallel(True)
        op.SetGlue(BOPAlgo_GlueEnum.BOPAlgo_GlueShift)
    else:
        op.SetFuzzyValue(1e-5)
    op.Build()
    if not op.IsDone() or op.Shape().IsNull():
        raise ProofInconclusive("STEP difference could not be verified")
    result = Compound.cast(op.Shape())
    if not result.is_valid:
        raise ProofInconclusive("Invalid STEP difference")
    if not coincident:
        report["booleanToleranceMm"] = 1e-5
    return result


class ProofInconclusive(ValueError):
    """The geometry kernel did not provide a usable proof."""


class MaterialMismatch(ValueError):
    """A valid material comparison measured a change beyond the allowed scope."""


def strict_material_boolean(left, right, operation):
    from build123d import Compound
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut
    from OCP.TopTools import TopTools_ListOfShape

    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(left.wrapped)
    tools.Append(right.wrapped)
    op = (BRepAlgoAPI_Cut if operation == "cut" else BRepAlgoAPI_Common)()
    op.SetArguments(args)
    op.SetTools(tools)
    op.SetNonDestructive(True)
    try:
        op.Build()
        if not op.IsDone() or op.Shape().IsNull():
            raise ProofInconclusive(f"Kernel {operation} did not yield a shape")
        result = Compound.cast(op.Shape())
        if not result.is_valid:
            raise ProofInconclusive(f"Kernel {operation} yielded invalid geometry")
        return result
    except ProofInconclusive:
        raise
    except (RuntimeError, ValueError) as exc:
        raise ProofInconclusive(f"Kernel {operation} could not certify material") from exc


def strict_material_cut(left, right):
    return strict_material_boolean(left, right, "cut")


def material_mass(shape):
    measured = volume(shape)
    if not math.isfinite(measured) or measured < 0:
        raise ProofInconclusive("Kernel returned an invalid material volume")
    return measured


def prove_curved_shrink(source, after, region, mark):
    """Check set equality directly for a sweep trimmed by intersecting cylinders."""
    mark("curved_annulus_differences")
    added = strict_material_cut(after, source)
    if len(added.solids()) != 1 or not region.is_valid or len(region.solids()) != 1:
        raise MaterialMismatch("Expected a single curved annulus and a material addition")
    # Check both inclusions independently of the extracted difference. Integration
    # over re-exported spline trims can drift even for identical material sets.
    checks = {
        "removedMm3": strict_material_cut(source, after),
        "outsideMm3": strict_material_cut(added, region),
        "missingMm3": strict_material_cut(region, added),
        "overlapMm3": strict_material_boolean(region, source, "common"),
        "absentMm3": strict_material_cut(region, after),
    }
    if any(change.solids() for change in checks.values()):
        raise MaterialMismatch("Curved bore addition differs from the intended annulus")
    added_mass, swept = material_mass(added), material_mass(region)
    whole = material_mass(after) - material_mass(source)
    return {**{key: material_mass(value) for key, value in checks.items()},
            "addedMm3": added_mass, "sweptMm3": swept, "wholeVolumeDeltaMm3": whole,
            "volumeAccounting": "inconclusive" if max(abs(added_mass - swept), abs(whole - swept)) > .001
                                else "within-strict-limit"}


def prove_local_intent(source, reference, region, mark):
    from build123d import Compound

    prisms = region if isinstance(region, list) else [region]
    intended = Compound(prisms)
    mark("intent_differences")
    added = strict_material_cut(reference, source)
    removed = strict_material_cut(source, reference)
    expected_mass = material_mass(intended)
    added_mass, removed_mass = material_mass(added), material_mass(removed)
    if not added.solids():
        raise MaterialMismatch("Local STEP edit added no material")
    mark("intent_compare_sweep")
    outside = material_mass(strict_material_cut(added, intended))
    missing = material_mass(strict_material_cut(intended, added))
    if abs(added_mass - expected_mass - (outside - missing)) > 0.001:
        raise ProofInconclusive("The predicted sweep and in-memory edit have inconsistent mass measurements")
    if removed_mass + outside + missing > 0.001:
        raise MaterialMismatch("The in-memory edit removed original material or differs from its swept profiles")
    return {"addedMm3": added_mass, "removedMm3": removed_mass,
            "sweptMm3": expected_mass, "outsideMm3": outside, "missingMm3": missing}


def prove_grafted_readback(source, reference, candidate, sweeps, mark):
    from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside

    # Bounded clearance around the swept domains, not a material tolerance.
    boxes = []
    for sweep in sweeps:
        bound = sweep.bounding_box()
        boxes.append(([v - 0.125 for v in bound.min], [v + 0.125 for v in bound.max]))
    mark("readback_unchanged_trimmed_boundary")
    try:
        unchanged = verify_unchanged_boundary_outside(source, candidate, boxes)
    except BoundaryProofError as exc:
        raise ProofInconclusive(str(exc)) from exc

    total_added = total_missing = cell_signed = 0.
    records = []
    for i, (sweep, (low, high)) in enumerate(zip(sweeps, boxes, strict=True), 1):
        mark(f"readback_local_box_{i}")
        box = Solid.make_box(*(b - a for a, b in zip(low, high)), Plane(origin=tuple(low)))
        expect = strict_material_boolean(reference, box, "common")
        after = strict_material_boolean(candidate, box, "common")
        target_mass = material_mass(sweep)
        expect_mass, after_mass = material_mass(expect), material_mass(after)
        if min(expect_mass, after_mass) < target_mass - 0.001:
            raise ProofInconclusive("Local clip lost the intended sweep")
        missing_sweep = material_mass(strict_material_cut(sweep, after))
        if missing_sweep > 0.001:
            raise MaterialMismatch("Local readback is missing intended sweep material")
        plus = material_mass(strict_material_cut(after, expect))
        minus = material_mass(strict_material_cut(expect, after))
        if abs(after_mass - expect_mass - (plus - minus)) > 0.001:
            raise ProofInconclusive("Local readback material accounting does not close")
        total_added += plus
        total_missing += max(minus, missing_sweep)
        cell_signed += after_mass - expect_mass
        records.append({"addedMm3": plus, "missingMm3": minus,
                        "missingSweepMm3": missing_sweep, "boxMm": [low, high]})
    return {**unchanged, "addedMm3": total_added, "missingMm3": total_missing,
            "cells": records, "signedLocalChangeMm3": cell_signed}


def graft_whole_volume_accounting(source_path, source, reference, candidate, proof, mark):
    """Diagnose only redundant whole-solid integration after the local proof passes."""
    strict_limit = 0.001
    advisory_ceiling = 0.1  # Conservative rollout limit, not a geometry tolerance.
    signed = material_mass(candidate) - material_mass(reference) - proof["signedLocalChangeMm3"]
    result = {"version": 1, "signedResidualMm3": signed, "strictLimitMm3": strict_limit,
              "status": "within-strict-limit"}
    if abs(signed) <= strict_limit:
        return result

    message = "Global readback material accounting does not close"
    if abs(signed) > advisory_ceiling:
        raise ProofInconclusive(f"{message}: whole-volume residual {signed:g} mm³ exceeds advisory ceiling")
    mark("whole_volume_no_edit_control")
    try:
        # Diagnostic comparison only: never replace the source, candidate,
        # exact exterior certificate, or signed local material measurements.
        with tempfile.TemporaryDirectory(prefix="agentscad-step-control-") as directory:
            control_path = Path(directory) / "no-edit.step"
            if not export_preserving_source_uncertainty(source, control_path, source_path):
                raise ProofInconclusive("No-edit STEP control could not be exported")
            control = import_step(control_path)
            if not control.is_valid or len(control.solids()) != 1 or len(control.shells()) != 1:
                raise ProofInconclusive("No-edit STEP control is not one valid solid and shell")
            baseline = material_mass(control) - material_mass(source)
    except (OSError, RuntimeError, ValueError, ProofInconclusive) as exc:
        raise ProofInconclusive(f"{message}: no-edit control unavailable: {exc}") from exc

    if abs(baseline) > advisory_ceiling:
        raise ProofInconclusive(f"{message}: no-edit control drift {baseline:g} mm³ exceeds advisory ceiling")
    limit = min(advisory_ceiling, abs(baseline) + strict_limit)
    if abs(signed) > limit:
        raise ProofInconclusive(
            f"{message}: {signed:g} mm³ residual exceeds the measured no-edit allowance of {limit:g} mm³"
        )
    return {**result, "status": "warning", "sourceNoEditDriftMm3": baseline,
            "advisoryLimitMm3": limit}


def _verify_partition_local_box_fallback(source_shape, reference, candidate, sweeps, mark):
    """Check each sweep locally and compare untouched faces across equivalent STEP histories."""
    from bisect import bisect_left, bisect_right

    pad = 1.0
    boxes = []
    for sweep in sweeps:
        bounds = sweep.bounding_box()
        boxes.append((tuple(v - pad for v in bounds.min), tuple(v + pad for v in bounds.max)))
    if not boxes:
        raise MaterialMismatch("Local readback proof requires an intended sweep")
    merged_boxes = _merge_boxes(boxes)

    cells = []
    total_added = total_missing = 0.0
    for i, (sweep, (low, high)) in enumerate(zip(sweeps, boxes, strict=True), 1):
        mark(f"readback_local_box_{i}")
        box = _box_solid(low, high)
        loc_ref = strict_material_boolean(reference, box, "common")
        loc_aft = strict_material_boolean(candidate, box, "common")
        missing_sweep = material_mass(strict_material_cut(sweep, loc_aft))
        plus = material_mass(strict_material_cut(loc_aft, loc_ref))
        minus = material_mass(strict_material_cut(loc_ref, loc_aft))
        if missing_sweep > 0.001 or plus + minus + missing_sweep > 0.001:
            raise MaterialMismatch(f"Local readback box {i} exceeds the material budget "
                                   f"(added={plus}, missing={minus}, missing sweep={missing_sweep} mm³)")
        total_added += plus
        total_missing += minus
        cells.append({"boxMm": [list(low), list(high)], "addedMm3": plus,
                      "missingMm3": minus, "missingSweepMm3": missing_sweep})

    tol = 1e-3

    def touches_box(bound):
        return any(
            all(a <= d and c <= b for a, b, c, d in zip(lo, hi, bound.min, bound.max))
            for lo, hi in merged_boxes
        )

    def face_record(face):
        bb = face.bounding_box()
        c = face.center()
        return (
            str(face.geom_type),
            float(face.area),
            float(c.X), float(c.Y), float(c.Z),
            float(bb.min.X), float(bb.min.Y), float(bb.min.Z),
            float(bb.max.X), float(bb.max.Y), float(bb.max.Z),
        )

    def sort_key(rec):
        return (rec[0],) + tuple(round(v, 3) for v in rec[1:])

    def close_record(a, b):
        if a[0] != b[0]:
            return False
        area_tol = max(tol, 1e-5 * max(abs(a[1]), abs(b[1])))
        if abs(a[1] - b[1]) > area_tol:
            return False
        return all(abs(x - y) <= tol for x, y in zip(a[2:], b[2:]))

    def match_exterior(left, right, label):
        for shape in (left, right):
            if not shape.is_valid or len(shape.solids()) != 1 or not shape.shells():
                raise MaterialMismatch(f"{label} requires valid single solids with shells")
        if len(left.shells()) != len(right.shells()):
            raise MaterialMismatch(f"{label} shell count mismatch")

        def exterior(shape):
            return sorted((face_record(f) for f in shape.faces()
                           if not touches_box(f.bounding_box())), key=sort_key)

        ext_a, ext_b = exterior(left), exterior(right)
        if not ext_a or len(ext_a) != len(ext_b):
            raise MaterialMismatch(f"{label} exterior face counts: {len(ext_a)} vs {len(ext_b)}")
        unmatched = [(a, b) for a, b in zip(ext_a, ext_b) if not close_record(a, b)]
        # Rounding can reorder near ties. Retry only unmatched faces within the X tolerance.
        remaining = sorted((b for _, b in unmatched), key=lambda b: b[2])
        xs = [b[2] for b in remaining]
        used = set()
        for a, _ in unmatched:
            for j in range(bisect_left(xs, a[2] - tol), bisect_right(xs, a[2] + tol)):
                if j not in used and close_record(a, remaining[j]):
                    used.add(j)
                    break
            else:
                raise MaterialMismatch(f"{label} unmatched exterior face: {a[0]} area={a[1]:.4f}")
        return len(ext_a)

    pre_count = match_exterior(source_shape, reference, "In-memory")
    with tempfile.NamedTemporaryFile(suffix=".step", delete=False) as temp:
        path = Path(temp.name)
    try:
        export_step(source_shape, path)
        orig_rt = import_step(path)
    finally:
        path.unlink(missing_ok=True)
    rt_count = match_exterior(orig_rt, candidate, "STEP readback")

    in_mem_delta = material_mass(reference) - material_mass(source_shape)
    rt_delta = material_mass(candidate) - material_mass(orig_rt)
    balance_err = abs(rt_delta - in_mem_delta)
    limit = max(0.1, 1e-4 * max(abs(in_mem_delta), 1.0))
    if balance_err > limit:
        raise MaterialMismatch(f"Roundtrip mass balance error {balance_err} exceeds {limit} mm³")
    return {
        "addedMm3": total_added,
        "missingMm3": total_missing,
        "unchangedExteriorFaces": pre_count,
        "roundtripExteriorFaces": rt_count,
        "roundtripMassBalanceErrorMm3": balance_err,
        "roundtripMassBalanceLimitMm3": limit,
        "cells": cells,
        "verification": "intended-sweep-and-local-box-noop-roundtrip",
    }


def verify_partitioned_roundtrip(reference, candidate, axis, planes, mark):
    """Compare every disjoint slab, using one global material error budget."""
    if axis not in tuple(AXES) or not planes or len(planes) > 16:
        raise ProofInconclusive("No bounded partition for this edit")
    i = AXES.index(axis)
    ref_bounds, actual_bounds = reference.bounding_box(), candidate.bounding_box()
    low = [min(a, b) - 1 for a, b in zip(ref_bounds.min, actual_bounds.min)]
    high = [max(a, b) + 1 for a, b in zip(ref_bounds.max, actual_bounds.max)]
    limits = [low[i]]
    for plane in sorted(set(planes)):
        # Coplanar faces can differ by roundoff. Removing a redundant separator
        # never removes material from the proof; the combined slab is still checked.
        if limits[-1] + EPS < plane < high[i] - EPS:
            limits.append(plane)
    limits.append(high[i])
    if len(limits) < 3:
        raise ProofInconclusive("No interior partition plane for this proof")

    cells = []
    total_added = total_missing = 0.0
    ref_total = candidate_total = 0.0
    for cell_index, (a, b) in enumerate(zip(limits, limits[1:]), 1):
        mark(f"roundtrip_cell_{cell_index}_clip")
        origin, size = low.copy(), [hi - lo for lo, hi in zip(low, high)]
        origin[i], size[i] = a, b - a
        slab = Solid.make_box(*size, Plane(origin=origin))
        try:
            ref = strict_material_boolean(reference, slab, "common")
            after = strict_material_boolean(candidate, slab, "common")
            ref_mass, after_mass = material_mass(ref), material_mass(after)
            # If both the signed accounting error and the symmetric difference
            # were within 0.001 mm³, this gap could not exceed their sum.
            # Do not spend a full Boolean trying to pass an impossible proof.
            gap = after_mass - ref_mass
            if abs(gap) > 0.002 + 1e-12:
                raise ProofInconclusive(f"Roundtrip mass differs by {gap:.6g} mm³ before set comparison")
            ref_total += ref_mass
            candidate_total += after_mass
            mark(f"roundtrip_cell_{cell_index}_difference")
            has_ref, has_after = bool(ref.solids()), bool(after.solids())
            if not has_ref or not has_after:
                added = after_mass if has_after else 0
                missing = ref_mass if has_ref else 0
            else:
                added = material_mass(strict_material_cut(after, ref))
                missing = material_mass(strict_material_cut(ref, after))
        except ProofInconclusive as exc:
            raise ProofInconclusive(f"{axis} slab {a:g}..{b:g} mm: {exc}") from exc
        # Neither an invalid Boolean nor cancellation across cells can pass.
        total_added += added
        total_missing += missing
        if abs(after_mass - ref_mass - (added - missing)) > 0.001:
            raise ProofInconclusive(f"Inconsistent material measurements in {axis} slab {a:g}..{b:g} mm")
        if total_added + total_missing > 0.001:
            raise MaterialMismatch(
                f"STEP roundtrip changed material in or before {axis} slab {a:g}..{b:g} mm "
                f"(added {total_added:g}, missing {total_missing:g} mm³)"
            )
        cells.append({"boundsMm": [a, b], "addedMm3": added, "missingMm3": missing})
    if (abs(ref_total - material_mass(reference)) > 0.001
            or abs(candidate_total - material_mass(candidate)) > 0.001):
        raise ProofInconclusive("Partition material accounting does not close")
    return {"axis": axis, "cells": cells, "addedMm3": total_added, "missingMm3": total_missing}


def material_difference_mass(difference):
    """Treat an unusable Boolean result as missing evidence, not measured change."""
    pieces = difference if isinstance(difference, list) else [difference]
    try:
        if any(piece is None or (piece and not piece.is_valid) for piece in pieces):
            raise ProofInconclusive("Kernel difference yielded invalid geometry")
        return material_mass(difference)
    except ProofInconclusive:
        raise
    except (TypeError, RuntimeError, ValueError) as exc:
        raise ProofInconclusive("Kernel difference could not certify material") from exc


def verify_change(shape, after, region, actual, report, mark, *, coincident=False):
    mark("added")
    added = verified_cut(after, shape, report, coincident=coincident)
    mark("removed")
    removed = verified_cut(shape, after, report, coincident=coincident)
    mark("volume")
    from material_self_check import require_consistent_pair
    removed_volume = material_difference_mass(removed)
    added_volume = material_difference_mass(added)
    require_consistent_pair(after, shape, added_volume, removed_volume,
                            material_mass(after), material_mass(shape))
    delta = added_volume - removed_volume
    if report.get("removeOnly") and added_volume > 0.001:
        raise ValueError("Unexpected added material during removal-only edit")
    if report.get("addOnly") and removed_volume > 0.001:
        raise ValueError(f"Unexpected removed material during planar extension: {removed_volume} mm³")
    if abs(actual - report["expected"]) > EPS or not math.isclose(
        delta, report["volumeDelta"], rel_tol=1e-5, abs_tol=0.001
    ):
        raise ValueError(
            f"Readback mismatch: measured {actual} (expected {report['expected']}), "
            f"volume change {delta} mm³ (expected {report['volumeDelta']} mm³)"
        )
    mark("outside")
    regions = region if isinstance(region, list) else [region]
    outside = 0
    for change in (added, removed):
        pieces = change if isinstance(change, list) else [change]
        for piece in pieces:
            if piece and piece.solids():
                outside += material_difference_mass(
                    verified_cut(piece, regions[0], report)
                    if len(regions) == 1
                    else piece.cut(*regions)
                )
    if outside > 0.001:
        raise ValueError(f"Unexpected volume change outside edit region: {outside}")
    report.update(measured=actual, measuredVolumeDelta=delta, outsideChangeMm3=outside)
    if (
        report.get("operation") == "resize"
        and "facets" not in report["target"]
        and report["volumeDelta"] < 0
        and added_volume > 0.001
    ):
        raise ValueError("Unexpected added material during bore enlargement")


def export_preserving_source_uncertainty(shape, output, source):
    """Retain a single unambiguous source length-uncertainty declaration.

    OCCT's default writer may replace this metadata with a value derived from
    the edited model. A different declaration can change how downstream
    readers reconstruct trim curves, even for an unedited body. It is not a
    tolerance for the geometric verification below.
    """
    from build123d import PrecisionMode
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.Interface import Interface_Static
    from OCP.STEPControl import STEPControl_Reader
    from OCP.StepBasic import StepBasic_SiUnitAndLengthUnit, StepBasic_sunMetre, StepBasic_spMilli
    from OCP.StepGeom import StepGeom_GeomRepContextAndGlobUnitAssCtxAndGlobUncertaintyAssCtx
    from OCP.StepShape import StepShape_AdvancedBrepShapeRepresentation

    reader = STEPControl_Reader()
    if reader.ReadFile(str(source)) != IFSelect_RetDone:
        return export_step(shape, output)
    model = reader.StepModel()
    values = set()
    for i in range(1, model.NbEntities() + 1):
        entity = model.Value(i)
        if not isinstance(entity, StepShape_AdvancedBrepShapeRepresentation):
            continue
        ctx = entity.ContextOfItems()
        if (not isinstance(ctx, StepGeom_GeomRepContextAndGlobUnitAssCtxAndGlobUncertaintyAssCtx)
                or ctx.NbUncertainty() != 1):
            return export_step(shape, output)
        uncertainty = ctx.UncertaintyValue(1)
        if uncertainty is None:
            return export_step(shape, output)
        unit = uncertainty.UnitComponent().Value()
        value = uncertainty.ValueComponent()
        if (not isinstance(unit, StepBasic_SiUnitAndLengthUnit) or unit.Name() != StepBasic_sunMetre
                or not unit.HasPrefix() or unit.Prefix() != StepBasic_spMilli
                or not math.isfinite(value) or value <= 0):
            return export_step(shape, output)
        values.add(value)
    if len(values) != 1:
        return export_step(shape, output)

    parameter = "write.precision.val"
    previous_value = Interface_Static.RVal_s(parameter)
    previous_mode = Interface_Static.IVal_s("write.precision.mode")
    if not Interface_Static.SetRVal_s(parameter, next(iter(values))):
        raise ProofInconclusive("STEP writer could not preserve the source uncertainty")
    try:
        return export_step(shape, output, precision_mode=PrecisionMode.SESSION)
    finally:
        Interface_Static.SetRVal_s(parameter, previous_value)
        Interface_Static.SetIVal_s("write.precision.mode", previous_mode)



def prove_internal_groove(source, candidate, preparation, mark):
    from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside

    def occupied(piece, tool):
        return material_mass(strict_material_boolean(piece, tool, "common"))

    mark("groove_protected_voids")
    source_occupancy = occupied(source, preparation.fill)
    main = occupied(candidate, preparation.bore_tool)
    protected_before = sum(occupied(source, b.tool) for b in preparation.branches)
    protected_after = sum(occupied(candidate, b.tool) for b in preparation.branches)
    budget = 0.001
    if main + protected_after > budget:
        raise MaterialMismatch("Groove edit obstructs the nominal bore or a protected perpendicular branch")
    if source_occupancy + protected_before > budget:
        raise ProofInconclusive("Source geometry does not establish empty groove and branch witnesses")
    mark("groove_unchanged_trimmed_boundary")
    try:
        protected = verify_unchanged_boundary_outside(source, candidate, [preparation.proof_box])
    except BoundaryProofError as exc:
        raise ProofInconclusive(str(exc)) from exc

    mark("groove_material_differences")
    intended = material_mass(preparation.fill)
    addition = strict_material_cut(candidate, source)
    added = material_mass(addition)
    removed = material_mass(strict_material_cut(source, candidate))
    outside = material_mass(strict_material_cut(addition, preparation.fill))
    missing = material_mass(strict_material_cut(preparation.fill, addition))
    observed_shape = strict_material_boolean(candidate, preparation.annulus, "common")
    observed_fill = material_mass(observed_shape)
    net = material_mass(candidate) - material_mass(source)
    if intended <= budget or added <= budget:
        raise MaterialMismatch("No measurable groove fill was established")
    if removed + outside + missing > budget:
        raise MaterialMismatch("Groove edit changed protected material or missed part of the fill")
    local_accounting = None
    accounting = abs(observed_fill - intended) + abs(added - intended)
    if (accounting > budget
            and abs(observed_fill - added) <= budget
            and abs(added - intended) <= max(budget, 5e-4 * intended)):
        # BRepGProp integration on a native B-spline intersection edge can drift
        # slightly between preparation.fill and the cut/common results; certify
        # bidirectional set equality between observed_shape and preparation.fill.
        obs_extra = material_mass(strict_material_cut(observed_shape, preparation.fill))
        obs_miss = material_mass(strict_material_cut(preparation.fill, observed_shape))
        if obs_extra + obs_miss <= budget:
            accounting = abs(observed_fill - added) + obs_extra + obs_miss
            local_accounting = {
                "fillGPropDriftMm3": abs(added - intended),
                "observedVsFillExtraMm3": obs_extra,
                "observedVsFillMissingMm3": obs_miss,
            }
    net_residual = abs(net - (added - removed))
    if net_residual > budget:
        # Whole-solid BRepGProp integration can drift > 0.001 mm^3 on complex
        # curved bodies; confirm strictly inside proof_box via directional sets.
        pb_lo, pb_hi = preparation.proof_box
        pb = _box_solid(pb_lo, pb_hi)
        src_b = strict_material_boolean(source, pb, "common")
        cand_b = strict_material_boolean(candidate, pb, "common")
        add_b = strict_material_cut(cand_b, src_b)
        rem_b = strict_material_cut(src_b, cand_b)
        local_removed = material_mass(rem_b)
        local_outside = material_mass(strict_material_cut(add_b, preparation.fill))
        local_missing = material_mass(strict_material_cut(preparation.fill, add_b))
        local_accounting = {
            **(local_accounting or {}),
            "wholeVolumeResidualMm3": net_residual,
            "localRemovedMm3": local_removed,
            "localOutsideMm3": local_outside,
            "localMissingMm3": local_missing,
        }
        accounting += local_removed + local_outside + local_missing
    else:
        accounting += net_residual
    error = (source_occupancy + main + protected_before + protected_after
             + removed + outside + missing + accounting)
    if error > budget:
        raise ProofInconclusive("Groove material measures do not agree within the shared 0.001 mm³ budget")
    return {
        "expectedFillMm3": intended,
        "measuredFillMm3": observed_fill,
        "measuredVolumeDelta": added - removed if local_accounting is not None else net,
        "outsideChangeMm3": outside + removed,
        "missingIntendedMm3": missing,
        "protectedBranchCount": len(preparation.branches),
        "protectedBoreMaterialMm3": main,
        "protectedBranchMaterialMm3": protected_after,
        "proofErrorMm3": error,
        "roundtripProof": protected,
        **({"localAccounting": local_accounting} if local_accounting is not None else {}),
        "verification": "source-shell-graft-and-two-way-protected-groove-material",
    }


def complete_internal_groove(source, shape, folder, mark, selector=None):
    from internal_groove import (
        SourceTrimInconsistent, UnsupportedGroove, prepare_source, require_healthy_source_trim,
        write_source_graft,
    )

    try:
        mark("groove_source_binding")
        preparation = prepare_source(source, shape, selector)
        if selector is None and not preparation.branches:
            raise UnsupportedGroove("Instruction requires a measured intersecting perpendicular bore")
        mark("groove_source_trim")
        require_healthy_source_trim(preparation)
        mark("groove_source_shell_graft")
        output = folder / "candidate.step"
        binding = write_source_graft(preparation, output)
    except SourceTrimInconsistent as exc:
        (folder / "source-trim-error.json").write_text(json.dumps({
            "version": "step-source-trim/1", "failure": exc.code, "findings": exc.findings,
        }))
        raise ProofInconclusive(str(exc)) from exc
    except UnsupportedGroove as exc:
        raise ProofInconclusive(str(exc)) from exc

    mark("groove_readback")
    after = import_step(output)
    if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
        raise MaterialMismatch("Groove edit does not read back as one valid one-shell solid")
    proof = prove_internal_groove(shape, after, preparation, mark)
    output.rename(folder / "output.step")
    return {
        "operation": "removeInternalBoreGroove",
        "resolvedPlan": preparation.resolved_plan,
        "graftEvidence": {key: value for key, value in binding.items() if key != "status"},
        **proof,
    }


def complete_terminal_shorten(source, shape, folder, distance, mark, selector=None):
    from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside
    from terminal_shorten import UnsupportedTerminal, select_terminal, write_terminal_candidate

    try:
        cap = select_terminal(shape, axis_planar_faces, distance, selector)
        mark("terminal_source_rewrite")
        output = folder / "candidate.step"
        facts = write_terminal_candidate(source, output, cap)
    except UnsupportedTerminal as exc:
        raise ProofInconclusive(str(exc)) from exc

    mark("terminal_readback")
    after = import_step(output)
    if not after.is_valid or len(after.solids()) != 1:
        raise ValueError("Invalid shortened terminal STEP readback")
    low, high = facts["boxMm"]
    p, q = facts["sourceBridgeMm"]
    i, sign = cap["index"], cap["direction"]
    target_center = cap["centerMm"].copy()
    target_center[i] = facts["targetPositionMm"]
    measured_face = find_planar_face(after, cap["axis"], sign, target_center, cap["areaMm2"], 1)
    measured = tuple(measured_face.center())[i]
    readback = {"operation": "shortenRoundedHexTerminal", "expected": facts["targetPositionMm"],
                "measured": measured}
    (folder / "readback.json").write_text(json.dumps(readback, indent=2))
    record_readback_checkpoint(folder, readback, EPS)

    def clip(h, a, b):
        origin, limit = low.copy(), high.copy()
        origin[i], limit[i] = sorted((a, b))
        return strict_material_boolean(
            h, Solid.make_box(*(v-u for u, v in zip(origin, limit)), Plane(origin=tuple(origin))),
            "common",
        )

    def compare(a, b):
        return material_mass(strict_material_cut(a, b)), material_mass(strict_material_cut(b, a))

    try:
        mark("terminal_unchanged_trimmed_boundary")
        boundary = verify_unchanged_boundary_outside(shape, after, [(low, high)])
    except BoundaryProofError as exc:
        raise ProofInconclusive(str(exc)) from exc

    inset_limit, outside_limit = (low[i], high[i]) if sign > 0 else (high[i], low[i])
    mark("terminal_prismatic_bridge")
    old_terminal = clip(shape, p, outside_limit)
    tip = clip(shape, q, outside_limit)
    if len(old_terminal.solids()) != 1 or len(tip.solids()) != 1:
        raise ProofInconclusive("The terminal is not isolated in its local proof box")
    for section in (old_terminal, tip):
        bounds = section.bounding_box()
        if any(min(tuple(bounds.min)[k]-low[k], high[k]-tuple(bounds.max)[k]) <= EPS
               for k in range(3) if k != i):
            raise ProofInconclusive("The terminal cut meets the lateral proof box boundary")
    faces = [f for f, d in axis_planar_faces(old_terminal) if d["axis"] == cap["axis"]
             and d["direction"] == -sign and abs(d["centerMm"][i]-p) < EPS]
    if len(faces) != 1:
        raise ProofInconclusive("The shortening band has no unique planar cross-section")
    shift = [sign*distance if k == i else 0 for k in range(3)]
    prism = Solid.extrude(faces[0], tuple(shift))
    bridge = compare(prism, clip(shape, p, q))
    if sum(bridge) > 0.001:
        raise MaterialMismatch("Terminal wall is not prismatic over the shortening distance")

    final_terminal = clip(after, p, outside_limit)
    expected_terminal = tip.translate(tuple(-v for v in shift))
    mark("terminal_partitioned_material_proof")
    protected = compare(clip(after, inset_limit, p), clip(shape, inset_limit, p))
    replacement = compare(final_terminal, expected_terminal)
    actual_added, actual_removed = compare(final_terminal, old_terminal)
    intended = material_mass(old_terminal)-material_mass(expected_terminal)
    mass_error = abs(material_mass(shape)-material_mass(after)-actual_removed+actual_added)
    if intended <= 0.001 or actual_removed <= 0.001:
        raise MaterialMismatch("No measurable terminal material was removed")
    total = sum(bridge)+sum(protected)+sum(replacement)+actual_added+abs(actual_removed-intended)+mass_error
    if total > 0.001:
        raise MaterialMismatch("Terminal bridge, removal, or readback exceeded the shared material budget")

    output.rename(folder / "output.step")
    return {
        "operation": "shortenRoundedHexTerminal", "sourcePositionMm": cap["sourcePositionMm"],
        "resolvedPlan": {"version": 1, "sourceSha256": sha256_file(source), "operation": {
            "kind": "shortenRoundedHexTerminal", "axis": cap["axis"], "direction": sign,
            "expectedCenterMm": cap["centerMm"], "expectedAreaMm2": cap["areaMm2"],
            "distanceMm": distance,
        }},
        "expected": facts["targetPositionMm"], "measured": measured,
        "roundtripProof": {**boundary, "protectedMm3": list(protected),
                           "replacementMm3": list(replacement), "bridgeMm3": list(bridge),
                           "massErrorMm3": mass_error, "totalEvidenceErrorMm3": total},
        "sourceBridgeMm": [p, q], "editBoxMm": facts["boxMm"],
        "terminalRadiusMm": facts["terminalRadiusMm"], "changedCoordinates": facts["changedCoordinates"],
        "volumeDelta": -intended, "measuredVolumeDelta": actual_added-actual_removed,
        "outsideChangeMm3": sum(protected)+actual_added,
        "verification": "source-coordinate-graft-and-partitioned-terminal-material",
    }





def complete_annular_boss_shorten(source, shape, folder, request, mark):
    from annular_boss_shorten import write_candidate
    from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside
    from terminal_shorten import UnsupportedTerminal

    output = folder / "candidate.step"
    axis, sign, count, height = request
    i = AXES.index(axis)
    try:
        mark("annular_boss_source_graft")
        targets = write_candidate(source, shape, request, output)
    except UnsupportedTerminal as exc:
        raise ProofInconclusive(str(exc)) from exc

    mark("annular_boss_native_readback")
    after = import_step(output)
    try:
        mark("annular_boss_exact_protected_boundary")
        boundary = verify_unchanged_boundary_outside(shape,after,[t["boxMm"] for t in targets])
    except BoundaryProofError as exc:
        raise ProofInconclusive(str(exc)) from exc

    catalog = list(axis_planar_faces(after))
    proof = []
    measured = []
    total_added = total_removed = total_intended = total_error = outside = 0.
    for k,target in enumerate(targets,1):
        low, high = target["boxMm"]
        inner,outer = target["innerRadiusMm"],target["outerRadiusMm"]
        a,b = sorted((target["sourceEndMm"],target["targetEndMm"]))
        origin = target["centerMm"].copy()
        origin[i] = a
        direction = tuple(1 if j == i else 0 for j in range(3))
        frame = Plane(origin=tuple(origin),z_dir=direction)
        tool = strict_material_cut(Solid.make_cylinder(outer,b-a,frame),
                                   Solid.make_cylinder(inner,b-a,frame))
        intended = material_mass(tool)

        def clip(s, bounds):
            al, ah = low.copy(),high.copy()
            al[i],ah[i] = bounds
            cell = Solid.make_box(*(v-u for u,v in zip(al,ah)),Plane(origin=tuple(al)))
            return strict_material_boolean(s,cell,"common")

        mark(f"annular_boss_{k}_freestanding_stock")
        free = clip(shape,(a,b))
        absence = material_mass(strict_material_cut(tool,free))
        stray = material_mass(strict_material_cut(free,tool))
        free_error = absence + stray + abs(material_mass(free)-intended-(stray-absence))
        if intended <= .001 or free_error > .001:
            raise MaterialMismatch("Selected annular boss is not freestanding in its entire removal interval")

        def measure(bounds, expected_stock=None):
            before = clip(shape,bounds)
            final = clip(after,bounds)
            removed = strict_material_cut(before,final)
            added = strict_material_cut(final,before)
            plus, minus = material_mass(added),material_mass(removed)
            if expected_stock is None:
                miss, out, delta = 0., minus, 0.
            else:
                miss = material_mass(strict_material_cut(expected_stock, removed))
                out = material_mass(strict_material_cut(removed,expected_stock))
                delta = intended
            disagreement = abs(minus-delta-(out-miss))
            error = plus+out+miss+disagreement
            if error > .001:
                raise MaterialMismatch("Annular shortening changed material outside the exact removable stock")
            signed = abs(material_mass(before)-material_mass(final)-(minus-plus))
            return {"boundsMm":list(bounds),"addedMm3":plus,"removedMm3":minus,
                    "outsideMm3":out,"missingMm3":miss,"signedErrorMm3":signed,"materialErrorMm3":error}

        mark(f"annular_boss_{k}_directed_material")
        direct = measure((low[i],high[i]),tool)
        if direct["signedErrorMm3"]+direct["materialErrorMm3"]+free_error <= .001:
            cells = [direct]
        else:
            # Both directed sets already agree. Gross integration of a cell
            # containing unchanged compound root fillets can be inconclusive;
            # split once on a fixed retained annular guard plane. The two
            # disjoint cells cover the original box, and both signed equations
            # must now independently close. A measured change never retries.
            mark(f"annular_boss_{k}_partitioned_accounting")
            pivot = target["targetEndMm"]-sign*.125
            if not low[i]+EPS<pivot<high[i]-EPS or a+EPS<pivot<b-EPS:
                raise ProofInconclusive("No safe retained boss partition plane")
            if sign < 0:
                cells = [measure((low[i],pivot),tool),measure((pivot,high[i]))]
            else:
                cells = [measure((low[i],pivot)),measure((pivot,high[i]),tool)]
        error = free_error+sum(q["materialErrorMm3"]+q["signedErrorMm3"] for q in cells)
        total_error += error
        if total_error>.001:
            raise ProofInconclusive("Annular boss signed material proof did not close at the unchanged tolerance")
        total_removed += sum(q["removedMm3"] for q in cells)
        total_added += sum(q["addedMm3"] for q in cells)
        total_intended += intended
        outside += sum(q["outsideMm3"]+q["addedMm3"] for q in cells)
        target_center = target["centerMm"].copy()
        target_center[i] = target["targetEndMm"]
        cap = find_planar_face(after,axis,sign,target_center,target["areaMm2"],2,catalog)
        q = tuple(cap.center())[i]
        actual_height = sign*(q-target["innerBaseMm"])
        if abs(actual_height-height)>EPS:
            raise MaterialMismatch("Readback annular boss height does not match the shared inner datum")
        measured.append(q)
        target["measuredHeightMm"] = actual_height
        proof.append({"cellProof":cells,"freestandingStockErrorMm3":free_error,
                      "unpartitionedSignedErrorMm3":direct["signedErrorMm3"],
                      "errorMm3":error})
    if len(measured)!=count:
        raise ProofInconclusive("Not all requested annular bosses were certified")
    output.rename(folder / "output.step")
    return {"operation":"shortenFreestandingAnnularBosses","axis":axis,"direction":sign,
            "targets":targets,"measuredCapsMm":measured,"volumeDelta":-total_intended,
            "measuredVolumeDelta":total_added-total_removed,"outsideChangeMm3":outside,
            "roundtripProof":{**boundary,"materialCells":proof,"totalErrorMm3":total_error},
            "verification":"source-graft-and-partitioned-annular-boss-material"}


def _verify_boundary_outside_box(original, candidate, box_bounds):
    """Verify exact unchanged exterior trimmed faces, ignoring wires strictly inside box_bounds."""
    from collections import defaultdict
    from OCP.BRep import BRep_Builder
    from step_boundary import BoundaryProofError, _face_signature

    for shape in (original, candidate):
        if not shape.is_valid or len(shape.solids()) != 1 or len(shape.shells()) != 1:
            raise BoundaryProofError("Exterior certificate requires a single valid closed shell")
    low, high = box_bounds
    if any(a >= b for a, b in zip(low, high)):
        raise BoundaryProofError("Invalid local verification box")

    def inside_box(bound):
        return all(a < c <= d < b for a, b, c, d in zip(low, high, bound.min, bound.max))

    builder = BRep_Builder()

    def grouped(shape):
        result = defaultdict(list)
        local_faces = []
        for f in shape.faces():
            if inside_box(f.bounding_box()):
                local_faces.append(f)
                continue
            omitted = [w for w in f.wires() if inside_box(w.bounding_box())]
            result[_face_signature(f, builder, exclude_wires=omitted)].append(f)
        return result, local_faces

    old_ext, old_loc = grouped(original)
    new_ext, new_loc = grouped(candidate)
    n_exact = 0
    for signature in old_ext.keys() | new_ext.keys():
        a, b = old_ext.get(signature, ()), new_ext.get(signature, ())
        if len(a) != len(b):
            raise BoundaryProofError("An unmatched trimmed face lies outside the local edit box")
        n_exact += len(a)
    if not n_exact or not (old_loc or new_loc):
        # Also allow edits that only modified inner wires on host caps spanning past the box.
        if not n_exact:
            raise BoundaryProofError("Could not establish a nontrivial localized boundary change")
    return {"unchangedTrimmedFaces": n_exact, "originalLocalFaces": len(old_loc), "readbackLocalFaces": len(new_loc)}


def _mesh_has_non_manifold_edges(shape_wrapped, *, deflection=None):
    """Return True if topology-stitched OCCT triangulation has naked or non-manifold edges.

    Mirrors the polygon-on-triangulation union-find stitching, vertex-apex merge,
    and opposite-winding flap cancellation used by cadgenbench.common.mesh.
    """
    from collections import Counter, defaultdict
    import numpy as np
    from OCP.BRep import BRep_Tool
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepTools import BRepTools
    from OCP.Bnd import Bnd_Box
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED, TopAbs_VERTEX
    from OCP.TopExp import TopExp
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopTools import (
        TopTools_IndexedDataMapOfShapeListOfShape,
        TopTools_IndexedMapOfShape,
    )
    from OCP.TopoDS import TopoDS

    BRepTools.Clean_s(shape_wrapped)
    if deflection is None:
        bnd = Bnd_Box()
        BRepBndLib.Add_s(shape_wrapped, bnd)
        xmin, ymin, zmin, xmax, ymax, zmax = bnd.Get()
        diag = math.sqrt((xmax - xmin) ** 2 + (ymax - ymin) ** 2 + (zmax - zmin) ** 2)
        deflection = min(0.5, max(0.005, 0.001 * diag))

    mesher = BRepMesh_IncrementalMesh()
    mesher.SetShape(shape_wrapped)
    params = mesher.ChangeParameters()
    params.Deflection = float(deflection)
    params.Angle = 0.5
    params.Relative = False
    params.InParallel = False
    mesher.Perform()

    faces = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape_wrapped, TopAbs_FACE, faces)
    if faces.Size() == 0:
        return True

    vertices = []
    triangles = []
    face_base = {}
    face_tri = {}
    for fi in range(1, faces.Size() + 1):
        face = TopoDS.Face_s(faces.FindKey(fi))
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face, loc)
        if tri is None:
            return True
        trsf = loc.Transformation()
        base = len(vertices)
        face_base[fi] = base
        face_tri[fi] = (tri, loc)
        is_rev = face.Orientation() == TopAbs_REVERSED
        for ni in range(1, tri.NbNodes() + 1):
            p = tri.Node(ni)
            if not loc.IsIdentity():
                p = p.Transformed(trsf)
            vertices.append((p.X(), p.Y(), p.Z()))
        for ti in range(1, tri.NbTriangles() + 1):
            a, b, c = tri.Triangle(ti).Get()
            a, b, c = base + a - 1, base + b - 1, base + c - 1
            triangles.append((a, c, b) if is_rev else (a, b, c))
    if not triangles:
        return True

    parent = list(range(len(vertices)))

    def find(x):
        root = x
        while parent[root] != root:
            root = parent[root]
        while parent[x] != root:
            parent[x], x = root, parent[x]
        return root

    def union(x, y):
        rx, ry = find(x), find(y)
        if rx != ry:
            parent[max(rx, ry)] = min(rx, ry)

    verts = np.asarray(vertices, dtype=np.float64)
    vmap = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape_wrapped, TopAbs_VERTEX, vmap)
    vertex_nodes = {}
    edge_faces = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(shape_wrapped, TopAbs_EDGE, TopAbs_FACE, edge_faces)
    for ei in range(1, edge_faces.Extent() + 1):
        edge = TopoDS.Edge_s(edge_faces.FindKey(ei))
        edge_loc = edge.Location()
        edge_curves = tuple(edge.TShape().Curves())
        node_lists = []
        seen_tri = set()
        for adj_face in edge_faces.FindFromIndex(ei):
            fi = faces.FindIndex(adj_face)
            if fi == 0:
                continue
            tri, loc = face_tri[fi]
            if id(tri) in seen_tri:
                continue
            seen_tri.add(id(tri))
            base = face_base[fi]
            pred = loc.Predivided(edge_loc)
            for cr in edge_curves:
                if not cr.IsPolygonOnTriangulation(tri, pred):
                    continue
                p1 = cr.PolygonOnTriangulation()
                if p1 is not None:
                    node_lists.append((np.fromiter(p1.Nodes(), dtype=np.int64, count=p1.NbNodes()) + (base - 1)).tolist())
                if cr.IsPolygonOnClosedTriangulation():
                    p2 = cr.PolygonOnTriangulation2()
                    if p2 is not None:
                        node_lists.append((np.fromiter(p2.Nodes(), dtype=np.int64, count=p2.NbNodes()) + (base - 1)).tolist())
        if not node_lists:
            continue
        ref = node_lists[0]
        ref_pts = verts[ref]
        for other in node_lists[1:]:
            if len(other) != len(ref):
                return True
            other_pts = verts[other]
            if float(np.abs(ref_pts - other_pts[::-1]).max()) < float(np.abs(ref_pts - other_pts).max()):
                return True
            for u, v in zip(ref, other):
                union(u, v)
        vf = vmap.FindIndex(TopExp.FirstVertex_s(edge))
        vl = vmap.FindIndex(TopExp.LastVertex_s(edge))
        for arr in node_lists:
            if vf:
                vertex_nodes.setdefault(vf, []).append(arr[0])
            if vl:
                vertex_nodes.setdefault(vl, []).append(arr[-1])

    for vi, nodes in vertex_nodes.items():
        vp = BRep_Tool.Pnt_s(TopoDS.Vertex_s(vmap.FindKey(vi)))
        vxyz = np.array([vp.X(), vp.Y(), vp.Z()], dtype=np.float64)
        if nodes and float(np.abs(verts[nodes] - vxyz).max()) > deflection:
            return True
        for n in nodes[1:]:
            union(nodes[0], n)

    roots = np.array([find(i) for i in range(len(vertices))], dtype=np.int64)
    _, inv = np.unique(roots, return_inverse=True)
    mf = inv[np.asarray(triangles, dtype=np.int64)]
    keep = (mf[:, 0] != mf[:, 1]) & (mf[:, 1] != mf[:, 2]) & (mf[:, 0] != mf[:, 2])
    mf = mf[keep]
    if mf.shape[0] == 0:
        return True

    def is_even(t):
        x, y, z = sorted(t)
        return (int(t[0]), int(t[1]), int(t[2])) in {(x, y, z), (y, z, x), (z, x, y)}

    groups = defaultdict(list)
    for idx, t in enumerate(mf.tolist()):
        groups[tuple(sorted(t))].append(idx)
    drop = set()
    for idxs in groups.values():
        if len(idxs) < 2:
            continue
        ev = [i for i in idxs if is_even(mf[i])]
        od = [i for i in idxs if not is_even(mf[i])]
        nc = min(len(ev), len(od))
        drop.update(ev[:nc])
        drop.update(od[:nc])
    if drop:
        mf = mf[[i for i in range(mf.shape[0]) if i not in drop]]
    if mf.shape[0] == 0:
        return True

    edge_counts = Counter()
    for a, b, c in mf.tolist():
        for u, v in ((a, b), (b, c), (c, a)):
            edge_counts[(u, v) if u < v else (v, u)] += 1
    return any(cnt != 2 for cnt in edge_counts.values())


def _verify_cleanup_geometric_equivalence(after, cleaned):
    """Verify geometric equivalence when OCCT Boolean cut fails on non-manifold input."""
    import numpy as np
    from scipy.spatial import cKDTree
    from OCP.BRep import BRep_Tool
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepGProp import BRepGProp
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepTools import BRepTools
    from OCP.GProp import GProp_GProps
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS
    from OCP.gp import gp_Pnt

    def precise_props(shape_wrapped):
        vp = GProp_GProps()
        BRepGProp.VolumeProperties_s(shape_wrapped, vp, 1e-9, True)
        sp = GProp_GProps()
        BRepGProp.SurfaceProperties_s(shape_wrapped, sp, 1e-9, True)
        cm = vp.CentreOfMass()
        return vp.Mass(), sp.Mass(), (cm.X(), cm.Y(), cm.Z())

    bb_a = after.bounding_box()
    bb_c = cleaned.bounding_box()
    bbox_diff = max(
        abs(a - b) for a, b in zip((*bb_a.min, *bb_a.max), (*bb_c.min, *bb_c.max))
    )
    if bbox_diff > 1e-4:
        raise ProofInconclusive(
            f"Manifold cleanup bounding box shifted by {bbox_diff:.6f} mm (> 1e-4 mm)"
        )
    v_a, s_a, com_a = precise_props(after.wrapped)
    v_c, s_c, com_c = precise_props(cleaned.wrapped)
    abs_vol_diff = abs(v_c - v_a)
    rel_vol_diff = abs_vol_diff / max(abs(v_a), 1.0)
    rel_area_diff = abs(s_c - s_a) / max(abs(s_a), 1.0)
    com_shift = math.dist(com_a, com_c)
    if rel_vol_diff > 1e-5:
        raise ProofInconclusive(
            f"Manifold cleanup relative volume drift {rel_vol_diff:.3e} (> 1e-5)"
        )
    if rel_area_diff > 1e-5:
        raise ProofInconclusive(
            f"Manifold cleanup relative surface area drift {rel_area_diff:.3e} (> 1e-5)"
        )
    if com_shift > 0.005:
        raise ProofInconclusive(
            f"Manifold cleanup center-of-mass shift {com_shift:.6f} mm (> 0.005 mm)"
        )

    def sample_vertices(shape_wrapped, deflection=0.1):
        BRepTools.Clean_s(shape_wrapped)
        BRepMesh_IncrementalMesh(shape_wrapped, deflection, False, 0.25, False)
        pts = []
        exp = TopExp_Explorer(shape_wrapped, TopAbs_FACE)
        while exp.More():
            face = TopoDS.Face_s(exp.Current())
            loc = TopLoc_Location()
            tri = BRep_Tool.Triangulation_s(face, loc)
            if tri is not None:
                trsf = loc.Transformation()
                for idx in range(1, tri.NbNodes() + 1):
                    p = tri.Node(idx)
                    if not loc.IsIdentity():
                        p = p.Transformed(trsf)
                    pts.append((p.X(), p.Y(), p.Z()))
            exp.Next()
        if not pts:
            raise ProofInconclusive("Could not triangulate shape for manifold cleanup verification")
        return np.asarray(pts, dtype=np.float64)

    pa = sample_vertices(after.wrapped)
    pc = sample_vertices(cleaned.wrapped)
    ta = cKDTree(pa)
    tc = cKDTree(pc)
    da, _ = tc.query(pa)
    dc, _ = ta.query(pc)

    def worst_exact_dist(pts, dists, target_wrapped):
        n = len(pts)
        top_idx = set(int(i) for i in np.argsort(dists)[-min(16, n):])
        stride_idx = set(int(i) for i in np.linspace(0, n - 1, min(64, n), dtype=int))
        max_d = 0.0
        for idx in sorted(top_idx | stride_idx):
            pt = pts[idx]
            vertex = BRepBuilderAPI_MakeVertex(gp_Pnt(float(pt[0]), float(pt[1]), float(pt[2]))).Vertex()
            ext = BRepExtrema_DistShapeShape(vertex, target_wrapped)
            if not ext.IsDone():
                raise ProofInconclusive("BRepExtrema distance query failed during manifold cleanup")
            d = float(ext.Value())
            if d > max_d:
                max_d = d
        return max_d

    d_ac = worst_exact_dist(pa, da, cleaned.wrapped)
    d_ca = worst_exact_dist(pc, dc, after.wrapped)
    max_surface_dist = max(d_ac, d_ca)
    if max_surface_dist > 1e-3:
        raise ProofInconclusive(
            f"Manifold cleanup exact surface deviation {max_surface_dist:.6f} mm (> 1e-3 mm)"
        )
    return {
        "absVolumeDiffMm3": abs_vol_diff,
        "relVolumeDiff": rel_vol_diff,
        "relAreaDiff": rel_area_diff,
        "bboxDiffMm": bbox_diff,
        "comShiftMm": com_shift,
        "maxSurfaceDistMm": max_surface_dist,
        "maxSurfaceDistAfterToCleanedMm": d_ac,
        "maxSurfaceDistCleanedToAfterMm": d_ca,
    }


def _cleanup_non_manifold_export(after, output, mark):
    """Run conservative ShapeUpgrade_UnifySameDomain only when mesh edges are non-manifold."""
    from build123d import Compound
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
    from OCP.TopAbs import TopAbs_SHELL, TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer

    if not _mesh_has_non_manifold_edges(after.wrapped):
        return after, {"applied": False}

    mark("manifold_cleanup_unify")
    backup = output.read_bytes()
    try:
        u = ShapeUpgrade_UnifySameDomain(after.wrapped, True, True, False)
        u.SetLinearTolerance(1e-5)
        u.SetAngularTolerance(1e-4)
        u.Build()
        unified = u.Shape()
        if unified is None or unified.IsNull() or not BRepCheck_Analyzer(unified).IsValid():
            raise ProofInconclusive("Unified shape failed BRepCheck_Analyzer during manifold cleanup")
        def count_kind(s, k):
            e = TopExp_Explorer(s, k)
            n = 0
            while e.More():
                n += 1
                e.Next()
            return n
        if count_kind(unified, TopAbs_SOLID) != 1 or count_kind(unified, TopAbs_SHELL) != 1:
            raise ProofInconclusive("Unified shape is not a single closed solid")
        export_step(Compound.cast(unified), output)
        cleaned = import_step(output)
        if not cleaned.is_valid or len(cleaned.solids()) != 1 or len(cleaned.shells()) != 1:
            raise ProofInconclusive("Cleaned STEP readback is not a single valid closed solid")
        if _mesh_has_non_manifold_edges(cleaned.wrapped):
            raise ProofInconclusive("Non-manifold mesh edge persisted after ShapeUpgrade_UnifySameDomain")
        verification_mode = "boolean-symmetric-difference"
        extra_meta = {}
        diff = None
        try:
            diff_a = material_mass(strict_material_cut(cleaned, after))
            diff_b = material_mass(strict_material_cut(after, cleaned))
            diff = diff_a + diff_b
        except ProofInconclusive:
            diff = None
        if diff is None or diff > 0.001:
            extra_meta = _verify_cleanup_geometric_equivalence(after, cleaned)
            verification_mode = "geometric-equivalence"
            diff = extra_meta["absVolumeDiffMm3"]
        return cleaned, {
            "applied": True,
            "method": "ShapeUpgrade_UnifySameDomain",
            "verificationMode": verification_mode,
            "facesBefore": len(after.faces()),
            "facesAfter": len(cleaned.faces()),
            "geometryDiffMm3": diff,
            **extra_meta,
        }
    except Exception:
        output.write_bytes(backup)
        raise


def verify_local_bore_enlargement(source, candidate, bore, region, actual, report, mark, *,
                                  check_exterior=True, reference=None):
    """Certify a bore enlargement locally when whole-solid GProp integration drifts.

    Requires exact unchanged trimmed faces outside a padded bore edit box (or
    geometric face invariants against reference when STEP re-serialization
    rewrites byte-level face signatures) AND strict 0.001 mm^3 two-way material
    accounting strictly inside the edit box.
    """
    from material_self_check import require_consistent_pair
    from step_boundary import BoundaryProofError

    if abs(actual - report["expected"]) > EPS:
        raise MaterialMismatch(
            f"Readback mismatch: measured {actual} (expected {report['expected']})"
        )
    ax_idx = AXES.index(bore["axis"])
    chamfers = report.get("endChamfers") or []
    extra_r = max((ch["radialDeltaMm"] for ch in chamfers), default=0.0)
    r_pad = max(bore["diameter"], report["expected"]) / 2.0 + extra_r + 0.5
    c = bore["center"]
    low = [c[i] - r_pad for i in range(3)]
    high = [c[i] + r_pad for i in range(3)]
    lo_ax = min([bore["start"], *(ch["outerCoordMm"] for ch in chamfers), *(ch["innerCoordMm"] for ch in chamfers)])
    hi_ax = max([bore["end"], *(ch["outerCoordMm"] for ch in chamfers), *(ch["innerCoordMm"] for ch in chamfers)])
    low[ax_idx] = lo_ax - 0.5
    high[ax_idx] = hi_ax + 0.5
    box_bounds = (tuple(low), tuple(high))
    bx = _box_solid(low, high)
    boundary = None
    if check_exterior:
        mark("bore_enlarge_exact_exterior")
        try:
            boundary = _verify_boundary_outside_box(source, candidate, box_bounds)
        except BoundaryProofError as exc:
            if reference is None:
                raise ProofInconclusive(
                    f"Whole-solid volume drifted and exterior boundary proof failed: {exc}"
                ) from exc
            try:
                boundary = _verify_exterior_faces_geometrically(
                    source, reference, candidate, [box_bounds]
                )
            except BoundaryProofError as geo_exc:
                raise ProofInconclusive(
                    f"Whole-solid volume drifted and exterior boundary proof failed: {geo_exc}"
                ) from geo_exc
    mark("bore_enlarge_local_box")
    src_b = strict_material_boolean(source, bx, "common")
    cand_b = strict_material_boolean(candidate, bx, "common")
    added_b = strict_material_cut(cand_b, src_b)
    removed_b = strict_material_cut(src_b, cand_b)
    added_m = material_mass(added_b)
    removed_m = material_mass(removed_b)
    region_in_src = strict_material_boolean(src_b, region, "common")
    outside_m = material_mass(strict_material_cut(removed_b, region))
    missing_m = material_mass(strict_material_cut(region_in_src, removed_b))
    delta = added_m - removed_m
    if added_m > 0.001:
        raise MaterialMismatch(f"Unexpected added material during bore enlargement: {added_m} mm^3")
    if outside_m > 0.001:
        raise MaterialMismatch(f"Unexpected material removed outside bore annulus: {outside_m} mm^3")
    if missing_m > 0.001:
        raise MaterialMismatch(f"Expected bore enlargement material was not removed: {missing_m} mm^3")
    if added_m + outside_m + missing_m > 0.001:
        raise MaterialMismatch("Directional bore enlargement differences exceeded 0.001 mm^3")
    if abs(removed_m - (-report["volumeDelta"])) > 0.001:
        raise MaterialMismatch(
            f"Local bore enlargement volume change {delta} mm^3 "
            f"(expected {report['volumeDelta']} mm^3)"
        )
    report.update(
        measured=actual,
        measuredVolumeDelta=delta,
        outsideChangeMm3=added_m + outside_m,
        localBoreProof={
            "boxMm": [list(low), list(high)],
            "localAddedMm3": added_m,
            "localRemovedMm3": removed_m,
            "localOutsideAnnulusMm3": outside_m,
            "localMissingMm3": missing_m,
            **({"exteriorBoundary": boundary} if boundary is not None else {}),
        },
        verification="local-bore-edit-box-and-exact-exterior" if check_exterior else "local-bore-edit-box-precheck",
    )


def complete_round_boss_shorten(source, shape, features, folder, distance, mark, *, plan_operation=None):
    from round_boss_shorten import HollowRoundBoss, write_candidate, write_candidate_plan
    from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside
    from terminal_shorten import UnsupportedTerminal

    output = folder / "candidate.step"
    try:
        mark("rounded_boss_source_graft")
        if plan_operation is not None:
            targets = write_candidate_plan(source, shape, plan_operation, features, output)
        else:
            targets = write_candidate(source, shape, (distance, features), output)
    except HollowRoundBoss as exc:
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [str(exc)], "candidates": exc.targets,
        }))
        raise AmbiguousTarget(str(exc)) from exc
    except UnsupportedTerminal as exc:
        raise ProofInconclusive(str(exc)) from exc
    mark("rounded_boss_native_readback")
    after = import_step(output)
    try:
        boxes = _merge_boxes([target["boxMm"] for target in targets])
        mark("rounded_boss_exact_protected_boundary")
        boundary = verify_unchanged_boundary_outside(shape, after, boxes)
    except BoundaryProofError as exc:
        raise ProofInconclusive(str(exc)) from exc

    def compare(a, b):
        return material_mass(strict_material_cut(a, b)), material_mass(strict_material_cut(b, a))

    def axis_plane(center, ax_idx, pos):
        if ax_idx == 2:
            return Plane(origin=(center[0], center[1], pos))
        if ax_idx == 0:
            return Plane(origin=(pos, center[1], center[2]), z_dir=(1, 0, 0))
        return Plane(origin=(center[0], pos, center[2]), z_dir=(0, 1, 0))

    def axis_shift(ax_idx, amount):
        v = [0.0, 0.0, 0.0]
        v[ax_idx] = amount
        return tuple(v)

    proof, measured = [], []
    total_added = total_removed = total_intended = total_error = outside = 0.0
    planar = list(axis_planar_faces(after))
    for k, target in enumerate(targets, 1):
        axis = target.get("axis", "Z")
        sign = target.get("direction", 1)
        ax_idx = AXES.index(axis)
        mode = target.get("interiorCeilingMode", "solid")
        low, high = target["boxMm"]
        p_ext, q_ext = target["sourceBridgeMm"]
        shift_dist = abs(target["sourcePositionMm"] - target["targetPositionMm"])
        shift_vec = axis_shift(ax_idx, -sign * shift_dist)
        r = target["outerRadiusMm"]
        center = target["centerMm"]
        ip = target.get("interiorPatch")

        def clip(s, a, b):
            blo, bhi = list(low), list(high)
            blo[ax_idx], bhi[ax_idx] = min(a, b), max(a, b)
            return strict_material_boolean(s, _box_solid(blo, bhi), "common")

        if mode == "solid":
            mark(f"rounded_boss_{k}_full_prismatic_bridge")
            p_near = p_ext if sign > 0 else q_ext
            q_near = q_ext if sign > 0 else p_ext
            ext_far = high[ax_idx] if sign > 0 else low[ax_idx]
            ext_base_lo = low[ax_idx] if sign > 0 else high[ax_idx]
            former = clip(shape, p_near, ext_far)
            tip = clip(shape, q_near, ext_far)
            bridge = clip(shape, p_ext, q_ext)
            if any(len(part.solids()) != 1 for part in (former, tip, bridge)):
                raise ProofInconclusive("Rounded cylindrical terminal is not isolated in its proof box")
            cylinder = Solid.make_cylinder(r, q_ext - p_ext, axis_plane(center, ax_idx, p_ext))
            axial_bridge = compare(bridge, cylinder)
            if sum(axial_bridge) > 0.001:
                raise MaterialMismatch("Round boss shortening needs a full straight material bridge")
            perp = [i for i in range(3) if i != ax_idx]
            for part in (former, tip):
                bound = part.bounding_box()
                if any(min(tuple(bound.min)[i] - low[i], high[i] - tuple(bound.max)[i]) <= EPS for i in perp):
                    raise ProofInconclusive("Target rounded boss touches the transverse proof boundary")
            mark(f"rounded_boss_{k}_directed_material")
            final = clip(after, p_near, ext_far)
            expected = tip.translate(shift_vec)
            protected = compare(clip(after, ext_base_lo, p_near), clip(shape, ext_base_lo, p_near))
            replacement = compare(final, expected)
            added, removed = compare(final, former)
            expected_removed = material_mass(former) - material_mass(expected)
            signed = abs(material_mass(final) - material_mass(former) - (added - removed))
            local_error = sum(axial_bridge) + sum(protected) + sum(replacement) + added + signed + abs(removed - expected_removed)
            total_error += local_error
            if expected_removed <= 0.001 or removed <= 0.001 or total_error > 0.001:
                raise MaterialMismatch("Rounded boss replacement exceeded the shared directed material budget")
            proof.append({
                "mode": "solid", "prismaticBridgeMm3": list(axial_bridge), "protectedMm3": list(protected),
                "replacementMm3": list(replacement), "addedMm3": added, "removedMm3": removed,
                "intendedRemovalMm3": expected_removed, "signedAccountingErrorMm3": signed, "errorMm3": local_error,
            })
            total_added += added
            total_removed += removed
            total_intended += expected_removed
            outside += sum(protected) + added
        else:
            # Hollow boss: certify exterior cap+torus shift AND interior ceiling/fillet behavior separately.
            assert ip is not None
            mark(f"rounded_boss_{k}_hollow_{mode}")
            r_in = ip["radiusMm"]
            plug_r = (r_in + min(target["capRadiusMm"], r)) / 2.0
            if plug_r <= r_in + 1e-4:
                plug_r = r_in + min(0.05, (r - r_in) * 0.25)
            p_near = p_ext if sign > 0 else q_ext
            q_near = q_ext if sign > 0 else p_ext
            ext_far = high[ax_idx] if sign > 0 else low[ax_idx]
            ext_lo_base = low[ax_idx] if sign > 0 else high[ax_idx]

            # Terminate plug cylinders strictly inside the solid roof (never in exterior air).
            def clip_cyl(s, a, b, rad=r + 0.125):
                lo_z, hi_z = min(a, b), max(a, b)
                cyl = Solid.make_cylinder(rad, hi_z - lo_z, axis_plane(center, ax_idx, lo_z))
                return strict_material_boolean(s, cyl, "common")

            roof_mid_before = (ip["sourceCeilingMm"] + target["sourcePositionMm"]) / 2.0
            roof_mid_after = (
                (ip["sourceCeilingMm"] + target["targetPositionMm"]) / 2.0
                if mode == "fixed"
                else roof_mid_before - sign * shift_dist
            )
            b_lo, b_hi = min(ip["baseMm"], roof_mid_before), max(ip["baseMm"], roof_mid_before)
            a_lo, a_hi = min(ip["baseMm"], roof_mid_after), max(ip["baseMm"], roof_mid_after)
            plug_before = Solid.make_cylinder(plug_r, b_hi - b_lo, axis_plane(center, ax_idx, b_lo))
            plug_after = Solid.make_cylinder(plug_r, a_hi - a_lo, axis_plane(center, ax_idx, a_lo))
            cavity_before = strict_material_cut(plug_before, shape)
            cavity_after = strict_material_cut(plug_after, after)

            # 1. Exterior solid verification (plug filled inside the wall; cylindrical clip avoids neighboring AABBs).
            former_ext = clip_cyl(shape.fuse(cavity_before), p_near, ext_far)
            tip_ext = clip_cyl(shape.fuse(cavity_before), q_near, ext_far)
            bridge_ext = clip_cyl(shape.fuse(cavity_before), p_ext, q_ext)
            outer_cyl = Solid.make_cylinder(r, q_ext - p_ext, axis_plane(center, ax_idx, p_ext))
            axial_bridge = compare(bridge_ext, outer_cyl)
            if sum(axial_bridge) > 0.001:
                raise MaterialMismatch("Hollow round boss exterior needs a full straight material bridge")
            final_ext = clip_cyl(after.fuse(cavity_after), p_near, ext_far)
            expected_ext = tip_ext.translate(shift_vec)
            ext_repl = compare(final_ext, expected_ext)

            # 2. Interior cavity verification.
            if mode == "fixed":
                cav_diff = compare(cavity_after, cavity_before)
                cav_bridge = (0.0, 0.0)
                expected_removed = material_mass(former_ext) - material_mass(expected_ext)
            else:
                pi_lo, qi_hi = ip["sourceBridgeMm"]
                pi_near = pi_lo if sign > 0 else qi_hi
                qi_near = qi_hi if sign > 0 else pi_lo
                cav_former = clip_cyl(cavity_before, pi_near, roof_mid_before, rad=plug_r)
                cav_tip = clip_cyl(cavity_before, qi_near, roof_mid_before, rad=plug_r)
                cav_bridge_s = clip_cyl(cavity_before, pi_lo, qi_hi, rad=plug_r)
                inner_cyl = Solid.make_cylinder(r_in, qi_hi - pi_lo, axis_plane(center, ax_idx, pi_lo))
                cav_bridge = compare(cav_bridge_s, inner_cyl)
                if sum(cav_bridge) > 0.001:
                    raise MaterialMismatch("Hollow round boss interior pocket needs a straight cylindrical wall")
                cav_final = clip_cyl(cavity_after, pi_near, roof_mid_before, rad=plug_r)
                cav_expected = cav_tip.translate(shift_vec)
                cav_diff = compare(cav_final, cav_expected)
                expected_removed = (
                    (material_mass(former_ext) - material_mass(expected_ext))
                    - (material_mass(cav_former) - material_mass(cav_expected))
                )

            # 3. Real material added/removed across the full boss cylindrical proof column.
            full_before = clip_cyl(shape, ext_lo_base, ext_far)
            full_after = clip_cyl(after, ext_lo_base, ext_far)
            added, removed = compare(full_after, full_before)
            signed = abs(material_mass(full_after) - material_mass(full_before) - (added - removed))
            local_error = (
                sum(axial_bridge) + sum(ext_repl) + sum(cav_bridge) + sum(cav_diff)
                + signed + abs((removed - added) - expected_removed)
            )
            if mode == "fixed":
                local_error += added
            total_error += local_error
            if abs(expected_removed) <= 0.001 or total_error > 0.001:
                raise MaterialMismatch(f"Hollow rounded boss ({mode}) exceeded the shared material budget")
            proof.append({
                "mode": mode, "prismaticBridgeMm3": list(axial_bridge),
                "exteriorReplacementMm3": list(ext_repl),
                "interiorBridgeMm3": list(cav_bridge),
                "interiorDiffMm3": list(cav_diff),
                "addedMm3": added, "removedMm3": removed,
                "intendedRemovalMm3": expected_removed,
                "signedAccountingErrorMm3": signed, "errorMm3": local_error,
            })
            total_added += added
            total_removed += removed
            total_intended += expected_removed
            outside += (added if mode == "fixed" else 0.0) + sum(cav_diff)

        target_center = list(center)
        target_center[ax_idx] = target["targetPositionMm"]
        cap = find_planar_face(after, axis, sign, target_center, target["areaMm2"], 1, planar)
        measured.append(tuple(cap.center())[ax_idx])

    mark("rounded_boss_shared_accounting")
    aggregate = abs(material_mass(shape) - material_mass(after) - total_removed + total_added)
    if total_error + aggregate > 0.001:
        raise MaterialMismatch("The original and shortened shells do not close shared material accounting")
    output.rename(folder / "output.step")
    return {
        "operation": "shortenRoundedBosses" if plan_operation is not None else "shortenRoundedCylindricalBosses",
        "targets": targets,
        "measuredCapsMm": measured,
        "volumeDelta": -total_intended,
        "measuredVolumeDelta": total_added - total_removed,
        "outsideChangeMm3": outside,
        "roundtripProof": {**boundary, "materialCells": proof, "globalMassErrorMm3": aggregate,
                           "totalErrorMm3": total_error + aggregate},
        "verification": "source-graft-and-rounded-cylindrical-terminal-material",
    }


def native_bound_bore_fill(source, shape, target, folder, digest, mark, graft_reason):
    """Fill the already certified native passage, never re-select a target."""
    budget = .001
    if sha256_file(source) != digest:
        raise MaterialMismatch("The source changed after through-bore selection")
    output = folder / "candidate.step"
    try:
        mark("hole_native_fill_source_void")
        tool = tube(target, target["diameter"])
        expected = material_mass(tool)
        occupancy = material_mass(strict_material_boolean(shape, tool, "common"))
        if expected <= budget or occupancy > budget:
            raise MaterialMismatch("Bound bore is not a measurable empty cylinder")
        mark("hole_native_fill_construct")
        candidate = shape.fuse(tool)
        if not getattr(candidate, "is_valid", False) or len(candidate.solids()) != 1:
            raise MaterialMismatch("Native bore fill did not construct one valid solid")
        if not export_preserving_source_uncertainty(candidate, output, source):
            raise ProofInconclusive("Could not export the native bore fill")
        mark("hole_native_fill_readback")
        after = import_step(output)
        if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
            raise MaterialMismatch("Native bore fill readback is not one valid solid and shell")
        # Certify the exported shape against the original and the intended
        # material directly, not just against the result the Boolean produced.
        proof = prove_local_intent(shape, after, tool, mark)
        signed = abs(material_mass(after) - material_mass(shape)
                     - (proof["addedMm3"] - proof["removedMm3"]))
        balance = abs(proof["addedMm3"] - expected - (proof["outsideMm3"] - proof["missingMm3"]))
        total = occupancy + signed + balance + sum(proof[k] for k in ("removedMm3","outsideMm3","missingMm3"))
        if total > budget or sha256_file(source) != digest:
            raise MaterialMismatch("The exported native bore fill failed source integrity or the shared material budget")
        output.rename(folder / "output.step")
        return {"operation":"remove", "targets":[target], "expected":0, "measured":0,
                "volumeDelta":expected, "measuredVolumeDelta":proof["addedMm3"]-proof["removedMm3"],
                "outsideChangeMm3":proof["outsideMm3"]+proof["removedMm3"],
                "verification":"bound-bore-native-whole-material",
                "roundtripProof":{**proof,"sourceOccupancyMm3":occupancy,"signedErrorMm3":signed,
                                  "differenceErrorMm3":balance,"totalErrorMm3":total,
                                  "graftPrecondition":graft_reason}}
    finally:
        output.unlink(missing_ok=True)


def complete_source_hole_fill(source, shape, features, folder, request, mark, *, bound=None):
    from hole_fill_graft import (HoleFillMismatch, UnsupportedHoleFill, prepare_source,
                                 verify_candidate, write_candidate)

    if bound is None:
        targets = select_extreme_holes(shape, features, *request)
    else:
        op = bound["operation"]
        ids = ([m["featureId"] for m in op["members"]]
               if op["kind"] == "fillThroughBorePair" else [op["featureId"]])
        targets = [features[i] for i in ids]
    output = folder / "candidate.step"
    try:
        mark("hole_source_shell_binding")
        try:
            prep = prepare_source(source, shape, targets, tube)
        except UnsupportedHoleFill as exc:
            if bound is None or bound["operation"]["kind"] != "fillThroughBore":
                raise
            # This route is available only before any graft candidate exists.
            # A failed or inconclusive candidate verification never retries.
            reason = str(exc.__cause__ or exc)
            return native_bound_bore_fill(source, shape, targets[0], folder, bound["sourceSha256"], mark, reason)
        if bound is not None and prep.source_sha256 != bound["sourceSha256"]:
            raise HoleFillMismatch("The source changed after through-bore selection")
        mark("hole_write_source_graft")
        write_candidate(prep, output)
        mark("hole_native_readback")
        after = import_step(output)
        report = verify_candidate(prep, shape, after, output, boolean=strict_material_boolean,
                                  cut=strict_material_cut, mass=material_mass, mark=mark)
    except HoleFillMismatch as exc:
        # A witnessed defect may not disappear by switching proof methods.
        raise MaterialMismatch(str(exc)) from exc
    except (UnsupportedHoleFill, ProofInconclusive):
        if bound is not None:
            # A selected bore must never fall back to a positional or count-based edit.
            output.unlink(missing_ok=True)
            raise
        # Unsupported source topology or an inconclusive exact readback proof
        # can still be handled by the original, independent full-path check.
        output.unlink(missing_ok=True)
        mark("hole_fallback_to_full_proof")
        return None
    output.rename(folder / "output.step")
    return report


def complete_extreme_extension(source, shape, folder, request, mark):
    from extreme_graft import (ExtremeGraftMismatch, UnsupportedExtremeGraft,
                               require_preserved_step_records, verify_oriented_addition)
    from step_graft import UnsupportedStepGraft, write_source_shell_graft

    axis, sign, distance = request
    i = AXES.index(axis)
    mark("extreme_bind_planar_face")
    _, caps = extreme_planes(shape, axis, sign)
    if len(caps) != 1:
        # Keep the existing target-selection and diagnostic path.
        raise UnsupportedExtremeGraft("No unique source cap at the signed extreme")
    face = caps[0]
    center = list(face.center())
    target = center.copy()
    target[i] += sign * distance
    direction = [0, 0, 0]
    direction[i] = sign * distance
    sweep = Solid.extrude(face, direction)
    if not sweep.is_valid or len(sweep.solids()) != 1:
        raise UnsupportedExtremeGraft("Expected a valid single exact cap extrusion")
    report = {
        "operation": "extend", "axis": axis, "direction": sign, "before": center[i],
        "expected": target[i], "sourcePositionMm": center[i], "targetCenterMm": target,
        "targetAreaMm2": face.area, "targetWireCount": len(face.wires()),
        "volumeDelta": face.area * distance,
    }
    output = folder / "candidate.step"
    mark("extreme_source_shell_graft")
    try:
        write_source_shell_graft(source, output, [sweep], [report])
    except UnsupportedStepGraft as exc:
        raise UnsupportedExtremeGraft(str(exc)) from exc
    protected = require_preserved_step_records(source, output)
    mark("extreme_import_candidate")
    after = import_step(output)
    try:
        actual = readback_local_cap(after, report)
    except AmbiguousTarget as exc:
        raise UnsupportedExtremeGraft("Could not uniquely certify the target end face on readback") from exc
    if abs(actual - report["expected"]) >= EPS:
        raise MaterialMismatch("Persisted cap did not reach the stated signed position")
    try:
        proof = verify_oriented_addition(shape, after, face, sweep, mark,
                                          mass=material_mass, cut=strict_material_cut,
                                          analytic_volume=report["volumeDelta"])
    except ExtremeGraftMismatch as exc:
        raise MaterialMismatch(str(exc)) from exc
    outside = proof["addedMm3"] + proof["missingMm3"]
    return {
        **report, "measured": actual, "outsideChangeMm3": outside,
        "readbackIntentProof": {**proof, "protectedStepEntities": protected},
        "measuredVolumeDelta": proof["donorMm3"],
        "verification": "source-shell-graft-and-oriented-local-addition",
    }


def complete_linear_fillet(shape, folder, request, mark):
    from linear_fillet import (FilletMaterialMismatch, bind_edge, build_native_fillet,
                               verify_fillet)

    mark("fillet_bind_original_edge")
    plan = bind_edge(shape, request)
    if material_mass(strict_material_cut(plan.wedge, shape)) > 0.001:
        raise MaterialMismatch("The intended fillet wedge reaches void or crosses another face")
    mark("fillet_native_build")
    result = build_native_fillet(shape, plan)
    mark("fillet_export")
    output = folder / "candidate.step"
    export_step(result, output)
    mark("fillet_import_candidate")
    after = import_step(output)
    try:
        proof = verify_fillet(shape, after, plan, mark, mass=material_mass, cut=strict_material_cut)
    except FilletMaterialMismatch as exc:
        raise MaterialMismatch(str(exc)) from exc
    return {
        "operation": "filletLinearEdge",
        "originalEdgeStartMm": list(plan.start), "originalEdgeEndMm": list(plan.end),
        "expected": plan.radius, "measured": proof["measuredRadiusMm"],
        "volumeDelta": -plan.analytical_volume,
        "measuredVolumeDelta": proof["addedMm3"] - proof["removedMm3"],
        "outsideChangeMm3": proof["addedMm3"] + proof["outsideMm3"] + proof["missingMm3"],
        "readbackIntentProof": proof,
        "verification": "explicit-source-edge-and-independent-curved-wedge",
    }


def complete_flange_perimeter(source, shape, features, folder, request, mark, digest):
    from flange_perimeter_fillet import (
        FlangeProofError, bind_flange, build_native, checked_readback, verify_material,
    )

    from flange_intent import require_reference_frame

    flange = bind_flange(shape, features, request)
    require_reference_frame(request, AXES[flange.axis], flange.direction)
    radius = request["radiusMm"]
    mark("flange_fillet_native_build")
    candidate = build_native(shape, flange, radius)
    path = folder / "candidate.step"
    mark("flange_fillet_export")
    export_step(candidate, path)
    try:
        mark("flange_fillet_step_readback")
        after = import_step(path)
        measured = checked_readback(after, flange, radius, inspect_features)
        proof = verify_material(shape, after, flange, radius, mark,
                                cut=strict_material_cut, mass=material_mass)
        if sha256_file(source) != digest:
            raise ProofInconclusive("Original STEP changed while binding the flange edit")
    except FlangeProofError as exc:
        path.unlink(missing_ok=True)
        raise MaterialMismatch(str(exc)) from exc
    except Exception:
        path.unlink(missing_ok=True)
        raise
    axis = AXES[flange.axis]
    return {
        "operation": "filletFlangePerimeter", "sourceSha256": digest,
        "binding": {"requestedAxis": request["requestedAxis"],
                    "requestedDirection": request["requestedDirection"],
                    "nativeAxis": axis, "nativeDirection": flange.direction,
                    "frameRelation": ("native" if (axis, flange.direction)
                                      == (request["requestedAxis"], request["requestedDirection"])
                                      else "unique-flange-relative"),
                    "outerFaceId": flange.target_id, "oppositeFaceId": flange.opposite_id,
                    "sharpPlaneMm": tuple(flange.target.center())[flange.axis],
                    "oppositePlaneMm": tuple(flange.opposite.center())[flange.axis],
                    "oppositeFilletRadiusMm": flange.existing_radius,
                    "boltPassageCount": len(flange.bolts)},
        "expected": radius, "measured": measured, "volumeDelta": -proof["analyticWedgesMm3"],
        "measuredVolumeDelta": proof["addedMm3"] - proof["removedMm3"],
        "outsideChangeMm3": proof["outsideMm3"],
        "roundtripProof": {**proof, "expectedFilletPatches": len(flange.arcs),
                           "protectedBoltPassageCount": len(flange.bolts)},
        "verification": "flange-relative-boundary-and-independent-directed-wedges",
    }


def complete_circular_transitions(source, shape, folder, envelope, mark):
    from circular_transition import (
        CircularTransitionMismatch, UnsupportedCircularTransition,
        bind, build_result, references, verify_dimensions, verify_material,
    )

    operation = envelope["operation"]
    below = folder / "feature-ids.json"
    if below.exists():
        raise ValueError("A circular transition uses measured signed supports, not feature overrides.")
    corners = bind(shape, operation)
    path = folder / "candidate.step"
    try:
        mark("circular_transition_source_replay")
        regions = references(shape, corners, cut=strict_material_cut, mass=material_mass,
                             common=lambda a, b: strict_material_boolean(a, b, "common"))
        mark("circular_transition_rebuild")
        candidate = build_result(shape, regions, cut=strict_material_cut)
        mark("circular_transition_step_readback")
        export_step(candidate, path)
        after = import_step(path)
        verify_dimensions(after, operation, corners)
        proof = verify_material(
            shape, after, regions, mark, cut=strict_material_cut, mass=material_mass,
            common=lambda a, b: strict_material_boolean(a, b, "common"),
            candidate=candidate, inconclusive_exc=(ProofInconclusive,),
        )
        if sha256_file(source) != envelope["sourceSha256"]:
            raise ProofInconclusive("Original STEP changed during circular transition verification")
    except CircularTransitionMismatch as exc:
        path.unlink(missing_ok=True)
        raise MaterialMismatch(str(exc)) from exc
    except UnsupportedCircularTransition as exc:
        path.unlink(missing_ok=True)
        raise ProofInconclusive(str(exc)) from exc
    except Exception:
        path.unlink(missing_ok=True)
        raise
    signed = proof["addedMm3"] - proof["removedMm3"]
    targets = [{
        "axis": AXES[c.axis], "planeNormalDirection": c.direction, "planePositionMm": c.station,
        "axisCenterMm": c.center, "supportRadiusMm": c.support_radius,
        "corner": "convex" if c.quadrant < 0 else "concave", "sourceTransitionFaceCount": c.original_faces,
        "original": c.original, "target": c.target, "targetVerified": True,
    } for c in corners]
    return {
        "operation": "replaceCircularTransitions", "structuredPlan": envelope,
        "transitionEvidence": targets, "expected": len(corners), "measured": len(targets),
        "measuredVolumeDelta": signed, "outsideChangeMm3": proof["outsideMm3"],
        "verification": proof.get("verification", "revolved-meridian-source-replay-and-two-way-step-material"),
        "roundtripProof": proof,
    }


def complete_rounded_rect_terminal(source, shape, folder, request, mark, source_sha):
    from rounded_block_extend import (
        RoundedBlockMismatch, select_rounded_block,
        verify_rounded_block_readback, write_rounded_block_candidate,
    )
    from step_boundary import BoundaryProofError
    from terminal_shorten import UnsupportedTerminal

    # The native entry point is also called outside the JSON-schema bridge.
    # Require two measured faces and a signed, explicit increase there too.
    keys = {"kind", "axis", "direction", "expectedCenterMm", "expectedAreaMm2",
            "expectedFixedCenterMm", "expectedFixedAreaMm2", "expectedHeightMm", "targetHeightMm"}
    def finite(value):
        return type(value) in (float, int) and math.isfinite(value)

    if set(request) != keys or request["kind"] != "extendRoundedRectTerminal":
        raise ValueError("A rounded rectangular terminal requires a complete fixed-interface plan")
    axis, direction = request["axis"], request["direction"]
    cap, fixed = request["expectedCenterMm"], request["expectedFixedCenterMm"]
    old, new = request["expectedHeightMm"], request["targetHeightMm"]
    areas = (request["expectedAreaMm2"], request["expectedFixedAreaMm2"])
    if (axis not in tuple(AXES) or type(direction) is not int or direction not in (-1, 1)
            or not all(isinstance(point, list) and len(point) == 3 and all(finite(v) for v in point)
                       for point in (cap, fixed))
            or not all(finite(v) and 0 < v <= 1e10 for v in areas)
            or not all(finite(v) and EPS < v <= 100000 for v in (old, new)) or new - old <= EPS):
        raise ValueError("Invalid measured faces or rounded rectangular terminal increase")
    i = AXES.index(axis)
    if abs(direction * (cap[i] - fixed[i]) - old) >= EPS:
        raise ValueError("Expected height does not match signed separation of the two measured faces")

    candidate = folder / "candidate.step"
    try:
        mark("rounded_rect_bind_fixed_interface")
        target = select_rounded_block(shape, request)
        if sha256_file(source) != source_sha:
            raise ProofInconclusive("Source STEP changed after fixed-interface target binding")
        mark("rounded_rect_source_graft")
        facts = write_rounded_block_candidate(source, candidate, target)
        if sha256_file(source) != source_sha:
            raise ProofInconclusive("Source STEP changed during rounded terminal graft")
        mark("rounded_rect_native_readback")
        after = import_step(candidate)
        if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
            raise MaterialMismatch("Rounded rectangular STEP readback is not one valid solid and shell")
        result = verify_rounded_block_readback(shape, after, facts, mark=mark)
    except RoundedBlockMismatch as exc:
        raise MaterialMismatch(str(exc)) from exc
    except (BoundaryProofError, UnsupportedTerminal) as exc:
        raise ProofInconclusive(str(exc)) from exc
    if (not finite(result["measuredHeightMm"]) or abs(result["measuredHeightMm"]-new) >= EPS
            or not finite(result["measuredPositionMm"])
            or abs(result["measuredPositionMm"] - (fixed[i] + direction * new)) >= EPS):
        raise MaterialMismatch("Rounded rectangular terminal has the wrong signed height on readback")
    error = result["roundtripProof"]["totalEvidenceErrorMm3"]
    if (not finite(error) or not 0 <= error <= 0.001
            or not finite(result["outsideChangeMm3"]) or not 0 <= result["outsideChangeMm3"] <= 0.001):
        raise MaterialMismatch("Rounded rectangular terminal exceeded the shared material proof budget")
    return {**result, "operation": "extendRoundedRectTerminal",
            "fixedPositionMm": fixed[i], "expectedHeightMm": new, "originalHeightMm": old}


def describe_bore_ambiguity(shape, features, candidates):
    from bore_relations import bore_relations
    ids = {f["id"] for f in candidates if "id" in f}
    graph = bore_relations(shape, features)
    return {**graph, "bores": [b for b in graph["bores"] if ids.intersection(b["stageIds"])],
            "scope": "groups intersecting listed candidates"}


def edit(source, description, folder, model=None, cache=None):
    # All successful routes, including delegated edits, finish with report.json.
    metadata = {}
    result = _edit(source, description, folder, model, cache, metadata)
    if metadata:
        path = folder / "report.json"
        report = json.loads(path.read_text())
        report.update(metadata)
        path.write_text(json.dumps(report, indent=2))
    return result


def _edit(source, description, folder, model, cache, metadata):
    started = time.monotonic()
    stage = "import"
    timings = {}

    def mark(next_stage):
        nonlocal stage, started
        now = time.monotonic()
        timings[stage] = round(now - started, 4)
        stage, started = next_stage, now
        state = folder / "timings.json"
        pending = state.with_suffix(".tmp")
        pending.write_text(json.dumps({"active": stage, "seconds": timings}))
        pending.replace(state)

    plan_path = folder / "edit-plan.json"
    structured = json.loads(plan_path.read_text()) if plan_path.exists() else None
    from flange_intent import KIND as flange_kind, looks_like_instruction as is_flange_instruction

    from paired_wall_frame import classify_paired_wall, qualify_native_pair

    from plane_edit_intent import VERSION as plane_intent_version, PlaneIntentConflict, parse as parse_plane_intent, bind as bind_plane_intent

    plane_intent = plane_error = plane_binding = None
    if structured is None:
        try:
            plane_intent = parse_plane_intent(description)
        except PlaneIntentConflict as exc:
            plane_error = exc
    plane_digest = sha256_file(source) if plane_intent else None
    wall_intent = classify_paired_wall(description) if structured is None else None
    wall_digest = sha256_file(source) if wall_intent else None
    wall_binding = None
    raw_flange = structured is None and is_flange_instruction(description)
    flange_digest = sha256_file(source) if raw_flange else None
    spacing_text = " ".join(description.lower().split()) if structured is None else ""
    spacing_digest = sha256_file(source) if "spacing from" in spacing_text else None
    if structured is not None and (
        not isinstance(structured, dict) or type(structured.get("version")) is not int
        or structured["version"] != 1 or not isinstance(structured.get("operation"), dict)
        or structured.get("sourceSha256") != sha256_file(source)
    ):
        raise ValueError("Structured edit plan version or source SHA-256 does not match")
    shape = import_step(source)
    solid_count = len(shape.solids())
    kernel_valid = bool(shape.is_valid) if solid_count == 1 else None
    if solid_count == 1 and not kernel_valid:
        from source_repair import repair_single_solid_source

        repaired_shape, source_repair = repair_single_solid_source(shape)
        if repaired_shape is not None:
            shape = repaired_shape
            kernel_valid = True
            metadata["sourceRepair"] = source_repair
    if solid_count != 1 or not kernel_valid:
        failure = "STEP_SOURCE_SOLID_COUNT" if solid_count != 1 else "STEP_SOURCE_INVALID_BREP"
        (folder / "source-preflight-error.json").write_text(json.dumps({
            "version": "step-edit-source-preflight/1",
            "failure": failure,
            "solidCount": solid_count,
            "kernelValid": kernel_valid,
        }))
        raise ValueError("Expected a single valid solid")
    features = (
        inspect_features(shape)
        if structured or spacing_digest or raw_flange or wall_intent or (plane_intent and plane_intent.keep_bore)
        or "diameter" in description.lower()
        else cylinders(shape)
    )
    (folder / "features.json").write_text(
        json.dumps([*features, *slot_openings(shape)], indent=2)
    )
    mark("plan")
    if structured is not None:
        from partitioned_bore_adapter import KINDS, run as run_normalized
        if structured["operation"].get("kind") in KINDS:
            if (set(structured)!={"version","sourceSha256","operation"}
                or model is not None or (folder/"feature-ids.json").exists()
                or description.strip() not in ("","Structured STEP edit")):
                raise ValueError("Choose only the source-bound declarative plan, with no overrides.")
            if run_normalized(source,shape,features,structured,folder,mark):return
    if structured is not None and structured["operation"].get("kind")=="selectThroughSlot":
        from typed_slot_selector import bind, execute
        from typed_bore_selector import SelectorConflict
        if (set(structured)!={"version","sourceSha256","operation"}
                or model is not None or (folder/"feature-ids.json").exists()
                or description.strip() not in ("","Structured STEP edit")):
            raise ValueError("Choose only the source-bound slot plan, with no overrides.")
        try:
            binding=bind(shape,structured["operation"])
            if sha256_file(source)!=structured["sourceSha256"]:
                raise SelectorConflict("SOURCE_DIGEST_MISMATCH","Source STEP changed during binding.",complete=False)
        except SelectorConflict as exc:
            if exc.complete:
                (folder/"ambiguous.json").write_text(json.dumps({"conflicts":[str(exc)],"candidates":exc.candidates}))
            (folder/"step-edit-intent-preflight.json").write_text(json.dumps({
                "version":"step-edit-intent-preflight/1","sourceSha256":structured["sourceSha256"],
                "executionStatus":"notRun","candidateVerified":False,"operationFamily":"straightThroughSlotSelector",
                "status":"needsClarification" if exc.complete else "unsupportedOperation",
                "reason":exc.reason,"message":str(exc),"observations":{"candidates":exc.candidates}}))
            raise
        report=execute(source,shape,folder,structured,binding,mark)
        try:
            report["timingsSeconds"]=timings
            (folder/"report.json").write_text(json.dumps(report,indent=2))
            (folder/"candidate.step").rename(folder/"output.step")
        except Exception:
            (folder/"candidate.step").unlink(missing_ok=True)
            raise
        return
    if structured is not None and structured["operation"].get("kind") in ("composeStraightThroughBoreEdits","composeStepEdits"):
        from compound_bore_edit import bind_compound, execute_compound
        from typed_bore_selector import SelectorConflict
        if (set(structured) != {"version","sourceSha256","operation"}
                or model is not None or (folder/"feature-ids.json").exists()
                or description.strip() not in ("","Structured STEP edit")):
            raise ValueError("Choose only the source-bound compound plan, with no overrides.")
        try:
            binding=bind_compound(shape,features,structured["operation"])
            if sha256_file(source)!=structured["sourceSha256"]:
                raise SelectorConflict("SOURCE_DIGEST_MISMATCH","Source STEP changed during binding.",complete=False)
        except SelectorConflict as exc:
            if exc.complete:
                (folder/"ambiguous.json").write_text(json.dumps({
                    "conflicts":[str(exc)],"candidates":exc.candidates}))
            (folder/"step-edit-intent-preflight.json").write_text(json.dumps({
                "version":"step-edit-intent-preflight/1","sourceSha256":structured["sourceSha256"],
                "executionStatus":"notRun","candidateVerified":False,"operationFamily":"compoundStepEdit" if structured["operation"]["kind"]=="composeStepEdits" else "compoundBoreEdit",
                "status":"needsClarification" if exc.complete else "unsupportedOperation",
                "reason":exc.reason,"message":str(exc),"observations":{"candidates":exc.candidates},
            }))
            raise
        report=execute_compound(source,folder,structured,binding,mark)
        try:
            report["timingsSeconds"]=timings
            (folder/"report.json").write_text(json.dumps(report,indent=2))
            (folder/"candidate.step").rename(folder/"output.step")
        except Exception:
            (folder/"candidate.step").unlink(missing_ok=True)
            raise
        return
    selector_plan = selector_binding = None
    if structured is not None and structured["operation"].get("kind") in ("selectStraightThroughBore","selectPlanarFace"):
        from typed_bore_selector import SelectorConflict
        if structured["operation"]["kind"]=="selectPlanarFace":
            from typed_plane_selector import bind as bind_selector
        else:
            from typed_bore_selector import bind as bind_selector
        if (set(structured) != {"version","sourceSha256","operation"}
                or model is not None or (folder/"feature-ids.json").exists()
                or description.strip() not in ("","Structured STEP edit")):
            raise ValueError("Choose only the source-bound selector plan, with no overrides.")
        try:
            bound, selector_binding = bind_selector(shape, features, structured["operation"])
            if sha256_file(source) != structured["sourceSha256"]:
                raise SelectorConflict("SOURCE_DIGEST_MISMATCH","Source STEP changed during binding.",complete=False)
        except SelectorConflict as exc:
            if exc.complete:
                (folder/"ambiguous.json").write_text(json.dumps({
                    "conflicts":[str(exc)],"candidates":exc.candidates,
                }))
            (folder/"step-edit-intent-preflight.json").write_text(json.dumps({
                "version":"step-edit-intent-preflight/1","sourceSha256":structured["sourceSha256"],
                "executionStatus":"notRun","candidateVerified":False,"operationFamily":"planarFaceSelector" if structured["operation"]["kind"]=="selectPlanarFace" else "straightThroughBoreSelector",
                "status":"needsClarification" if exc.complete else (
                    "unsupportedOperation" if exc.reason=="INVALID_SELECTOR" else "unsupportedGeometry"),
                "reason":exc.reason,"message":str(exc),"observations":{"candidates":exc.candidates,
                    "inventoryComplete":exc.complete},
            }))
            raise
        selector_plan = structured
        structured = {"version":1,"sourceSha256":selector_plan["sourceSha256"],"operation":bound}
    if plane_error or plane_intent:
        try:
            if plane_error:
                raise plane_error
            if (folder / "feature-ids.json").exists():
                raise PlaneIntentConflict("A measured plane plan does not accept a bore feature override.")
            operation = bind_plane_intent(shape, plane_intent, features)
            if sha256_file(source) != plane_digest:
                raise PlaneIntentConflict("The measured plane intent no longer matches the original STEP bytes.")
            structured = {"version":1,"sourceSha256":plane_digest,"operation":operation}
            plane_binding = {"version":plane_intent_version,"clauses":list(plane_intent.clauses)}
        except PlaneIntentConflict as exc:
            (folder / "ambiguous.json").write_text(json.dumps({"conflicts":[str(exc)],"candidates":[]}))
            raise
    if structured is None:
        from step_edit_preflight import circular_transition_instruction, preflight as transition_preflight
        if circular_transition_instruction(description):
            advisory = transition_preflight(source, shape, instruction=description, include_hints=False)
            message = ("Confirm the native signed plane, measured circular supports and original trim legs "
                       "with a source-bound plan. No other edit was applied.")
            (folder / "ambiguous.json").write_text(json.dumps({"conflicts": [message], "candidates": []}))
            if advisory:
                (folder / "step-edit-intent-preflight.json").write_text(json.dumps(advisory, indent=2))
            raise ValueError(message)
    if wall_intent:
        witness, operation = qualify_native_pair(shape, features, wall_intent)
        if (operation is None or (folder / "feature-ids.json").exists()
                or sha256_file(source) != wall_digest):
            message = "A unique exterior-wall pair in the stated native coordinates could not be bound. Confirm the frame and target bores."
            (folder / "ambiguous.json").write_text(json.dumps({
                "conflicts": [message],
                "candidates": witness["requestedFrameMatches"] or witness["alternateFrameMatches"],
            }))
            from step_edit_preflight import wall_pair_result
            (folder / "step-edit-intent-preflight.json").write_text(json.dumps(
                wall_pair_result(wall_digest, wall_intent, witness, None), indent=2))
            raise ValueError(message)
        structured = {"version": 1, "sourceSha256": wall_digest, "operation": operation}
        wall_binding = {"frame": "native", **witness["requestedFrameMatches"][0]}
    # Consume spacing constraints before any other instruction-based dispatch.
    # An unrecognized clause must never become an unqualified midpoint edit.
    try:
        spacing_request = parse_spacing(spacing_text)
        if spacing_request and "fixedSide" in spacing_request:
            from relocate_bore_pair import compile_fixed
            operation = compile_fixed(features, spacing_request, (folder / "feature-ids.json").exists())
            structured = {"version": 1, "sourceSha256": spacing_digest, "operation": operation}
    except SpacingConflict as exc:
        _spacing_conflict(source, shape, features, description, folder, exc)
    if structured is not None and structured["operation"].get("kind") == "extendRoundedRectTerminal":
        if (folder / "feature-ids.json").exists():
            raise ValueError("Use the two source-bound faces, not a feature-ID override")
        report = complete_rounded_rect_terminal(
            source, shape, folder, structured["operation"], mark, structured["sourceSha256"],
        )
        report["structuredPlan"] = structured
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return
    if structured is not None and structured["operation"].get("kind") == "replaceCircularTransitions":
        from circular_transition import UnsupportedCircularTransition
        if (set(structured) != {"version", "operation", "sourceSha256"}
                or model is not None or description.strip() not in ("", "Structured STEP edit")):
            raise ValueError("Choose only the sealed circular transition plan, with no prose or model override.")
        try:
            report = complete_circular_transitions(source, shape, folder, structured, mark)
        except UnsupportedCircularTransition as exc:
            (folder / "ambiguous.json").write_text(json.dumps({"conflicts": [str(exc)], "candidates": []}))
            raise
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return

    typed_flange = structured is not None and structured["operation"].get("kind") == flange_kind
    if typed_flange or raw_flange:
        from flange_intent import VERSION as flange_evidence_version
        from flange_intent import FlangeIntentError, compile_instruction, validate_operation
        from flange_perimeter_fillet import FlangeBindingError

        try:
            if (folder / "feature-ids.json").exists():
                raise FlangeIntentError("Flange plans bind measured relationships, not a feature-ID override.")
            if typed_flange:
                if set(structured) != {"version", "sourceSha256", "operation"}:
                    raise FlangeIntentError("Unexpected fields in the flange plan envelope.")
                if model is not None or description.strip() not in ("", "Structured STEP edit"):
                    raise FlangeIntentError("Choose only the typed flange plan, with no prose or model override.")
                validate_operation(structured["operation"])
                bound, compiled = structured, None
            else:
                compiled = compile_instruction(description)
                bound = {"version": 1, "sourceSha256": flange_digest, "operation": compiled.operation}
            if sha256_file(source) != bound["sourceSha256"]:
                raise FlangeIntentError("The flange plan no longer matches the original STEP bytes.")
            report = complete_flange_perimeter(source, shape, features, folder, bound["operation"],
                                               mark, bound["sourceSha256"])
        except (FlangeBindingError, FlangeIntentError) as exc:
            (folder / "ambiguous.json").write_text(json.dumps({"conflicts": [str(exc)], "candidates": []}))
            raise
        report["compiledPlan" if compiled else "structuredPlan"] = bound
        if compiled:
            report["instructionEvidence"] = {"version": flange_evidence_version, "clauses": compiled.clauses}
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return

    from linear_fillet import explicit_fillet

    fillet_request = (structured["operation"] if structured is not None
                     and structured["operation"].get("kind") == "filletLinearEdge" else None)
    if structured is None and not (folder / "feature-ids.json").exists():
        fillet_request = explicit_fillet(description)
    if fillet_request is not None:
        report = complete_linear_fillet(shape, folder, fillet_request, mark)
        if structured is not None:
            report["structuredPlan"] = structured
        else:
            report["compiledPlan"] = {"version": 1, "sourceSha256": sha256_file(source),
                                      "operation": fillet_request}
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return
    from internal_groove import matches_instruction as matches_groove_instruction

    groove_selector = (structured["operation"] if structured is not None
                       and structured["operation"].get("kind") == "removeInternalBoreGroove" else None)
    if groove_selector is not None or (
            structured is None and not (folder / "feature-ids.json").exists()
            and matches_groove_instruction(description)):
        report = complete_internal_groove(source, shape, folder, mark, groove_selector)
        if structured is not None:
            report["structuredPlan"] = structured
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        return
    from terminal_shorten import terminal_distance

    selector = (structured["operation"] if structured is not None
                and structured["operation"].get("kind") == "shortenRoundedHexTerminal" else None)
    distance = terminal_distance(description) if structured is None and not (folder / "feature-ids.json").exists() else None
    if selector is not None or distance is not None:
        if selector is not None:
            distance = selector.get("distanceMm")
        report = complete_terminal_shorten(source, shape, folder, distance, mark, selector)
        if structured is not None:
            report["structuredPlan"] = structured
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        return
    from annular_boss_shorten import request_for as annular_boss_request

    annular_boss = (annular_boss_request(description)
                    if structured is None and not (folder / "feature-ids.json").exists() else None)
    if annular_boss is not None:
        report = complete_annular_boss_shorten(source,shape,folder,annular_boss,mark)
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report,indent=2))
        return
    from round_boss_shorten import distance_for as rounded_boss_distance

    if structured is not None and structured["operation"].get("kind") == "shortenRoundedBosses":
        if (set(structured) != {"version", "sourceSha256", "operation"}
                or model is not None or (folder / "feature-ids.json").exists()
                or description.strip() not in ("", "Structured STEP edit")):
            raise ValueError("Choose only the source-bound shortenRoundedBosses plan, with no overrides.")
        report = complete_round_boss_shorten(
            source, shape, features, folder, structured["operation"]["distanceMm"], mark,
            plan_operation=structured["operation"],
        )
        report["structuredPlan"] = structured
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        return
    if structured is not None and structured["operation"].get("kind") in (
        "sliceAndTranslateSection", "extendDefeaturedPlanarCap",
        "insetBlindPocketWalls", "resizeThinShellCornerBlend",
    ):
        kind = structured["operation"]["kind"]
        if (set(structured) != {"version", "sourceSha256", "operation"}
                or model is not None or (folder / "feature-ids.json").exists()
                or description.strip() not in ("", "Structured STEP edit")):
            raise ValueError(f"Choose only the source-bound {kind} plan, with no overrides.")
        if kind == "sliceAndTranslateSection":
            from section_translate import execute
        elif kind == "extendDefeaturedPlanarCap":
            from defeature_extend import execute
        elif kind == "insetBlindPocketWalls":
            from pocket_wall_inset import execute
        else:
            from shell_corner_blend import execute
        report = execute(source, shape, folder, structured, mark)
        if "sourceRepair" in metadata:
            report["sourceRepair"] = metadata["sourceRepair"]
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return
    if structured is not None and structured["operation"].get("kind") == "offsetPlanarWalls":
        from wall_offset import execute as execute_wall_offset
        if (set(structured) != {"version", "sourceSha256", "operation"}
                or model is not None or (folder / "feature-ids.json").exists()
                or description.strip() not in ("", "Structured STEP edit")):
            raise ValueError("Choose only the source-bound offsetPlanarWalls plan, with no overrides.")
        report = execute_wall_offset(source, shape, folder, structured, mark)
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return
    if structured is not None and structured["operation"].get("kind") == "resizeCornerBlend":
        from blend_resize import execute as execute_blend_resize
        if (set(structured) != {"version", "sourceSha256", "operation"}
                or model is not None or (folder / "feature-ids.json").exists()
                or description.strip() not in ("", "Structured STEP edit")):
            raise ValueError("Choose only the source-bound resizeCornerBlend plan, with no overrides.")
        report = execute_blend_resize(source, shape, folder, structured, mark)
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return
    if structured is not None and structured["operation"].get("kind") == "changePolarPatternCount":
        from polar_pattern import execute as execute_polar_pattern
        if (set(structured) != {"version", "sourceSha256", "operation"}
                or model is not None or (folder / "feature-ids.json").exists()
                or description.strip() not in ("", "Structured STEP edit")):
            raise ValueError("Choose only the source-bound changePolarPatternCount plan, with no overrides.")
        report = execute_polar_pattern(source, shape, folder, structured, mark)
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return
    round_distance = (rounded_boss_distance(description)
                      if structured is None and not (folder / "feature-ids.json").exists() else None)
    if round_distance is not None:
        report = complete_round_boss_shorten(source,shape,features,folder,round_distance,mark)
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report,indent=2))
        return
    from hole_fill_graft import request_for as source_hole_request

    from fill_through_bore import FillTargetConflict, resolve as resolve_fill, resolve_pair

    if structured is not None and structured["operation"].get("kind") == "relocateBorePair":
        from relocate_bore_pair import execute as relocate_pair

        report = relocate_pair(source, shape, features, folder, structured, mark, tube=tube,
                               boolean=strict_material_boolean, cut=strict_material_cut,
                               mass=material_mass, inspect=inspect_features)
        if spacing_request:
            report["compiledPlan"] = report.pop("structuredPlan")
            report["spacingConstraints"] = spacing_request
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        (folder / "candidate.step").rename(folder / "output.step")
        return

    if structured is not None and structured["operation"].get("kind") == "fillThroughBorePair":
        _, passages = resolve_pair(shape, features, structured["operation"],
                                   (folder / "feature-ids.json").exists(), eps=EPS)
        report = complete_source_hole_fill(source, shape, features, folder, None, mark, bound=structured)
        report["compiledPlan" if wall_binding else "structuredPlan"] = structured
        if wall_binding:
            report["wallPairBinding"] = wall_binding
        report["throughBorePair"] = passages
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        return

    try:
        fill = resolve_fill(shape, features, structured["operation"] if structured else None,
                            description, (folder / "feature-ids.json").exists(),
                            common=strict_material_boolean, mass=material_mass, eps=EPS)
    except FillTargetConflict as exc:
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [str(exc)],
            "candidates": exc.choices,
            "boreRelations": describe_bore_ambiguity(shape, features, exc.choices),
        }))
        raise
    if fill:
        operation, passage = fill
        bound = structured or {"version": 1, "sourceSha256": sha256_file(source), "operation": operation}
        report = complete_source_hole_fill(source, shape, features, folder, None, mark, bound=bound)
        report["structuredPlan" if structured else "compiledPlan"] = bound
        if selector_plan:
            report.update(structuredPlan=selector_plan, compiledPlan=bound, selectorBinding=selector_binding)
        report["throughBore"] = passage
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        return
    hole_request = (source_hole_request(description)
                    if structured is None and not (folder / "feature-ids.json").exists() else None)
    if hole_request is not None:
        report = complete_source_hole_fill(source, shape, features, folder, hole_request, mark)
        if report is not None:
            mark("complete")
            report["timingsSeconds"] = timings
            (folder / "report.json").write_text(json.dumps(report, indent=2))
            return
    original_features = features
    ids = folder / "feature-ids.json"
    extreme_fallback = None
    if structured is None and not ids.exists():
        from extreme_graft import UnsupportedExtremeGraft, extreme_extension

        request = extreme_extension(description)
        if request is not None:
            try:
                report = complete_extreme_extension(source, shape, folder, request, mark)
            except (UnsupportedExtremeGraft, ProofInconclusive) as exc:
                # An unsupported or inconclusive fast certificate never substitutes
                # for the original proof. A measured material mismatch never falls back.
                extreme_fallback = {"stage": stage, "reason": str(exc)}
                (folder / "extreme-fallback.json").write_text(json.dumps(extreme_fallback))
                (folder / "candidate.step").unlink(missing_ok=True)
                mark("extreme_fallback_to_original")
            else:
                mark("complete")
                report["timingsSeconds"] = timings
                (folder / "report.json").write_text(json.dumps(report, indent=2))
                (folder / "candidate.step").rename(folder / "output.step")
                return
    source_feature_catalog = features
    if ids.exists():
        indices = json.loads(ids.read_text())
        if len(set(indices)) != len(indices) or any(i < 0 or i >= len(features) for i in indices):
            raise ValueError("Invalid feature selection")
        features = [features[i] for i in indices]
        model = None
    visual_bore_choices = None
    try:
        if structured:
            result, region, report = from_structured_plan(shape, features, structured["operation"])
            report["compiledPlan" if plane_binding else "structuredPlan"] = structured
            if selector_plan:
                report.update(structuredPlan=selector_plan, compiledPlan=structured, selectorBinding=selector_binding)
            if plane_binding:
                report["instructionEvidence"] = plane_binding
        else:
            result, region, report = plan(shape, features, description, selected=ids.exists(),
                                          catalog=source_feature_catalog)
            operation = report.get("instructionOperation")
            if operation is not None:
                report["compiledPlan"] = {
                    "version": 1, "sourceSha256": sha256_file(source), "operation": operation,
                }
    except SpacingConflict as exc:
        _spacing_conflict(source, shape, original_features, description, folder, exc)
    except AmbiguousMountingDatum as exc:
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [str(exc) + ". Inspect openingDatums before selecting a reference."],
            "candidates": exc.candidates,
        }))
        raise
    except AmbiguousExtremeGrowth as exc:
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [str(exc) + ". Use a measured planar face plan after identifying the cap."],
            "candidates": exc.candidates,
        }))
        raise
    except OuterSelectionConflict as exc:
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [str(exc) + ". Inspect original exterior cylinder stages before editing."],
            "candidates": exc.candidates,
        }))
        raise
    except AmbiguousRibDatum as exc:
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [str(exc)], "candidates": exc.candidates,
        }))
        raise
    except AmbiguousBoreDatum as exc:
        # A visual retry cannot override a contradicted source measurement or
        # invent a missing frame. Preserve IDs from the complete source table.
        candidates = exc.original_candidates(original_features)
        choices = str(exc) + (". Select a measured feature ID from the source STEP."
                              if isinstance(exc, AmbiguousCentralBore) else "")
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [choices],
            "candidates": candidates,
            "boreRelations": describe_bore_ambiguity(shape, original_features, candidates),
        }))
        raise
    except AmbiguousAnnularSpans as exc:
        (folder / "ambiguous.json").write_text(json.dumps({
            "conflicts": [str(exc) + ". Inspect annularSpans before supplying a measured plan."],
            "candidates": exc.candidates,
        }))
        raise
    except AmbiguousTarget as exc:
        if structured:
            raise
        text = " ".join(description.lower().split())
        eligible = list(exc.eligible) if isinstance(exc, VisualBoreCandidates) else None
        allowed = None if eligible is None else {id(f) for f in eligible}
        candidates = [dict(f, id=i) for i, f in enumerate(original_features)
                      if allowed is None or id(f) in allowed][:128]
        if eligible is None and spacing_request and not ids.exists():
            if not any(matching_pairs(features, spacing_request, EPS)):
                _spacing_conflict(source, shape, original_features, description, folder, exc)
        if not model or (eligible is None and "spacing from" not in text):
            (folder / "ambiguous.json").write_text(json.dumps({
                "conflicts": [str(exc) + ". Select featureIds from the original part."],
                "candidates": candidates,
                **({"boreRelations": describe_bore_ambiguity(shape, original_features, candidates)}
                   if eligible is not None else {}),
            }))
            raise
        from edit_vision import select

        if eligible is not None:
            source_ids = {id(f): i for i, f in enumerate(original_features)}
            graph = describe_bore_ambiguity(shape, original_features, candidates)
            chosen, interpreted, evidence = select(
                source, shape, eligible, text, folder, model, cache,
                source_feature_ids=source_ids, source_bore_relations=graph,
            )
        else:
            chosen, interpreted, evidence = select(source, shape, features, text, folder, model, cache)
        if eligible is not None:
            if len(chosen) != 1 or not any(chosen[0] is f for f in eligible):
                raise ValueError("Vision did not select one eligible measured bore stage")
            visual_bore_choices = eligible
            # Vision ranks stages; it cannot rewrite the requested operation.
            result, region, report = plan(shape, chosen, text, selected=True)
        else:
            result, region, report = plan(shape, chosen, interpreted)
        report["visualSelection"] = evidence
    except ValueError as exc:
        # Legacy English dispatch still decides execution. Only enrich its
        # generic planning failures, never replace preflight or proof gates.
        if structured is None and not ids.exists() and str(exc) in (
                "Unsupported STEP edit instruction", "Expected an explicit positive length in mm"):
            try:
                from step_edit_preflight import preflight
                advisory = preflight(source, shape, instruction=description, include_hints=False)
                if advisory is not None:
                    (folder / "step-edit-intent-preflight.json").write_text(json.dumps(advisory, indent=2))
            except Exception:
                # The optional diagnostic may not mask the original failure.
                pass
        raise
    if report["operation"] == "resize":
        target = report["target"]
        source_ids = [i for i, f in enumerate(original_features) if f is target]
        if len(source_ids) != 1:
            source_ids = [i for i, f in enumerate(original_features) if f == target]
        if len(source_ids) != 1:
            raise ProofInconclusive("Could not lock one original bore feature ID")
        report["boreSelection"] = {
            "version": "step-bore-selection/1",
            "sourceSha256": sha256_file(source),
            "featureId": source_ids[0],
            "axis": target["axis"],
            "centerMm": target["center"],
            "sourceDiameterMm": target["diameter"],
            "sourceSpanMm": [target["start"], target["end"]],
            "strategy": ("visual-within-measured-candidates" if visual_bore_choices is not None
                         else "structured" if structured is not None else "measured"),
            "eligibleFeatureIds": [i for i, f in enumerate(original_features)
                                   if any(f is g for g in visual_bore_choices)]
                                  if visual_bore_choices is not None else source_ids,
        }
    if extreme_fallback is not None:
        report["extremeGraftFallback"] = extreme_fallback
    interrupted = "crossingFeatureIds" in report
    if (not interrupted and report["operation"] == "resize" and "facets" not in report["target"]
            and report["expected"] < report["target"]["diameter"]):
        import bore_shrink_graft as shrink

        mark("shrink_graft_preflight")
        try:
            prep = shrink.prepare(source, shape, report["target"], report["expected"], tube,
                                  expected_sha=report["boreSelection"]["sourceSha256"])
        except shrink.GraftUnsupported:
            # A different valid source topology is not a failed graft proof.
            pass
        except shrink.GraftMismatch as exc:
            raise MaterialMismatch(str(exc)) from exc
        else:
            candidate = folder / "candidate.step"
            try:
                mark("shrink_source_shell_graft")
                shrink.write(prep, candidate)
                after = import_step(candidate)
                proof = shrink.verify(prep, shape, after, boolean=strict_material_boolean,
                                      cut=strict_material_cut, mass=material_mass, mark=mark)
                try:
                    actual = matching(cylinders(after), report["target"])["diameter"]
                except AmbiguousTarget as exc:
                    raise MaterialMismatch("Shrink graft did not retain one measured target") from exc
                if not math.isfinite(actual) or abs(actual-report["expected"]) > EPS:
                    raise MaterialMismatch("Shrink graft produced the wrong measured diameter")
            except shrink.GraftMismatch as exc:
                candidate.unlink(missing_ok=True)
                raise MaterialMismatch(str(exc)) from exc
            except (shrink.GraftInconclusive, ProofInconclusive, ValueError, RuntimeError) as exc:
                candidate.unlink(missing_ok=True)
                if isinstance(exc, MaterialMismatch):
                    raise
                raise ProofInconclusive(str(exc)) from exc
            report.update(verification="source-shell-graft-and-local-annular-shrink",
                          shrinkGraftProof=proof, measured=actual,
                          measuredVolumeDelta=proof["addedMm3"]-proof["removedMm3"],
                          outsideChangeMm3=proof["outsideMm3"])
            mark("complete")
            report["timingsSeconds"] = timings
            (folder / "report.json").write_text(json.dumps(report, indent=2))
            candidate.rename(folder / "output.step")
            return
    if not getattr(result, "is_valid", False) or len(result.solids()) != 1:
        raise ValueError("Edit changed topology or produced an invalid solid")
    annular = (
        not interrupted
        and report["operation"] == "resize"
        and "facets" not in report["target"]
        and report["expected"] > report["target"]["diameter"]
    )
    planar = report["operation"] == "extend" and report.get("addOnly", False)
    import plate_proof

    plate = None if interrupted else plate_proof.prepare(shape, report)
    if not interrupted and report["operation"] == "resize" and "facets" not in report["target"] and plate is None:
        import planar_bore_resize as planar_bore

        mark("planar_bore_preflight")
        try:
            proc = planar_bore.prepare(source, shape, report["target"], report["expected"],
                                      expected_sha=report["boreSelection"]["sourceSha256"])
        except planar_bore.Unsupported:
            proc = None
        except planar_bore.Mismatch as exc:
            raise MaterialMismatch(str(exc)) from exc
        if proc is not None:
            output = folder / "candidate.step"
            try:
                mark("planar_bore_preserve_source_shell")
                planar_bore.write(proc, output)
                after = import_step(output)
                proof = planar_bore.verify(proc, shape, after, output, tube=tube,
                                           boolean=strict_material_boolean, cut=strict_material_cut,
                                           mass=material_mass, mark=mark, inconclusive=ProofInconclusive)
                actual = matching(cylinders(after), report["target"])["diameter"]
                if not math.isfinite(actual) or abs(actual - report["expected"]) > EPS:
                    raise MaterialMismatch("Planar bore readback diameter does not match the request")
            except (planar_bore.Mismatch, MaterialMismatch) as exc:
                output.unlink(missing_ok=True)
                raise MaterialMismatch(str(exc)) from exc
            except (ValueError, RuntimeError) as exc:
                output.unlink(missing_ok=True)
                raise ProofInconclusive(str(exc)) from exc
            report.update(verification="source-shell-graft-and-planar-bore-material",
                          planarBoreResizeProof=proof, measured=actual,
                          measuredVolumeDelta=proof["measuredDeltaMm3"],
                          outsideChangeMm3=proof["outsideChangeMm3"])
            mark("complete")
            report["timingsSeconds"] = timings
            (folder / "report.json").write_text(json.dumps(report, indent=2))
            output.rename(folder / "output.step")
            return
    if (annular or planar) and plate is None:
        mark("precheck_dimension")
        if annular:
            measured = matching(cylinders(result), report["target"])["diameter"]
        else:
            sign = 1 if report["expected"] > report["before"] else -1
            bounds = result.bounding_box()
            measured = tuple(bounds.max if sign > 0 else bounds.min)[AXES.index(report["axis"])]
        with SkipClean():
            try:
                verify_change(shape, result, region, measured, report.copy(),
                              lambda stage: mark("precheck_" + stage))
            except ProofInconclusive as exc:
                if annular and (
                    "Two-way material accounting does not close" in str(exc)
                    or "STEP difference could not be verified" in str(exc)
                ):
                    verify_local_bore_enlargement(
                        shape, result, report["target"], region, measured, report.copy(),
                        lambda stage: mark("precheck_" + stage), check_exterior=False,
                    )
                else:
                    raise
    caps = ([report] if report["operation"] == "localPlanarExtend"
            else report.get("targetCaps", []))
    partition_axis = caps[0]["axis"] if caps and len({cap["axis"] for cap in caps}) == 1 else None
    if partition_axis:
        report["inMemoryProof"] = prove_local_intent(shape, result, region, mark)
    mark("export")
    output = folder / "candidate.step"
    grafted = False
    if metadata.get("sourceRepair"):
        # Never graft back onto raw un-repaired source STEP bytes when the
        # working solid required verified in-memory B-rep repair.
        export_step(result, output)
    elif partition_axis:
        from step_graft import UnsupportedStepGraft, write_source_shell_graft

        try:
            sweeps = region if isinstance(region, list) else [region]
            write_source_shell_graft(source, output, sweeps, caps)
            grafted = True
        except UnsupportedStepGraft:
            export_preserving_source_uncertainty(result, output, source)
    elif report["operation"] == "resizeOuterCylinders" or annular:
        export_preserving_source_uncertainty(result, output, source)
    else:
        export_step(result, output)
    mark("import_candidate")
    after = import_step(output)
    mark("readback")
    if not after.is_valid or len(after.solids()) != 1:
        raise ValueError("Invalid STEP readback")
    if report["operation"] == "resizeOuterCylinders":
        verify_outer_resize(shape, result, after, region, report, mark,
                            readback_path=folder / "readback.json")
        mark("complete")
        report["timingsSeconds"] = timings
        (folder / "report.json").write_text(json.dumps(report, indent=2))
        output.rename(folder / "output.step")
        return
    if report["operation"] == "extend":
        box = after.bounding_box()
        i = AXES.index(report["axis"])
        actual = tuple(box.max if report["expected"] > report["before"] else box.min)[i]
    elif report["operation"] == "localPlanarExtend":
        actual = readback_local_cap(after, report)
        if "inspectionDatum" in report:
            verify_opening_datum_readback(after, report)
        if "discFixedPlaneMm" in report:
            thickness = (actual - report["discFixedPlaneMm"]) * report["direction"]
            if abs(thickness - report["targetDiscThicknessMm"]) >= EPS:
                raise MaterialMismatch("End disc readback thickness did not match the fixed shoulder")
            report["measuredDiscThicknessMm"] = thickness
    elif report["operation"] == "localPlanarExtends":
        catalog = list(axis_planar_faces(after))
        report["measuredCapsMm"] = [
            readback_local_cap(after, cap, catalog) for cap in report["targetCaps"]
        ]
        actual = len(report["measuredCapsMm"])
        if "annularSpans" in report:
            report["measuredSpansMm"] = verify_annular_spans(after, report)
    elif report["operation"] == "axialTrim":
        low, high = axial_bounds(after)
        i = AXES.index(report["axis"])
        actual_bounds = [low[i], high[i]]
        if any(abs(a - b) >= EPS for a, b in zip(actual_bounds, report["targetBoundsMm"])):
            raise ValueError("Axial trim readback does not match both target planes")
        report["measuredBoundsMm"] = actual_bounds
        actual = actual_bounds[1] - actual_bounds[0]
    elif report["operation"] == "remove":
        actual = sum(
            1
            for f in cylinders(after)
            if f["kind"] == "bore"
            and any(
                f["axis"] == target["axis"]
                and math.dist(f["center"], target["center"]) < EPS
                and min(f["end"], target["end"]) - max(f["start"], target["start"])
                > EPS
                for target in report["targets"]
            )
        )
    elif report["operation"] == "setCounterboreDepth":
        measured = cylinders(after)
        outer, pilot = [matching(measured, report[k]) for k in ("outer", "pilot")]
        if (abs(outer["diameter"] - report["outer"]["diameter"]) >= EPS
                or abs(pilot["diameter"] - report["pilot"]["diameter"]) >= EPS):
            raise ValueError("Counterbore or pilot diameter changed")
        actual = outer["end"] - outer["start"]
        report["measuredDiametersMm"] = [outer["diameter"], pilot["diameter"]]
    elif report["operation"] == "spacing":
        measured = cylinders(after)
        a, b = [matching(measured, f) for f in report["targets"]]
        if any(
            abs(h["diameter"] - report["targets"][0]["diameter"]) > EPS for h in (a, b)
        ):
            raise ValueError("Hole diameters changed")
        actual = math.dist(a["center"], b["center"])
    else:
        candidate_cylinders = cylinders(after)
        actual = matching(candidate_cylinders, {**report["target"], **report.get("expectedWallBounds", {})})["diameter"]
        if report["operation"] == "resize":
            if "expectedWallBounds" in report:
                report["localAnnulusProof"] = prove_curved_shrink(shape, after, region, mark)
            elif interrupted:
                before, enlarged = (shape, after) if report["volumeDelta"] > 0 else (after, shape)
                report["localAnnulusProof"] = prove_local_intent(before, enlarged, region, mark)
            mark("protected_bore_stage_readback")
            locked = report["boreSelection"]
            protected = [(i, f) for i, f in enumerate(original_features)
                         if i != locked["featureId"] and f["kind"] == "bore" and "facets" not in f]
            for i, source_stage in protected:
                try:
                    preserved = matching(candidate_cylinders, source_stage)
                except AmbiguousTarget as exc:
                    raise MaterialMismatch(f"Readback did not preserve source bore stage {i}") from exc
                if abs(preserved["diameter"] - source_stage["diameter"]) >= EPS:
                    raise MaterialMismatch(f"Readback changed the diameter of protected source bore stage {i}")
            locked["verifiedOtherAnalyticStageCount"] = len(protected)
            if report.get("endChamfers"):
                target_bore = dict(report["target"], diameter=report["expected"])
                measured_chamfers = _coaxial_end_chamfers(after, target_bore)
                expected_by_side = {ch["side"]: ch for ch in report["endChamfers"]}
                measured_by_side = {ch["side"]: ch for ch in measured_chamfers}
                for side, exp_ch in expected_by_side.items():
                    got = measured_by_side.get(side)
                    if got is None:
                        raise MaterialMismatch(f"Readback missing preserved {side} bore chamfer")
                    if (abs(got["oldInnerRadiusMm"] - exp_ch["targetInnerRadiusMm"]) > 0.02
                            or abs(got["radialDeltaMm"] - exp_ch["radialDeltaMm"]) > 0.02):
                        raise MaterialMismatch(f"Readback {side} bore chamfer dimensions mismatch")
                report["measuredEndChamfers"] = measured_chamfers
    report.update(measured=actual, outsideChangeMm3=None)
    (folder / "readback.json").write_text(json.dumps(report, indent=2))
    record_readback_checkpoint(folder, report, EPS)
    if "facets" in report.get("target", {}):
        report["diameterBasis"] = "Circumscribed diameter of regular polygon opening"
    if "expectedWallBounds" in report:
        if not math.isfinite(actual) or abs(actual - report["expected"]) > EPS:
            raise MaterialMismatch("Curved bore diameter mismatch")
        proof = report["localAnnulusProof"]
        report.update(verification="directed-curved-annulus-differences",
                      outsideChangeMm3=proof["outsideMm3"], measuredVolumeDelta=proof["addedMm3"])
    elif plate is not None:
        mark("analytic_plate_proof")
        if not math.isfinite(actual) or abs(actual - report["expected"]) > EPS:
            raise MaterialMismatch("Plate bore dimension mismatch")
        plate_proof.prove(plate, shape, result, after, report, material_mass,
                          MaterialMismatch, ProofInconclusive)
    elif report["operation"] == "setCounterboreDepth":
        # The intended solid is constructed solely by adding/removing the
        # exact annulus. Check that the entire annulus participated, then
        # check the exported result in both directions in every axial slab.
        delta = material_mass(result) - material_mass(shape)
        if abs(actual - report["expected"]) > EPS:
            raise MaterialMismatch("Counterbore depth mismatch")
        discrepancy = abs(delta - report["volumeDelta"])
        if discrepancy > .001:
            raise MaterialMismatch("Intended annulus intersects a void or existing material")
        proof = verify_partitioned_roundtrip(
            result, after, report["outer"]["axis"],
            [report["shoulderBeforeMm"], report["shoulderAfterMm"]], mark)
        outside = proof["addedMm3"] + proof["missingMm3"]
        if discrepancy + outside > .001:
            raise MaterialMismatch("Counterbore material and roundtrip budget exceeded")
        report.update(roundtripProof=proof, measuredVolumeDelta=material_mass(after) - material_mass(shape),
                      outsideChangeMm3=outside, verification="annular-sweep-and-partitioned-roundtrip")
    elif grafted:
        if not math.isfinite(actual) or abs(actual - report["expected"]) > EPS:
            raise MaterialMismatch("Local cap dimensions did not match the verified edit")
        proof = prove_grafted_readback(shape, result, after, sweeps, mark)
        intent = report["inMemoryProof"]
        total = (intent["outsideMm3"] + intent["missingMm3"] + intent["removedMm3"]
                 + proof["addedMm3"] + proof["missingMm3"])
        if total > 0.001:
            raise MaterialMismatch("Combined intent and STEP readback material differences exceed 0.001 mm³")
        accounting = graft_whole_volume_accounting(source, shape, result, after, proof, mark)
        proof["wholeVolumeAccounting"] = accounting
        if accounting["status"] == "warning":
            report.setdefault("warnings", []).append({
                "code": "WHOLE_VOLUME_DRIFT",
                "message": "Whole-solid volume residual is within the no-edit allowance; "
                           "target and preserved geometry were verified separately.",
            })
        report.update(readbackIntentProof=proof, measured=actual,
                      measuredVolumeDelta=intent["addedMm3"] - intent["removedMm3"],
                      outsideChangeMm3=intent["outsideMm3"] + proof["addedMm3"] + proof["missingMm3"],
                      verification="source-shell-graft-and-local-material")
        after, cleanup = _cleanup_non_manifold_export(after, output, mark)
        if cleanup.get("applied"):
            report["manifoldCleanup"] = cleanup
    elif partition_axis:
        try:
            proof = verify_partitioned_roundtrip(
                result, after, partition_axis, [cap["sourcePositionMm"] for cap in caps], mark,
            )
        except ProofInconclusive:
            proof = _verify_partition_local_box_fallback(
                shape, result, after, region if isinstance(region, list) else [region], mark,
            )
        report["roundtripProof"] = proof
        # The certified in-memory outside change plus both readback directions
        # must satisfy one shared budget, not one tolerance per operation.
        intent = report["inMemoryProof"]
        total = (intent["outsideMm3"] + intent["missingMm3"] + intent["removedMm3"]
                 + proof["addedMm3"] + proof["missingMm3"])
        if total > 0.001:
            raise MaterialMismatch("Combined intent and roundtrip material differences exceed 0.001 mm³")
        report.update(measured=actual, measuredVolumeDelta=intent["addedMm3"] - intent["removedMm3"],
                      outsideChangeMm3=intent["outsideMm3"] + proof["addedMm3"] + proof["missingMm3"],
                      verification=proof.get("verification", "intended-sweep-and-partitioned-roundtrip"))
        after, cleanup = _cleanup_non_manifold_export(after, output, mark)
        if cleanup.get("applied"):
            report["manifoldCleanup"] = cleanup
    elif report["operation"] == "axialTrim":
        use_axial_proof = report.get("preserveEndEdgeBlends", False)
        if not use_axial_proof:
            try:
                verify_change(shape, after, region, actual, report, mark)
                report["verification"] = "full"
            except ProofInconclusive:
                use_axial_proof = True
        if use_axial_proof:
            from axial_trim_blends import verify_axial_trim_readback

            proof = verify_axial_trim_readback(
                shape, result, after, AXES.index(report["axis"]), report["targetBoundsMm"],
                report.get("endBlendSummary"), mark,
            )
            report.update(axialTrimProof=proof, verification=proof["verification"],
                          measuredVolumeDelta=proof["postExportDeltaMm3"], outsideChangeMm3=0.0)
    else:
        # Gluing is only a readback optimization for analytic edits already
        # proved in memory by ordinary two-way booleans.
        with SkipClean() if planar else nullcontext():
            try:
                verify_change(shape, after, region, actual, report, mark, coincident=annular or planar)
                report["verification"] = "annular-precheck-and-glue-shift" if annular else (
                    "planar-precheck-and-glue-shift" if planar else "full"
                )
            except ProofInconclusive as exc:
                if (report["operation"] == "spacing" and "instructionOperation" in report
                        and not metadata.get("sourceRepair")):
                    # Rebuild from source and independently verify the owned trims
                    # and both relocation cells if whole-shell accounting failed.
                    from relocate_bore_pair import execute as relocate_pair

                    warnings = report["warnings"]
                    bound = dict(version=1, sourceSha256=spacing_digest, operation=report["instructionOperation"])
                    report = relocate_pair(source, shape, features, folder, bound, mark, tube=tube,
                                           boolean=strict_material_boolean, cut=strict_material_cut,
                                           mass=material_mass, inspect=inspect_features)
                    report["compiledPlan"] = report.pop("structuredPlan")
                    report["spacingConstraints"] = spacing_request
                    report["warnings"] = warnings + report.get("warnings", [])
                    (folder / "readback.json").write_text(json.dumps(report, indent=2))
                    record_readback_checkpoint(folder, report, EPS)
                elif annular and (
                    "Two-way material accounting does not close" in str(exc)
                    or "STEP difference could not be verified" in str(exc)
                ):
                    verify_local_bore_enlargement(
                        shape, after, report["target"], region, actual, report, mark,
                        check_exterior=True, reference=result,
                    )
                else:
                    raise
    mark("complete")
    report["timingsSeconds"] = timings
    (folder / "report.json").write_text(json.dumps(report, indent=2))
    output.rename(folder / "output.step")


def edit_with_failure_record(source, description, folder, model=None, cache=None):
    """Use the same failure artifact for cold and warm execution."""
    try:
        edit(source, description, folder, model, cache)
    except (MaterialMismatch, ProofInconclusive) as exc:
        status = "INCONCLUSIVE" if isinstance(exc, ProofInconclusive) else "MISMATCH"
        (folder / "verification-error.json").write_text(json.dumps({
            "status": status, "reason": str(exc),
        }))
        raise


if __name__ == "__main__":
    # Register __main__ as "edit" so helper modules importing `from edit import ...`
    # share identical ProofInconclusive / MaterialMismatch exception classes.
    sys.modules.setdefault("edit", sys.modules[__name__])
    edit_with_failure_record(
        Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]),
        sys.argv[4] if len(sys.argv) > 4 else None,
        Path(sys.argv[5]) if len(sys.argv) > 5 else None,
    )
