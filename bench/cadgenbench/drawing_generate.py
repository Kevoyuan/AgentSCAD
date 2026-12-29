"""Offline orthographic drawing worker. Coordinates are model mm, Y up."""
import hashlib
import json
import math
import platform
import sys
from bisect import bisect_left
from itertools import islice
from pathlib import Path

import build123d
import OCP
from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Section
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BRepTools import BRepTools_WireExplorer
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepLib import BRepLib
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.GCPnts import GCPnts_UniformDeflection
from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Line, GeomAbs_Cylinder, GeomAbs_Plane
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Vec, gp_Pln, gp_Lin
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.ShapeAnalysis import ShapeAnalysis_FreeBounds
from OCP.TopAbs import TopAbs_IN, TopAbs_OUT, TopAbs_REVERSED
from OCP.TopTools import TopTools_HSequenceOfShape
from OCP.HLRAlgo import HLRAlgo_Projector
from OCP.HLRBRep import (HLRBRep_Algo, HLRBRep_HLRToShape, HLRBRep_PolyAlgo,
                         HLRBRep_PolyHLRToShape)
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_EDGE, TopAbs_SHELL, TopAbs_SOLID, TopAbs_VERTEX, TopAbs_FACE, TopAbs_WIRE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

from step_graft import _entities

DEFLECTION = 0.02
MAX_EDGES = 100_000


def probe_runtime():
    return {"python": platform.python_version(), "ocp": OCP.__version__,
            "build123d": build123d.__version__}


def _explore(shape, kind):
    it = TopExp_Explorer(shape, kind)
    while it.More():
        yield it.Current()
        it.Next()


def read_single_solid_step(path):
    # _entities also checks the units on the contexts bound to represented solids.
    _entities(Path(path).read_bytes().decode("latin1"))
    reader = STEPControl_Reader()
    if reader.ReadFile(str(path)) != IFSelect_RetDone:
        raise ValueError("STEP read failed")
    if not reader.TransferRoots() or reader.NbShapes() != reader.NbRootsForTransfer():
        raise ValueError("Incomplete STEP transfer")
    shape = reader.OneShape()
    if shape.IsNull():
        raise ValueError("Empty STEP transfer")
    solids = list(_explore(shape, TopAbs_SOLID))
    if len(solids) != 1:
        raise ValueError("Expected exactly one solid")
    for kind in (TopAbs_SHELL, TopAbs_FACE, TopAbs_WIRE, TopAbs_EDGE, TopAbs_VERTEX):
        if TopExp_Explorer(shape, kind, TopAbs_SOLID).More():
            raise ValueError("Loose geometry outside the solid")
    solid = solids[0]
    shells = list(_explore(solid, TopAbs_SHELL))
    if (not shells or not all(BRep_Tool.IsClosed_s(s) for s in shells)
            or not BRepCheck_Analyzer(solid).IsValid()):
        raise ValueError("Expected a valid closed solid")
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(solid, box, False, False)
    if box.IsVoid() or box.IsOpen():
        raise ValueError("Invalid solid bounds")
    bounds = box.Get()
    if not all(map(math.isfinite, bounds)) or any(bounds[i+3] <= bounds[i] for i in range(3)):
        raise ValueError("Degenerate solid bounds")
    return solid, {"min": bounds[:3], "max": bounds[3:]}


def _unit(v):
    if len(v) != 3 or not all(map(math.isfinite, v)) or math.hypot(*v) < 1e-6:
        raise ValueError("Invalid direction vector")
    # Scale first to avoid overflow in the norm of large finite components.
    peak = max(map(abs, v))
    scaled = [x / peak for x in v]
    norm = math.hypot(*scaled)
    return [x / norm for x in scaled]


def _cross(a, b):
    return [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]]


def _dot(a, b):
    return sum(x*y for x, y in zip(a, b))


def build_view_bases(front, up):
    f, u = _unit(front), _unit(up)
    if abs(_dot(f, u)) > 1e-8:
        raise ValueError("View directions must be orthogonal")
    r = _unit(_cross(u, f))
    iso = _unit([sum(t) for t in zip(r, u, f)])
    ix = _unit(_cross(u, iso))

    def basis(x, y, v):
        if _dot(_cross(x, y), v) <= 0.999999:
            raise ValueError("Invalid handedness")
        return {"xAxis": x, "yAxis": y, "viewDir": v}

    back = [-x for x in f]
    return {"front": basis(r, u, f), "top": basis(r, back, u),
            "right": basis(back, u, r), "left": basis(f, u, [-x for x in r]),
            "iso": basis(ix, _cross(iso, ix), iso)}


def _xy(p):
    return [p.X(), p.Y()]


def encode_curve_2d(edge, layer, edge_class, discretized=False):
    if not BRepLib.BuildCurve3d_s(edge):
        raise ValueError("Missing HLR plane curve")
    curve = BRepAdaptor_Curve(edge)
    a, b = curve.FirstParameter(), curve.LastParameter()
    start, end = _xy(curve.Value(a)), _xy(curve.Value(b))
    common = {"layer": layer, "edgeClass": edge_class, "approximated": False}
    endpoints = {"x1": start[0], "y1": start[1], "x2": end[0], "y2": end[1]}
    if not discretized and curve.GetType() == GeomAbs_Line:
        return {**common, "kind": "line", **endpoints}
    if not discretized and curve.GetType() == GeomAbs_Circle:
        circle = curve.Circle()
        cx, cy = _xy(circle.Location())
        base = {**common, "cx": cx, "cy": cy, "r": circle.Radius()}
        if abs(b - a - math.tau) < 1e-10:
            return {**base, "kind": "circle"}
        mid = _xy(curve.Value((a+b)/2))
        # Angles are in the view frame, independent of the circle's local X and normal.
        t0 = math.atan2(start[1]-cy, start[0]-cx)
        tm = math.atan2(mid[1]-cy, mid[0]-cx)
        delta = (b-a) if (tm-t0) % math.tau < math.pi else -(b-a)
        return {**base, "kind": "arc", **endpoints, "startAngle": t0,
                "endAngle": t0 + delta, "sweep": delta > 0, "largeArc": abs(delta) > math.pi}
    if discretized:
        points = [start, end]
    else:
        samples = GCPnts_UniformDeflection(curve, DEFLECTION)
        if not samples.IsDone() or not 2 <= samples.NbPoints() <= MAX_EDGES:
            raise ValueError("Curve sampling failed or exceeded budget")
        points = [_xy(samples.Value(i)) for i in range(1, samples.NbPoints()+1)]
    return {**common, "kind": "polyline", "points": points, "approximated": True,
            "curveType": "PolyHLR" if discretized else curve.GetType().name.removeprefix("GeomAbs_"),
            "deflectionMm": DEFLECTION}


def _key(p):
    def point(*coords):
        return tuple(round(c, 8) for c in coords)

    if p["kind"] == "polyline":
        pts = tuple(point(*xy) for xy in p["points"])
        return ("polyline", min(pts, pts[::-1]))
    if p["kind"] == "circle":
        return ("circle", point(p["cx"], p["cy"], p["r"]))
    ends = sorted([point(p["x1"], p["y1"]), point(p["x2"], p["y2"])])
    if p["kind"] == "line":
        return ("line", *ends)
    mid = (p["startAngle"] + p["endAngle"]) / 2
    return ("arc", *ends, point(p["cx"] + p["r"]*math.cos(mid), p["cy"] + p["r"]*math.sin(mid)))


def _projector(basis):
    return HLRAlgo_Projector(gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(*basis["viewDir"]),
                                    gp_Dir(*basis["xAxis"])))


def _linear_support(p):
    # Edge-on circles may appear as splines doubling back along a straight edge.
    if p["kind"] == "line":
        pts = [(p["x1"], p["y1"]), (p["x2"], p["y2"])]
    elif p["kind"] == "polyline":
        pts = p["points"]
    else:
        return None
    axis = int(max(y for x, y in pts)-min(y for x, y in pts) >
               max(x for x, y in pts)-min(x for x, y in pts))
    a = min(pts, key=lambda pt: pt[axis])
    b = max(pts, key=lambda pt: pt[axis])
    lo, hi = a[axis], b[axis]
    if hi-lo < 1e-8:
        return None
    slope = (b[1-axis]-a[1-axis])/(hi-lo)
    intercept = a[1-axis]-lo*slope
    if any(abs(pt[1-axis]-pt[axis]*slope-intercept) > 1e-8 for pt in pts):
        return None
    return (axis, round(slope, 9), round(intercept, 8)), lo, hi


def _remove_occluded_duplicates(edges):
    # OCCT can split the far rim at different vertices than the near rim.
    intervals = {}
    for p in edges:
        support = _linear_support(p)
        if p["layer"] == "visible" and support:
            key, lo, hi = support
            intervals.setdefault(key, []).append((lo, hi))
    for key, ranges in intervals.items():
        merged = []
        for lo, hi in sorted(ranges):
            if merged and lo <= merged[-1][1] + 1e-8:
                merged[-1] = (merged[-1][0], max(hi, merged[-1][1]))
            else:
                merged.append((lo, hi))
        intervals[key] = merged
    for p in edges:
        support = _linear_support(p) if p["layer"] == "hidden" else None
        if not support or support[0] not in intervals:
            yield p
            continue
        key, lo, hi = support
        ranges = intervals[key]
        start = bisect_left(ranges, lo-1e-8, key=lambda pair: pair[1])
        if start < len(ranges) and ranges[start][0] <= lo+1e-8 and ranges[start][1] >= hi-1e-8:
            continue
        if p["kind"] != "line":
            yield p
            continue
        axis = key[0]
        a, b = [p["x1"], p["y1"]], [p["x2"], p["y2"]]

        def segment(x, y):
            def at(t):
                return [u+(v-u)*((t-a[axis])/(b[axis]-a[axis])) for u, v in zip(a, b)]
            return dict(p, x1=at(x)[0], y1=at(x)[1], x2=at(y)[0], y2=at(y)[1])

        for i in range(start, len(ranges)):
            left, right = ranges[i]
            if left >= hi:
                break
            if left > lo+1e-8:
                yield segment(lo, left)
            lo = max(lo, right)
        if hi > lo+1e-8:
            yield segment(lo, hi)


def _extract(result, hidden, poly):
    groups = [("visible", "sharp", result.VCompound),
              ("visible", "outline", result.OutLineVCompound),
              ("visible", "smooth", result.Rg1LineVCompound)]
    if hidden:
        groups.extend([("hidden", "sharp", result.HCompound),
                       ("hidden", "outline", result.OutLineHCompound)])
    unique = {}
    count = 0
    for layer, edge_class, extract in groups:
        shape = extract()
        if shape.IsNull():
            continue
        for item in _explore(shape, TopAbs_EDGE):
            count += 1
            if count > MAX_EDGES:
                raise ValueError("HLR edge budget exceeded")
            p = encode_curve_2d(TopoDS.Edge_s(item), layer, edge_class, poly)
            key = _key(p)
            if p["kind"] == "line" and key[1] == key[2]:
                continue
            unique.setdefault(key, p)  # Visible groups precede hidden groups.
    if not any(p["layer"] == "visible" for p in unique.values()):
        raise ValueError("No visible HLR edges")
    return list(_remove_occluded_duplicates([unique[key] for key in sorted(unique)]))


def project_view_exact(solid, basis, include_hidden=True):
    algo = HLRBRep_Algo()
    algo.Add(solid)
    algo.Projector(_projector(basis))
    algo.Update()
    algo.Hide()
    return _extract(HLRBRep_HLRToShape(algo), include_hidden, False)


def _project_poly(solid, basis, include_hidden):
    mesh = BRepMesh_IncrementalMesh(solid, DEFLECTION, False, 0.1, False)
    if not mesh.IsDone():
        raise ValueError("Fallback meshing failed")
    algo = HLRBRep_PolyAlgo()
    algo.Load(solid)
    algo.Projector(_projector(basis))
    algo.Update()
    result = HLRBRep_PolyHLRToShape()
    result.Update(algo)
    return _extract(result, include_hidden, True)


def project_views(solid, spec):
    bases = build_view_bases(spec["frontViewDirection"], spec["upDirection"])
    hidden = spec.get("includeHiddenLines", True)
    views = []
    total = 0
    for name in spec["requestedViews"]:
        basis = bases[name]
        method = "exact_hlr"
        try:
            edges = project_view_exact(solid, basis, hidden)
            if not edges:
                raise ValueError("Empty exact projection")
        except Exception:
            if not spec.get("allowDiscretizedFallback", False):
                raise
            method = "discretized_poly_hlr"
            edges = _project_poly(solid, basis, hidden)
        total += len(edges)
        if total > MAX_EDGES:
            raise ValueError("Drawing edge budget exceeded")
        tolerance = DEFLECTION if any(p["approximated"] for p in edges) else None
        views.append({"name": name, "basis": basis, "projectionMethod": method,
                      "approximationToleranceMm": tolerance, "primitives": edges})
    return views


# D2 measurements are always made in the original STEP coordinate frame.
AXES = ((1, 0, 0), (0, 1, 0), (0, 0, 1))
EPS = 1e-4


def _offset(p, axis, distance):
    return [x + distance*y for x, y in zip(p, axis)]


def _project(point, basis):
    return [_dot(point, basis[k]) for k in ("xAxis", "yAxis")]


def _aligned(axis):
    return next((i for i, x in enumerate(axis) if abs(abs(x)-1) < 1e-10), None)


def _line_hits(intersector, point, axis, lo, hi):
    intersector.Perform(gp_Lin(gp_Pnt(*point), gp_Dir(*axis)), lo, hi)
    if not intersector.IsDone():
        raise ValueError("Solid intersection failed")
    return sorted(((intersector.WParameter(i), intersector.Face(i))
                   for i in range(1, intersector.NbPnt()+1)), key=lambda hit: hit[0])


def _bore_ends(feature, classifier, intersector, reach):
    # A local void can be an enclosed pocket. Require an unobstructed ray
    # to the exterior too. Conservatively omit unknown depth/end conditions.
    a, b = feature["pointsMm"]
    axis = feature["axis"]
    length = math.dist(a, b)
    hits = _line_hits(intersector, a, axis, -reach, length+reach)
    if any(EPS < t < length-EPS for t, _ in hits):
        return
    states = []
    for p, t, sign in ((a, 0, -1), (b, length, 1)):
        classifier.Perform(gp_Pnt(*_offset(p, axis, sign*EPS)), 1e-7)
        state = classifier.State()
        if state == TopAbs_OUT and not any((u-t)*sign > EPS for u, _ in hits):
            states.append("open")
        elif state == TopAbs_IN:
            for u, face in hits:
                surface = BRepAdaptor_Surface(face)
                if (abs(t-u) < EPS and surface.GetType() == GeomAbs_Plane and
                        abs(_dot(surface.Plane().Axis().Direction().Coord(), axis)) > 1-1e-10):
                    states.append("floor")
                    break
    if states == ["open", "open"]:
        # A counterbore can share the through-hole's unobstructed center
        # ray. Reject a shoulder or obstruction just inside its own rim.
        radial = _unit(_cross(axis, min(AXES, key=lambda x: abs(_dot(axis, x)))))
        for r in (radial, _cross(axis, radial)):
            for sign in (-1, 1):
                origin = _offset(a, r, sign*(feature["radiusMm"]-EPS))
                if _line_hits(intersector, origin, axis, -reach, length+reach):
                    return
        feature["passageVerified"] = True
    elif sorted(states) == ["floor", "open"]:
        feature["blindDepthMm"] = length


def _cylinder_patch(surface, face):
    cylinder = surface.Cylinder()
    axis = list(cylinder.Axis().Direction().Coord())
    if axis[max(range(3), key=lambda i: abs(axis[i]))] < 0:
        axis = [-x for x in axis]
    p = cylinder.Location().Coord()
    origin = _offset(p, axis, -_dot(p, axis))
    u, v = surface.FirstUParameter(), surface.FirstVParameter()
    end = surface.LastUParameter()
    span = sorted(_dot(surface.Value(u, t).Coord(), axis) for t in (v, surface.LastVParameter()))
    point, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    surface.D1((u+end)/2, v, point, du, dv)
    normal = du.Crossed(dv).Normalized()
    if face.Orientation() == TopAbs_REVERSED:
        normal.Reverse()
    center = _offset(origin, axis, _dot(point.Coord(), axis))
    radial = _unit([a-b for a, b in zip(point.Coord(), center)])
    # Express split faces in one angular frame, regardless of STEP seam.
    x = _unit(_cross(axis, min(AXES, key=lambda a: abs(_dot(axis, a)))))
    mid = math.atan2(_dot(radial, _cross(axis, x)), _dot(radial, x))
    start = (mid - (end-u)/2) % math.tau
    return dict(axis=axis, origin=origin, radius=cylinder.Radius(), span=span,
                internal=_dot(radial, normal.Coord()) < 0, normal=normal.Coord(),
                radial=radial, interval=(start, start+end-u))


def _full_circle(patches):
    intervals = []
    for p in patches:
        a, b = p["interval"]
        intervals.append((a, b))
        if b > math.tau:
            intervals.append((0, b-math.tau))
    edge = 0
    for a, b in sorted(intervals):
        if a-edge > 1e-3:
            return False
        edge = max(edge, b)
    return edge >= math.tau-1e-3


def _group_patches(patches):
    groups = []
    for p in sorted(patches, key=lambda x: (x["span"], x["origin"], x["interval"])):
        for group in groups:
            q = group[0]
            if (p["internal"] == q["internal"] and math.dist(p["axis"], q["axis"]) < 1e-8
                    and math.dist(p["origin"], q["origin"]) <= EPS
                    and abs(p["radius"]-q["radius"]) <= EPS
                    and p["span"][0] <= max(r["span"][1] for r in group)+EPS):
                group.append(p)
                break
        else:
            groups.append([p])
    return groups


def _feature(kind, axis, a, b, value, **extra):
    return dict(kind=kind, axis=axis, centerMm=[(x+y)/2 for x, y in zip(a, b)],
                pointsMm=[a, b], nominalValue=value, **extra)


def extract_brep_features(solid, bounds):
    low, high = bounds["min"], bounds["max"]
    features, patches, steps, angles = [], [], {}, []
    for i, axis in enumerate(AXES):
        extent = high[i]-low[i]
        features.append(_feature("overall", axis, low, _offset(low, axis, extent), extent,
                                 id="overall_"+"xyz"[i]))
    for item in _explore(solid, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() == GeomAbs_Cylinder:
            patches.append(_cylinder_patch(surface, face))
        if surface.GetType() != GeomAbs_Plane:
            continue
        plane = surface.Plane()
        normal = list(plane.Axis().Direction().Coord())
        if face.Orientation() == TopAbs_REVERSED:
            normal = [-x for x in normal]
        i = _aligned(normal)
        vertices = sorted({BRep_Tool.Pnt_s(TopoDS.Vertex_s(v)).Coord()
                           for v in _explore(face, TopAbs_VERTEX)})
        if i is not None:
            t = plane.Location().Coord()[i]
            if not low[i]+1e-3 < t < high[i]-1e-3 or not vertices:
                continue
            # A circular pocket floor is accounted for by its bore depth.
            if (len(list(_explore(face, TopAbs_WIRE))) == 1 and
                    not any(BRepAdaptor_Curve(TopoDS.Edge_s(e)).GetType() == GeomAbs_Line
                            for e in _explore(face, TopAbs_EDGE))):
                continue
            ends = (low[i], high[i]) if normal[i] < 0 else (high[i], low[i])
            end = min(ends, key=lambda v: abs(t-v))
            a = vertices[0]
            steps[i, round(t, 7)] = _feature("step", AXES[i], a, _offset(a, AXES[i], end-t),
                                             abs(end-t), normal=normal)
        else:
            side = [j for j, x in enumerate(normal) if abs(x) < 1e-8]
            if len(side) != 1 or len(vertices) < 2:
                continue
            axis = AXES[side[0]]
            along = _cross(normal, axis)
            ordered = sorted(vertices, key=lambda v: _dot(v, along))
            a, b = ordered[0], ordered[-1]
            theta = math.degrees(math.acos(min(1, abs(next(x for x in along if abs(x) > 1e-8)))))
            if 1e-3 < theta < 90-1e-3:
                angles.append(_feature("angle", axis, a, b, theta, normal=normal))
    classifier = BRepClass3d_SolidClassifier(solid)
    intersector = IntCurvesFace_ShapeIntersector()
    intersector.Load(solid, 1e-7)
    for group in _group_patches(patches):
        p = group[0]
        axis, radius = p["axis"], p["radius"]
        lo = min(g["span"][0] for g in group)
        hi = max(g["span"][1] for g in group)
        a, b = [_offset(p["origin"], axis, t) for t in (lo, hi)]
        full = _full_circle(group)
        kind = ("bore" if p["internal"] else "cylinder") if full else "radius"
        feature = _feature(kind, axis, a, b, radius*(2 if full else 1), radiusMm=radius,
                           axialSpanMm=[lo, hi], normal=p["normal"],
                           rimPointMm=_offset(a, p["radial"], radius))
        if full:
            feature["diameterMm"] = radius*2
        if kind == "bore":
            feature["passageVerified"] = False
            _bore_ends(feature, classifier, intersector, math.dist(low, high)+1)
        features.append(feature)
    features.extend(steps[key] for key in sorted(steps))
    features.extend(f for f in angles if sum(abs(f["nominalValue"]-g["nominalValue"]) < 1e-3
                                            for g in angles) == 1)
    counters = {}
    for f in features:
        if "id" in f:
            continue
        prefix = f["kind"]
        if prefix == "step":
            prefix += "_" + ("width", "depth", "height")[_aligned(f["axis"])]
        counters[prefix] = counters.get(prefix, 0)+1
        f["id"] = prefix if counters[prefix] == 1 else f"{prefix}_{counters[prefix]}"
    return features


def _matches(f, selector):
    if selector["kind"] != f["kind"]:
        return False
    i = _aligned(f["axis"])
    if "axis" in selector and i != "xyz".index(selector["axis"]):
        return False
    tol = selector.get("toleranceMm", EPS)
    for field in ("radiusMm", "diameterMm"):
        if field in selector and abs(f[field]-selector[field]) > tol:
            return False
    if "centerMm" in selector:
        delta = [a-b for a, b in zip(selector["centerMm"], f["centerMm"])]
        if math.hypot(*_cross(delta, f["axis"])) > tol or abs(_dot(delta, f["axis"])) > (
                f["axialSpanMm"][1]-f["axialSpanMm"][0])/2 + tol:
            return False
    return True


def _step_matches(features, selector):
    # Auto uses the nearer end. Explicit selections may instead reference
    # the far end, or two interior planes. Always snap both to model values.
    i = "xyz".index(selector["axis"])
    tol = selector.get("toleranceMm", EPS)
    planes = {p[i]: None for p in features[i]["pointsMm"]}
    planes.update({f["pointsMm"][0][i]: f for f in features if _matches(f, selector)})
    lo, hi = sorted((selector["fromMm"], selector["toMm"]))
    for a, first in planes.items():
        if abs(a-lo) > tol:
            continue
        for b, second in planes.items():
            if a >= b or abs(b-hi) > tol or not (first or second):
                continue
            plane = first or second
            p = plane["pointsMm"][0]
            q = _offset(p, AXES[i], b-a if first else a-b)
            yield _feature("step", AXES[i], p, q, b-a, normal=plane["normal"], id=plane["id"])


def _number(value):
    return f"{value:.6f}".rstrip("0").rstrip(".") or "0"


def _label(f):
    label = _number(f["nominalValue"])
    if f["kind"] == "radius":
        return "R"+label
    if f["kind"] in ("cylinder", "bore"):
        label = "Ø"+label
        if f.get("passageVerified"):
            label += " THRU"
        elif "blindDepthMm" in f:
            label += " ↧"+_number(f["blindDepthMm"])
    if f["kind"] == "angle":
        label += "°"
    return label


def center_features(features, bases):
    centers = []
    for f in features:
        if "radiusMm" not in f:
            continue
        for name, basis in bases.items():
            alignment = abs(_dot(f["axis"], basis["viewDir"]))
            if alignment > 1-1e-9:
                kind, points = "mark", [_project(f["centerMm"], basis)]
            elif alignment < 1e-9 and f["kind"] != "radius":
                kind, points = "centerline", [_project(p, basis) for p in f["pointsMm"]]
            else:
                continue
            centers.append(dict(featureId=f["id"], view=name, kind=kind, points=points))
    return centers


def recommend_layout(solid, bounds, features, fixed=False):
    spans = [b-a for a, b in zip(bounds["min"], bounds["max"])]
    rounds = [f for f in features if f["kind"] in ("bore", "cylinder") and _aligned(f["axis"]) is not None]
    bores = [f for f in rounds if f["kind"] == "bore"]
    axes = [_aligned(f["axis"]) for f in bores or rounds]
    k = max(range(3), key=lambda i: (axes.count(i), -spans[i]))
    transverse = [i for i in range(3) if i != k]
    front = [(-1 if k == 1 else 1)*x for x in AXES[k]]
    up = AXES[min(transverse, key=lambda i: (spans[i], -i))]
    if fixed:
        front, up = [0, -1, 0], [0, 0, 1]
    bases = build_view_bases(front, up)
    views = ["front", "top", "right", "iso"]
    reasons = [f"Bounding aspect ratio {max(spans)/min(spans):.3g}:1.",
               "Fixed default axes." if fixed else f"Front along {'xyz'[k]}, {axes.count(k)} aligned round features."]

    def coaxial(face):
        surface = BRepAdaptor_Surface(TopoDS.Face_s(face))
        if surface.GetType() == GeomAbs_Plane:
            return _aligned(surface.Plane().Axis().Direction().Coord()) == k
        if surface.GetType() != GeomAbs_Cylinder:
            return False
        axis = surface.Cylinder().Axis()
        return (_aligned(axis.Direction().Coord()) == k and all(
            abs(axis.Location().Coord()[i] - (bounds["min"][i]+bounds["max"][i])/2) < EPS
            for i in transverse))

    if rounds and all(coaxial(face) for face in _explore(solid, TopAbs_FACE)):
        views.remove("top" if _aligned(bases["right"]["viewDir"]) == k else "right")
        reasons.append("Coaxial cylinders and normal end planes give identical longitudinal profiles.")
    hints = dict(recommendedFrontDirection=front, recommendedUpDirection=up,
                 recommendedViews=views, rationale=reasons, deduplicated=[])
    if bores:
        bore = max((f for f in bores if _aligned(f["axis"]) == k), key=lambda f: f["diameterMm"])
        parent = next((name for name in views if _aligned(bases[name]["viewDir"]) == k), None)
        if parent is not None:
            i = max(transverse, key=spans.__getitem__)
            hints["recommendedSection"] = dict(label="A", planeAxis="xyz"[i],
                                               positionMm=bore["centerMm"][i], keepSide=1, parentView=parent)
            reasons.append("Section through the axis of " + bore["id"] + ".")
    return hints


def select_dimensions(features, spec, bases, source_sha, views=None, deduplicated=None):
    def suppress(feature, kind, reason):
        if deduplicated is not None:
            deduplicated.append(dict(featureId=feature["id"], kind=kind, reason=reason))

    config = spec.get("dimensioning", {"mode": "none"})
    if config["mode"] == "none":
        return []
    selected = config["mode"] == "selected"
    excluded = set(config.get("excludeIds", []))
    origin = config.get("datumOriginMm", features[0]["pointsMm"][0])
    candidates, dimensions, seen = [], [], set()
    if selected:
        for selector in config["selectors"]:
            choices = (_step_matches(features, selector) if selector["kind"] == "step"
                       else (f for f in features if _matches(f, selector)))
            matches = list(islice(choices, 2))
            if len(matches) != 1:
                count = "2 or more" if matches else "0"
                raise ValueError(f'Selector {selector["id"]} matched {count} features, expected exactly one')
            candidates.append((selector["id"], matches[0]))
    else:
        candidates = [(f["id"], f) for f in features]
    visible = {v["name"]: [p for p in v["primitives"] if p["layer"] == "visible"] for v in views or []}

    def choose(f):
        for name in ("front", "top", "right", "left"):
            if name not in spec["requestedViews"]:
                continue
            basis = bases[name]
            if f["kind"] in ("overall", "step", "location"):
                i = next((i for i, key in enumerate(("xAxis", "yAxis"))
                          if abs(_dot(f["axis"], basis[key])) > 1-1e-9), None)
                if i is None:
                    continue
                if f["kind"] == "step" and visible:
                    t = _project(f["pointsMm"][0], basis)[i]
                    key = "xy"[i]
                    if not any((p["kind"] == "line" and all(abs(p[key+k]-t) < EPS for k in "12"))
                               or (p["kind"] == "polyline" and all(abs(q[i]-t) < EPS for q in p["points"]))
                               for p in visible[name]):
                        continue
            elif abs(_dot(f["axis"], basis["viewDir"])) < 1-1e-9:
                continue
            elif visible and f["kind"] == "angle":
                a, b = [_project(p, basis) for p in f["pointsMm"]]
                if not any(p["kind"] == "line" and
                           all(min(math.dist(q, [p["x"+k], p["y"+k]]) for k in "12") < EPS
                               for q in (a, b)) for p in visible[name]):
                    continue
            elif visible:
                c = _project(f["centerMm"], basis)
                if not any(p["kind"] in ("circle", "arc") and abs(p["r"]-f["radiusMm"]) < EPS
                           and math.dist(c, [p["cx"], p["cy"]]) < EPS for p in visible[name]):
                    continue
            return name

    def emit(identifier, feature, view, parent=None):
        if identifier in excluded:
            return
        anchor = {k: feature[k] for k in ("axis", "normal", "centerMm", "pointsMm", "radiusMm",
                                          "passageVerified", "blindDepthMm", "rimPointMm") if k in feature}
        anchor.update(sourceSha256=source_sha, entityType=feature["kind"], featureId=parent or feature["id"],
                      datumMode="declared" if "datumOriginMm" in config else "part-min-corner",
                      datumOriginMm=origin)
        dimensions.append(dict(id=identifier, anchor=anchor, nominalValue=feature["nominalValue"],
                               unit="deg" if feature["kind"] == "angle" else "mm", kind=feature["kind"],
                               preferredView=view, label=_label(feature), source="brep_nominal"))

    for identifier, f in candidates:
        if identifier in excluded or f["id"] in excluded:
            continue
        view = choose(f)
        if view is None:
            if selected:
                raise ValueError(f"No visible orthographic view for {identifier}")
            continue
        if not selected and f["kind"] == "radius":
            key = ("radius", round(f["radiusMm"], 6))
            if key in seen:
                suppress(f, "radius", "Equal radius already dimensioned")
                continue
            seen.add(key)
        emit(identifier, f, view)
        if f["kind"] == "bore" and not selected:
            # A concentric sleeve needs no redundant half-diameter offsets.
            if "datumOriginMm" not in config and any(
                    g["kind"] == "cylinder" and math.dist(f["axis"], g["axis"]) < 1e-8
                    and math.dist(_cross(f["centerMm"], f["axis"]),
                                  _cross(g["centerMm"], f["axis"])) <= EPS
                    and all(abs(g["diameterMm"]-features[i]["nominalValue"]) < EPS
                            for i in range(3) if abs(f["axis"][i]) < 1e-9)
                    for g in features):
                for i in range(3):
                    if abs(f["axis"][i]) < 1e-9:
                        suppress(f, "location", "Coaxial sleeve offset " + "xyz"[i])
                continue
            for i, axis in enumerate(AXES):
                if abs(_dot(axis, f["axis"])) > 1e-9 or not any(
                        abs(_dot(axis, bases[view][k])) > 1-1e-9 for k in ("xAxis", "yAxis")):
                    continue
                b = f["centerMm"]
                distance = b[i]-origin[i]
                key = (view, i, round(distance, 6))
                if key in seen:
                    suppress(f, "location", "Repeated offset in " + view + " along " + "xyz"[i])
                    continue
                if abs(distance) < EPS:
                    continue
                seen.add(key)
                location = _feature("location", axis, _offset(b, axis, -distance), b, abs(distance))
                emit(identifier+"_location_"+"xyz"[i], location, view, f["id"])
    if not dimensions:
        raise ValueError("No dimensions resolved in the requested views")
    return dimensions[:config.get("maxDimensions", 24)]


def _section_loops(solid, plane, basis):
    section = BRepAlgoAPI_Section(solid, plane)
    if not section.IsDone():
        raise ValueError("Section intersection failed")
    edges, wires = TopTools_HSequenceOfShape(), TopTools_HSequenceOfShape()
    for edge in _explore(section.Shape(), TopAbs_EDGE):
        edges.Append(edge)
    ShapeAnalysis_FreeBounds.ConnectEdgesToWires_s(edges, 1e-6, False, wires)
    loops = []
    count = 0
    for i in range(1, wires.Length()+1):
        explorer = BRepTools_WireExplorer(TopoDS.Wire_s(wires.Value(i)))
        points = []
        while explorer.More():
            edge = explorer.Current()
            curve = BRepAdaptor_Curve(edge)
            sampler = GCPnts_UniformDeflection(curve, DEFLECTION)
            if not sampler.IsDone() or not 2 <= sampler.NbPoints() <= MAX_EDGES:
                raise ValueError("Invalid section curve")
            part = [_project(sampler.Value(k).Coord(), basis) for k in range(1, sampler.NbPoints()+1)]
            if edge.Orientation() == TopAbs_REVERSED:
                part.reverse()
            if points and math.dist(points[-1], part[0]) > 1e-6:
                raise ValueError("Disconnected section")
            points.extend(part[1:] if points else part)
            count += 1
            explorer.Next()
        if len(points) < 4 or math.dist(points[0], points[-1]) > 1e-6:
            raise ValueError("Open section loop")
        points[-1] = points[0]
        loops.append(points)
    if not loops or count != edges.Length():
        raise ValueError("Section missed solid or has incomplete loops")

    def contains(loop, point):
        x, y = point
        return sum((b > y) != (d > y) and x < a+(c-a)*(y-b)/(d-b)
                   for (a, b), (c, d) in zip(loop, loop[1:])) % 2

    return [dict(points=p, kind="void" if sum(contains(q, p[0]) for q in loops if q is not p) % 2
                 else "material") for p in loops]


def _hatch(solid, basis, point, loops, pitch):
    # Clip against native faces, not the sampled loop polygons. In particular,
    # chords of a circular hole would allow hatching into the void.
    x, y = basis["xAxis"], basis["yAxis"]
    along = _unit(_offset(x, y, 1))
    across = _unit(_offset(y, x, -1))
    xy = [p for loop in loops for p in loop["points"]]
    levels = [(b-a)/math.sqrt(2) for a, b in xy]
    extent = max(math.hypot(*p) for p in xy)+1
    middle = (min(levels)+max(levels))/2
    limit = math.ceil((max(levels)-middle)/pitch)
    if limit > 10000:
        raise ValueError("Section hatch budget exceeded")
    classifier = BRepClass3d_SolidClassifier(solid)
    intersector = IntCurvesFace_ShapeIntersector()
    intersector.Load(solid, 1e-7)
    segments = []
    for index in range(-limit, limit+1):
        start = _offset(point, across, middle+index*pitch)
        hits = _line_hits(intersector, start, along, -extent, extent)
        for (a, _), (b, _) in zip(hits, hits[1:]):
            if b-a <= 0.02:
                continue
            classifier.Perform(gp_Pnt(*_offset(start, along, (a+b)/2)), 1e-7)
            if classifier.State() == TopAbs_IN:
                p, q = [_project(_offset(start, along, t), basis) for t in (a+0.005, b-0.005)]
                segments.append(dict(index=index, x1=p[0], y1=p[1], x2=q[0], y2=q[1]))
                if len(segments) > MAX_EDGES:
                    raise ValueError("Section hatch budget exceeded")
    if not segments:
        raise ValueError("No solid material at section")
    return segments


def project_section_view(solid, bounds, section_spec, bases, scale=2):
    k = "xyz".index(section_spec["planeAxis"])
    position, side = section_spec["positionMm"], section_spec["keepSide"]
    low, high = bounds["min"], bounds["max"]
    if not low[k] < position < high[k]:
        raise ValueError("Section plane outside solid interior")
    parent = bases[section_spec["parentView"]]
    axis = AXES[k]
    if abs(_dot(parent["viewDir"], axis)) > 1e-9:
        raise ValueError("Cutting plane must be edge-on in parent view")
    normal = [side*v for v in axis]
    point = [position*v for v in axis]
    direction = [-v for v in normal]
    up = parent["yAxis"] if abs(_dot(parent["yAxis"], axis)) < 1e-9 else parent["viewDir"]
    right = _unit(_cross(up, direction))
    basis = dict(xAxis=right, yAxis=_cross(direction, right), viewDir=direction)
    loops = _section_loops(solid, gp_Pln(gp_Pnt(*point), gp_Dir(*axis)), basis)
    # Auto scale uses an integer subset of the 2:1 hatch lattice on the sheet.
    pitch = 2.75/scale
    hatch = _hatch(solid, basis, point, loops, pitch)
    a, b = [v-1 for v in low], [v+1 for v in high]
    (b if side > 0 else a)[k] = position
    cutter = BRepPrimAPI_MakeBox(gp_Pnt(*a), gp_Pnt(*b)).Shape()
    cut = BRepAlgoAPI_Cut(solid, cutter)
    if not cut.IsDone() or not BRepCheck_Analyzer(cut.Shape()).IsValid():
        raise ValueError("Section cut failed")
    primitives = project_view_exact(cut.Shape(), basis, False)
    tangent = _unit(_cross(parent["viewDir"], axis))
    ends = [sum(v*(lo if v*sign < 0 else hi) for v, lo, hi in zip(tangent, low, high))
            for sign in (-1, 1)]
    p, q = [_project(_offset(point, tangent, t), parent) for t in ends]
    return dict(**section_spec, basis=basis, loops=loops, loopDeflectionMm=DEFLECTION,
                hatch=hatch, hatchPitchMm=pitch, projectionMethod="exact_hlr", primitives=primitives,
                approximationToleranceMm=DEFLECTION if any(p["approximated"] for p in primitives) else None,
                cuttingPlane=dict(x1=p[0], y1=p[1], x2=q[0], y2=q[1], direction=_project(normal, parent)))


def main():
    if sys.argv[1:] == ["--probe"]:
        print(json.dumps(probe_runtime()))
        return
    stage = "input"
    try:
        if sys.argv[1] == "--recommend":
            solid, bounds = read_single_solid_step(Path(sys.argv[2]))
            hints = recommend_layout(solid, bounds, extract_brep_features(solid, bounds),
                                     fixed="--fixed" in sys.argv)
            print(json.dumps(hints, allow_nan=False))
            return
        path, spec_path = map(Path, sys.argv[1:])
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != spec["sourceSha256"]:
            raise ValueError("STEP snapshot hash mismatch")
        solid, bounds = read_single_solid_step(path)
        stage = "projection"
        result = {"sourceSha256": digest, "runtime": probe_runtime(),
                  "modelBoundsMm": bounds, "views": project_views(solid, spec)}
        if spec.get("schemaVersion") == "drawing-spec/2":
            bases = {v["name"]: v["basis"] for v in result["views"]}
            if "sectionView" in spec:
                ratio = spec["scale"]
                scale = 2 if ratio == "auto" else ratio["numerator"]/ratio["denominator"]
                result["section"] = project_section_view(solid, bounds, spec["sectionView"], bases, scale)
            if spec["dimensioning"]["mode"] != "none":
                stage = "dimensions"
                features = extract_brep_features(solid, bounds)
                hints = recommend_layout(solid, bounds, features)
                result.update(layoutHints=hints, features=features, centers=center_features(features, bases),
                              dimensions=select_dimensions(features, spec, bases, digest, result["views"],
                                                           hints["deduplicated"]))
        print(json.dumps(result, allow_nan=False, separators=(",", ":")))
    except Exception as exc:
        print(json.dumps({"stage": stage, "error": str(exc)[:1000] or type(exc).__name__}))


if __name__ == "__main__":
    main()
