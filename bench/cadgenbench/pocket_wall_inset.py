"""Inset blind pocket walls using liners clipped to the original cavities."""
from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

from build123d import Compound, export_step, import_step
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import (BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse,
                            BRepAlgoAPI_Section, BRepAlgoAPI_Splitter)
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
from OCP.BRepOffsetAPI import BRepOffsetAPI_MakeOffset
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.BRepTools import BRepTools
from OCP.GeomAbs import GeomAbs_Arc, GeomAbs_Plane
from OCP.ShapeAnalysis import ShapeAnalysis_FreeBounds
from OCP.TopAbs import (TopAbs_EDGE, TopAbs_FACE, TopAbs_IN, TopAbs_ON, TopAbs_OUT,
                        TopAbs_REVERSED, TopAbs_SOLID, TopAbs_WIRE)
from OCP.TopExp import TopExp
from OCP.TopTools import (TopTools_HSequenceOfShape, TopTools_IndexedDataMapOfShapeListOfShape,
                          TopTools_ListOfShape)
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Dir, gp_Pln, gp_Pnt, gp_Trsf, gp_Vec
from OCP.TopLoc import TopLoc_Location

if __package__:
    from . import defeature_extend as geometry
else:
    import defeature_extend as geometry

_parts = geometry._parts
_valid = geometry._valid
_bounds = geometry._bounds


class PocketWallInsetError(ValueError):
    """Invalid request or unsupported cavity geometry."""


class PocketWallInsetMismatch(ValueError):
    """Candidate failed geometric or STEP verification."""


@dataclass
class _Plan:
    idx: int
    direction: int
    mouth: float
    sample: float
    boxes: list
    inset: float
    pad: float
    mouth_radius: float | None
    floor_radius: float | None

    def vector(self, distance):
        return gp_Vec(*(distance if i == self.idx else 0 for i in range(3)))

    def plane(self, coord):
        return gp_Pln(gp_Pnt().Translated(self.vector(coord)), gp_Dir(self.vector(1)))


def _number(value, name):
    if type(value) not in (int, float) or not -math.inf < value < math.inf:
        raise PocketWallInsetError(f"Expected finite number for {name}")
    try:
        return float(value)
    except OverflowError as exc:
        raise PocketWallInsetError(f"Invalid {name}") from exc


def _parameters(structured):
    op = structured.get("operation") if isinstance(structured, dict) else None
    if not isinstance(op, dict) or op.get("kind") != "insetBlindPocketWalls":
        raise PocketWallInsetError("Expected insetBlindPocketWalls operation")
    axis, direction = op.get("axis"), op.get("mouthNormalDirection")
    if axis not in ("X", "Y", "Z") or type(direction) is not int or direction not in (-1, 1):
        raise PocketWallInsetError("Invalid axis or mouth normal")
    idx = "XYZ".index(axis)
    mouth = _number(op.get("mouthPlaneMm"), "mouthPlaneMm")
    sample = _number(op.get("sampleSliceMm"), "sampleSliceMm")
    if (mouth - sample) * direction <= 0:
        raise PocketWallInsetError("Slice must be behind mouth")
    boxes = op.get("pocketRegionBoxesMm")
    if not isinstance(boxes, list) or not 1 <= len(boxes) <= 16:
        raise PocketWallInsetError("Expected 1 to 16 pocket boxes")
    regions = []
    for box in boxes:
        if (not isinstance(box, (list, tuple)) or len(box) != 2
                or any(not isinstance(p, (list, tuple)) or len(p) != 3 for p in box)):
            raise PocketWallInsetError("Invalid pocket box")
        bounds = tuple(_number(x, "box coordinate") for p in box for x in p)
        if (any(bounds[i] >= bounds[i+3] for i in range(3))
                or not bounds[idx] <= sample <= bounds[idx+3]):
            raise PocketWallInsetError("Invalid box extent or slice")
        regions.append(bounds)
    inset = _number(op.get("insetMm"), "insetMm")
    pad = _number(op.get("wallPadMm", 1.5), "wallPadMm")
    radii = [_number(op[k], k) if k in op else None
             for k in ("mouthFilletRadiusMm", "floorFilletRadiusMm")]
    if inset <= 1e-4 or pad <= 0 or any(r is not None and r <= 0 for r in radii):
        raise PocketWallInsetError("Invalid inset, pad or fillet radius")
    return _Plan(idx, direction, mouth, sample, regions, inset, pad, *radii)


def _area(face):
    return abs(geometry._surface_data(face)[0])


def _state(face, point):
    return BRepClass_FaceClassifier(face, point, 1e-7).State()


def _solid_state(shape, point):
    return BRepClass3d_SolidClassifier(shape, point, 1e-7).State()


def _face(wire, plan):
    if not wire.Closed():
        return None
    maker = BRepBuilderAPI_MakeFace(plan.plane(plan.sample), wire, True)
    if maker.IsDone() and BRepCheck_Analyzer(maker.Face()).IsValid():
        return maker.Face()
    return None


def _edge_samples(edge):
    curve = BRepAdaptor_Curve(edge)
    for fraction in (0.5, 0.25, 0.75):
        pt, tangent = gp_Pnt(), gp_Vec()
        curve.D1(curve.FirstParameter() + fraction * (curve.LastParameter() - curve.FirstParameter()),
                 pt, tangent)
        yield pt, tangent


def _probes(face, plan, distance):
    # The tangent sign depends on the curve parametrization. Classify both sides.
    for item in _parts(BRepTools.OuterWire_s(face), TopAbs_EDGE):
        for pt, tangent in _edge_samples(TopoDS.Edge_s(item)):
            normal = tangent.Crossed(plan.vector(1))
            if normal.Magnitude() < 1e-12:
                continue
            for sign in (-1, 1):
                delta = normal.Normalized().Multiplied(sign * distance)
                inside, outside = pt.Translated(delta), pt.Translated(delta.Reversed())
                if _state(face, inside) == TopAbs_IN and _state(face, outside) == TopAbs_OUT:
                    yield inside, outside


def _matches(bounds, box, idx):
    axes = [i for i in range(3) if i != idx]
    return (all(box[i] - 0.5 <= bounds[i] and bounds[i+3] <= box[i+3] + 0.5 for i in axes)
            or math.prod(max(0, min(bounds[i+3], box[i+3]) - max(bounds[i], box[i]))
                         for i in axes) > 0.9 * math.prod(bounds[i+3] - bounds[i] for i in axes))


def _section(raw, plan):
    bounds = _bounds(raw)
    size = math.hypot(*[max(abs(bounds[i]), abs(bounds[i+3])) for i in range(3)]) + 20
    plane = BRepBuilderAPI_MakeFace(plan.plane(plan.sample), -size, size, -size, size).Face()
    section = BRepAlgoAPI_Section(raw, plane)
    if not section.IsDone():
        raise PocketWallInsetError("Section failed")
    edges, wires = TopTools_HSequenceOfShape(), TopTools_HSequenceOfShape()
    for edge in _parts(section.Shape(), TopAbs_EDGE):
        edges.Append(edge)
    ShapeAnalysis_FreeBounds.ConnectEdgesToWires_s(edges, 1e-3, False, wires)
    matches = [[] for _ in plan.boxes]
    classifier = BRepClass3d_SolidClassifier(raw)
    for n in range(1, wires.Length() + 1):
        wire = TopoDS.Wire_s(wires.Value(n))
        bounds = _bounds(wire)
        indices = [i for i, box in enumerate(plan.boxes) if _matches(bounds, box, plan.idx)]
        if not indices:
            continue
        face = _face(wire, plan)
        if face is None:
            continue
        for inside, outside in _probes(face, plan, min(0.01, plan.inset / 4)):
            classifier.Perform(inside, 1e-7)
            if classifier.State() != TopAbs_OUT:
                continue
            classifier.Perform(outside, 1e-7)
            if classifier.State() == TopAbs_IN:
                for i in indices:
                    matches[i].append(face)
                break
    if any(len(group) != 1 for group in matches):
        raise PocketWallInsetError("Expected exactly one cavity per box")
    faces = [group[0] for group in matches]
    if len(set(map(id, faces))) != len(faces):
        raise PocketWallInsetError("Duplicate pocket selection")
    return faces


def _offset(face, plan, distance, inward):
    area = _area(face)
    for sign in (-1, 1) if inward else (1, -1):
        try:
            offset = BRepOffsetAPI_MakeOffset(face, GeomAbs_Arc, False)
            offset.Perform(sign * distance)
            if not offset.IsDone():
                continue
            wires = list(_parts(offset.Shape(), TopAbs_WIRE))
            if len(wires) != 1:
                continue
            result = _face(TopoDS.Wire_s(wires[0]), plan)
            if result is None:
                continue
            size = _area(result)
            if not (0 < size < area if inward else size > area):
                continue
            common = BRepAlgoAPI_Common(face, result)
            if common.IsDone() and abs(_area(common.Shape()) - min(area, size)) < 1e-5:
                return result
        except RuntimeError:
            continue
    raise PocketWallInsetError("Cannot create a single nested pocket offset")


def _floor(raw, face, plan):
    idx, direction = plan.idx, plan.direction
    footprint = _bounds(face)
    candidates = []
    for item in _parts(raw, TopAbs_FACE):
        floor = TopoDS.Face_s(item)
        surf = BRepAdaptor_Surface(floor)
        if surf.GetType() != GeomAbs_Plane:
            continue
        plane = surf.Plane()
        dot = plane.Axis().Direction().Coord()[idx]
        if dot * direction * (-1 if floor.Orientation() == TopAbs_REVERSED else 1) <= 0.7:
            continue
        bounds = _bounds(floor)
        if any(bounds[i] >= footprint[i+3] or bounds[i+3] <= footprint[i]
               for i in range(3) if i != idx):
            continue
        depth = direction * (plan.mouth - bounds[idx if direction > 0 else idx+3])
        if depth > direction * (plan.mouth - plan.sample) + 1e-5:
            candidates.append((floor, plane, dot, depth))
    # Confirm actual footprint overlap on trimmed faces, including concave floors.
    if not candidates:
        raise PocketWallInsetError("No planar face behind sample slice")
    for n in (5, 13, 31):
        order = sorted(range(n), key=lambda k: abs(k - n // 2))
        for a in order:
            for b in order:
                fractions = iter(((a + 0.5) / n, (b + 0.5) / n))
                pt = gp_Pnt(*(plan.sample if i == idx else footprint[i] +
                              next(fractions) * (footprint[i+3] - footprint[i]) for i in range(3)))
                if _state(face, pt) != TopAbs_IN or _solid_state(raw, pt) != TopAbs_OUT:
                    continue
                hits = []
                for floor, plane, dot, depth in candidates:
                    shift = gp_Vec(pt, plane.Location()).Dot(gp_Vec(plane.Axis().Direction())) / dot
                    if shift * direction < -1e-5 and _state(floor, pt.Translated(plan.vector(shift))) == TopAbs_IN:
                        hits.append((abs(shift), plane, depth))
                if hits:
                    _, plane, depth = min(hits, key=lambda hit: hit[0])
                    return plane, depth, pt
    raise PocketWallInsetError("No matching blind pocket floor")


def _check_opening(raw, plan, point):
    # A face at the requested elevation elsewhere on a stepped part is insufficient.
    mouth = point.Translated(plan.vector(plan.mouth - plan.sample))
    if _solid_state(raw, mouth) == TopAbs_OUT:
        for face, pos in geometry._planes(raw, plan.idx, plan.direction):
            if abs(pos - plan.mouth) > 1e-4:
                continue
            outer = BRepTools.OuterWire_s(face)
            for item in _parts(face, TopAbs_WIRE):
                if not item.IsSame(outer):
                    opening = BRepBuilderAPI_MakeFace(plan.plane(plan.mouth),
                                                      TopoDS.Wire_s(item), True)
                    if opening.IsDone() and _state(opening.Face(), mouth) == TopAbs_IN:
                        return
    raise PocketWallInsetError("Pocket does not open on requested mouth face")


def _prism(face, plan, start, depth):
    move = gp_Trsf()
    move.SetTranslation(plan.vector(start - plan.sample))
    base = face.Moved(TopLoc_Location(move))
    return BRepPrimAPI_MakePrism(base, plan.vector(-plan.direction * depth)).Shape()


def _shapes(items):
    result = TopTools_ListOfShape()
    for item in items:
        result.Append(item)
    return result


def _boolean(kind, base, tools, point=None):
    for fuzzy in (0, 1e-4):
        try:
            op = kind()
            op.SetArguments(_shapes([base]))
            op.SetTools(_shapes(tools))
            op.SetNonDestructive(True)
            op.SetFuzzyValue(fuzzy)
            op.Build()
            if not op.IsDone():
                continue
            shape = op.Shape()
            solids = list(_parts(shape, TopAbs_SOLID))
            if point is not None:
                selected = [s for s in solids if _solid_state(s, point) == TopAbs_IN]
                if len(selected) == 1 and _valid(selected[0]):
                    return selected[0]
            elif solids and _valid(shape):
                return shape
        except RuntimeError:
            continue
    raise PocketWallInsetError(f"{kind.__name__} failed or gave ambiguous solids")


@dataclass
class _Pocket:
    box: tuple
    original: object
    inner: object
    floor: gp_Pln
    liner: object
    empty_probe: gp_Pnt
    liner_probe: gp_Pnt


def _build(raw, plan, box, face):
    inner = _offset(face, plan, plan.inset, True)
    padded = _offset(face, plan, plan.pad, False)
    floor, depth, point = _floor(raw, face, plan)
    _check_opening(raw, plan, point)
    outer = _prism(padded, plan, plan.mouth, depth + 5)
    bounds = _bounds(outer)
    size = 200 + math.hypot(*(max(abs(bounds[i] - x), abs(bounds[i+3] - x))
                              for i, x in enumerate(floor.Location().Coord())))
    tool = BRepBuilderAPI_MakeFace(floor, -size, size, -size, size).Face()
    clipped = _boolean(BRepAlgoAPI_Splitter, outer, [tool], point)
    cavity = _boolean(BRepAlgoAPI_Cut, clipped, [raw], point)
    core = _prism(inner, plan, plan.mouth + plan.direction, depth + 11)
    liner = _boolean(BRepAlgoAPI_Cut, cavity, [core])
    empty = next((p for p, _ in _probes(inner, plan, min(0.05, plan.inset / 4))
                  if _solid_state(cavity, p) == TopAbs_IN), None)
    filled = next((p for p, _ in _probes(face, plan, plan.inset / 2)
                   if _solid_state(liner, p) == TopAbs_IN), None)
    if empty is None or filled is None:
        raise PocketWallInsetError("Missing cavity or liner probe")
    return _Pocket(box, face, inner, floor, liner, empty, filled)


def _rim_edges(shape, plan, pocket, mouth):
    plane = plan.plane(plan.mouth) if mouth else pocket.floor
    ancestors = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(shape, TopAbs_EDGE, TopAbs_FACE, ancestors)
    for index in range(1, ancestors.Extent() + 1):
        edge = TopoDS.Edge_s(ancestors.FindKey(index))
        bounds = _bounds(edge)
        if any(bounds[i] < pocket.box[i] + 0.5 or bounds[i+3] > pocket.box[i+3] - 0.5
               for i in range(3) if i != plan.idx):
            continue
        if bounds[plan.idx] < pocket.box[plan.idx] - 0.05 or bounds[plan.idx+3] > pocket.box[plan.idx+3] + 0.05:
            continue
        samples = [pt for pt, _ in _edge_samples(edge)]
        if any(plane.Distance(pt) > 0.05 or
               _state(pocket.inner, pt.Translated(plan.vector(plan.sample - pt.Coord()[plan.idx]))) != TopAbs_ON
               for pt in samples):
            continue
        faces = [TopoDS.Face_s(f) for f in ancestors.FindFromIndex(index)]
        if len(faces) != 2:
            continue
        for cap, wall in (faces, faces[::-1]):
            surf = BRepAdaptor_Surface(cap)
            if (surf.GetType() == GeomAbs_Plane and
                    surf.Plane().Axis().Direction().IsParallel(plane.Axis().Direction(), 1e-6)
                    and _bounds(wall)[plan.idx] < plan.sample < _bounds(wall)[plan.idx+3]):
                yield edge
                break


def _round(shape, plan, pockets, mouth, radius):
    try:
        fillet = BRepFilletAPI_MakeFillet(shape)
        for pocket in pockets:
            edges = list(_rim_edges(shape, plan, pocket, mouth))
            if not edges:
                return None
            for edge in edges:
                fillet.Add(radius, edge)
        fillet.Build()
        if fillet.IsDone() and _valid(fillet.Shape()):
            return fillet.Shape()
    except RuntimeError:
        pass
    return None


def _restore(shape, plan, pockets, mouth):
    radius = plan.mouth_radius if mouth else plan.floor_radius
    if radius is None:
        return shape, [False] * len(pockets)
    if mouth:
        candidate = _round(shape, plan, pockets, True, radius)
        if candidate is not None:
            return candidate, [True] * len(pockets)
    results = []
    for pocket in pockets:
        candidate = _round(shape, plan, [pocket], mouth, radius)
        results.append(candidate is not None)
        if candidate is not None:
            shape = candidate
    return shape, results


def _exterior(shape, plan):
    pad = max(plan.pad + 1, 2.5)
    for item in _parts(shape, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        bounds = _bounds(face)
        if all(any(bounds[i+3] < box[i] - pad or bounds[i] > box[i+3] + pad
                   for i in range(3)) for box in plan.boxes):
            yield int(BRepAdaptor_Surface(face).GetType()), _area(face), bounds


def _verify(raw, result, after, plan, pockets):
    if not _valid(after) or not all(abs(v) < 1e7 for v in _bounds(after)):
        raise PocketWallInsetMismatch("Invalid STEP solid or bounds")
    reports = []
    for pocket, measured in zip(pockets, _section(after, plan)):
        target, actual = _area(pocket.inner), _area(measured)
        if not math.isfinite(actual) or abs(actual - target) > max(1, 0.005 * target):
            raise PocketWallInsetMismatch("Unexpected inset section area")
        if (_solid_state(after, pocket.empty_probe) != TopAbs_OUT
                or _solid_state(after, pocket.liner_probe) != TopAbs_IN):
            raise PocketWallInsetMismatch("Cavity or liner probe failed")
        reports.append({"originalAreaMm2": _area(pocket.original), "targetAreaMm2": target,
                        "measuredAreaMm2": actual, "floorPlane": pocket.floor.Coefficients()})
    before, candidate = geometry._volume(raw), geometry._volume(after)
    pre, post = geometry._volume(result) - before, candidate - before
    if pre <= 0:
        raise PocketWallInsetMismatch("Expected positive liner volume")
    reference = sorted(_exterior(raw, plan))
    remaining = sorted(_exterior(after, plan))
    drift = 0.0
    if (abs(post - pre) > max(0.05, 5e-4 * pre)
            or not geometry._match_exterior(reference, remaining)):
        with TemporaryDirectory() as tmp:
            noop = Path(tmp) / "noop.step"
            export_step(Compound.cast(raw), noop)
            baseline = import_step(noop).wrapped
        drift = geometry._volume(baseline) - before
        if abs(post - drift - pre) > max(0.5, 1e-3 * pre):
            raise PocketWallInsetMismatch("STEP volume drift exceeds tolerance")
        reference = sorted(_exterior(baseline, plan))
        if not geometry._match_exterior(reference, remaining):
            raise PocketWallInsetMismatch("Exterior face changed or missing")
    return {
        "pockets": reports, "expectedVolumeDeltaMm3": pre, "measuredVolumeDelta": post,
        "sourceVolumeMm3": before, "candidateVolumeMm3": candidate,
        "exteriorFacesPreserved": len(reference), "noopRoundtripDriftMm3": drift,
        "outsideChangeMm3": 0.0,
    }


def execute(source, shape, folder, structured, mark) -> dict:
    plan = _parameters(structured)
    raw = shape.wrapped
    try:
        mark("pocket_section")
        faces = _section(raw, plan)
        mark("pocket_liners")
        pockets = [_build(raw, plan, box, face) for box, face in zip(plan.boxes, faces)]
        mark("pocket_fuse")
        result = _boolean(BRepAlgoAPI_Fuse, raw, [p.liner for p in pockets])
        mark("pocket_fillets")
        result, mouths = _restore(result, plan, pockets, True)
        result, floors = _restore(result, plan, pockets, False)
    except RuntimeError as exc:
        raise PocketWallInsetError("Kernel failed to inset pocket walls") from exc

    output = folder / "candidate.step"
    try:
        if not _valid(result):
            raise PocketWallInsetMismatch("Invalid inset solid")
        mark("pocket_export")
        export_step(Compound.cast(result), output)
        mark("pocket_readback")
        report = _verify(raw, result, import_step(output).wrapped, plan, pockets)
    except Exception as exc:
        output.unlink(missing_ok=True)
        if isinstance(exc, PocketWallInsetMismatch):
            raise
        raise PocketWallInsetMismatch("STEP verification failed") from exc
    return {
        "operation": "insetBlindPocketWalls", "axis": "XYZ"[plan.idx],
        "mouthPlaneMm": plan.mouth, "mouthNormalDirection": plan.direction,
        "sampleSliceMm": plan.sample, "insetMm": plan.inset, "wallPadMm": plan.pad,
        "pocketCount": len(pockets), "mouthFilletApplied": all(mouths),
        "floorFilletApplied": all(floors), "mouthFilletResults": mouths,
        "floorFilletResults": floors, **report, "structuredPlan": structured,
        "verification": "pocket-section-area-probes-volume-exterior-faces-and-closed-solid-step-readback",
    }
