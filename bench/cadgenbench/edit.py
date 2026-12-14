"""Constrained STEP edits. All lengths are in millimetres."""

import json
import math
import re
import sys
import time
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


def extend(shape, axis, sign, distance):
    i = AXES.index(axis)

    def extreme(part):
        bbox = part.bounding_box()
        return tuple(bbox.max if sign > 0 else bbox.min)[i]

    before = extreme(shape)
    face = unique(
        [
            f
            for f in shape.faces().filter_by(GeomType.PLANE)
            if tuple(f.normal_at())[i] * sign > 1 - 1e-8
            and abs(extreme(f) - before) < EPS
        ]
    )
    region = Solid.extrude(face, face.normal_at() * distance)
    return (
        shape.fuse(region),
        region,
        {
            "operation": "extend",
            "axis": axis,
            "before": before,
            "expected": before + sign * distance,
            "volumeDelta": face.area * distance,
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
    new = old + delta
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


def verify_change(shape, after, region, actual, report, mark, *, coincident=False):
    mark("added")
    added = verified_cut(after, shape, report, coincident=coincident)
    mark("removed")
    removed = verified_cut(shape, after, report, coincident=coincident)
    mark("volume")
    delta = volume(added) - volume(removed)
    if abs(actual - report["expected"]) > EPS or not math.isclose(
        delta, report["volumeDelta"], rel_tol=1e-5, abs_tol=0.001
    ):
        raise ValueError(
            f"Readback mismatch: measured {actual}, volume change {delta}, expected {report}"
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
        and volume(added) > 0.001
    ):
        raise ValueError("Unexpected added material during bore enlargement")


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

    shape = import_step(source)
    if len(shape.solids()) != 1 or not shape.is_valid:
        raise ValueError("Expected a single valid solid")
    features = (
        inspect_features(shape)
        if "diameter" in description.lower()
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
        result, region, report = plan(shape, features, description, selected=ids.exists())
    except AmbiguousTarget as exc:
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
    if annular:
        mark("precheck_dimension")
        diameter = matching(cylinders(result), report["target"])["diameter"]
        with SkipClean():
            verify_change(shape, result, region, diameter, report.copy(),
                          lambda stage: mark("precheck_" + stage))
    mark("export")
    output = folder / "candidate.step"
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
    # Only use partial gluing for a complete annular subtraction proved by
    # ordinary two-way booleans. Arbitrary solids can have crossing surfaces.
    verify_change(shape, after, region, actual, report, mark, coincident=annular)
    mark("complete")
    report["timingsSeconds"] = timings
    report["verification"] = "annular-precheck-and-glue-shift" if annular else "full"
    (folder / "report.json").write_text(json.dumps(report, indent=2))
    output.rename(folder / "output.step")


if __name__ == "__main__":
    edit(
        Path(sys.argv[1]),
        sys.argv[2],
        Path(sys.argv[3]),
        sys.argv[4] if len(sys.argv) > 4 else None,
        Path(sys.argv[5]) if len(sys.argv) > 5 else None,
    )
