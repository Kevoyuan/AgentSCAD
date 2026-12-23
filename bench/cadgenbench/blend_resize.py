"""General analytic corner fillet/blend resize operator (resizeCornerBlend).

Resizes a cylindrical concave or convex blend joining two non-parallel planar
walls parallel to a principal axis by constructing the exact 2D spandrel wedge
from the wall intersection vertex, tangent points, and target cylinder radius.

Certifies source cylinder binding, wall tangent containment, single valid closed
solid readback, manifold triangulation, new cylinder radius/center readback, and
strict 0.001 mm^3 directional material containment within the planned wedge.
"""
from __future__ import annotations

import math

from build123d import Compound, Plane, Solid, import_step
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.TopAbs import TopAbs_SHELL, TopAbs_SOLID
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt, gp_Vec

from section_translate import _bop, _count_subshapes, _unify_if_valid, _volume_ocp

_AXES = "XYZ"
_BUDGET_MM3 = 0.001
_EPS = 1e-6


class BlendResizeError(ValueError):
    """Raised when blend bindings or geometric constraints cannot be satisfied."""


class BlendResizeMismatch(ValueError):
    """Raised when readback fails topology, cylinder, or material verification."""


def _normalize3(vec, label: str) -> tuple[float, float, float]:
    ln = math.sqrt(sum(float(v) * float(v) for v in vec))
    if not math.isfinite(ln) or ln < 1e-6:
        raise BlendResizeError(f"Invalid {label} vector")
    return (float(vec[0]) / ln, float(vec[1]) / ln, float(vec[2]) / ln)


def _bind_wall(shape, center_mm, normal_vec, ax_idx: int, label: str):
    n = _normalize3(normal_vec, f"{label}Normal")
    if abs(n[ax_idx]) > 1e-3:
        raise BlendResizeError(f"{label} normal must be orthogonal to blend axis")
    tc = tuple(float(v) for v in center_mm)
    matches = []
    for f in shape.faces():
        if str(f.geom_type) != "GeomType.PLANE":
            continue
        fn = f.normal_at()
        fnt = (float(fn.X), float(fn.Y), float(fn.Z))
        if fnt[0] * n[0] + fnt[1] * n[1] + fnt[2] * n[2] <= 1.0 - 1e-4:
            continue
        fc = f.center()
        if math.dist((float(fc.X), float(fc.Y), float(fc.Z)), tc) < 0.05:
            matches.append((f, fnt, (float(fc.X), float(fc.Y), float(fc.Z))))
    if len(matches) != 1:
        raise BlendResizeError(f"Expected 1 planar face for {label}; found {len(matches)}")
    return matches[0]


def _transverse_axes(ax_idx: int) -> tuple[int, int]:
    return tuple(i for i in range(3) if i != ax_idx)  # type: ignore[return-value]


def _find_cylinder(shape, ax_idx: int, center_2d: tuple[float, float], radius: float,
                   u_idx: int, v_idx: int, rad_tol: float = 0.02, ctr_tol: float = 0.05):
    matches = []
    for f in shape.faces():
        ad = BRepAdaptor_Surface(TopoDS.Face_s(f.wrapped), True)
        if ad.GetType() != GeomAbs_Cylinder:
            continue
        cy = ad.Cylinder()
        d = cy.Axis().Direction()
        dt = (float(d.X()), float(d.Y()), float(d.Z()))
        if abs(abs(dt[ax_idx]) - 1.0) > 1e-3:
            continue
        r = float(cy.Radius())
        if abs(r - radius) > rad_tol:
            continue
        loc = cy.Location()
        lt = (float(loc.X()), float(loc.Y()), float(loc.Z()))
        if math.hypot(lt[u_idx] - center_2d[0], lt[v_idx] - center_2d[1]) <= ctr_tol:
            matches.append((f, r, (lt[u_idx], lt[v_idx])))
    return matches


def _point_3d(u: float, v: float, a: float, u_idx: int, v_idx: int, ax_idx: int) -> tuple[float, float, float]:
    out = [0.0, 0.0, 0.0]
    out[u_idx] = u
    out[v_idx] = v
    out[ax_idx] = a
    return (out[0], out[1], out[2])


def _axis_plane(u: float, v: float, a: float, u_idx: int, v_idx: int, ax_idx: int) -> Plane:
    origin = _point_3d(u, v, a, u_idx, v_idx, ax_idx)
    z_dir = _point_3d(0.0, 0.0, 1.0, u_idx, v_idx, ax_idx)
    return Plane(origin=origin, z_dir=z_dir)


def _make_spandrel(v_pt, t1, t2, c_pt, radius: float, z_lo: float, z_hi: float,
                   u_idx: int, v_idx: int, ax_idx: int):
    p0 = gp_Pnt(*_point_3d(v_pt[0], v_pt[1], z_lo, u_idx, v_idx, ax_idx))
    p1 = gp_Pnt(*_point_3d(t1[0], t1[1], z_lo, u_idx, v_idx, ax_idx))
    p2 = gp_Pnt(*_point_3d(t2[0], t2[1], z_lo, u_idx, v_idx, ax_idx))
    wire = BRepBuilderAPI_MakePolygon(p0, p1, p2, True).Wire()
    face = BRepBuilderAPI_MakeFace(wire).Face()
    vec = _point_3d(0.0, 0.0, z_hi - z_lo, u_idx, v_idx, ax_idx)
    tri_prism = BRepPrimAPI_MakePrism(face, gp_Vec(*vec), True).Shape()
    cyl = Solid.make_cylinder(
        radius, (z_hi - z_lo) + 2.0, _axis_plane(c_pt[0], c_pt[1], z_lo - 1.0, u_idx, v_idx, ax_idx)
    ).wrapped
    return _bop(BRepAlgoAPI_Cut, tri_prism, cyl)


def execute(source, shape, folder, structured, mark):
    from edit import (
        _mesh_has_non_manifold_edges,
        export_preserving_source_uncertainty,
        material_mass,
        strict_material_cut,
    )

    op = structured["operation"]
    axis = op["axis"]
    ax_idx = _AXES.index(axis)
    u_idx, v_idx = _transverse_axes(ax_idx)
    blend_type = op["blendType"]
    old_r = float(op["expectedRadiusMm"])
    new_r = float(op["targetRadiusMm"])
    z_lo, z_hi = float(op["spanMm"][0]), float(op["spanMm"][1])
    if z_hi - z_lo <= _EPS:
        raise BlendResizeError("Invalid spanMm")
    if abs(new_r - old_r) <= 1e-4:
        raise BlendResizeError("targetRadiusMm must differ from expectedRadiusMm")

    mark("blend_bind")
    w1, n1_3, c1_3 = _bind_wall(shape, op["wall1CenterMm"], op["wall1Normal"], ax_idx, "wall1")
    w2, n2_3, c2_3 = _bind_wall(shape, op["wall2CenterMm"], op["wall2Normal"], ax_idx, "wall2")
    exp_c = tuple(float(v) for v in op["expectedCenterMm"])
    exp_c2 = (exp_c[u_idx], exp_c[v_idx])
    cyl_matches = _find_cylinder(shape, ax_idx, exp_c2, old_r, u_idx, v_idx)
    if not cyl_matches:
        raise BlendResizeError(
            f"No cylindrical blend face matching axis={axis}, center2d={exp_c2}, radius={old_r}"
        )
    measured_c2 = cyl_matches[0][2]

    n1 = (n1_3[u_idx], n1_3[v_idx])
    n2 = (n2_3[u_idx], n2_3[v_idx])
    p1 = (c1_3[u_idx], c1_3[v_idx])
    p2 = (c2_3[u_idx], c2_3[v_idx])
    det = n1[0] * n2[1] - n1[1] * n2[0]
    if abs(det) < 1e-4:
        raise BlendResizeError("Adjacent walls are parallel or nearly parallel")

    d1 = n1[0] * p1[0] + n1[1] * p1[1]
    d2 = n2[0] * p2[0] + n2[1] * p2[1]

    def solve(rhs1: float, rhs2: float) -> tuple[float, float]:
        return ((rhs1 * n2[1] - n1[1] * rhs2) / det, (n1[0] * rhs2 - rhs1 * n2[0]) / det)

    vx, vy = solve(d1, d2)
    s = 1.0 if blend_type == "concave" else -1.0
    c_old = solve(d1 + s * old_r, d2 + s * old_r)
    if math.hypot(c_old[0] - measured_c2[0], c_old[1] - measured_c2[1]) >= 0.05:
        raise BlendResizeError(
            f"Computed blend center {c_old} disagrees with source cylinder center {measured_c2}"
        )
    c_new = solve(d1 + s * new_r, d2 + s * new_r)
    t1_old = (c_old[0] - s * old_r * n1[0], c_old[1] - s * old_r * n1[1])
    t2_old = (c_old[0] - s * old_r * n2[0], c_old[1] - s * old_r * n2[1])
    t1_new = (c_new[0] - s * new_r * n1[0], c_new[1] - s * new_r * n1[1])
    t2_new = (c_new[0] - s * new_r * n2[0], c_new[1] - s * new_r * n2[1])

    # Ensure new tangent points lie on the source walls (within 0.5 mm for adjacent fillets).
    w1_bb = w1.bounding_box()
    w2_bb = w2.bounding_box()
    for t_pt, w_bb, label in ((t1_new, w1_bb, "wall1"), (t2_new, w2_bb, "wall2")):
        wmin, wmax = tuple(w_bb.min), tuple(w_bb.max)
        if not (wmin[u_idx] - 0.5 <= t_pt[0] <= wmax[u_idx] + 0.5
                and wmin[v_idx] - 0.5 <= t_pt[1] <= wmax[v_idx] + 0.5):
            raise BlendResizeError(
                f"Target radius {new_r} mm tangent point {t_pt} lies outside {label} bounds"
            )

    bis_x, bis_y = n1[0] + n2[0], n1[1] + n2[1]
    bis_len = math.hypot(bis_x, bis_y)
    if bis_len < 1e-4:
        raise BlendResizeError("Degenerate corner bisector")
    bis = (bis_x / bis_len, bis_y / bis_len)

    mark("blend_build")
    if blend_type == "concave" and new_r > old_r:
        adding = True
        v_in = (vx - 0.5 * bis[0], vy - 0.5 * bis[1])
        wedge = _make_spandrel(v_in, t1_new, t2_new, c_new, new_r, z_lo, z_hi, u_idx, v_idx, ax_idx)
        res = _bop(BRepAlgoAPI_Fuse, shape.wrapped, wedge, fuzzy=1e-4)
    elif blend_type == "convex" and new_r > old_r:
        adding = False
        v_out = (vx + 0.5 * bis[0], vy + 0.5 * bis[1])
        wedge = _make_spandrel(v_out, t1_new, t2_new, c_new, new_r, z_lo, z_hi, u_idx, v_idx, ax_idx)
        res = _bop(BRepAlgoAPI_Cut, shape.wrapped, wedge, fuzzy=1e-4)
    elif blend_type == "concave" and new_r < old_r:
        adding = False
        v_pad = (vx - 0.5 * bis[0], vy - 0.5 * bis[1])
        s_old = _make_spandrel(v_pad, t1_old, t2_old, c_old, old_r, z_lo, z_hi, u_idx, v_idx, ax_idx)
        s_new = _make_spandrel(v_pad, t1_new, t2_new, c_new, new_r, z_lo - 0.5, z_hi + 0.5, u_idx, v_idx, ax_idx)
        wedge = _bop(BRepAlgoAPI_Cut, s_old, s_new)
        res = _bop(BRepAlgoAPI_Cut, shape.wrapped, wedge, fuzzy=1e-4)
    else:
        adding = True
        v_pad = (vx + 0.5 * bis[0], vy + 0.5 * bis[1])
        s_old = _make_spandrel(v_pad, t1_old, t2_old, c_old, old_r, z_lo, z_hi, u_idx, v_idx, ax_idx)
        s_new = _make_spandrel(v_pad, t1_new, t2_new, c_new, new_r, z_lo - 0.5, z_hi + 0.5, u_idx, v_idx, ax_idx)
        wedge = _bop(BRepAlgoAPI_Cut, s_old, s_new)
        res = _bop(BRepAlgoAPI_Fuse, shape.wrapped, wedge, fuzzy=1e-4)

    res = _unify_if_valid(res)
    if not BRepCheck_Analyzer(res).IsValid():
        raise BlendResizeMismatch("Blend resize solid failed OCCT BRepCheck_Analyzer")
    if _count_subshapes(res, TopAbs_SOLID) != 1 or _count_subshapes(res, TopAbs_SHELL) != 1:
        raise BlendResizeMismatch("Blend resize result is not a single closed solid")

    output = folder / "candidate.step"
    mark("blend_export")
    export_preserving_source_uncertainty(Compound.cast(res), output, source)
    mark("blend_readback")
    after = import_step(output)
    if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
        output.unlink(missing_ok=True)
        raise BlendResizeMismatch("Exported STEP failed single closed solid readback")
    if _mesh_has_non_manifold_edges(after.wrapped):
        output.unlink(missing_ok=True)
        raise BlendResizeMismatch("Exported STEP produced non-manifold mesh edges")

    mark("blend_verify")
    new_cyls = _find_cylinder(after, ax_idx, c_new, new_r, u_idx, v_idx, rad_tol=0.01, ctr_tol=0.05)
    if not new_cyls:
        output.unlink(missing_ok=True)
        raise BlendResizeMismatch(
            f"Readback STEP does not contain cylindrical blend radius={new_r} at {c_new}"
        )

    wedge_c = Compound.cast(wedge)
    if adding:
        removed_m = material_mass(strict_material_cut(shape, after))
        added_shape = strict_material_cut(after, shape)
        added_m = material_mass(added_shape)
        if removed_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise BlendResizeMismatch(f"Blend resize removed unexpected material ({removed_m:.6f} mm^3)")
        if added_m <= _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise BlendResizeMismatch("Blend resize added no measurable material")
        outside_m = material_mass(strict_material_cut(added_shape, wedge_c))
        if outside_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise BlendResizeMismatch(f"Material added outside planned blend wedge ({outside_m:.6f} mm^3)")
        measured_delta = added_m - removed_m
    else:
        added_m = material_mass(strict_material_cut(after, shape))
        removed_shape = strict_material_cut(shape, after)
        removed_m = material_mass(removed_shape)
        if added_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise BlendResizeMismatch(f"Blend resize added unexpected material ({added_m:.6f} mm^3)")
        if removed_m <= _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise BlendResizeMismatch("Blend resize removed no measurable material")
        outside_m = material_mass(strict_material_cut(removed_shape, wedge_c))
        if outside_m > _BUDGET_MM3:
            output.unlink(missing_ok=True)
            raise BlendResizeMismatch(f"Material removed outside planned blend wedge ({outside_m:.6f} mm^3)")
        measured_delta = added_m - removed_m

    return {
        "operation": "resizeCornerBlend",
        "axis": axis,
        "blendType": blend_type,
        "expectedRadiusMm": old_r,
        "targetRadiusMm": new_r,
        "measuredRadiusMm": new_cyls[0][1],
        "cornerVertex2dMm": list((vx, vy)),
        "oldCenter2dMm": list(c_old),
        "newCenter2dMm": list(c_new),
        "spanMm": [z_lo, z_hi],
        "adding": adding,
        "addedMm3": added_m,
        "removedMm3": removed_m,
        "outsideChangeMm3": outside_m + (removed_m if adding else added_m),
        "measuredVolumeDelta": measured_delta,
        "sourceVolumeMm3": _volume_ocp(shape.wrapped),
        "candidateVolumeMm3": _volume_ocp(after.wrapped),
        "structuredPlan": structured,
        "verification": "analytic-spandrel-wedge-and-directional-material",
    }
