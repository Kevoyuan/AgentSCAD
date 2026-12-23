"""Measure and restore axial cap blends, then verify the exported trim."""

import math
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory

from build123d import Compound, export_step, import_step
from OCP.Bnd import Bnd_Box
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepFilletAPI import BRepFilletAPI_MakeChamfer, BRepFilletAPI_MakeFillet
from OCP.BRepGProp import BRepGProp
from OCP.BRepTools import BRepTools
from OCP.GeomAbs import (
    GeomAbs_BSplineSurface, GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane,
    GeomAbs_Sphere, GeomAbs_Torus,
)
from OCP.GProp import GProp_GProps
from OCP.TopAbs import (
    TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED, TopAbs_SHELL, TopAbs_SOLID, TopAbs_WIRE,
)
from OCP.TopExp import TopExp
from OCP.TopTools import (
    TopTools_IndexedDataMapOfShapeListOfShape, TopTools_IndexedMapOfShape, TopTools_ListOfShape,
)
from OCP.TopoDS import TopoDS


def _raw(shape):
    return getattr(shape, "wrapped", shape)


def optimal_bounds(shape) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
    raw = _raw(shape)
    if raw is None or raw.IsNull():
        raise ValueError("Null shape")
    bb = Bnd_Box()
    BRepBndLib.AddOptimal_s(raw, bb, True, False)
    if bb.IsVoid():
        raise ValueError("Void bounding box")
    coords = bb.Get()
    if any(not math.isfinite(x) or abs(x) >= 1e7 for x in coords):
        raise ValueError("Invalid optimal bounds")
    return coords[:3], coords[3:]


def _parts(shape, kind):
    parts = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, kind, parts)
    return [parts.FindKey(i) for i in range(1, parts.Extent() + 1)]


def _normal(face, surface, axis):
    component = surface.Plane().Axis().Direction().Coord(axis + 1)
    return -component if face.Orientation() == TopAbs_REVERSED else component


def _cap_wires(raw, axis, pos, sign):
    transverse = [i for i in range(3) if i != axis]
    caps = TopTools_IndexedMapOfShape()
    for item in _parts(raw, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        surface = BRepAdaptor_Surface(face)
        if (surface.GetType() == GeomAbs_Plane
                and sign * _normal(face, surface, axis) > 1 - 1e-4
                and abs(surface.Plane().Location().Coord(axis + 1) - pos) < 0.05):
            caps.Add(face)

    for i in range(1, caps.Extent() + 1):
        face = TopoDS.Face_s(caps.FindKey(i))
        outer = BRepTools.OuterWire_s(face)
        for wire in _parts(face, TopAbs_WIRE):
            lo, hi = optimal_bounds(wire)
            yield wire, caps, {
                "isOuter": wire.IsSame(outer),
                "center2d": [(lo[j] + hi[j]) / 2 for j in transverse],
                "span2d": [hi[j] - lo[j] for j in transverse],
            }


def _classify(faces, axis):
    radii = []
    spans = []
    for face in faces:
        surface = BRepAdaptor_Surface(face)
        kind = surface.GetType()
        if ((kind == GeomAbs_Cone and abs(abs(surface.Cone().SemiAngle()) - math.pi / 4) < 0.15)
                or (kind == GeomAbs_Plane and 0.55 < abs(_normal(face, surface, axis)) < 0.85)):
            lo, hi = optimal_bounds(face)
            spans.append(hi[axis] - lo[axis])
        elif kind == GeomAbs_Cylinder:
            cylinder = surface.Cylinder()
            # An axial cylinder is the wall of a sharp bore, not an edge round.
            if abs(cylinder.Axis().Direction().Coord(axis + 1)) > 1 - 1e-4:
                return "none", 0.0
            radii.append(cylinder.Radius())
        elif kind == GeomAbs_Torus:
            radii.append(surface.Torus().MinorRadius())
        elif kind != GeomAbs_BSplineSurface:
            return "none", 0.0
    if spans and len(spans) == len(faces):
        depth = median(spans)
        if 0.05 <= depth <= 10:
            return "chamfer", depth
    if radii and not spans:
        radius = median(radii)
        if 0.05 <= radius <= 20 and all(
            abs(r - radius) <= max(0.05, 0.05 * radius) for r in radii
        ):
            return "fillet", radius
    return "none", 0.0


def capture_end_wire_blends(shape, axis_idx: int, end_pos: float, sign: int) -> list[dict]:
    raw = _raw(shape)
    ancestors = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(raw, TopAbs_EDGE, TopAbs_FACE, ancestors)
    specs = []
    for wire, caps, spec in _cap_wires(raw, axis_idx, end_pos, sign):
        seen = TopTools_IndexedMapOfShape()
        faces = []
        for edge in _parts(wire, TopAbs_EDGE):
            for item in ancestors.FindFromKey(edge):
                if not caps.Contains(item) and not seen.Contains(item):
                    seen.Add(item)
                    faces.append(TopoDS.Face_s(item))
        spec["kind"], spec["sizeMm"] = _classify(faces, axis_idx)
        specs.append(spec)
    return specs


def _matches(raw, axis, pos, sign, specs):
    unused = dict(enumerate(specs))
    for wire, _, current in _cap_wires(raw, axis, pos, sign):
        candidates = []
        for index, spec in unused.items():
            if current["isOuter"] != spec["isOuter"]:
                continue
            distance = math.dist(current["center2d"], spec["center2d"])
            tolerance = max(2.5, 2.5 * spec["sizeMm"])
            span_diff = abs(max(current["span2d"]) - max(spec["span2d"]))
            if current["isOuter"] or max(distance, span_diff) <= tolerance:
                candidates.append((distance, span_diff, index))
        if candidates:
            index = min(candidates)[2]
            yield wire, index, unused.pop(index)


def _validated_bounds(raw):
    if (not BRepCheck_Analyzer(raw).IsValid() or len(_parts(raw, TopAbs_SOLID)) != 1
            or len(_parts(raw, TopAbs_SHELL)) != 1):
        raise ValueError("Axial trim requires one valid solid with one shell")
    return optimal_bounds(raw)


def reapply_end_wire_blends(
    trimmed_shape, axis_idx: int, trimmed_ends: list[tuple[float, int, list[dict]]]
) -> tuple[Compound, dict]:
    raw = _raw(trimmed_shape)
    summary = {"maxBlendSizeMm": 0.0}
    matched = set()
    for kind, builder, prefix, sizes_key in (
        ("fillet", BRepFilletAPI_MakeFillet, "refilleted", "filletRadiiMm"),
        ("chamfer", BRepFilletAPI_MakeChamfer, "rechamfered", "chamferSizesMm"),
    ):
        operation = builder(raw)
        edges = TopTools_IndexedMapOfShape()
        sizes = []
        # Rebuild matches after filleting since even unchanged holes can get new edges.
        for end, (pos, sign, specs) in enumerate(trimmed_ends):
            for wire, index, spec in _matches(raw, axis_idx, pos, sign, specs):
                if spec["kind"] == "none":
                    matched.add((end, index))
                if spec["kind"] != kind:
                    continue
                size = spec["sizeMm"]
                for edge in _parts(wire, TopAbs_EDGE):
                    if not edges.Contains(edge):
                        edges.Add(edge)
                        operation.Add(size, TopoDS.Edge_s(edge))
                matched.add((end, index))
                sizes.append(size)
        if edges.Extent():
            operation.Build()
            if not operation.IsDone():
                raise ValueError(f"Axial cap {kind} failed")
            raw = operation.Shape()
        summary[prefix + "Wires"] = len(sizes)
        summary[prefix + "Edges"] = edges.Extent()
        summary[sizes_key] = sorted(set(sizes))
        summary["maxBlendSizeMm"] = max(summary["maxBlendSizeMm"], max(sizes, default=0.0))

    summary["unmatchedCapturedCount"] = sum(len(s) for _, _, s in trimmed_ends) - len(matched)
    bounds = _validated_bounds(raw)
    for pos, sign, _ in trimmed_ends:
        if abs(bounds[0 if sign < 0 else 1][axis_idx] - pos) > 1e-3:
            raise ValueError("Blend changed axial trim bounds")
    return Compound.cast(raw), summary


def _volume(raw):
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(raw, props, 1e-9, True)
    mass = props.Mass()
    if not math.isfinite(mass):
        raise ValueError("Non-finite volume")
    return mass


def _excess(result, raw):
    for fuzzy in (0, 1e-5):
        cut = BRepAlgoAPI_Cut()
        args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
        args.Append(result)
        tools.Append(raw)
        cut.SetArguments(args)
        cut.SetTools(tools)
        if fuzzy:
            cut.SetFuzzyValue(fuzzy)
        try:
            cut.Build()
            if cut.IsDone() and not cut.Shape().IsNull():
                return _volume(cut.Shape())
        except RuntimeError as error:
            if fuzzy:
                raise ValueError("Subtractive cut failed") from error
    raise ValueError("Subtractive cut failed")


def _canon_dir(direction):
    d = tuple(float(v) for v in direction)
    norm = math.sqrt(sum(v * v for v in d))
    if norm > 0:
        d = tuple(v / norm for v in d)
    for v in d:
        if abs(v) > 1e-6:
            return tuple(-x for x in d) if v < 0 else d
    return d


def _dot(a, b):
    return sum(x * y for x, y in zip(a, b))


def _surface_sig(surface):
    kind = surface.GetType()
    if kind == GeomAbs_Plane:
        pln = surface.Plane()
        d = _canon_dir(pln.Axis().Direction().Coord())
        loc = pln.Location().Coord()
        return ("plane", d, _dot(loc, d))
    if kind == GeomAbs_Cylinder:
        cyl = surface.Cylinder()
        d = _canon_dir(cyl.Axis().Direction().Coord())
        loc = cyl.Location().Coord()
        proj = _dot(loc, d)
        perp = tuple(loc[k] - proj * d[k] for k in range(3))
        return ("cylinder", d, perp, float(cyl.Radius()))
    if kind == GeomAbs_Cone:
        cone = surface.Cone()
        d = _canon_dir(cone.Axis().Direction().Coord())
        apex = cone.Apex().Coord()
        return ("cone", d, tuple(float(v) for v in apex), abs(float(cone.SemiAngle())))
    if kind == GeomAbs_Sphere:
        sph = surface.Sphere()
        return ("sphere", tuple(float(v) for v in sph.Location().Coord()), float(sph.Radius()))
    if kind == GeomAbs_Torus:
        tor = surface.Torus()
        d = _canon_dir(tor.Axis().Direction().Coord())
        ctr = tor.Location().Coord()
        return ("torus", d, tuple(float(v) for v in ctr),
                float(tor.MajorRadius()), float(tor.MinorRadius()))
    return ("other", int(kind))


def _same_surface(a, b):
    if a[0] != b[0]:
        return False
    tag = a[0]
    if tag == "plane":
        return abs(_dot(a[1], b[1])) > 1 - 1e-4 and abs(a[2] - b[2]) <= 0.05
    if tag == "cylinder":
        return (abs(_dot(a[1], b[1])) > 1 - 1e-4
                and math.dist(a[2], b[2]) <= 0.05
                and abs(a[3] - b[3]) <= 0.05)
    if tag == "cone":
        return (abs(_dot(a[1], b[1])) > 1 - 1e-4
                and math.dist(a[2], b[2]) <= 0.1
                and abs(a[3] - b[3]) <= 0.01)
    if tag == "sphere":
        return math.dist(a[1], b[1]) <= 0.05 and abs(a[2] - b[2]) <= 0.05
    if tag == "torus":
        return (abs(_dot(a[1], b[1])) > 1 - 1e-4
                and math.dist(a[2], b[2]) <= 0.05
                and abs(a[3] - b[3]) <= 0.05
                and abs(a[4] - b[4]) <= 0.05)
    return a == b


def _face_data(raw):
    for item in _parts(raw, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        props = GProp_GProps()
        BRepGProp.SurfaceProperties_s(face, props, 1e-9)
        lo, hi = optimal_bounds(face)
        surface = BRepAdaptor_Surface(face)
        yield int(surface.GetType()), props.Mass(), lo + hi, _surface_sig(surface)


def _check_core(raw, after, axis, low, high):
    all_raw = list(_face_data(raw))
    remaining = list(_face_data(after))
    matched_raw = set()
    unmatched = []
    count = 0
    for r_idx, (kind, area, box, sig) in enumerate(all_raw):
        if not low < box[axis] <= box[axis + 3] < high:
            continue
        for i, (other_kind, other_area, other_box, other_sig) in enumerate(remaining):
            if (kind == other_kind and _same_surface(sig, other_sig)
                    and abs(area - other_area) <= max(0.05, 1e-3 * area)
                    and all(abs(x - y) <= 0.05 for x, y in zip(box, other_box))):
                remaining.pop(i)
                matched_raw.add(r_idx)
                count += 1
                break
        else:
            unmatched.append((r_idx, kind, area, box, sig))
    # Allow pure seam-split merges on the exact same analytic surface (including boundary-straddling pairs).
    if unmatched:
        container_indices = set()
        for _, kind, _, box, sig in unmatched:
            containers = [
                (other_area, i) for i, (other_kind, other_area, other_box, other_sig) in enumerate(remaining)
                if kind == other_kind and _same_surface(sig, other_sig)
                and all(box[j] >= other_box[j] - 0.05 and box[j + 3] <= other_box[j + 3] + 0.05
                        for j in range(3))
            ]
            if not containers:
                raise ValueError(f"Missing axial core face at {box}")
            container_indices.add(min(containers)[1])
        for idx in container_indices:
            c_kind, c_area, c_box, c_sig = remaining[idx]
            contained_areas = [
                r_area for r_idx, (r_kind, r_area, r_box, r_sig) in enumerate(all_raw)
                if r_idx not in matched_raw and r_kind == c_kind and _same_surface(r_sig, c_sig)
                and all(r_box[j] >= c_box[j] - 0.05 and r_box[j + 3] <= c_box[j + 3] + 0.05
                        for j in range(3))
            ]
            if abs(sum(contained_areas) - c_area) > max(0.05, 1e-3 * c_area):
                raise ValueError(f"Missing axial core face area in merged face {c_box}")
        count += len(unmatched)
    return count


def verify_axial_trim_readback(
    raw_shape, result_shape, after_shape, axis_idx: int, target_bounds, blend_summary, mark
) -> dict:
    raw, result, after = map(_raw, (raw_shape, result_shape, after_shape))
    mark("axial_trim_bounds")
    bounds = _validated_bounds(after)
    lo, hi = target_bounds
    if any(abs(point[axis_idx] - target) > 1e-3 for point, target in zip(bounds, (lo, hi))):
        raise ValueError("STEP axial bounds mismatch")
    mark("axial_trim_subtractive")
    excess = _excess(result, raw)
    if excess > 0.001:
        raise ValueError(f"Axial trim added {excess} mm3")
    mark("axial_trim_core_faces")
    pad = max(1.5, 2 * (blend_summary or {}).get("maxBlendSizeMm", 0.0) + 0.5)
    preserved = _check_core(raw, after, axis_idx, lo + pad, hi - pad)
    source_volume = _volume(raw)
    pre = _volume(result) - source_volume
    post = _volume(after) - source_volume
    drift = None
    if abs(post - pre) > max(0.05, 5e-4 * abs(pre)):
        mark("axial_trim_noop_roundtrip")
        with TemporaryDirectory() as directory:
            path = Path(directory) / "control.step"
            export_step(Compound.cast(raw), path)
            drift = _volume(import_step(path).wrapped) - source_volume
        if abs(post - drift - pre) > max(0.5, 1e-3 * abs(pre)):
            raise ValueError("STEP axial trim volume mismatch after noop drift correction")
    return {
        "verification": "axial-trim-core-faces-and-noop-roundtrip",
        "coreFacesPreserved": preserved,
        "subtractiveExcessMm3": excess,
        "preExportDeltaMm3": pre,
        "postExportDeltaMm3": post,
        "noopRoundtripDriftMm3": drift,
        "optimalBoundsMm": bounds,
    }
