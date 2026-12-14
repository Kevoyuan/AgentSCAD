"""Constrained STEP edits. All lengths are in millimetres."""

import hashlib
import json
import math
import re
import sys
import time
from contextlib import nullcontext
from pathlib import Path

from build123d import GeomType, Plane, Solid, export_step, import_step
from build123d.topology.shape_core import SkipClean

AXES = "XYZ"
EPS = 1e-4


def cylinders(shape):
    groups = {}
    for face in shape.faces().filter_by(GeomType.CYLINDER):
        axis = face.axis_of_rotation
        i = max(range(3), key=lambda j: abs(tuple(axis.direction)[j]))
        if abs(tuple(axis.direction)[i]) < 1 - 1e-9:
            continue
        center = list(axis.position)
        center[i] = 0
        box = face.bounding_box()
        lo, hi = tuple(box.min)[i], tuple(box.max)[i]
        if hi - lo < EPS:
            continue
        inside = (face.position_at(0.5, 0.5) - axis.position).dot(face.normal_at()) < 0
        key = (i, inside, *(round(x, 5) for x in [*center, lo, hi, face.radius]))
        item = groups.setdefault(
            key,
            {
                "axis": AXES[i],
                "center": center,
                "start": lo,
                "end": hi,
                "diameter": face.radius * 2,
                "inside": inside,
                "coverage": 0,
            },
        )
        item["coverage"] += face.area / (math.tau * face.radius * (hi - lo))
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


def extend(shape, axis, sign, distance, *, expected_position=None, disc=None, preserve_faces=False):
    before, faces = extreme_planes(shape, axis, sign)
    if expected_position is not None and abs(before - expected_position) >= EPS:
        raise ValueError("Selected face position changed; inspect the original STEP again")
    face = unique(faces)
    if disc is not None:
        center = tuple(face.center())
        axis_index = AXES.index(axis)
        if (
            {edge.geom_type for edge in face.outer_wire().edges()} != {GeomType.CIRCLE}
            or any(abs(center[j] - disc["center"][j]) >= EPS for j in range(3) if j != axis_index)
            or not math.isclose(face.area, math.pi * (disc["diameter"] / 2) ** 2, rel_tol=1e-6, abs_tol=EPS)
        ):
            raise ValueError("The chosen cylinder does not end at a complete planar disc")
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
            **({"discOriginalThicknessMm": disc["end"] - disc["start"]} if disc else {}),
        },
    )


def resize(shape, features, text, delta, *, absolute=False, selected=False):
    bores = [f for f in features if f["kind"] == "bore"]
    axis = re.search(r"\b([xyz])\s+axis", text)
    if axis:
        bores = [f for f in bores if f["axis"] == axis[1].upper()]
    if "largest" in text and bores:
        largest = max(f["diameter"] for f in bores)
        bores = [f for f in bores if abs(f["diameter"] - largest) < EPS]
    if "central" in text and not selected:
        center = list(shape.bounding_box().center())
        bores = [
            f
            for f in bores
            if all(
                abs(f["center"][j] - center[j]) < EPS
                for j in range(3)
                if j != AXES.index(f["axis"])
            )
        ]
    bore = unique(bores)
    old = bore["diameter"]
    if absolute:
        target = abs(delta)
        if (target - old) * delta <= 0:
            raise ValueError("Target diameter conflicts with requested direction")
        delta = target - old
    return resize_bore(shape, bore, old + delta)


def resize_bore(shape, bore, new):
    old = bore["diameter"]
    delta = new - old
    if new <= 0:
        raise ValueError("Nonpositive target diameter")
    cutter = tube(bore, new)
    region = tube(bore, max(new, old))
    old_area = math.pi * old**2 / 4
    if "facets" in bore:
        prism = unique(
            [tool for feature, tool in faceted_bores(shape) if feature == bore]
        )
        old_area = prism.volume / (bore["end"] - bore["start"])
        result = shape.fuse(prism).cut(cutter)
    elif delta > 0:
        # A counterbore can enclose a recessed boss. Remove only the radial
        # increment. Preserve shared faces for the exact pre-export differences.
        with SkipClean():
            region = cutter.cut(tube(bore, old))
            result = shape.cut(region)
    else:
        result = shape.fuse(region.cut(cutter))
    return (
        result,
        region,
        {
            "operation": "resize",
            "target": bore,
            "expected": new,
            "volumeDelta": (old_area - math.pi * new**2 / 4)
            * (bore["end"] - bore["start"]),
        },
    )


def spacing(shape, features, text, old, new):
    from itertools import combinations

    axis = re.search(r"(?:collinear with|parallel to)\s+([xyz])", text)
    line = re.search(r"aligned along (?:the )?([xyz])", text)
    if not axis or not line or axis[1] == line[1] or new <= 0 or new == old:
        raise ValueError(
            "Expected distinct bore and spacing axes and positive changed spacing"
        )
    idx = AXES.index(line[1].upper())
    bores = [
        f for f in features if f["kind"] == "bore" and f["axis"] == axis[1].upper()
    ]
    pairs = [
        (a, b)
        for a, b in combinations(bores, 2)
        if abs(math.dist(a["center"], b["center"]) - old) < EPS
        and abs(abs(a["center"][idx] - b["center"][idx]) - old) < EPS
        and all(abs(a[k] - b[k]) < EPS for k in ("diameter", "start", "end"))
    ]
    pair = sorted(unique(pairs), key=lambda f: f["center"][idx])
    if new <= pair[0]["diameter"]:
        raise ValueError("Target holes would overlap")
    shifted = []
    tools = []
    result = shape
    for bore, sign in zip(pair, (-1, 1)):
        tool = tube(bore, bore["diameter"])
        result = result.fuse(tool)
        tools.append(tool)
        center = bore["center"].copy()
        center[idx] += sign * (new - old) / 2
        shifted.append({**bore, "center": center})
    for bore in shifted:
        tool = tube(bore, bore["diameter"])
        result = result.cut(tool)
        tools.append(tool)
    return (
        result,
        tools,
        {"operation": "spacing", "targets": shifted, "expected": new, "volumeDelta": 0},
    )


def matching(features, target):
    return unique(
        [
            f
            for f in features
            if f["kind"] == "bore"
            and f["axis"] == target["axis"]
            and math.dist(f["center"], target["center"]) < EPS
            and all(abs(f[k] - target[k]) < EPS for k in ("start", "end"))
        ]
    )


def remove_holes(shape, features, direction, count):
    axis = direction[2].upper()
    box = shape.bounding_box()
    negative = direction[1] == "-"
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


def plan(shape, features, description, *, selected=False):
    text = " ".join(description.lower().split())
    direction = re.search(r"([+-])([xyz])\s+direction", text)
    removal = re.search(
        r"remove (?:these |the )?(one|two|three|four|\d+) holes?\b", text
    )
    if removal and direction and "furthest" in text:
        words = {"one": 1, "two": 2, "three": 3, "four": 4}
        count = words[removal[1]] if removal[1] in words else int(removal[1])
        return remove_holes(shape, features, direction, count)
    span = re.search(
        r"spacing from (\d+(?:\.\d+)?)\s*mm[^.]*?to (\d+(?:\.\d+)?)\s*mm", text
    )
    if span:
        return spacing(shape, features, text, float(span[1]), float(span[2]))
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
        return resize(shape, features, text, distance, absolute=amount[1] == "to", selected=selected)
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


def trim_to_axial_bounds(shape, axis, expected, target):
    """Remove only material outside two explicit, source-bound coordinate planes."""
    i = AXES.index(axis)
    box = shape.bounding_box()
    low, high = list(box.min), list(box.max)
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
    result = shape.cut(*slabs)
    # build123d can return a ShapeList instead of a solid on disconnection.
    if not getattr(result, "is_valid", False) or len(result.solids()) != 1:
        raise ValueError("Axial trim changed topology or produced an invalid solid")
    return result, slabs, {
        "operation": "axialTrim", "axis": axis, "targetBoundsMm": target,
        "expected": new_hi - new_lo, "volumeDelta": -removed, "removeOnly": True,
    }


def from_structured_plan(shape, features, operation):
    """Execute a typed edit against measured geometry, never through the prose matcher."""
    def number(key, positive=False):
        value = operation.get(key)
        if type(value) not in (int, float) or not math.isfinite(value) or (
            positive and not (0 < value <= 100000)
        ):
            raise ValueError(f"Invalid plan value: {key}")
        return value

    kind = operation.get("kind")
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
        return trim_to_axial_bounds(shape, axis,
                                   [number("expectedMinMm"), number("expectedMaxMm")],
                                   [number("targetMinMm"), number("targetMaxMm")])
    if kind not in ("resizeBore", "thickenEndDisc"):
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
    if kind == "resizeBore":
        old, new = number("expectedDiameterMm", True), number("targetDiameterMm", True)
        if feature["kind"] != "bore" or abs(feature["diameter"] - old) >= EPS:
            raise ValueError("Selected bore does not match the measured original diameter")
        if abs(new - old) < EPS:
            raise ValueError("Target bore diameter is unchanged")
        return resize_bore(shape, feature, new)
    old, new = number("expectedThicknessMm", True), number("targetThicknessMm", True)
    end = feature["end" if sign > 0 else "start"]
    if feature["kind"] != "boss" or abs(feature["end"] - feature["start"] - old) >= EPS or new - old < EPS:
        raise ValueError("The plan requires a measured cylindrical end disc and a thickness increase")
    return extend(shape, axis, sign, new - old, expected_position=end, disc=feature, preserve_faces=True)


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
        raise ValueError("STEP difference could not be verified")
    result = Compound.cast(op.Shape())
    if not result.is_valid:
        raise ValueError("Invalid STEP difference")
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
    if abs(material_mass(candidate) - material_mass(reference) - cell_signed) > 0.001:
        raise ProofInconclusive("Global readback material accounting does not close")
    return {**unchanged, "addedMm3": total_added, "missingMm3": total_missing, "cells": records}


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


def verify_change(shape, after, region, actual, report, mark, *, coincident=False):
    mark("added")
    added = verified_cut(after, shape, report, coincident=coincident)
    mark("removed")
    removed = verified_cut(shape, after, report, coincident=coincident)
    mark("volume")
    if report.get("operation") in ("localPlanarExtend", "localPlanarExtends"):
        for diff in (added, removed):
            pieces = diff if isinstance(diff, list) else [diff]
            if any(piece and not piece.is_valid for piece in pieces):
                raise ValueError("Invalid material difference for selected planar face extension")
    removed_volume = volume(removed)
    added_volume = volume(added)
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
                outside += volume(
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


def edit(source, description, folder, model=None, cache=None):
    started = time.monotonic()
    stage = "import"
    timings = {}

    def mark(next_stage):
        nonlocal stage, started
        now = time.monotonic()
        timings[stage] = round(now - started, 4)
        stage, started = next_stage, now
        (folder / "timings.json").write_text(json.dumps({"active": stage, "seconds": timings}))

    plan_path = folder / "edit-plan.json"
    structured = json.loads(plan_path.read_text()) if plan_path.exists() else None
    if structured is not None and (
        not isinstance(structured, dict) or type(structured.get("version")) is not int
        or structured["version"] != 1 or not isinstance(structured.get("operation"), dict)
        or structured.get("sourceSha256") != sha256_file(source)
    ):
        raise ValueError("Structured edit plan version or source SHA-256 does not match")
    shape = import_step(source)
    if len(shape.solids()) != 1 or not shape.is_valid:
        raise ValueError("Expected a single valid solid")
    features = (
        inspect_features(shape)
        if structured or "diameter" in description.lower()
        else cylinders(shape)
    )
    (folder / "features.json").write_text(
        json.dumps([*features, *slot_openings(shape)], indent=2)
    )
    mark("plan")
    original_features = features
    ids = folder / "feature-ids.json"
    if ids.exists():
        indices = json.loads(ids.read_text())
        if len(set(indices)) != len(indices) or any(i < 0 or i >= len(features) for i in indices):
            raise ValueError("Invalid feature selection")
        features = [features[i] for i in indices]
        model = None
    try:
        if structured:
            result, region, report = from_structured_plan(shape, features, structured["operation"])
            report["structuredPlan"] = structured
        else:
            result, region, report = plan(shape, features, description, selected=ids.exists())
    except AmbiguousTarget as exc:
        if structured:
            raise
        text = " ".join(description.lower().split())
        if not model or not ("spacing from" in text or "diameter" in text):
            (folder / "ambiguous.json").write_text(json.dumps({
                "conflicts": [str(exc) + ". Select featureIds from the original part."],
                "candidates": [dict(f, id=i) for i, f in enumerate(original_features[:128])],
            }))
            raise
        from edit_vision import select

        chosen, interpreted, evidence = select(
            source, shape, features, text, folder, model, cache
        )
        result, region, report = plan(shape, chosen, interpreted)
        report["visualSelection"] = evidence
    if not result.is_valid or len(result.solids()) != 1:
        raise ValueError("Edit changed topology or produced an invalid solid")
    annular = (
        report["operation"] == "resize"
        and "facets" not in report["target"]
        and report["expected"] > report["target"]["diameter"]
    )
    planar = report["operation"] == "extend" and report.get("addOnly", False)
    if annular or planar:
        mark("precheck_dimension")
        if annular:
            measured = matching(cylinders(result), report["target"])["diameter"]
        else:
            sign = 1 if report["expected"] > report["before"] else -1
            bounds = result.bounding_box()
            measured = tuple(bounds.max if sign > 0 else bounds.min)[AXES.index(report["axis"])]
        with SkipClean():
            verify_change(shape, result, region, measured, report.copy(),
                          lambda stage: mark("precheck_" + stage))
    caps = ([report] if report["operation"] == "localPlanarExtend"
            else report.get("targetCaps", []))
    partition_axis = caps[0]["axis"] if caps and len({cap["axis"] for cap in caps}) == 1 else None
    if partition_axis:
        report["inMemoryProof"] = prove_local_intent(shape, result, region, mark)
    mark("export")
    output = folder / "candidate.step"
    grafted = False
    if partition_axis:
        from step_graft import UnsupportedStepGraft, write_source_shell_graft

        try:
            sweeps = region if isinstance(region, list) else [region]
            write_source_shell_graft(source, output, sweeps, caps)
            grafted = True
        except UnsupportedStepGraft:
            export_preserving_source_uncertainty(result, output, source)
    else:
        export_step(result, output)
    mark("import_candidate")
    after = import_step(output)
    mark("readback")
    if not after.is_valid or len(after.solids()) != 1:
        raise ValueError("Invalid STEP readback")
    if report["operation"] == "extend":
        box = after.bounding_box()
        i = AXES.index(report["axis"])
        actual = tuple(box.max if report["expected"] > report["before"] else box.min)[i]
    elif report["operation"] == "localPlanarExtend":
        actual = readback_local_cap(after, report)
    elif report["operation"] == "localPlanarExtends":
        catalog = list(axis_planar_faces(after))
        report["measuredCapsMm"] = [
            readback_local_cap(after, cap, catalog) for cap in report["targetCaps"]
        ]
        actual = len(report["measuredCapsMm"])
    elif report["operation"] == "axialTrim":
        box = after.bounding_box()
        i = AXES.index(report["axis"])
        actual_bounds = [tuple(box.min)[i], tuple(box.max)[i]]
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
    elif report["operation"] == "spacing":
        measured = cylinders(after)
        a, b = [matching(measured, f) for f in report["targets"]]
        if any(
            abs(h["diameter"] - report["targets"][0]["diameter"]) > EPS for h in (a, b)
        ):
            raise ValueError("Hole diameters changed")
        actual = math.dist(a["center"], b["center"])
    else:
        actual = matching(cylinders(after), report["target"])["diameter"]
    report.update(measured=actual, outsideChangeMm3=None)
    (folder / "readback.json").write_text(json.dumps(report, indent=2))
    if "facets" in report.get("target", {}):
        report["diameterBasis"] = "Circumscribed diameter of regular polygon opening"
    if grafted:
        proof = prove_grafted_readback(shape, result, after, sweeps, mark)
        intent = report["inMemoryProof"]
        total = (intent["outsideMm3"] + intent["missingMm3"] + intent["removedMm3"]
                 + proof["addedMm3"] + proof["missingMm3"])
        if total > 0.001:
            raise MaterialMismatch("Combined intent and STEP readback material differences exceed 0.001 mm³")
        report.update(readbackIntentProof=proof, measured=actual,
                      measuredVolumeDelta=intent["addedMm3"] - intent["removedMm3"],
                      outsideChangeMm3=intent["outsideMm3"] + proof["addedMm3"] + proof["missingMm3"],
                      verification="source-shell-graft-and-local-material")
    elif partition_axis:
        proof = verify_partitioned_roundtrip(
            result, after, partition_axis, [cap["sourcePositionMm"] for cap in caps], mark,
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
                      verification="intended-sweep-and-partitioned-roundtrip")
    else:
        # Gluing is only a readback optimization for analytic edits already
        # proved in memory by ordinary two-way booleans.
        with SkipClean() if planar else nullcontext():
            verify_change(shape, after, region, actual, report, mark, coincident=annular or planar)
        report["verification"] = "annular-precheck-and-glue-shift" if annular else (
            "planar-precheck-and-glue-shift" if planar else "full"
        )
    mark("complete")
    report["timingsSeconds"] = timings
    (folder / "report.json").write_text(json.dumps(report, indent=2))
    output.rename(folder / "output.step")


if __name__ == "__main__":
    folder = Path(sys.argv[3])
    try:
        edit(
            Path(sys.argv[1]),
            sys.argv[2],
            folder,
            sys.argv[4] if len(sys.argv) > 4 else None,
            Path(sys.argv[5]) if len(sys.argv) > 5 else None,
        )
    except (MaterialMismatch, ProofInconclusive) as exc:
        status = "INCONCLUSIVE" if isinstance(exc, ProofInconclusive) else "MISMATCH"
        (folder / "verification-error.json").write_text(json.dumps({
            "status": status, "reason": str(exc),
        }))
        raise
