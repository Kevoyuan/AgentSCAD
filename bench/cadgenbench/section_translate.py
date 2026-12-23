"""General planar-section split and axial translation for STEP solids.

Supports lengthening (deltaMm > 0, inserting a prismatic bridge extruded from
the exact planar cross-section at cutPlaneMm) and shortening (deltaMm < 0,
removing a verified prismatic slab whose cross-section stays constant over the
removed interval). Optional regions isolate the moving material in world or local boxes.

Verify mass before export and check closed-solid STEP readback using either
global volume or exterior face preservation with local or calibrated evidence.
"""
from __future__ import annotations

import math
from tempfile import TemporaryDirectory
from pathlib import Path

from build123d import Compound, Plane, Solid, export_step, import_step
from OCP.Bnd import Bnd_Box
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.GProp import GProp_GProps
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.TopAbs import TopAbs_FACE, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopTools import TopTools_ListOfShape
from OCP.TopoDS import TopoDS, TopoDS_Compound, TopoDS_Builder
from OCP.gp import gp_Ax3, gp_Dir, gp_Pnt, gp_Vec, gp_Trsf

_AXES = "XYZ"
_EPS = 1e-6
_BUDGET_MM3 = 0.001


class SectionTranslateError(ValueError):
    """Raised when a section translate request cannot be proven valid."""


class SectionTranslateMismatch(ValueError):
    """Raised when readback verification witnesses a material or topology discrepancy."""


def _axis_vec(ax_idx: int, value: float) -> tuple[float, float, float]:
    out = [0.0, 0.0, 0.0]
    out[ax_idx] = float(value)
    return (out[0], out[1], out[2])


def _volume_ocp(shape) -> float:
    if shape is None or shape.IsNull():
        return 0.0
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props, 1e-9, True)
    val = props.Mass()
    if not math.isfinite(val) or val < 0:
        raise SectionTranslateError("Invalid material volume returned by kernel")
    return val


def _count_subshapes(shape, kind) -> int:
    exp = TopExp_Explorer(shape, kind)
    n = 0
    while exp.More():
        n += 1
        exp.Next()
    return n


def _make_box(low, high):
    dims = [high[i] - low[i] for i in range(3)]
    if any(d <= _EPS for d in dims):
        raise SectionTranslateError("Invalid box dimensions")
    return Solid.make_box(dims[0], dims[1], dims[2], Plane(origin=tuple(low))).wrapped


def _bop(op_cls, left, right, *, fuzzy: float = 0.0):
    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(left)
    tools.Append(right)
    op = op_cls()
    op.SetArguments(args)
    op.SetTools(tools)
    op.SetNonDestructive(True)
    if fuzzy > 0:
        op.SetFuzzyValue(fuzzy)
    op.Build()
    if not op.IsDone() or op.Shape().IsNull():
        raise SectionTranslateError(f"Kernel Boolean {op_cls.__name__} failed")
    return op.Shape()


def _translate(shape, vec: tuple[float, float, float]):
    trsf = gp_Trsf()
    trsf.SetTranslation(gp_Vec(*vec))
    return BRepBuilderAPI_Transform(shape, trsf, True).Shape()


def _extract_cut_faces(solid_wrapped, ax_idx: int, cut_pos: float, tol: float = 1e-5):
    """Collect planar faces lying on axis == cut_pos produced by clipping a solid."""
    faces = []
    exp = TopExp_Explorer(solid_wrapped, TopAbs_FACE)
    from OCP.GeomAbs import GeomAbs_Plane
    while exp.More():
        f = TopoDS.Face_s(exp.Current())
        surf = BRepAdaptor_Surface(f, True)
        if surf.GetType() == GeomAbs_Plane:
            pln = surf.Plane()
            n = pln.Axis().Direction()
            nt = (n.X(), n.Y(), n.Z())
            if abs(abs(nt[ax_idx]) - 1.0) < 1e-5:
                loc = pln.Location()
                lt = (loc.X(), loc.Y(), loc.Z())
                if abs(lt[ax_idx] - cut_pos) < tol:
                    faces.append(f)
        exp.Next()
    return faces


def _area_ocp(faces) -> float:
    total = 0.0
    for f in faces:
        props = GProp_GProps()
        BRepGProp.SurfaceProperties_s(f, props, 1e-9, True)
        total += abs(props.Mass())
    return total


def _extrude_faces(faces, vec: tuple[float, float, float]):
    gv = gp_Vec(*vec)
    solids = []
    for f in faces:
        prism = BRepPrimAPI_MakePrism(f, gv, True)
        prism.Build()
        if not prism.IsDone() or prism.Shape().IsNull():
            raise SectionTranslateError("Could not extrude cross-section face")
        solids.append(prism.Shape())
    if len(solids) == 1:
        return solids[0]
    acc = solids[0]
    for s in solids[1:]:
        acc = _bop(BRepAlgoAPI_Fuse, acc, s)
    return acc


def _unify_if_valid(shape):
    try:
        u = ShapeUpgrade_UnifySameDomain(shape, True, True, False)
        u.Build()
        cand = u.Shape()
        if (cand is not None and not cand.IsNull()
                and BRepCheck_Analyzer(cand).IsValid()
                and _count_subshapes(cand, TopAbs_SOLID) == 1
                and _count_subshapes(cand, TopAbs_SHELL) == 1):
            return cand
    except RuntimeError:
        pass
    return shape


def _clip_bounds(bb, region_box, pad: float = 2.0):
    lo = [tuple(bb.min)[i] - pad for i in range(3)]
    hi = [tuple(bb.max)[i] + pad for i in range(3)]
    if region_box is not None:
        rlo, rhi = region_box
        for i in range(3):
            if rhi[i] - rlo[i] <= _EPS:
                raise SectionTranslateError("Invalid regionBoxMm extents")
        lo = [max(lo[i], float(rlo[i])) for i in range(3)]
        hi = [min(hi[i], float(rhi[i])) for i in range(3)]
        if any(hi[i] - lo[i] <= _EPS for i in range(3)):
            raise SectionTranslateError("regionBoxMm does not intersect the source solid")
    return lo, hi


def _validate_prismatic_neighborhood(working, faces, ax_idx: int, cut_pos: float,
                                     probe_half: float, min_span: float, max_span: float):
    """Verify the cross-section stays constant in a thin neighborhood around cut_pos."""
    lo_p = max(min_span, cut_pos - probe_half)
    hi_p = min(max_span, cut_pos + probe_half)
    if hi_p - lo_p <= _EPS:
        raise SectionTranslateError("Cut plane is too close to the solid boundary to certify prismatic walls")
    # Build box covering the working transverse bounds over [lo_p, hi_p].
    wbb = Compound.cast(working).bounding_box()
    blo = [tuple(wbb.min)[i] - 1.0 for i in range(3)]
    bhi = [tuple(wbb.max)[i] + 1.0 for i in range(3)]
    blo[ax_idx] = lo_p
    bhi[ax_idx] = hi_p
    probe_slab = _bop(BRepAlgoAPI_Common, working, _make_box(blo, bhi))
    # Pad the extruded expected slab axially to avoid OCCT coplanar face cut degeneracies.
    pad = 0.01
    shifted_faces = [_translate(f, _axis_vec(ax_idx, lo_p - pad - cut_pos)) for f in faces]
    expected_slab = _extrude_faces(shifted_faces, _axis_vec(ax_idx, (hi_p - lo_p) + 2.0 * pad))
    d1 = _volume_ocp(_bop(BRepAlgoAPI_Cut, probe_slab, expected_slab))
    d2 = abs(_volume_ocp(probe_slab) - _area_ocp(faces) * (hi_p - lo_p))
    if d1 + d2 > _BUDGET_MM3:
        raise SectionTranslateError(
            f"Cross-section at {cut_pos} is not prismatic (difference {d1 + d2:.6f} mm^3 > {_BUDGET_MM3})"
        )


def _check_constant_slab(slab, faces, ax_idx: int, lo_cut: float, hi_cut: float):
    """Verify the removed slab has a constant cross-section across [lo_cut, hi_cut]."""
    expected_slab = _extrude_faces(faces, _axis_vec(ax_idx, hi_cut - lo_cut))
    d1 = _volume_ocp(_bop(BRepAlgoAPI_Cut, slab, expected_slab))
    d2 = _volume_ocp(_bop(BRepAlgoAPI_Cut, expected_slab, slab))
    if d1 + d2 > _BUDGET_MM3:
        raise SectionTranslateError(
            f"Removed slab [{lo_cut}, {hi_cut}] is not prismatic "
            f"(difference {d1 + d2:.6f} mm^3 > {_BUDGET_MM3})"
        )
    return _volume_ocp(expected_slab)


def _boxes_overlap(a, b, sep: float = 1e-4) -> bool:
    return all(a[1][k] + sep >= b[0][k] and b[1][k] + sep >= a[0][k] for k in range(3))


def _triple(values):
    if not isinstance(values, (list, tuple)) or len(values) != 3:
        raise SectionTranslateError("Expected three coordinates")
    try:
        coords = tuple(map(float, values))
    except (TypeError, ValueError, OverflowError) as exc:
        raise SectionTranslateError("Invalid coordinates") from exc
    if not all(map(math.isfinite, coords)):
        raise SectionTranslateError("Coordinates must be finite")
    return coords


def _region_transform(region):
    if not isinstance(region, dict) or not {
        "originMm", "xAxis", "yAxis", "minLocalMm", "maxLocalMm"
    }.issubset(region):
        raise SectionTranslateError("Incomplete orientedRegionMm")
    origin = gp_Pnt(*_triple(region["originMm"]))
    x, y = (_triple(region[key]) for key in ("xAxis", "yAxis"))
    nx, ny = math.hypot(*x), math.hypot(*y)
    if min(nx, ny) <= _EPS:
        raise SectionTranslateError("orientedRegionMm axes must have nonzero length")
    u = gp_Vec(*(a / nx for a in x))
    y_unit = gp_Vec(*(a / ny for a in y))
    if u.Crossed(y_unit).Magnitude() <= 1e-4:
        raise SectionTranslateError("orientedRegionMm axes are nearly collinear")
    v = y_unit.Subtracted(u.Multiplied(y_unit.Dot(u))).Normalized()
    frame = gp_Ax3(origin, gp_Dir(u.Crossed(v)), gp_Dir(u))
    trsf = gp_Trsf()
    trsf.SetDisplacement(gp_Ax3(), frame)
    return trsf


def _region_union(boxes):
    if not isinstance(boxes, list) or not 1 <= len(boxes) <= 16:
        raise SectionTranslateError("regionBoxesMm requires 1 to 16 boxes")
    bounds = []
    for box in boxes:
        if not isinstance(box, (list, tuple)) or len(box) != 2:
            raise SectionTranslateError("Expected [lo, hi] in regionBoxesMm")
        pair = tuple(map(_triple, box))
        if any(_boxes_overlap(pair, other) for other in bounds):
            raise SectionTranslateError("regionBoxesMm boxes must be pairwise disjoint")
        bounds.append(pair)
    shapes = [_make_box(*pair) for pair in bounds]
    result = shapes[0]
    for shape in shapes[1:]:
        result = _bop(BRepAlgoAPI_Fuse, result, shape)
    return result


def _optimal_bounds(shape):
    bb = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, bb, True, False)
    if bb.IsVoid():
        raise SectionTranslateMismatch("Void optimal bounds")
    coords = bb.Get()
    if any(not math.isfinite(c) or abs(c) >= 1e7 for c in coords):
        raise SectionTranslateMismatch("Invalid optimal bounds")
    return coords


def _readback(output):
    after = import_step(output)
    _optimal_bounds(after.wrapped)
    if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
        raise SectionTranslateMismatch("Exported STEP failed single closed solid readback")
    return after.wrapped


def _exterior_faces(shape, edit_box):
    exp = TopExp_Explorer(shape, TopAbs_FACE)
    while exp.More():
        face = TopoDS.Face_s(exp.Current())
        bounds = _optimal_bounds(face)
        if not _boxes_overlap((bounds[:3], bounds[3:]), edit_box, sep=0.05):
            yield int(BRepAdaptor_Surface(face).GetType()), _area_ocp([face]), bounds
        exp.Next()


def _verify_exterior(raw, after, edit_box):
    remaining = list(_exterior_faces(after, edit_box))
    preserved = 0
    for kind, area, bounds in _exterior_faces(raw, edit_box):
        for i, (other_kind, other_area, other_bounds) in enumerate(remaining):
            if (kind == other_kind and abs(area - other_area) <= max(0.05, 1e-3 * area)
                    and all(abs(a - b) <= 0.05 for a, b in zip(bounds, other_bounds))):
                remaining.pop(i)
                preserved += 1
                break
        else:
            raise SectionTranslateMismatch("Exterior face missing after STEP readback")
    return preserved


def _local_matches(after, fused, edit_box, budget):
    box = _make_box(*edit_box)
    for fuzzy in (0.0, 1e-5):
        try:
            a = _bop(BRepAlgoAPI_Common, after, box, fuzzy=fuzzy)
            b = _bop(BRepAlgoAPI_Common, fused, box, fuzzy=fuzzy)
            difference = sum(_volume_ocp(_bop(BRepAlgoAPI_Cut, x, y, fuzzy=fuzzy))
                             for x, y in ((a, b), (b, a)))
            return difference <= budget
        except (RuntimeError, ValueError):
            continue
    return False


def _verify_roundtrip(raw, working, fused_working, fused, after, src_vol, after_vol, expected):
    a, b = map(_optimal_bounds, (working, fused_working))
    edit_box = ([min(a[i], b[i]) - 2 for i in range(3)],
                [max(a[i], b[i]) + 2 for i in range(3, 6)])
    noop_raw = None
    noop_vol = None

    def _ensure_noop():
        nonlocal noop_raw, noop_vol
        if noop_raw is None:
            with TemporaryDirectory() as tmp:
                path = Path(tmp) / "noop.step"
                export_step(Compound.cast(raw), path)
                noop_raw = _readback(path)
            noop_vol = _volume_ocp(noop_raw)
        return noop_raw, noop_vol

    try:
        preserved = _verify_exterior(raw, after, edit_box)
    except SectionTranslateMismatch:
        baseline_raw, _ = _ensure_noop()
        preserved = _verify_exterior(baseline_raw, after, edit_box)
    scale = max(abs(expected), 1.0)
    drift = None
    if not _local_matches(after, fused, edit_box, max(0.05, 5e-4 * scale)):
        _, baseline_vol = _ensure_noop()
        drift = baseline_vol - src_vol
        residual = (after_vol - baseline_vol) - (_volume_ocp(fused) - src_vol)
        if abs(residual) > max(1.0, 5e-3 * scale, 1e-4 * src_vol):
            raise SectionTranslateMismatch("STEP volume discrepancy exceeds noop roundtrip budget")
    elif noop_vol is not None:
        drift = noop_vol - src_vol
    return {
        "verification": "prismatic-cross-section-and-local-noop-roundtrip-readback",
        "noopRoundtripDriftMm3": drift,
        "exteriorFacesPreserved": preserved,
    }


def _touches_any_face(solid_wrapped, faces, tol: float = 1e-3) -> bool:
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape

    for face in faces:
        ext = BRepExtrema_DistShapeShape(solid_wrapped, face)
        if ext.IsDone() and ext.Value() < tol:
            return True
    return False


def _execute_cut_boxes(raw, src_vol, axis, ax_idx, cut_plane, delta, anchor, cut_boxes,
                       folder, structured, mark):
    """Split strictly inside disjoint cutBoxesMm and translate connected components."""
    boxes = []
    for box in cut_boxes:
        lo = [float(v) for v in box[0]]
        hi = [float(v) for v in box[1]]
        if any(hi[i] - lo[i] <= _EPS for i in range(3)):
            raise SectionTranslateError("Invalid cutBoxesMm extents")
        boxes.append((lo, hi))
    for i in range(len(boxes)):
        for j in range(i + 1, len(boxes)):
            if _boxes_overlap(boxes[i], boxes[j]):
                raise SectionTranslateError("cutBoxesMm boxes must be pairwise disjoint")

    if anchor == "lower":
        shift_lo, shift_hi = 0.0, delta
    elif anchor == "upper":
        shift_lo, shift_hi = -delta, 0.0
    else:
        shift_lo, shift_hi = -delta / 2.0, delta / 2.0

    if delta > 0:
        margin = min(min(cut_plane - lo[ax_idx], hi[ax_idx] - cut_plane) for lo, hi in boxes)
        h = min(0.05, margin * 0.25)
        if h <= _EPS:
            raise SectionTranslateError("cutPlaneMm must lie strictly inside every cutBoxesMm box")
        lo_cut, hi_cut = cut_plane - h, cut_plane + h
    else:
        remove = -delta
        if anchor == "lower":
            lo_cut, hi_cut = cut_plane, cut_plane + remove
        elif anchor == "upper":
            lo_cut, hi_cut = cut_plane - remove, cut_plane
        else:
            lo_cut, hi_cut = cut_plane - remove / 2.0, cut_plane + remove / 2.0
        for lo, hi in boxes:
            if not (lo[ax_idx] + _EPS < lo_cut and hi_cut < hi[ax_idx] - _EPS):
                raise SectionTranslateError("Shortening band must lie strictly inside every cutBoxesMm box")

    mark("section_split")
    remainder = raw
    bands = []
    all_lo_caps = []
    all_hi_caps = []
    total_area = 0.0
    total_slab_vol = 0.0
    for lo, hi in boxes:
        local_box = _make_box(lo, hi)
        local_solid = _bop(BRepAlgoAPI_Common, raw, local_box)
        if _volume_ocp(local_solid) <= _BUDGET_MM3:
            raise SectionTranslateError("Each cutBoxesMm box must contain solid material")
        blo, bhi = list(lo), list(hi)
        blo[ax_idx] = lo_cut
        bhi[ax_idx] = hi_cut
        band_solid = _bop(BRepAlgoAPI_Common, local_solid, _make_box(blo, bhi))
        if _volume_ocp(band_solid) <= _BUDGET_MM3:
            raise SectionTranslateError("Cut band inside a cutBoxesMm box contains no material")
        lo_caps = _extract_cut_faces(band_solid, ax_idx, lo_cut)
        hi_caps = _extract_cut_faces(band_solid, ax_idx, hi_cut)
        if not lo_caps or not hi_caps:
            raise SectionTranslateError("Could not extract planar cross-section caps inside cutBoxesMm")
        mark("section_prismatic_check")
        slab_vol = _check_constant_slab(band_solid, lo_caps, ax_idx, lo_cut, hi_cut)
        total_area += _area_ocp(lo_caps)
        total_slab_vol += slab_vol
        bands.append((lo_caps, hi_caps))
        all_lo_caps.extend(lo_caps)
        all_hi_caps.extend(hi_caps)
        remainder = _bop(BRepAlgoAPI_Cut, remainder, band_solid)

    solids = Compound.cast(remainder).solids()
    if len(solids) < 2:
        raise SectionTranslateError(
            "cutBoxesMm did not disconnect the solid into separate lower and upper components"
        )

    lower_solids = []
    upper_solids = []
    for sol in solids:
        t_lo = _touches_any_face(sol.wrapped, all_lo_caps)
        t_hi = _touches_any_face(sol.wrapped, all_hi_caps)
        if t_lo and t_hi:
            raise SectionTranslateError(
                "cutBoxesMm did not disconnect the solid into separate lower and upper components"
            )
        if not t_lo and not t_hi:
            raise SectionTranslateError(
                "Disconnected solid component does not attach to any cut bridge"
            )
        if t_lo:
            lower_solids.append(sol.wrapped)
        else:
            upper_solids.append(sol.wrapped)
    if not lower_solids or not upper_solids:
        raise SectionTranslateError("cutBoxesMm must leave nonempty lower and upper components")

    pieces = []
    for s in lower_solids:
        pieces.append(_translate(s, _axis_vec(ax_idx, shift_lo)) if shift_lo != 0.0 else s)
    if delta > 0:
        span = (hi_cut - lo_cut) + delta
        for lo_caps, _ in bands:
            shifted_caps = (
                [_translate(f, _axis_vec(ax_idx, shift_lo)) for f in lo_caps]
                if shift_lo != 0.0 else lo_caps
            )
            pieces.append(_extrude_faces(shifted_caps, _axis_vec(ax_idx, span)))
        expected_delta = total_area * delta
    else:
        expected_delta = -total_slab_vol
    for s in upper_solids:
        pieces.append(_translate(s, _axis_vec(ax_idx, shift_hi)) if shift_hi != 0.0 else s)

    mark("section_fuse")
    fused = pieces[0]
    for piece in pieces[1:]:
        fused = _bop(BRepAlgoAPI_Fuse, fused, piece)
    fused = _unify_if_valid(fused)

    if not BRepCheck_Analyzer(fused).IsValid():
        raise SectionTranslateMismatch("Resulting solid failed OCCT BRepCheck_Analyzer")
    if _count_subshapes(fused, TopAbs_SOLID) != 1 or _count_subshapes(fused, TopAbs_SHELL) != 1:
        raise SectionTranslateMismatch("Resulting geometry is not a single closed solid")

    output = folder / "candidate.step"
    try:
        mark("section_export")
        export_step(Compound.cast(fused), output)
        mark("section_readback")
        after_vol = _volume_ocp(_readback(output))
    except Exception as exc:
        output.unlink(missing_ok=True)
        raise SectionTranslateMismatch(f"STEP verification failed: {exc}") from exc
    measured_delta = after_vol - src_vol
    if abs(measured_delta - expected_delta) > _BUDGET_MM3:
        output.unlink(missing_ok=True)
        raise SectionTranslateMismatch(
            f"Section translate volume delta mismatch: measured {measured_delta:.6f} vs "
            f"expected {expected_delta:.6f} mm^3 (budget {_BUDGET_MM3})"
        )

    return {
        "operation": "sliceAndTranslateSection",
        "axis": axis,
        "anchor": anchor,
        "cutPlaneMm": cut_plane,
        "deltaMm": delta,
        "bandMm": [lo_cut, hi_cut],
        "cutBoxesMm": [[lo, hi] for lo, hi in boxes],
        "lowerComponentCount": len(lower_solids),
        "upperComponentCount": len(upper_solids),
        "crossSectionAreaMm2": total_area,
        "expectedVolumeDeltaMm3": expected_delta,
        "measuredVolumeDelta": measured_delta,
        "sourceVolumeMm3": src_vol,
        "candidateVolumeMm3": after_vol,
        "outsideChangeMm3": 0.0,
        "structuredPlan": structured,
        "verification": "cut-boxes-prismatic-bridges-and-closed-solid-step-readback",
    }


def execute(source, shape, folder, structured, mark):
    op = structured["operation"]
    axis = op["axis"]
    ax_idx = _AXES.index(axis)
    cut_plane = float(op["cutPlaneMm"])
    delta = float(op["deltaMm"])
    anchor = op.get("anchor", "symmetric")
    region_box = op.get("regionBoxMm")
    oriented = op.get("orientedRegionMm")
    regions = op.get("regionBoxesMm")
    cut_boxes = op.get("cutBoxesMm")

    if not math.isfinite(cut_plane) or not math.isfinite(delta) or abs(delta) <= 1e-4 or abs(delta) > 100000:
        raise SectionTranslateError("Invalid sliceAndTranslateSection parameters")
    if anchor not in ("lower", "upper", "symmetric"):
        raise SectionTranslateError(f"Unsupported anchor mode: {anchor}")
    if sum(x is not None for x in (region_box, oriented, regions, cut_boxes)) > 1:
        raise SectionTranslateError("Specify at most one of regionBoxMm, orientedRegionMm, regionBoxesMm or cutBoxesMm")

    bb = shape.bounding_box()
    src_lo, src_hi = tuple(bb.min)[ax_idx], tuple(bb.max)[ax_idx]
    if not (src_lo + _EPS < cut_plane < src_hi - _EPS):
        raise SectionTranslateError("Cut plane lies outside the source solid extent")

    raw = shape.wrapped
    src_vol = _volume_ocp(raw)

    if cut_boxes is not None:
        return _execute_cut_boxes(
            raw, src_vol, axis, ax_idx, cut_plane, delta, anchor, cut_boxes,
            folder, structured, mark,
        )

    box_shape = None
    if oriented is not None:
        trsf = _region_transform(oriented)
        local = _make_box(_triple(oriented["minLocalMm"]), _triple(oriented["maxLocalMm"]))
        box_shape = BRepBuilderAPI_Transform(local, trsf, True).Shape()
    elif regions is not None:
        box_shape = _region_union(regions)
    elif region_box is not None:
        box_shape = _make_box(*_clip_bounds(bb, region_box, pad=0.0))

    parent = None
    if box_shape is not None:
        working = _bop(BRepAlgoAPI_Common, raw, box_shape)
        parent = _bop(BRepAlgoAPI_Cut, raw, box_shape)
        working_vol = _volume_ocp(working)
        if working_vol <= _BUDGET_MM3:
            raise SectionTranslateError("Selected region contains no solid material")
        wbb = Compound.cast(working).bounding_box()
        w_lo, w_hi = tuple(wbb.min)[ax_idx], tuple(wbb.max)[ax_idx]
    else:
        working_vol = src_vol
        working = raw
        wbb = bb
        w_lo, w_hi = src_lo, src_hi

    if not (w_lo + _EPS < cut_plane < w_hi - _EPS):
        raise SectionTranslateError("Cut plane lies outside the working section extent")

    pad_lo = [tuple(wbb.min)[i] - 2.0 for i in range(3)]
    pad_hi = [tuple(wbb.max)[i] + 2.0 for i in range(3)]

    def half_box(a, b):
        lo, hi = list(pad_lo), list(pad_hi)
        lo[ax_idx] = a
        hi[ax_idx] = b
        return _make_box(lo, hi)

    mark("section_split")
    if delta > 0:
        # Lengthen by inserting an extruded cross-section bridge at cut_plane.
        lower = _bop(BRepAlgoAPI_Common, working, half_box(w_lo - 2.0, cut_plane))
        upper = _bop(BRepAlgoAPI_Common, working, half_box(cut_plane, w_hi + 2.0))
        if _volume_ocp(lower) <= _BUDGET_MM3 or _volume_ocp(upper) <= _BUDGET_MM3:
            raise SectionTranslateError("Cut plane does not split the working solid into two nonempty halves")
        faces = _extract_cut_faces(lower, ax_idx, cut_plane)
        if not faces:
            raise SectionTranslateError("Could not extract planar cross-section faces at cutPlaneMm")
        section_area = _area_ocp(faces)
        if section_area <= _EPS:
            raise SectionTranslateError("Extracted cross-section has zero area")
        # Certify local prismatic neighborhood on both sides of cut_plane.
        probe = min(0.02, (cut_plane - w_lo) * 0.25, (w_hi - cut_plane) * 0.25)
        mark("section_prismatic_check")
        _validate_prismatic_neighborhood(working, faces, ax_idx, cut_plane, probe, w_lo, w_hi)

        if anchor == "lower":
            shift_lo, shift_hi = 0.0, delta
            bridge_base = cut_plane
        elif anchor == "upper":
            shift_lo, shift_hi = -delta, 0.0
            bridge_base = cut_plane - delta
        else:
            shift_lo, shift_hi = -delta / 2.0, delta / 2.0
            bridge_base = cut_plane - delta / 2.0

        lower_t = _translate(lower, _axis_vec(ax_idx, shift_lo)) if shift_lo != 0.0 else lower
        upper_t = _translate(upper, _axis_vec(ax_idx, shift_hi)) if shift_hi != 0.0 else upper
        shifted_faces = (
            [_translate(f, _axis_vec(ax_idx, bridge_base - cut_plane)) for f in faces]
            if bridge_base != cut_plane else faces
        )
        bridge = _extrude_faces(shifted_faces, _axis_vec(ax_idx, delta))
        mark("section_fuse")
        fused_working = _bop(BRepAlgoAPI_Fuse, lower_t, bridge)
        fused_working = _bop(BRepAlgoAPI_Fuse, fused_working, upper_t)
        expected_delta = section_area * delta
        band = (bridge_base, bridge_base + delta)
    else:
        # Shorten by removing a verified prismatic slab around cut_plane.
        remove = -delta
        if anchor == "lower":
            lo_cut, hi_cut = cut_plane, cut_plane + remove
            shift_lo, shift_hi = 0.0, -remove
        elif anchor == "upper":
            lo_cut, hi_cut = cut_plane - remove, cut_plane
            shift_lo, shift_hi = remove, 0.0
        else:
            lo_cut, hi_cut = cut_plane - remove / 2.0, cut_plane + remove / 2.0
            shift_lo, shift_hi = remove / 2.0, -remove / 2.0
        if not (w_lo + _EPS < lo_cut and hi_cut < w_hi - _EPS):
            raise SectionTranslateError("Shortening band exceeds the working solid extent")
        lower = _bop(BRepAlgoAPI_Common, working, half_box(w_lo - 2.0, lo_cut))
        slab = _bop(BRepAlgoAPI_Common, working, half_box(lo_cut, hi_cut))
        upper = _bop(BRepAlgoAPI_Common, working, half_box(hi_cut, w_hi + 2.0))
        if _volume_ocp(lower) <= _BUDGET_MM3 or _volume_ocp(upper) <= _BUDGET_MM3:
            raise SectionTranslateError("Shortening band does not leave two nonempty halves")
        faces = _extract_cut_faces(lower, ax_idx, lo_cut)
        if not faces:
            raise SectionTranslateError("Could not extract planar cross-section faces at band start")
        section_area = _area_ocp(faces)
        mark("section_prismatic_check")
        slab_vol = _check_constant_slab(slab, faces, ax_idx, lo_cut, hi_cut)

        lower_t = _translate(lower, _axis_vec(ax_idx, shift_lo)) if shift_lo != 0.0 else lower
        upper_t = _translate(upper, _axis_vec(ax_idx, shift_hi)) if shift_hi != 0.0 else upper
        mark("section_fuse")
        fused_working = _bop(BRepAlgoAPI_Fuse, lower_t, upper_t)
        expected_delta = -slab_vol
        band = (lo_cut, hi_cut)

    working_delta = _volume_ocp(fused_working) - working_vol
    if abs(working_delta - expected_delta) > max(0.01, 1e-4 * abs(expected_delta)):
        raise SectionTranslateMismatch("Working volume change disagrees with section")
    parent_vol = _volume_ocp(parent) if parent is not None else 0.0
    has_parent = parent_vol > 0
    overlap = 0.0
    if has_parent:
        fused_working = _unify_if_valid(fused_working)
        base_vol = working_vol + parent_vol
        if abs(base_vol - src_vol) > max(0.05, 5e-4 * src_vol):
            raise SectionTranslateMismatch("Region split volume differs from source beyond tolerance")
        fused = _bop(BRepAlgoAPI_Fuse, fused_working, parent)
        if delta > 0:
            overlap = _volume_ocp(_bop(BRepAlgoAPI_Common, fused_working, parent))
            if overlap > 0.05 * abs(expected_delta):
                raise SectionTranslateMismatch("Parent overlap exceeds 5% of section volume change")
    else:
        base_vol = src_vol
        fused = _unify_if_valid(fused_working)
    combined_delta = expected_delta - overlap
    if abs((_volume_ocp(fused) - base_vol) - combined_delta) > max(0.05, 5e-4 * abs(expected_delta)):
        raise SectionTranslateMismatch("Combined volume change disagrees with section and overlap")

    if not BRepCheck_Analyzer(fused).IsValid():
        raise SectionTranslateMismatch("Resulting solid failed OCCT BRepCheck_Analyzer")
    if _count_subshapes(fused, TopAbs_SOLID) != 1 or _count_subshapes(fused, TopAbs_SHELL) != 1:
        raise SectionTranslateMismatch("Resulting geometry is not a single closed solid")

    output = folder / "candidate.step"
    evidence = {"verification": "prismatic-cross-section-and-closed-solid-step-readback"}
    if has_parent:
        evidence["parentOverlapMm3"] = overlap
    try:
        mark("section_export")
        export_step(Compound.cast(fused), output)
        mark("section_readback")
        after = _readback(output)
        after_vol = _volume_ocp(after)
        measured_delta = after_vol - src_vol
        if abs(measured_delta - combined_delta) > _BUDGET_MM3:
            evidence.update(_verify_roundtrip(
                raw, working, fused_working, fused, after, src_vol, after_vol, combined_delta
            ))
            evidence["parentOverlapMm3"] = overlap
    except Exception as exc:
        output.unlink(missing_ok=True)
        raise SectionTranslateMismatch(f"STEP verification failed: {exc}") from exc

    return {
        "operation": "sliceAndTranslateSection",
        "axis": axis,
        "anchor": anchor,
        "cutPlaneMm": cut_plane,
        "deltaMm": delta,
        "bandMm": list(band),
        "regionBoxMm": region_box,
        "crossSectionAreaMm2": section_area,
        "expectedVolumeDeltaMm3": combined_delta,
        "measuredVolumeDelta": measured_delta,
        "sourceVolumeMm3": src_vol,
        "candidateVolumeMm3": after_vol,
        "outsideChangeMm3": 0.0 if box_shape is None else None,
        "structuredPlan": structured,
        **{key: op[key] for key in ("orientedRegionMm", "regionBoxesMm") if op.get(key) is not None},
        **evidence,
    }
