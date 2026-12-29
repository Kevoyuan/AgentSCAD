"""Offline orthographic drawing worker. Coordinates are model mm, Y up."""
import hashlib
import json
import math
import platform
import sys
from bisect import bisect_left
from pathlib import Path

import build123d
import OCP
from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepLib import BRepLib
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.GCPnts import GCPnts_UniformDeflection
from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Line
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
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


def main():
    if sys.argv[1:] == ["--probe"]:
        print(json.dumps(probe_runtime()))
        return
    stage = "input"
    try:
        path, spec_path = map(Path, sys.argv[1:])
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != spec["sourceSha256"]:
            raise ValueError("STEP snapshot hash mismatch")
        solid, bounds = read_single_solid_step(path)
        stage = "projection"
        result = {"sourceSha256": digest, "runtime": probe_runtime(),
                  "modelBoundsMm": bounds, "views": project_views(solid, spec)}
        print(json.dumps(result, allow_nan=False, separators=(",", ":")))
    except Exception as exc:
        print(json.dumps({"stage": stage, "error": str(exc)[:1000] or type(exc).__name__}))


if __name__ == "__main__":
    main()
