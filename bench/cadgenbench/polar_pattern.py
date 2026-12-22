"""General polar-pattern count change operator (changePolarPatternCount).

Extracts the axisymmetric base solid of a rotationally patterned part by
intersecting three meridian half-plane sections within one source pitch and
revolving 360 degrees around the declared axis. Subtracts the revolved hub to
isolate and verify exactly `sourceCount` congruent patterned features, then
re-patterns `targetCount` copies onto the hub and certifies closed-solid
readback, manifold triangulation, volume balance, and exact re-extracted count.
"""
from __future__ import annotations

import math

from build123d import Compound, import_step
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepPrimAPI import BRepPrimAPI_MakeRevol
from OCP.Bnd import Bnd_Box
from OCP.ShapeFix import ShapeFix_Shape
from OCP.TopAbs import TopAbs_SHELL, TopAbs_SOLID
from OCP.TopTools import TopTools_ListOfShape
from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf

from section_translate import (
    _area_ocp,
    _bop,
    _count_subshapes,
    _extract_cut_faces,
    _make_box,
    _volume_ocp,
)

_AXES = "XYZ"


class PolarPatternError(ValueError):
    """Raised when the source solid does not match the declared polar pattern."""


class PolarPatternMismatch(ValueError):
    """Raised when the re-patterned solid fails readback verification."""


def _basis(ax_idx: int) -> tuple[int, int]:
    """Return (radial_u_idx, plane_normal_v_idx) perpendicular to ax_idx."""
    if ax_idx == 2:
        return (0, 1)
    if ax_idx == 0:
        return (1, 2)
    return (2, 0)


def _rot_axis(shape_wrapped, center_mm, ax_idx: int, deg: float):
    d = [0.0, 0.0, 0.0]
    d[ax_idx] = 1.0
    trsf = gp_Trsf()
    trsf.SetRotation(gp_Ax1(gp_Pnt(*center_mm), gp_Dir(*d)), math.radians(deg))
    return BRepBuilderAPI_Transform(shape_wrapped, trsf, True).Shape()


def _union_faces(faces):
    acc = faces[0]
    for f in faces[1:]:
        acc = _bop(BRepAlgoAPI_Fuse, acc, f)
    return acc


def _meridian_hub(raw, center_mm, ax_idx: int, bb, source_count: int):
    u_idx, v_idx = _basis(ax_idx)
    bmin, bmax = tuple(bb.min), tuple(bb.max)
    max_r = max(
        math.hypot(x - center_mm[u_idx], y - center_mm[v_idx])
        for x in (float(bmin[u_idx]), float(bmax[u_idx]))
        for y in (float(bmin[v_idx]), float(bmax[v_idx]))
    ) + 20.0
    a_lo = float(bmin[ax_idx]) - 20.0
    a_hi = float(bmax[ax_idx]) + 20.0
    lo = [0.0, 0.0, 0.0]
    hi = [0.0, 0.0, 0.0]
    lo[u_idx], hi[u_idx] = center_mm[u_idx], center_mm[u_idx] + max_r
    lo[v_idx], hi[v_idx] = center_mm[v_idx], center_mm[v_idx] + max_r
    lo[ax_idx], hi[ax_idx] = a_lo, a_hi
    half_box = _make_box(lo, hi)

    pitch = 360.0 / float(source_count)
    d = [0.0, 0.0, 0.0]
    d[ax_idx] = 1.0
    rev_axis = gp_Ax1(gp_Pnt(*center_mm), gp_Dir(*d))

    for offset in (5.0, 11.0, 17.0):
        sections = []
        ok = True
        for k in range(3):
            ang = offset + k * (pitch / 3.0)
            rsh = _rot_axis(raw, center_mm, ax_idx, -ang)
            clipped = _bop(BRepAlgoAPI_Common, rsh, half_box)
            fs = _extract_cut_faces(clipped, v_idx, center_mm[v_idx])
            if not fs or _area_ocp(fs) <= 1e-4:
                ok = False
                break
            sections.append(_union_faces(fs))
        if not ok:
            continue
        m_hub = sections[0]
        for sec in sections[1:]:
            m_hub = _bop(BRepAlgoAPI_Common, m_hub, sec)
        hub_faces = Compound.cast(m_hub).faces()
        if not hub_faces or _area_ocp([f.wrapped for f in hub_faces]) <= 1e-4:
            continue
        hub = BRepPrimAPI_MakeRevol(m_hub, rev_axis, 2.0 * math.pi, True).Shape()
        if BRepCheck_Analyzer(hub).IsValid() and _count_subshapes(hub, TopAbs_SOLID) == 1:
            return hub
    raise PolarPatternError("Could not extract a valid axisymmetric hub from the source solid")


def _extract_uniform_features(raw, hub, center_mm, ax_idx: int, expected_count: int):
    for cut_ang in (11.3, 23.7, 37.1, 5.7):
        h_rot = _rot_axis(hub, center_mm, ax_idx, cut_ang)
        try:
            diff = _bop(BRepAlgoAPI_Cut, raw, h_rot, fuzzy=1e-4)
        except ValueError:
            continue
        solids = Compound.cast(diff).solids()
        if len(solids) != expected_count:
            continue
        vols = [_volume_ocp(s.wrapped) for s in solids]
        mean_v = sum(vols) / len(vols)
        if mean_v > 0.001 and all(abs(v - mean_v) / mean_v <= 0.002 for v in vols):
            return solids, vols, mean_v, cut_ang
    return None, None, None, None


def _bbox_tuple(shape_wrapped):
    bnd = Bnd_Box()
    BRepBndLib.Add_s(shape_wrapped, bnd)
    if bnd.IsVoid():
        return None
    xmin, ymin, zmin, xmax, ymax, zmax = bnd.Get()
    return (xmin, ymin, zmin), (xmax, ymax, zmax)


def _verify_protruding_feature_count(after_wrapped, hub, ax_idx: int, expected_count: int):
    """Count congruent disjoint features inside a 2 mm axial slab outside the hub bbox.

    Used only as a readback fallback when re-cutting a curved revolved hub
    against the re-exported STEP fails at the Boolean layer. Requires a
    protruding axial band at least 3 mm beyond the hub, zero hub material in
    that slab, and exactly `expected_count` disjoint solids within 0.5% of the
    mean slice volume.
    """
    after_bb = _bbox_tuple(after_wrapped)
    hub_bb = _bbox_tuple(hub)
    if after_bb is None or hub_bb is None:
        return None
    a_min, a_max = after_bb
    h_min, h_max = hub_bb
    u_idx, v_idx = _basis(ax_idx)

    bands = []
    if a_max[ax_idx] - h_max[ax_idx] >= 3.0:
        mid = 0.5 * (h_max[ax_idx] + a_max[ax_idx])
        bands.append(("upper", mid - 1.0, mid + 1.0))
    if h_min[ax_idx] - a_min[ax_idx] >= 3.0:
        mid = 0.5 * (a_min[ax_idx] + h_min[ax_idx])
        bands.append(("lower", mid - 1.0, mid + 1.0))

    for side, s_lo, s_hi in bands:
        lo = [0.0, 0.0, 0.0]
        hi = [0.0, 0.0, 0.0]
        for j in (u_idx, v_idx):
            lo[j] = min(a_min[j], h_min[j]) - 5.0
            hi[j] = max(a_max[j], h_max[j]) + 5.0
        lo[ax_idx], hi[ax_idx] = s_lo, s_hi
        slab = _make_box(lo, hi)
        try:
            hub_hit = _bop(BRepAlgoAPI_Common, hub, slab, fuzzy=1e-4)
        except ValueError:
            continue
        if _volume_ocp(hub_hit) > 1e-6:
            continue
        try:
            sliced = _bop(BRepAlgoAPI_Common, after_wrapped, slab, fuzzy=1e-4)
        except ValueError:
            continue
        solids = Compound.cast(sliced).solids()
        if len(solids) != expected_count:
            continue
        vols = [_volume_ocp(s.wrapped) for s in solids]
        mean_v = sum(vols) / len(vols)
        if mean_v > 0.001 and all(abs(v - mean_v) / mean_v <= 0.005 for v in vols):
            return vols, mean_v, {
                "band": side,
                "slabAxisBoundsMm": [s_lo, s_hi],
                "sliceVolumesMm3": vols,
                "meanSliceVolumeMm3": mean_v,
            }
    return None


def _shape_is_non_manifold(shape_wrapped, checker_fn) -> bool:
    bnd = Bnd_Box()
    BRepBndLib.Add_s(shape_wrapped, bnd)
    if bnd.IsVoid():
        return True
    return checker_fn(shape_wrapped)


def execute(source, shape, folder, structured, mark):
    from edit import _mesh_has_non_manifold_edges, export_preserving_source_uncertainty

    op = structured["operation"]
    axis = op["axis"]
    ax_idx = _AXES.index(axis)
    center_mm = tuple(float(v) for v in op["axisCenterMm"])
    src_n = int(op["sourceCount"])
    dst_n = int(op["targetCount"])
    if src_n < 2 or dst_n < 1 or src_n == dst_n:
        raise PolarPatternError("Invalid sourceCount / targetCount for changePolarPatternCount")

    raw = shape.wrapped
    bb = shape.bounding_box()

    mark("polar_extract_hub")
    hub = _meridian_hub(raw, center_mm, ax_idx, bb, src_n)
    hub_vol = _volume_ocp(hub)

    mark("polar_extract_features")
    features, vols, mean_vol, src_cut_ang = _extract_uniform_features(raw, hub, center_mm, ax_idx, src_n)
    if features is None:
        raise PolarPatternError(
            f"Could not decompose source solid into exactly {src_n} congruent patterned features"
        )

    b0 = features[0].wrapped
    expected_vol = hub_vol + dst_n * mean_vol
    vol_limit = max(0.001, 1e-4 * expected_vol)
    mark("polar_repattern_fuse")
    candidate = None
    used_seam = None
    used_fix = False
    for seam_ang in (7.3, 19.1, 31.7, 43.3, 0.0):
        h_seam = _rot_axis(hub, center_mm, ax_idx, seam_ang) if seam_ang != 0.0 else hub
        args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
        args.Append(h_seam)
        for k in range(dst_n):
            tools.Append(_rot_axis(b0, center_mm, ax_idx, k * (360.0 / float(dst_n))))
        fuse_op = BRepAlgoAPI_Fuse()
        fuse_op.SetArguments(args)
        fuse_op.SetTools(tools)
        fuse_op.SetNonDestructive(True)
        fuse_op.SetFuzzyValue(1e-4)
        fuse_op.Build()
        if not fuse_op.IsDone() or fuse_op.Shape().IsNull():
            continue
        sh = fuse_op.Shape()
        fixed = False
        if not BRepCheck_Analyzer(sh).IsValid():
            sf = ShapeFix_Shape(sh)
            sf.Perform()
            sh = sf.Shape()
            fixed = True
        if (BRepCheck_Analyzer(sh).IsValid()
                and _count_subshapes(sh, TopAbs_SOLID) == 1
                and _count_subshapes(sh, TopAbs_SHELL) == 1
                and abs(_volume_ocp(sh) - expected_vol) <= vol_limit
                and not _shape_is_non_manifold(sh, _mesh_has_non_manifold_edges)):
            candidate = sh
            used_seam = seam_ang
            used_fix = fixed
            break

    if candidate is None:
        raise PolarPatternMismatch("Could not construct a valid closed manifold re-patterned solid")

    output = folder / "candidate.step"
    mark("polar_export")
    export_preserving_source_uncertainty(Compound.cast(candidate), output, source)
    mark("polar_readback")
    after = import_step(output)
    if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
        output.unlink(missing_ok=True)
        raise PolarPatternMismatch("Exported STEP failed single closed solid readback")
    if _shape_is_non_manifold(after.wrapped, _mesh_has_non_manifold_edges):
        output.unlink(missing_ok=True)
        raise PolarPatternMismatch("Exported STEP produced non-manifold mesh edges")

    mark("polar_verify")
    after_vol = _volume_ocp(after.wrapped)
    vol_err = abs(after_vol - expected_vol)
    if vol_err > vol_limit:
        output.unlink(missing_ok=True)
        raise PolarPatternMismatch(
            f"Re-patterned volume {after_vol:.4f} differs from expected {expected_vol:.4f} "
            f"by {vol_err:.4f} mm^3 (> {vol_limit:.4f})"
        )

    dst_features, dst_vols, _, dst_cut_ang = _extract_uniform_features(
        after.wrapped, hub, center_mm, ax_idx, dst_n
    )
    slab_info = None
    verification = "meridian-hub-extraction-and-reextracted-feature-count"
    if dst_features is not None:
        if any(abs(v - mean_vol) / mean_vol > 0.002 for v in dst_vols):
            output.unlink(missing_ok=True)
            raise PolarPatternMismatch("Re-patterned feature volumes drifted beyond 0.2% from source feature")
    else:
        slab_res = _verify_protruding_feature_count(after.wrapped, hub, ax_idx, dst_n)
        if slab_res is None:
            output.unlink(missing_ok=True)
            raise PolarPatternMismatch(
                f"Readback solid did not decompose into exactly {dst_n} congruent patterned features"
            )
        _, _, slab_info = slab_res
        dst_vols = None
        dst_cut_ang = None
        verification = "meridian-hub-extraction-and-protruding-slab-count"

    src_vol = _volume_ocp(raw)
    report = {
        "operation": "changePolarPatternCount",
        "axis": axis,
        "axisCenterMm": list(center_mm),
        "sourceCount": src_n,
        "targetCount": dst_n,
        "hubVolumeMm3": hub_vol,
        "meanFeatureVolumeMm3": mean_vol,
        "sourceFeatureVolumesMm3": vols,
        "targetFeatureVolumesMm3": dst_vols,
        "expectedVolumeMm3": expected_vol,
        "candidateVolumeMm3": after_vol,
        "volumeErrorMm3": vol_err,
        "measuredVolumeDelta": after_vol - src_vol,
        "sourceVolumeMm3": src_vol,
        "seamAngleDeg": used_seam,
        "sourceCutAngleDeg": src_cut_ang,
        "targetCutAngleDeg": dst_cut_ang,
        "shapeFixApplied": used_fix,
        "outsideChangeMm3": 0.0,
        "structuredPlan": structured,
        "verification": verification,
    }
    if slab_info is not None:
        report["protrudingSlabVerification"] = slab_info
    return report
