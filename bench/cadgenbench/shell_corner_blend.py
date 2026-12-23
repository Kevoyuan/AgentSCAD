"""Resize a pair of ruled corner blends on a thin shell."""
from __future__ import annotations

import math
from dataclasses import dataclass
from itertools import permutations
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from build123d import Compound, export_step, import_step
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import (BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse,
                             BRepAlgoAPI_Section, BRepAlgoAPI_Splitter)
from OCP.BRepBuilderAPI import (BRepBuilderAPI_Copy, BRepBuilderAPI_MakeEdge,
                                BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeWire)
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder, BRepPrimAPI_MakePrism
from OCP.BRepTools import BRepTools
from OCP.GC import GC_MakeArcOfCircle
from OCP.Geom import Geom_OffsetSurface
from OCP.GeomAPI import GeomAPI_PointsToBSplineSurface, GeomAPI_ProjectPointOnSurf
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
from OCP.GeomLProp import GeomLProp_SLProps
from OCP.ShapeFix import ShapeFix_Shape
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.Standard import Standard_Failure
from OCP.TColgp import TColgp_Array2OfPnt
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_IN, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape, TopTools_ListOfShape
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Ax2, gp_Ax3, gp_Dir, gp_Pln, gp_Pnt, gp_Trsf, gp_Vec

if __package__:
    from .defeature_extend import _bounds, _exterior, _match_exterior, _parts, _surface_data, _valid, _volume
else:
    from defeature_extend import _bounds, _exterior, _match_exterior, _parts, _surface_data, _valid, _volume


class ShellCornerBlendError(ValueError):
    """Invalid request or unsupported corner geometry."""


class ShellCornerBlendMismatch(ValueError):
    """Candidate failed geometric verification."""


def _parameters(structured):
    op = structured.get("operation") if isinstance(structured, dict) else None
    if not isinstance(op, dict) or op.get("kind") != "resizeThinShellCornerBlend":
        raise ShellCornerBlendError("Expected resizeThinShellCornerBlend")

    def number(x):
        if type(x) not in (int, float) or not -math.inf < x < math.inf:
            raise ShellCornerBlendError("Expected finite number")
        try:
            return float(x)
        except OverflowError as exc:
            raise ShellCornerBlendError("Number exceeds range") from exc

    def dimension(key):
        value = number(op.get(key))
        if value <= 0.01:
            raise ShellCornerBlendError(f"Invalid {key}")
        return value

    box = op.get("regionBoxMm")
    if (not isinstance(box, (list, tuple)) or len(box) != 2 or
            any(not isinstance(p, (list, tuple)) or len(p) != 3 for p in box)):
        raise ShellCornerBlendError("Expected two 3D corners")
    box = np.array([[number(x) for x in p] for p in box])
    if np.any(box[0] >= box[1]):
        raise ShellCornerBlendError("Empty or inverted region")
    old, new = dimension("expectedOuterRadiusMm"), dimension("targetOuterRadiusMm")
    t = dimension("shellThicknessMm") if "shellThicknessMm" in op else None
    if abs(old - new) < 1e-3 or (t and new <= t + 0.1):
        raise ShellCornerBlendError("Unchanged or too small target radius")
    return box, old, new, t


def _unit(v):
    length = np.linalg.norm(v, axis=-1, keepdims=True)
    if np.any(length < 1e-10):
        raise ShellCornerBlendError("Degenerate direction")
    return v / length


def _grid(face, nu, nv):
    s = BRepAdaptor_Surface(face)
    us = np.linspace(s.FirstUParameter(), s.LastUParameter(), nu)
    vs = np.linspace(s.FirstVParameter(), s.LastVParameter(), nv)
    return np.array([[s.Value(u, v).Coord() for v in vs] for u in us])


@dataclass
class _Fit:
    face: object
    axis: np.ndarray
    center: np.ndarray
    radius: float
    span: float
    outward: np.ndarray
    error: float


def _fit(face):
    surf = BRepAdaptor_Surface(face)
    if surf.GetType() == GeomAbs_Plane:
        return None
    grid = _grid(face, 21, 11)
    if surf.GetType() == GeomAbs_Cylinder:
        axis = np.array(surf.Cylinder().Axis().Direction().Coord())
    else:
        options = []
        for lines in (grid, grid.transpose(1, 0, 2)):
            try:
                dirs = _unit(lines[:, -1] - lines[:, 0])
                mean = _unit(dirs.mean(0))
            except ShellCornerBlendError:
                continue
            options.append((np.linalg.norm(dirs - mean, axis=1).max(), mean))
        if not options:
            return None
        spread, axis = min(options, key=lambda x: x[0])
        if spread >= 0.05:
            return None
    basis = _unit(np.cross(axis, np.eye(3)[np.argmin(abs(axis))]))
    frame = np.array([basis, np.cross(axis, basis)])
    mid = grid[10, 5]
    points = grid.reshape(-1, 3) - mid
    xy = points @ frame.T
    coeff, _, rank, _ = np.linalg.lstsq(np.c_[2 * xy, np.ones(len(xy))],
                                        (xy * xy).sum(1), rcond=None)
    if rank < 3:
        return None
    radii = np.linalg.norm(xy - coeff[:2], axis=1)
    radius = float(np.sqrt(np.mean(radii**2)))
    error = float(abs(radii - radius).max())
    if not math.isfinite(radius) or error > max(0.15, radius * 0.01):
        return None
    z = points @ axis
    center = mid + coeff[:2] @ frame + axis * (z.min() + z.max()) / 2
    return _Fit(face, axis, center, radius, np.ptp(z), _unit(-coeff[:2] @ frame), error)


def _fits(raw, box):
    for item in _parts(raw, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        lo, hi = np.reshape(_bounds(face), (2, 3))
        if np.any(lo > box[1]) or np.any(hi < box[0]):
            continue
        fit = _fit(face)
        if fit:
            yield fit


def _select(raw, box, expected, t):
    pairs = []
    for a, b in permutations(_fits(raw, box), 2):
        gap = a.radius - b.radius
        offset = b.center - a.center
        if (abs(a.radius - expected) <= max(0.25, expected * 0.02)
                and abs(a.axis @ b.axis) > 0.99 and a.outward @ b.outward > 0.9
                and np.linalg.norm(np.cross(offset, a.axis)) < 2
                and abs(offset @ a.axis) < (a.span + b.span) / 2
                and gap > 0.01 and (t is None or abs(gap - t) <= 0.25)):
            pairs.append((a, b, t or gap))
    if len(pairs) != 1:
        raise ShellCornerBlendError("Expected one matching outer and inner blend pair")
    return pairs[0]


def _neighbors(fit, ancestors):
    walls, caps = [], []
    for item in _parts(fit.face, TopAbs_EDGE):
        edge = TopoDS.Edge_s(item)
        for other in ancestors.FindFromKey(edge):
            if other.IsSame(fit.face):
                continue
            face = TopoDS.Face_s(other)
            uv = BRepAdaptor_Curve2d(edge, face)
            surf = BRep_Tool.Surface_s(face)
            slopes, samples = [], []
            for f in (0.2, 0.5, 0.8):
                u, v = uv.Value(uv.FirstParameter() * (1-f) + uv.LastParameter() * f).Coord()
                normal = GeomLProp_SLProps(surf, u, v, 1, 1e-8).Normal()
                slopes.append(abs(fit.axis @ normal.Coord()))
                samples.append(surf.Value(u, v).Coord())
            group = walls if np.mean(slopes) < 0.35 else caps
            group.append((face, np.array(samples)))
    if (len(walls) != 2 or len(caps) != 2 or walls[0][0].IsSame(walls[1][0])
            or caps[0][0].IsSame(caps[1][0])):
        raise ShellCornerBlendError("Expected two walls and two caps per blend")
    return walls, caps


def _pair(outer, inner):
    def score(order):
        return sum(np.linalg.norm(a[:, None] - b, axis=2).min()
                   for (_, a), (_, b) in zip(outer, order))
    return min(permutations(inner), key=score)


def _offset_sign(outer_surf, inner_pts, thickness):
    sign_err = {1.0: [], -1.0: []}
    for p in inner_pts[:30]:
        proj = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), outer_surf)
        if not proj.NbPoints():
            continue
        u, v = proj.LowerDistanceParameters()
        props = GeomLProp_SLProps(outer_surf, u, v, 1, 1e-8)
        if not props.IsNormalDefined():
            continue
        q = np.array(outer_surf.Value(u, v).Coord())
        n = np.array(props.Normal().Coord())
        for sgn in (1.0, -1.0):
            sign_err[sgn].append(float(np.linalg.norm((q + sgn * thickness * n) - p)))
    if not sign_err[1.0]:
        return None
    sgn = min((1.0, -1.0), key=lambda s: float(np.median(sign_err[s])))
    if float(np.median(sign_err[sgn])) > max(0.05, 0.02 * thickness):
        return None
    return sgn


def _near_inner_points(inner_face, probe_pts):
    pts = np.asarray(probe_pts, dtype=float)
    center_p = np.mean(pts, axis=0)
    spread = float(np.max(np.linalg.norm(pts - center_p, axis=1))) if len(pts) > 1 else 20.0
    g_in = _grid(inner_face, 15, 15).reshape(-1, 3)
    dists = np.linalg.norm(g_in - center_p, axis=1)
    near_in = g_in[dists < max(80.0, 4.0 * spread)]
    if len(near_in) < 5:
        near_in = g_in[np.argsort(dists)[:25]]
    return near_in


def _local_offset_surface(outer_face, inner_face, thickness, probe_pts, grid_n=25):
    s_out = BRep_Tool.Surface_s(outer_face)
    near_in = _near_inner_points(inner_face, probe_pts)
    sgn = _offset_sign(s_out, near_in, thickness)
    if sgn is None:
        return None
    uvs = []
    for p in list(probe_pts) + list(near_in):
        proj = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), s_out)
        if proj.NbPoints():
            uvs.append(proj.LowerDistanceParameters())
    if len(uvs) < 4:
        return None
    us = [u for u, _ in uvs]
    vs = [v for _, v in uvs]
    u0, u1, v0, v1 = s_out.Bounds()
    if max(map(abs, (u0, u1, v0, v1))) >= 1e50:
        return None
    du = max(0.05 * (u1 - u0), 0.35 * (max(us) - min(us)))
    dv = max(0.05 * (v1 - v0), 0.35 * (max(vs) - min(vs)))
    ua, ub = max(u0, min(us) - du), min(u1, max(us) + du)
    va, vb = max(v0, min(vs) - dv), min(v1, max(vs) + dv)
    if ub <= ua or vb <= va:
        return None
    arr = TColgp_Array2OfPnt(1, grid_n, 1, grid_n)
    for i, u in enumerate(np.linspace(ua, ub, grid_n), 1):
        for j, v in enumerate(np.linspace(va, vb, grid_n), 1):
            props = GeomLProp_SLProps(s_out, float(u), float(v), 1, 1e-8)
            if not props.IsNormalDefined():
                return None
            q = np.array(s_out.Value(float(u), float(v)).Coord())
            n = np.array(props.Normal().Coord())
            arr.SetValue(i, j, gp_Pnt(*(q + sgn * thickness * n)))
    surf = GeomAPI_PointsToBSplineSurface(arr, 3, 8).Surface()
    errs = []
    for p in near_in[:30]:
        proj = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), surf)
        if proj.NbPoints():
            errs.append(proj.LowerDistance())
    if not errs or float(np.median(errs)) >= max(0.05, 0.02 * thickness):
        return None
    return surf


def _surface_clearance(surface, pts):
    if max(map(abs, surface.Bounds())) >= 1e50:
        return math.inf
    lo, hi = np.reshape(_bounds(_surface_face(surface)), (2, 3))
    arr = np.asarray(pts, dtype=float)
    return float(min((arr.min(0) - lo).min(), (hi - arr.max(0)).min()))


def _build_inner_surface(outer_face, inner_face, thickness, probe_pts, sample_pts=None):
    inner = BRep_Tool.Surface_s(inner_face)
    outer = BRep_Tool.Surface_s(outer_face)

    def distance(surface, pts):
        values = []
        for p in pts:
            proj = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), surface)
            values.append(proj.LowerDistance() if proj.NbPoints() else math.inf)
        return max(values)

    if inner_face.IsSame(outer_face):
        return inner, True
    if max(map(abs, inner.Bounds())) >= 1e50:
        return inner, True
    all_probes = list(probe_pts)
    if sample_pts is not None:
        all_probes.extend(list(sample_pts))
    near_in = _near_inner_points(inner_face, all_probes)
    sgn = _offset_sign(outer, near_in, thickness)
    if sgn is not None:
        true_targets = []
        for p in probe_pts:
            proj = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), outer)
            if proj.NbPoints():
                u, v = proj.LowerDistanceParameters()
                props = GeomLProp_SLProps(outer, u, v, 1, 1e-8)
                if props.IsNormalDefined():
                    q = np.array(outer.Value(u, v).Coord())
                    n = np.array(props.Normal().Coord())
                    true_targets.append(q + sgn * thickness * n)
                    continue
            true_targets.append(np.asarray(p, dtype=float))
    else:
        true_targets = [np.asarray(p, dtype=float) for p in probe_pts]
    if distance(inner, true_targets) < 0.1:
        return inner, True
    try:
        local = _local_offset_surface(outer_face, inner_face, thickness, all_probes)
        if local is not None and distance(local, true_targets) < 0.1:
            return local, False
    except (Standard_Failure, RuntimeError, ValueError):
        pass
    try:
        offsets = [Geom_OffsetSurface(outer, sign * thickness) for sign in (-1, 1)]
        best = min(offsets, key=lambda s: distance(s, near_in))
        if distance(best, near_in) < 0.1:
            return best, False
    except (Standard_Failure, RuntimeError, ValueError):
        pass
    return inner, True


def _ensure_extended_surface(outer_face, inner_face, thickness, probe_pts, sample_pts=None):
    return _build_inner_surface(outer_face, inner_face, thickness, probe_pts, sample_pts=sample_pts)[0]


def _surface_face(surface):
    return BRepBuilderAPI_MakeFace(surface, 1e-7).Face()


def _section(surface, plane, origin, frame, reach, anchor):
    # A finite section plane also bounds intersections of two infinite planes.
    patch = BRepBuilderAPI_MakeFace(plane, -reach, reach, -reach, reach).Face()
    section = BRepAlgoAPI_Section(patch, surface)
    curves = []
    for item in _parts(section.Shape(), TopAbs_EDGE):
        curve = BRepAdaptor_Curve(TopoDS.Edge_s(item))
        params = np.linspace(curve.FirstParameter(), curve.LastParameter(), 1001)
        pts = (np.array([curve.Value(u).Coord() for u in params]) - origin) @ frame.T
        curves.append((pts, curve, params))
    if not curves:
        raise ShellCornerBlendError("Wall misses blend mid-plane")
    return min(curves, key=lambda c: np.linalg.norm(c[0] - anchor, axis=1).min())


def _cross(a, b):
    return a[..., 0]*b[..., 1] - a[..., 1]*b[..., 0]


def _normal(points, tangents):
    n = _unit(tangents[..., ::-1] * [-1, 1])
    return np.where((n * points).sum(-1, keepdims=True) < 0, -n, n)


def _tangencies(sections, radius, origin, frame):
    offsets = []
    for pts, _, _ in sections:
        offsets.append(pts - radius * _normal(pts, np.gradient(pts, axis=0)))
    a, b = offsets
    db = np.diff(b, axis=0)
    hits = []
    for i, da in enumerate(np.diff(a, axis=0)):
        det = _cross(da, db)
        with np.errstate(divide="ignore", invalid="ignore"):
            u = _cross(b[:-1] - a[i], db) / det
            v = _cross(b[:-1] - a[i], da) / det
        for j in np.flatnonzero((u >= 0) & (u <= 1) & (v >= 0) & (v <= 1)):
            hits.append((np.linalg.norm(a[i] + da*u[j]), i + u[j], j + v[j]))
    if not hits:
        raise ShellCornerBlendError("No intersection of inward wall offsets")
    _, x, y = min(hits)
    params = np.array([np.interp(k, np.arange(len(ts)), ts)
                       for k, (_, _, ts) in zip((x, y), sections)])

    # Refine on the original curves to avoid tiny slivers at tangent booleans.
    def evaluate(i, u):
        p, d = gp_Pnt(), gp_Vec()
        sections[i][1].D1(u, p, d)
        pt = frame @ (p.Coord() - origin)
        n = _normal(pt, frame @ d.Coord())
        return pt - radius*n, pt, n

    for _ in range(8):
        q1, t1, n1 = evaluate(0, params[0])
        q2, t2, n2 = evaluate(1, params[1])
        if np.linalg.norm(q1 - q2) < 1e-8:
            break
        derivatives = []
        for i, u in enumerate(params):
            h = np.ptp(sections[i][2]) * 1e-6
            derivatives.append((evaluate(i, u+h)[0] - evaluate(i, u-h)[0]) / (2*h))
        params += np.linalg.solve(np.column_stack((derivatives[0], -derivatives[1])), q2-q1)
    else:
        raise ShellCornerBlendError("Wall tangency refinement failed")
    bis = _unit(n1 + n2)
    mid = q1 + radius*bis
    if bis[0] <= 0 or (mid - (t1+t2)/2) @ bis <= 0:
        raise ShellCornerBlendError("Inverted tip arc")
    return np.array([t1, mid, t2]), q1, bis


def _boolean(kind, shape, tool, fuzzy=0.0):
    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(shape)
    tools.Append(tool)
    op = kind()
    op.SetArguments(args)
    op.SetTools(tools)
    op.SetNonDestructive(True)
    if fuzzy > 0:
        op.SetFuzzyValue(fuzzy)
    op.Build()
    if not op.IsDone():
        raise ShellCornerBlendError(f"{kind.__name__} failed")
    return op.Shape()


def _all_faces_meshable(shape):
    for deflection in (0.5, 0.05):
        copy = BRepBuilderAPI_Copy(shape).Shape()
        BRepTools.Clean_s(copy)
        BRepMesh_IncrementalMesh(copy, deflection, False, 0.5, True).Perform()
        for item in _parts(copy, TopAbs_FACE):
            tri = BRep_Tool.Triangulation_s(TopoDS.Face_s(item), TopLoc_Location())
            if tri is None or tri.NbTriangles() == 0:
                return False
    return True


def _split(shape, surface, probes):
    pieces = _boolean(BRepAlgoAPI_Splitter, shape, _surface_face(surface))
    solids = list(_parts(pieces, TopAbs_SOLID))
    for p in probes:
        for solid in solids:
            if BRepClass3d_SolidClassifier(solid, gp_Pnt(*p), 1e-7).State() == TopAbs_IN:
                return solid
    raise ShellCornerBlendError("No crescent contains a mid-slab probe")


def _tip_prism(arc, center, bis, origin, frame, axis, depth, reach):
    def point(p):
        return gp_Pnt(*(origin + p @ frame - depth*axis))

    a, mid, b = arc
    wire = BRepBuilderAPI_MakeWire()
    wire.Add(BRepBuilderAPI_MakeEdge(GC_MakeArcOfCircle(point(a), point(mid), point(b)).Value()).Edge())
    # Close outside both tangent half-planes. Radial extensions diverge even
    # when long forward tangent rays would cross before reaching the far end.
    far = [b, b + reach*_unit(b-center), mid + 2*reach*bis,
           a + reach*_unit(a-center), a]
    for start, end in zip(far, far[1:]):
        wire.Add(BRepBuilderAPI_MakeEdge(point(start), point(end)).Edge())
    face = BRepBuilderAPI_MakeFace(wire.Wire()).Face()
    return BRepPrimAPI_MakePrism(face, gp_Vec(*(2*depth*axis))).Shape()


def _build_blend_solid(caps, walls, origin, axis, frame, span, arc, center, bis,
                       old, new, back, cap_fallbacks=None, wall_fallbacks=None):
    margin = max(old, new) + 12
    depth = span/2 + 15
    direction = bis @ frame
    transverse = np.cross(axis, direction)
    tip = arc[1] @ frame
    width = max(abs(arc @ frame @ transverse)) + margin
    length = tip @ direction + margin
    if length <= margin or back <= 0 or tip @ direction <= back:
        raise ShellCornerBlendError("Target crosses protected back of blend")
    # Start the oriented box on the positive side of the old center chord.
    base = origin - width*transverse - depth*axis
    axes = gp_Ax2(gp_Pnt(*base), gp_Dir(*axis), gp_Dir(*direction))
    box = BRepPrimAPI_MakeBox(axes, length, 2*width, 2*depth).Shape()
    prism = _tip_prism(arc, center, bis, origin, frame, axis, depth+1, 4*max(width, length))
    body = _boolean(BRepAlgoAPI_Cut, box, prism)
    cyl = BRepPrimAPI_MakeCylinder(
        gp_Ax2(gp_Pnt(*(origin - (depth+1)*axis)), gp_Dir(*axis)), back, 2*depth+2).Shape()
    base_body = _boolean(BRepAlgoAPI_Cut, body, cyl)
    probes = [origin + (center + alpha*new*bis) @ frame + z*span*axis
              for z in (0, -0.2, 0.2) for alpha in (0.25, 0.5, 0.75, 0.9, 0.98, 0.999)
              if np.linalg.norm(center + alpha*new*bis) > back]

    def split_all(use_walls, use_caps):
        cur = base_body
        # Split walls first so finite cap surfaces are bounded within the crescent.
        for surface in (*use_walls, *use_caps):
            cur = _split(cur, surface, probes)
        return cur

    body = split_all(walls, caps)
    if len(list(_parts(body, TopAbs_SHELL))) != 1 and (cap_fallbacks or wall_fallbacks):
        candidates = sorted(
            [("cap", idx, clr, fn) for idx, clr, fn in (cap_fallbacks or ())]
            + [("wall", idx, clr, fn) for idx, clr, fn in (wall_fallbacks or ())],
            key=lambda item: item[2],
        )
        built = {}
        for kind, idx, _, fn in candidates:
            alt = fn()
            built[(kind, idx)] = alt
            if alt is None:
                continue
            w_try, c_try = list(walls), list(caps)
            if kind == "cap":
                c_try[idx] = alt
            else:
                w_try[idx] = alt
            cand = split_all(w_try, c_try)
            if len(list(_parts(cand, TopAbs_SHELL))) == 1:
                body = cand
                break
        else:
            w_try, c_try = list(walls), list(caps)
            for (kind, idx), alt in built.items():
                if alt is None:
                    continue
                if kind == "cap":
                    c_try[idx] = alt
                else:
                    w_try[idx] = alt
            cand = split_all(w_try, c_try)
            if len(list(_parts(cand, TopAbs_SHELL))) == 1:
                body = cand
    if len(list(_parts(body, TopAbs_SHELL))) != 1:
        raise ShellCornerBlendError("Blend crescent is not bounded into a single shell")
    local = gp_Trsf()
    local.SetTransformation(gp_Ax3(axes))
    if _bounds(body.Moved(TopLoc_Location(local)))[3] > tip @ direction + 0.5:
        raise ShellCornerBlendError("Crescent extends beyond new tip")
    trim = None
    if new > old:
        # The old arc bounds the material ahead of the new tip. Never run
        # the long closing legs of the prism into geometry beyond that arc.
        limit = BRepPrimAPI_MakeBox(axes, old+0.2, 2*width, 2*depth).Shape()
        trim = _boolean(BRepAlgoAPI_Common, prism, limit)
    return body, trim


def _local_cylinders(shape, box, excluded=()):
    for item in _parts(shape, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        if any(face.IsSame(target) for target in excluded):
            continue
        lo, hi = np.reshape(_bounds(face), (2, 3))
        if np.any(lo > box[1] + 0.05) or np.any(hi < box[0] - 0.05):
            continue
        if BRepAdaptor_Surface(face).GetType() == GeomAbs_Cylinder:
            yield face


def _protect_back(back, limit, inner, axis, direction, cylinders):
    # The void is cut OUTSIDE the back cylinder. Enlarge the protected
    # core only for a straddling parallel feature that fits behind the fill.
    for face in cylinders:
        surface = BRepAdaptor_Surface(face)
        # A partial arc may miss the cut even when its full circle crosses it.
        # Leave those and oblique features to the preservation check.
        if surface.LastUParameter() - surface.FirstUParameter() < math.tau - 1e-8:
            continue
        cyl = surface.Cylinder()
        if np.linalg.norm(np.cross(cyl.Axis().Direction().Coord(), axis)) > 1e-8:
            continue
        offset = np.array(cyl.Location().Coord()) - inner.center
        radius = cyl.Radius()
        if offset @ direction + radius <= 0:
            continue
        ends = [(np.array(surface.Value(0, v).Coord()) - inner.center) @ axis
                for v in (surface.FirstVParameter(), surface.LastVParameter())]
        if min(ends) >= inner.span/2 or max(ends) <= -inner.span/2:
            continue
        distance = np.linalg.norm(np.cross(offset, axis))
        if abs(distance - radius) < back < distance + radius:
            required = distance + radius + 0.05
            if required < limit:
                back = required
    return back


def _verify_cylinders(protected, after, box):
    def signatures(faces):
        for face in faces:
            yield int(GeomAbs_Cylinder), _surface_data(face)[0], _bounds(face)

    if protected and not _match_exterior(signatures(protected), signatures(_local_cylinders(after, box))):
        raise ShellCornerBlendMismatch("Non-target cylinder changed or missing")


def _build(raw, outer, inner, t, new, box, mark):
    ancestors = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(raw, TopAbs_EDGE, TopAbs_FACE, ancestors)
    walls, caps = _neighbors(outer, ancestors)
    iw, ic = _neighbors(inner, ancestors)
    iw, ic = _pair(walls, iw), _pair(caps, ic)
    axis, origin = outer.axis, outer.center
    frame = np.array([outer.outward, np.cross(axis, outer.outward)])
    plane = gp_Pln(gp_Pnt(*origin), gp_Dir(*axis))
    wall_surfs = [BRep_Tool.Surface_s(f) for f, _ in walls]
    cap_surfs = [BRep_Tool.Surface_s(f) for f, _ in caps]
    mark("shell_corner_section")
    sections = [_section(s, plane, origin, frame, 6*max(outer.radius, new),
                         frame @ (pts.mean(0) - origin))
                for s, (_, pts) in zip(wall_surfs, walls)]
    arc, center, bis = _tangencies(sections, new, origin, frame)
    inner_arc = center + (arc-center) * ((new-t)/new)
    inner_origin = origin + axis * ((inner.center-origin) @ axis)
    inner_walls, inner_wall_fallbacks = [], []
    for idx, ((f, _), (g, samples), p) in enumerate(zip(walls, iw, inner_arc[::2])):
        w_probes = [inner_origin + p @ frame + dz * axis for dz in (-0.6 * inner.span, 0.0, 0.6 * inner.span)]
        surf, is_orig = _build_inner_surface(f, g, t, w_probes, sample_pts=samples)
        inner_walls.append(surf)
        if is_orig and max(map(abs, surf.Bounds())) < 1e50:
            all_w_probes = list(w_probes) + list(samples)
            inner_wall_fallbacks.append((
                idx,
                _surface_clearance(surf, w_probes),
                lambda of=f, inf=g, th=t, pr=all_w_probes: _local_offset_surface(of, inf, th, pr),
            ))
    inner_caps, inner_cap_fallbacks = [], []
    for idx, ((f, _), (g, samples)) in enumerate(zip(caps, ic)):
        z = (samples.mean(0)-origin) @ axis
        c_probes = origin + inner_arc @ frame + z*axis
        surf, is_orig = _build_inner_surface(f, g, t, c_probes, sample_pts=samples)
        inner_caps.append(surf)
        if is_orig and max(map(abs, surf.Bounds())) < 1e50:
            all_c_probes = list(c_probes) + list(samples)
            inner_cap_fallbacks.append((
                idx,
                _surface_clearance(surf, c_probes),
                lambda of=f, inf=g, th=t, pr=all_c_probes: _local_offset_surface(of, inf, th, pr),
            ))

    # Blunting can pull the new inner arc behind the nominal protective
    # cylinder. Overlap the fill and void there to avoid leaving a ledge.
    back_out = outer.radius - 0.5*t
    back_in = max(0.5, inner.radius - 0.35*t)
    if new > outer.radius:
        back_out = min(back_out, inner_arc[1] @ bis - 0.25*t)
        back_in = min(back_in, back_out - 0.1*t)
    # The adjoining walls and caps are retrimmed by design and may
    # themselves be cylindrical. Exclude only the actual support faces.
    targets = [outer.face, inner.face] + [f for f, _ in (*walls, *caps, *iw, *ic)]
    protected = list(_local_cylinders(raw, box, targets))
    shift = frame @ (inner.center - inner_origin)
    limit = min(inner.radius, back_out - np.linalg.norm(shift), (inner_arc[1]-shift) @ bis)
    back_in = _protect_back(back_in, limit, inner, axis, bis @ frame, protected)
    mark("shell_corner_build")
    fill, trim = _build_blend_solid(cap_surfs, wall_surfs, origin, axis, frame,
                                    outer.span, arc, center, bis, outer.radius, new, back_out)
    # Keep the new arcs concentric, but center each protective cut on its
    # own measured old axis, including small offsets between the two fits.
    void, _ = _build_blend_solid(inner_caps, inner_walls, inner.center, axis, frame,
                                 inner.span, inner_arc-shift, center-shift, bis,
                                 inner.radius, new-t, back_in,
                                 cap_fallbacks=inner_cap_fallbacks,
                                 wall_fallbacks=inner_wall_fallbacks)
    mark("shell_corner_boolean")
    if trim is not None:
        # Restrict the removed tip to the original cap slab.
        probes = [origin + (arc[1] @ frame) + d*(bis @ frame) for d in (0.01, 0.1, 1)]
        for surface in cap_surfs:
            trim = _split(trim, surface, probes)
        raw = _boolean(BRepAlgoAPI_Cut, raw, trim)
    fused = _boolean(BRepAlgoAPI_Fuse, raw, fill)
    result = _boolean(BRepAlgoAPI_Cut, fused, void)
    padded = box + np.array([[-1], [1]]) * (1.5*abs(outer.radius-new) + 2)
    unify = ShapeUpgrade_UnifySameDomain(result, True, True, False)
    unify.Build()
    unified = unify.Shape()
    if (_valid(unified)
            and len(list(_parts(unified, TopAbs_SOLID))) == 1
            and len(list(_parts(unified, TopAbs_SHELL))) == len(list(_parts(raw, TopAbs_SHELL)))
            and _match_exterior(list(_exterior(raw, padded.ravel())),
                                list(_exterior(unified, padded.ravel())))
            and _all_faces_meshable(unified)):
        return unified, origin + center @ frame, protected
    if not _valid(result) or not _all_faces_meshable(result):
        for fuzzy in (0.002, 0.005):
            cand = _boolean(BRepAlgoAPI_Cut, fused, void, fuzzy=fuzzy)
            if not _valid(cand):
                fixer = ShapeFix_Shape(cand)
                fixer.Perform()
                cand = fixer.Shape()
            if _valid(cand) and _all_faces_meshable(cand):
                return cand, origin + center @ frame, protected
        if not _valid(result):
            fixer = ShapeFix_Shape(result)
            fixer.Perform()
            result = fixer.Shape()
    return result, origin + center @ frame, protected


def _verify(raw, result, after, box, outer, center, new, t):
    if not _valid(after) or not all(math.isfinite(x) for x in _bounds(after)):
        raise ShellCornerBlendMismatch("Invalid STEP solid or bounds")
    fits = [f for f in _fits(after, box) if abs(f.axis @ outer.axis) > 0.99
            and np.linalg.norm(np.cross(f.center-center, outer.axis)) < 0.2
            and f.outward @ outer.outward > 0.9]
    matches = [(a, b) for a, b in permutations(fits, 2) if a.radius > b.radius
               and abs(a.radius-new) <= 0.2 and abs(b.radius-(new-t)) <= 0.2]
    if len(matches) != 1:
        raise ShellCornerBlendMismatch("Missing or ambiguous target blend radii")
    a, b = matches[0]
    before, candidate = _volume(raw), _volume(after)
    delta = _volume(result) - before
    original = list(_exterior(raw, box.ravel()))
    remaining = list(_exterior(after, box.ravel()))
    drift = 0.0
    preserved = _match_exterior(original, remaining)
    if not preserved or abs(candidate-before-delta) > max(0.05, 5e-4*abs(delta)):
        with TemporaryDirectory() as tmp:
            noop = Path(tmp) / "noop.step"
            export_step(Compound.cast(raw), noop)
            baseline = import_step(noop).wrapped
        drift = _volume(baseline) - before
        if abs(candidate-before-drift-delta) > max(0.5, 1e-3*abs(delta)):
            raise ShellCornerBlendMismatch("Excessive STEP volume drift")
        if not preserved:
            original = list(_exterior(baseline, box.ravel()))
            if not _match_exterior(original, remaining):
                raise ShellCornerBlendMismatch("Exterior face changed or missing")
    return {
        "measuredOuterRadiusMm": a.radius,
        "measuredInnerRadiusMm": b.radius,
        "sourceVolumeMm3": before,
        "candidateVolumeMm3": candidate,
        "measuredVolumeDelta": candidate-before,
        "exteriorFacesPreserved": len(original),
        "noopRoundtripDriftMm3": drift,
        "outsideChangeMm3": 0.0,
    }


def execute(source, shape, folder, structured, mark) -> dict:
    box, old, new, t = _parameters(structured)
    raw = shape.wrapped
    mark("shell_corner_select")
    try:
        outer, inner, t = _select(raw, box, old, t)
        if new <= t + 0.1:
            raise ShellCornerBlendError("Target too small for shell thickness")
        result, center, protected = _build(raw, outer, inner, t, new, box, mark)
    except (RuntimeError, Standard_Failure, np.linalg.LinAlgError) as exc:
        raise ShellCornerBlendError("Kernel failed to resize shell corner") from exc
    output = Path(folder) / "candidate.step"
    try:
        if not _valid(result):
            raise ShellCornerBlendMismatch("Invalid resized solid")
        mark("shell_corner_export")
        export_step(Compound.cast(result), output)
        mark("shell_corner_readback")
        after = import_step(output)
        padded = box + np.array([[-1], [1]]) * (1.5*abs(old-new) + 2)
        _verify_cylinders(protected, after.wrapped, padded)
        report = _verify(raw, result, after.wrapped, padded, outer, center, new, t)
    except Exception as exc:
        output.unlink(missing_ok=True)
        if isinstance(exc, ShellCornerBlendMismatch):
            raise
        raise ShellCornerBlendMismatch("STEP verification failed") from exc
    return {
        "operation": "resizeThinShellCornerBlend",
        "expectedOuterRadiusMm": old,
        "targetOuterRadiusMm": new,
        "shellThicknessMm": t,
        **report,
        "structuredPlan": structured,
        "verification": "paired-blend-radii-volume-exterior-faces-and-closed-solid-step-readback",
    }
