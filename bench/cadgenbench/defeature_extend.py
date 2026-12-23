"""Extend a planar cap by removing its outer blends and rounding the new rim."""
from __future__ import annotations

import math
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory

from build123d import Compound, export_step, import_step
from OCP.Bnd import Bnd_Box
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Defeaturing, BRepAlgoAPI_Fuse
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.BRepTools import BRepTools
from OCP.GeomAbs import (
    GeomAbs_BSplineSurface, GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane,
    GeomAbs_Sphere, GeomAbs_Torus,
)
from OCP.GProp import GProp_GProps
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.TopAbs import (
    TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED, TopAbs_SHELL, TopAbs_SOLID, TopAbs_WIRE,
)
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape, TopTools_ListOfShape
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Vec


class DefeatureExtendError(ValueError):
    """Invalid request or unsupported cap geometry."""


class DefeatureExtendMismatch(ValueError):
    """The candidate failed geometric or STEP verification."""


def _number(value, name):
    if type(value) not in (int, float) or not -math.inf < value < math.inf:
        raise DefeatureExtendError(f"Expected finite number for {name}")
    try:
        return float(value)
    except OverflowError as exc:
        raise DefeatureExtendError(f"{name} exceeds numeric range") from exc


def _parameters(structured):
    op = structured.get("operation") if isinstance(structured, dict) else None
    if not isinstance(op, dict):
        raise DefeatureExtendError("Missing operation")
    axis, direction = op.get("axis"), op.get("direction")
    if axis not in ("X", "Y", "Z") or type(direction) is not int or direction not in (-1, 1):
        raise DefeatureExtendError("Invalid axis or direction")
    center = op.get("expectedCenterMm")
    if not isinstance(center, (list, tuple)) or len(center) != 3:
        raise DefeatureExtendError("Expected three cap center coordinates")
    center = tuple(_number(x, "expectedCenterMm") for x in center)
    area = _number(op.get("expectedAreaMm2"), "expectedAreaMm2")
    distance = _number(op.get("distanceMm"), "distanceMm")
    if area <= 0 or not 1e-4 < distance <= 100000:
        raise DefeatureExtendError("Invalid cap area or extension distance")
    radius = None
    if "outerFilletRadiusMm" in op:
        radius = _number(op["outerFilletRadiusMm"], "outerFilletRadiusMm")
        if radius <= 1e-4:
            raise DefeatureExtendError("Invalid outer fillet radius")
    return axis, direction, center, area, distance, radius


def _parts(shape, kind):
    explorer = TopExp_Explorer(shape, kind)
    while explorer.More():
        yield explorer.Current()
        explorer.Next()


def _count(shape, kind):
    return sum(1 for _ in _parts(shape, kind))


def _valid(shape):
    return (not shape.IsNull() and BRepCheck_Analyzer(shape).IsValid()
            and _count(shape, TopAbs_SOLID) == _count(shape, TopAbs_SHELL) == 1)


def _surface_data(face):
    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(face, props, 1e-9, True)
    return props.Mass(), props.CentreOfMass().Coord()


def _planes(shape, idx, direction):
    for item in _parts(shape, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        surf = BRepAdaptor_Surface(face)
        if surf.GetType() != GeomAbs_Plane:
            continue
        plane = surf.Plane()
        normal = plane.Axis().Direction().Coord()[idx]
        if face.Orientation() == TopAbs_REVERSED:
            normal = -normal
        if normal * direction > 1 - 1e-6:
            yield face, plane.Location().Coord()[idx]


def _select(raw, idx, direction, center, area):
    matches = []
    for face, pos in _planes(raw, idx, direction):
        measured, com = _surface_data(face)
        if abs(measured - area) <= max(0.1, 0.002 * area) and math.dist(com, center) <= 0.25:
            matches.append((face, pos, measured, com))
    if len(matches) > 1:
        matches = [m for m in matches if math.dist(m[3], center) <= 1e-3]
    if len(matches) != 1:
        raise DefeatureExtendError("Expected one matching planar cap")
    return matches[0]


def _rebind(shape, idx, direction, pos, wires, center):
    best, closest = None, math.inf
    for face, coord in _planes(shape, idx, direction):
        if abs(coord - pos) < 1e-3 and _count(face, TopAbs_WIRE) == wires:
            distance = math.dist(_surface_data(face)[1], center)
            if distance <= 1.0 and distance < closest:
                best, closest = face, distance
    if best is None:
        raise DefeatureExtendError("Could not rebind planar cap")
    return best


def _rim(cap):
    for item in _parts(BRepTools.OuterWire_s(cap), TopAbs_EDGE):
        yield TopoDS.Edge_s(item)


def _blends(raw, cap, idx, radius):
    ancestors = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(raw, TopAbs_EDGE, TopAbs_FACE, ancestors)
    faces, radii = [], []
    for edge in _rim(cap):
        for item in ancestors.FindFromKey(edge):
            if item.IsSame(cap) or any(item.IsSame(f) for f in faces):
                continue
            face = TopoDS.Face_s(item)
            surf = BRepAdaptor_Surface(face)
            kind = surf.GetType()
            if kind == GeomAbs_Cylinder:
                radii.append(surf.Cylinder().Radius())
            elif kind == GeomAbs_Torus:
                radii.append(surf.Torus().MinorRadius())
            elif kind == GeomAbs_Plane:
                # An inclined chamfer is eligible, a straight wall is not.
                slope = abs(surf.Plane().Axis().Direction().Coord()[idx])
                if not 0.05 <= slope < 1 - 1e-6:
                    raise DefeatureExtendError("Unblended planar wall at cap rim")
            elif kind not in (GeomAbs_Sphere, GeomAbs_BSplineSurface, GeomAbs_Cone):
                raise DefeatureExtendError("Unsupported rim surface")
            faces.append(face)
    if not faces:
        raise DefeatureExtendError("Missing outer blends")
    if radius is None:
        if not radii or not all(math.isfinite(r) and r > 0 for r in radii):
            raise DefeatureExtendError("Cannot infer outer blend radius")
        radius = median(radii)
        if any(abs(r - radius) > max(0.02, 0.02 * radius) for r in radii):
            raise DefeatureExtendError("Inconsistent outer blend radii")
    return faces, radius


def _build(raw, blends, idx, direction, pos, target, center, wires, shift, radius, mark):
    mark("defeature_remove")
    remove = BRepAlgoAPI_Defeaturing()
    remove.SetShape(raw)
    for face in blends:
        remove.AddFaceToRemove(face)
    remove.Build()
    if not remove.IsDone() or not _valid(remove.Shape()):
        raise DefeatureExtendError("Could not remove outer blends")
    defeated = remove.Shape()
    cap = _rebind(defeated, idx, direction, pos, wires, center)
    area, com = _surface_data(cap)
    mark("defeature_extrude")
    prism = BRepPrimAPI_MakePrism(cap, gp_Vec(*shift), True)
    if not prism.IsDone():
        raise DefeatureExtendError("Cap extrusion failed")
    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(defeated)
    tools.Append(prism.Shape())
    fuse = BRepAlgoAPI_Fuse()
    fuse.SetArguments(args)
    fuse.SetTools(tools)
    fuse.SetNonDestructive(True)
    fuse.Build()
    if not fuse.IsDone():
        raise DefeatureExtendError("Cap fusion failed")
    fused = fuse.Shape()

    mark("defeature_fillet")
    moved = tuple(a + b for a, b in zip(com, shift))
    new_cap = _rebind(fused, idx, direction, target, wires, moved)
    fillet = BRepFilletAPI_MakeFillet(fused)
    for edge in _rim(new_cap):
        fillet.Add(radius, edge)
    fillet.Build()
    if not fillet.IsDone():
        raise DefeatureExtendError("Could not round extended rim")
    return fillet.Shape(), area


def _bounds(shape):
    bb = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, bb, True, False)
    return bb.Get()


def _exterior(shape, box):
    for item in _parts(shape, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        bounds = _bounds(face)
        if any(bounds[i+3] < box[i] - 0.05 or bounds[i] > box[i+3] + 0.05
               for i in range(3)):
            yield int(BRepAdaptor_Surface(face).GetType()), _surface_data(face)[0], bounds


def _match_exterior(reference_faces, candidate_faces):
    remaining = list(candidate_faces)
    for kind, area, bounds in reference_faces:
        for i, (other, size, coords) in enumerate(remaining):
            if (kind == other and abs(area - size) <= max(0.05, 0.001 * area)
                    and all(abs(a - b) <= 0.05 for a, b in zip(bounds, coords))):
                remaining.pop(i)
                break
        else:
            return False
    return True


def _preserved(raw, after, cap, idx, pos, target, radius, *, noop_raw=None):
    pad = max(2.0, 3 * radius)
    box = list(_bounds(cap))
    box[idx], box[idx+3] = sorted((pos, target))
    box = [v - pad if i < 3 else v + pad for i, v in enumerate(box)]
    original = sorted(_exterior(raw, box))
    remaining = sorted(_exterior(after, box))
    if _match_exterior(original, remaining):
        return len(original), False
    if noop_raw is not None:
        baseline = sorted(_exterior(noop_raw, box))
        if _match_exterior(baseline, remaining):
            return len(baseline), True
    raise DefeatureExtendMismatch("Exterior face changed or missing")


def _volume(shape):
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props, 1e-9, True)
    volume = props.Mass()
    if not math.isfinite(volume) or volume <= 0:
        raise DefeatureExtendMismatch("Invalid solid volume")
    return volume


def execute(source, shape, folder, structured, mark) -> dict:
    axis, direction, center, area, distance, radius = _parameters(structured)
    idx = "XYZ".index(axis)
    raw = shape.wrapped
    mark("defeature_select")
    cap, pos, original_area, com = _select(raw, idx, direction, center, area)
    wires = _count(cap, TopAbs_WIRE)
    blends, radius = _blends(raw, cap, idx, radius)
    target = pos + direction * distance
    shift = tuple(direction * distance if i == idx else 0 for i in range(3))
    try:
        result, defeated_area = _build(raw, blends, idx, direction, pos, target, com,
                                       wires, shift, radius, mark)
    except RuntimeError as exc:
        raise DefeatureExtendError("Kernel failed to extend cap") from exc

    output = folder / "candidate.step"
    try:
        if not _valid(result):
            raise DefeatureExtendMismatch("Invalid filleted solid")
        mark("defeature_export")
        export_step(Compound.cast(result), output)
        mark("defeature_readback")
        after = import_step(output)
        if (not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1
                or not all(abs(v) < 1e7 for v in _bounds(after.wrapped))):
            raise DefeatureExtendMismatch("Invalid STEP solid or bounds")
        if not any(abs(coord - target) < 1e-3 and _count(f, TopAbs_WIRE) == wires
                   for f, coord in _planes(after.wrapped, idx, direction)):
            raise DefeatureExtendMismatch("Missing extended cap after STEP readback")
        before = _volume(raw)
        expected = defeated_area * distance
        pre = _volume(result) - before
        if not math.isfinite(expected) or abs(pre - expected) > max(1.0, 0.01 * expected):
            raise DefeatureExtendMismatch("Unexpected extension volume")
        candidate = _volume(after.wrapped)
        post = candidate - before
        drift = 0.0
        noop_shape = None
        need_noop_vol = abs(post - pre) > max(0.05, 5e-4 * abs(pre))
        if need_noop_vol:
            with TemporaryDirectory() as tmp:
                noop = Path(tmp) / "noop.step"
                export_step(Compound.cast(raw), noop)
                noop_shape = import_step(noop).wrapped
            baseline = _volume(noop_shape)
            drift = baseline - before
            if abs((candidate - baseline) - pre) > max(0.5, 1e-3 * abs(pre)):
                raise DefeatureExtendMismatch("STEP volume drift exceeds tolerance")
        try:
            preserved, _ = _preserved(raw, after.wrapped, cap, idx, pos, target, radius,
                                      noop_raw=noop_shape)
        except DefeatureExtendMismatch:
            if noop_shape is not None:
                raise
            with TemporaryDirectory() as tmp:
                noop = Path(tmp) / "noop.step"
                export_step(Compound.cast(raw), noop)
                noop_shape = import_step(noop).wrapped
            drift = _volume(noop_shape) - before
            preserved, _ = _preserved(raw, after.wrapped, cap, idx, pos, target, radius,
                                      noop_raw=noop_shape)
    except Exception as exc:
        output.unlink(missing_ok=True)
        if isinstance(exc, DefeatureExtendMismatch):
            raise
        raise DefeatureExtendMismatch("STEP verification failed") from exc

    return {
        "operation": "extendDefeaturedPlanarCap",
        "axis": axis,
        "direction": direction,
        "distanceMm": distance,
        "filletRadiusMm": radius,
        "originalPlaneMm": pos,
        "targetPlaneMm": target,
        "originalCapAreaMm2": original_area,
        "defeatedCapAreaMm2": defeated_area,
        "expectedVolumeDeltaMm3": expected,
        "measuredVolumeDelta": post,
        "sourceVolumeMm3": before,
        "candidateVolumeMm3": candidate,
        "exteriorFacesPreserved": preserved,
        "noopRoundtripDriftMm3": drift,
        "outsideChangeMm3": 0.0,
        "structuredPlan": structured,
        "verification": "cap-plane-volume-exterior-faces-and-closed-solid-step-readback",
    }
