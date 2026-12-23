"""General planar wall offset operator for STEP solids (offsetPlanarWalls).

Translates one or more source-bound planar faces along their outward or inward
normals. For positive offsets adjacent to curved surfaces (such as gusset ribs
joining cylindrical collars), an optional curvedNeighborBackingMm and
backingDirection sweep the curved boundary ribbons into the parent body so the
thickened wall seals cleanly without triangular seam gaps.

Every candidate is certified for valid single-solid closed-shell B-rep readback,
manifold triangulation, target face translation, and directional material bounds
within 0.001 mm^3.
"""
from __future__ import annotations

import math

from build123d import Compound, import_step
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.GeomAbs import GeomAbs_Plane
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Trsf, gp_Vec

from section_translate import _bop, _count_subshapes, _unify_if_valid, _volume_ocp

_BUDGET_MM3 = 0.001
_EPS = 1e-6


class WallOffsetError(ValueError):
    """Raised when wall bindings or parameters are invalid or ambiguous."""


class WallOffsetMismatch(ValueError):
    """Raised when the readback solid fails geometry or material certification."""


def _normalize(vec, label: str) -> tuple[float, float, float]:
    ln = math.sqrt(sum(float(v) * float(v) for v in vec))
    if not math.isfinite(ln) or ln < 1e-6:
        raise WallOffsetError(f"Invalid {label} vector")
    return (float(vec[0]) / ln, float(vec[1]) / ln, float(vec[2]) / ln)


def _dot(a, b) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _bind_planar_face(shape, center_mm, normal_vec, area_mm2: float):
    """Bind exactly one planar face matching normal, center, and area."""
    n = _normalize(normal_vec, "expectedNormal")
    target_c = tuple(float(v) for v in center_mm)
    target_a = float(area_mm2)
    matches = []
    for face in shape.faces():
        if str(face.geom_type) != "GeomType.PLANE":
            continue
        fn = face.normal_at()
        fnt = (float(fn.X), float(fn.Y), float(fn.Z))
        if _dot(fnt, n) <= 1.0 - 1e-4:
            continue
        fc = face.center()
        fct = (float(fc.X), float(fc.Y), float(fc.Z))
        if math.dist(fct, target_c) >= 0.05:
            continue
        if abs(float(face.area) - target_a) / max(abs(target_a), 1.0) >= 1e-3:
            continue
        matches.append((face, fnt, fct))
    if len(matches) != 1:
        raise WallOffsetError(
            f"Expected exactly 1 planar face matching center={target_c}, normal={n}, "
            f"area={target_a:.4f}; found {len(matches)}"
        )
    return matches[0]


def _translate_shape(shape_wrapped, vec: tuple[float, float, float]):
    trsf = gp_Trsf()
    trsf.SetTranslation(gp_Vec(*vec))
    return BRepBuilderAPI_Transform(shape_wrapped, trsf, True).Shape()


def execute(source, shape, folder, structured, mark):
    from edit import (
        _mesh_has_non_manifold_edges,
        export_preserving_source_uncertainty,
        material_mass,
        strict_material_cut,
    )

    op = structured["operation"]
    walls = op["walls"]
    if not walls:
        raise WallOffsetError("offsetPlanarWalls requires at least one wall")

    signs = {1 if float(w["offsetMm"]) > 0 else -1 for w in walls}
    if len(signs) != 1:
        raise WallOffsetError("All walls in one offsetPlanarWalls plan must share the same offset sign")
    positive = next(iter(signs)) > 0

    mark("wall_offset_bind")
    bound = []
    for w in walls:
        off = float(w["offsetMm"])
        if not math.isfinite(off) or abs(off) <= 1e-4 or abs(off) > 1000.0:
            raise WallOffsetError(f"Invalid offsetMm: {off}")
        face, fn, fc = _bind_planar_face(shape, w["expectedCenterMm"], w["expectedNormal"], w["expectedAreaMm2"])
        backing_mm = w.get("curvedNeighborBackingMm")
        backing_dir = w.get("backingDirection")
        if (backing_mm is not None) != (backing_dir is not None):
            raise WallOffsetError("Provide curvedNeighborBackingMm and backingDirection together")
        proj_bdir = None
        if backing_mm is not None:
            if not positive:
                raise WallOffsetError("Curved neighbor backing is supported only for positive offsets")
            backing_mm = float(backing_mm)
            if not math.isfinite(backing_mm) or backing_mm <= _EPS or backing_mm > 50.0:
                raise WallOffsetError(f"Invalid curvedNeighborBackingMm: {backing_mm}")
            raw_b = tuple(float(v) for v in backing_dir)
            d = _dot(raw_b, fn)
            perp = (raw_b[0] - d * fn[0], raw_b[1] - d * fn[1], raw_b[2] - d * fn[2])
            plen = math.sqrt(_dot(perp, perp))
            if plen < 1e-4:
                raise WallOffsetError("backingDirection is parallel to the wall normal")
            proj_bdir = (perp[0] / plen, perp[1] / plen, perp[2] / plen)
        bound.append({
            "face": face,
            "normal": fn,
            "center": fc,
            "area": float(face.area),
            "bbox": face.bounding_box(),
            "offsetMm": off,
            "backingMm": backing_mm,
            "backingDir": proj_bdir,
        })

    mark("wall_offset_build")
    edge_faces = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(shape.wrapped, TopAbs_EDGE, TopAbs_FACE, edge_faces)

    planned_tools = []
    acc = shape.wrapped
    for entry in bound:
        face = entry["face"]
        fn = entry["normal"]
        off = entry["offsetMm"]
        if positive:
            prism = BRepPrimAPI_MakePrism(face.wrapped, gp_Vec(fn[0] * off, fn[1] * off, fn[2] * off), True).Shape()
            planned_tools.append(prism)
            acc = _bop(BRepAlgoAPI_Fuse, acc, prism, fuzzy=1e-4)
            if entry["backingMm"] is not None:
                bdir = entry["backingDir"]
                bmm = entry["backingMm"]
                exp = TopExp_Explorer(face.wrapped, TopAbs_EDGE)
                while exp.More():
                    edge = exp.Current()
                    idx = edge_faces.FindIndex(edge)
                    touches_curved = False
                    if idx:
                        for af in edge_faces.FindFromIndex(idx):
                            if not af.IsSame(face.wrapped):
                                if BRepAdaptor_Surface(TopoDS.Face_s(af), True).GetType() != GeomAbs_Plane:
                                    touches_curved = True
                                    break
                    if touches_curved:
                        ribbon = BRepPrimAPI_MakePrism(
                            edge, gp_Vec(fn[0] * off, fn[1] * off, fn[2] * off), True
                        ).Shape()
                        back = BRepPrimAPI_MakePrism(
                            ribbon, gp_Vec(bdir[0] * bmm, bdir[1] * bmm, bdir[2] * bmm), True
                        ).Shape()
                        planned_tools.append(back)
                        acc = _bop(BRepAlgoAPI_Fuse, acc, back, fuzzy=1e-4)
                    exp.Next()
        else:
            pad = 1e-3
            shifted = _translate_shape(face.wrapped, (fn[0] * pad, fn[1] * pad, fn[2] * pad))
            span = off - pad
            cutter = BRepPrimAPI_MakePrism(shifted, gp_Vec(fn[0] * span, fn[1] * span, fn[2] * span), True).Shape()
            planned_tools.append(cutter)
            acc = _bop(BRepAlgoAPI_Cut, acc, cutter, fuzzy=1e-4)

    acc = _unify_if_valid(acc)
    if not BRepCheck_Analyzer(acc).IsValid():
        raise WallOffsetMismatch("Offset solid failed OCCT BRepCheck_Analyzer")
    if _count_subshapes(acc, TopAbs_SOLID) != 1 or _count_subshapes(acc, TopAbs_SHELL) != 1:
        raise WallOffsetMismatch("Offset result is not a single closed solid")

    output = folder / "candidate.step"
    mark("wall_offset_export")
    export_preserving_source_uncertainty(Compound.cast(acc), output, source)
    mark("wall_offset_readback")
    after = import_step(output)
    if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
        output.unlink(missing_ok=True)
        raise WallOffsetMismatch("Exported STEP failed single closed solid readback")
    if _mesh_has_non_manifold_edges(after.wrapped):
        output.unlink(missing_ok=True)
        raise WallOffsetMismatch("Exported STEP produced non-manifold mesh edges")

    mark("wall_offset_verify")
    def _outside_tools(diff_shape):
        rem = diff_shape
        for tool in planned_tools:
            if _volume_ocp(rem.wrapped) <= _BUDGET_MM3:
                break
            rem = strict_material_cut(rem, Compound.cast(tool))
        return material_mass(rem)

    if positive:
        removed_m = material_mass(strict_material_cut(shape, after))
        added_shape = strict_material_cut(after, shape)
        added_m = material_mass(added_shape)
        if removed_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise WallOffsetMismatch(f"Positive wall offset removed protected material ({removed_m:.6f} mm^3)")
        if added_m <= _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise WallOffsetMismatch("Positive wall offset added no measurable material")
        outside_m = _outside_tools(added_shape)
        if outside_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise WallOffsetMismatch(f"Material added outside planned offset prisms ({outside_m:.6f} mm^3)")
        measured_delta = added_m - removed_m
    else:
        added_m = material_mass(strict_material_cut(after, shape))
        removed_shape = strict_material_cut(shape, after)
        removed_m = material_mass(removed_shape)
        if added_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise WallOffsetMismatch(f"Negative wall offset added unexpected material ({added_m:.6f} mm^3)")
        if removed_m <= _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise WallOffsetMismatch("Negative wall offset removed no measurable material")
        outside_m = _outside_tools(removed_shape)
        if outside_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise WallOffsetMismatch(f"Material removed outside planned offset cuts ({outside_m:.6f} mm^3)")
        measured_delta = added_m - removed_m

    # Verify every target planar wall translated along its normal by offsetMm.
    after_planes = [f for f in after.faces() if str(f.geom_type) == "GeomType.PLANE"]
    verified_walls = []
    for entry in bound:
        fn = entry["normal"]
        c0 = entry["center"]
        off = entry["offsetMm"]
        obb = entry["bbox"]
        pad = abs(off) + 0.5
        found = False
        for af in after_planes:
            afn = af.normal_at()
            if _dot((float(afn.X), float(afn.Y), float(afn.Z)), fn) <= 1.0 - 1e-4:
                continue
            afc = af.center()
            afct = (float(afc.X), float(afc.Y), float(afc.Z))
            shift = _dot((afct[0] - c0[0], afct[1] - c0[1], afct[2] - c0[2]), fn)
            if abs(shift - off) >= 0.05:
                continue
            abb = af.bounding_box()
            omin, omax = tuple(obb.min), tuple(obb.max)
            amin, amax = tuple(abb.min), tuple(abb.max)
            if all(omin[i] - pad <= amax[i] and amin[i] <= omax[i] + pad for i in range(3)):
                found = True
                verified_walls.append({
                    "originalCenterMm": list(c0),
                    "normal": list(fn),
                    "offsetMm": off,
                    "measuredShiftMm": shift,
                    "newAreaMm2": float(af.area),
                })
                break
        if not found:
            output.unlink(missing_ok=True)
            raise WallOffsetMismatch(
                f"Target wall at {c0} did not appear shifted by {off} mm on STEP readback"
            )

    return {
        "operation": "offsetPlanarWalls",
        "wallCount": len(bound),
        "positive": positive,
        "verifiedWalls": verified_walls,
        "plannedToolCount": len(planned_tools),
        "addedMm3": added_m,
        "removedMm3": removed_m,
        "outsideChangeMm3": outside_m + (removed_m if positive else added_m),
        "measuredVolumeDelta": measured_delta,
        "sourceVolumeMm3": _volume_ocp(shape.wrapped),
        "candidateVolumeMm3": _volume_ocp(after.wrapped),
        "structuredPlan": structured,
        "verification": "planar-wall-offset-and-directional-tool-bounds",
    }
