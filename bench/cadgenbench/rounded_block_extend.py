"""Fixed-interface growth of an isolated rounded rectangular STEP terminal.

Typed intent only. Translate an analytic cap, rim and corners without changing
their trims, extend only straight axial rails, and require native root edges on
the selected parent face. Adjacent attachment blends and non-prismatic rails
are outside this subset. Proof is required after STEP readback.
"""
from collections import Counter, defaultdict
import math

from build123d import GeomType, Plane, Solid, Vector
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepTools import BRepTools_WireExplorer
from OCP.GeomAbs import GeomAbs_Line

from step_boundary import BoundaryProofError, _face_signature, verify_unchanged_boundary_outside
from step_graft import (
    UnsupportedStepGraft, _edge, _edges, _entities, _ENTITY, _kind, _point,
    _refs, _shell, _vector,
)
from terminal_shorten import UnsupportedTerminal, _motion_coordinates

_KIND = "extendRoundedRectTerminal"
_COORD_EPS = 1e-6
_MEASURE_EPS = 1e-4
_MATERIAL_LIMIT_MM3 = 0.001
_KEYS = {
    "kind", "axis", "direction", "expectedCenterMm", "expectedAreaMm2",
    "expectedFixedCenterMm", "expectedFixedAreaMm2", "expectedHeightMm",
    "targetHeightMm",
}


class UnsupportedRoundedBlock(UnsupportedTerminal):
    """The selected terminal, datum or proof is outside the guarded subset."""


class RoundedBlockMismatch(ValueError):
    """Usable readback measured a wrong target or impermissible change."""


def _check(condition, reason):
    if not condition:
        raise UnsupportedRoundedBlock(reason)


def _require_match(condition, reason):
    if not condition:
        raise RoundedBlockMismatch(reason)


def _vector3(v):
    return (isinstance(v, list) and len(v) == 3
            and all(type(x) in (float, int) and math.isfinite(x) and abs(x) <= 1e8 for x in v))


def _number(v, upper):
    return type(v) in (float, int) and math.isfinite(v) and 0 < v <= upper


def _close_area(a, b):
    return math.isclose(a, b, abs_tol=_MEASURE_EPS, rel_tol=1e-8)


def rectangular_runs(face):
    """Recover four native straight runs, allowing only collinear subdivisions."""
    if face.geom_type != GeomType.PLANE or len(face.wires()) != 1:
        return None
    wire = face.outer_wire()
    n = len(wire.edges())
    if not 4 <= n <= 24:
        return None
    explore = BRepTools_WireExplorer(wire.wrapped, face.wrapped)
    points = []
    while explore.More() and len(points) <= n:
        edge = explore.Current()
        if BRepAdaptor_Curve(edge).GetType() != GeomAbs_Line:
            return None
        points.append(Vector(*BRep_Tool.Pnt_s(explore.CurrentVertex()).Coord()))
        explore.Next()
    if len(points) != n:
        return None
    edges = [points[(i+1) % n]-p for i,p in enumerate(points)]
    if any(e.length <= _COORD_EPS for e in edges):
        return None
    turns = [i for i in range(n) if edges[i-1].normalized().dot(edges[i].normalized()) < 1-1e-10]
    if len(turns) != 4:
        return None
    c = [points[i] for i in turns]
    d = [c[(i+1) % 4]-v for i,v in enumerate(c)]
    if (any(v.length <= _COORD_EPS for v in d)
            or any(abs(v.normalized().dot(d[(i+1) % 4].normalized())) > 1e-9 for i,v in enumerate(d))
            or any(abs(d[i].length-d[i+2].length) > _MEASURE_EPS for i in (0,1))
            or not _close_area(face.area, d[0].length*d[1].length)):
        return None
    # Audit every subdivided straight run against the line between its corners.
    for j,start in enumerate(turns):
        end = turns[(j+1) % 4]
        step = d[j].normalized()
        for k in range(1, (end-start) % n):
            vec = points[(start+k) % n]-points[start]
            if vec.cross(step).length > _COORD_EPS or not 0 < vec.dot(step) < d[j].length:
                return None
    return {"vertices": [tuple(p) for p in points],
            "corners": [tuple(p) for p in c], "sideLengthsMm": [d[0].length, d[1].length]}


def _planar_matches(shape, i, sign, center, area):
    for f in shape.faces().filter_by(GeomType.PLANE):
        n = tuple(f.normal_at())
        if (sign*n[i] > 1-1e-9 and all(abs(v) < 1e-9 for j,v in enumerate(n) if j!=i)
                and math.dist(tuple(f.center()), center) < _MEASURE_EPS
                and _close_area(f.area, area)):
            yield f


def select_rounded_block(shape, selector):
    """Rebind both signed planar faces and validate the claimed source height."""
    _check(isinstance(selector, dict) and set(selector) == _KEYS and selector["kind"] == _KIND
           and selector["axis"] in ("X", "Y", "Z")
           and type(selector["direction"]) is int and selector["direction"] in (-1, 1)
           and all(_vector3(selector[k]) for k in ("expectedCenterMm", "expectedFixedCenterMm"))
           and all(_number(selector[k], 1e10) for k in ("expectedAreaMm2", "expectedFixedAreaMm2"))
           and all(_number(selector[k], 1e5) for k in ("expectedHeightMm", "targetHeightMm")),
           "Invalid rounded rectangular terminal selector")
    i = "XYZ".index(selector["axis"])
    sign = selector["direction"]
    d = selector["targetHeightMm"]-selector["expectedHeightMm"]
    _check(d > _MEASURE_EPS, "Terminal extension needs a positive outward distance")
    first = list(_planar_matches(shape, i, sign, selector["expectedCenterMm"], selector["expectedAreaMm2"]))
    datums = list(_planar_matches(shape, i, sign, selector["expectedFixedCenterMm"], selector["expectedFixedAreaMm2"]))
    _check(len(first) == len(datums) == 1, "The cap and the fixed parent face each need one distinct measured match")
    cap, fixed = first[0], datums[0]
    rect = rectangular_runs(cap)
    _check(rect is not None, "Selected terminal is not a single rectangular rim")
    position, fixed_pos = tuple(cap.center())[i], tuple(fixed.center())[i]
    _check(abs(sign*(position-fixed_pos)-selector["expectedHeightMm"]) < _MEASURE_EPS and sign*(position-fixed_pos) > _MEASURE_EPS,
           "Fixed parent and cap do not establish the requested source height")
    fixed_vertices = [tuple(v.center()) for v in fixed.vertices()]
    _check(3 <= len(fixed_vertices) <= 512,
           "The fixed parent face does not have a bounded native trim")
    return {"selector": dict(selector), "index": i, "direction": sign, "sourcePositionMm": position,
            "fixedPositionMm": fixed_pos, "targetPositionMm": position+sign*d, "distanceMm": d,
            "capVertices": rect["vertices"], "fixedVertices": fixed_vertices,
            "rectangleSideLengthsMm": rect["sideLengthsMm"]}


def _rewrite(source, target, *, qualification_only=False):
    text = source.read_text(encoding="ascii")
    tab = _entities(text)
    _, faces = _shell(tab)
    items = {f: [_edge(tab, e) for e in _edges(tab, f)] for f in faces}
    i, sign = target["index"], target["direction"]
    d = target["distanceMm"]
    level, datum = (sign*target[k] for k in ("sourcePositionMm", "fixedPositionMm"))
    move = Vector(*(sign*d if k == i else 0 for k in range(3)))
    adj = defaultdict(set)
    for f,edges in items.items():
        for edge,*_ in edges:
            adj[edge].add(f)

    def vertices(f):
        return {v for _,a,b,_ in items[f] for v in (a,b)}

    def pos(v):
        return tuple(_point(tab,v))

    def u(v):
        return sign*pos(v)[i]

    def surface(f):
        return _refs(tab[f])[-1]

    def typ(f):
        return _kind(tab[surface(f)])

    def placement(s):
        frame,*_ = _refs(tab[s])
        origin, n, tangent = _refs(tab[frame])
        return origin, _vector(tab[n]), _vector(tab[tangent])

    def bind(pts, location):
        hits = []
        for f in faces:
            if typ(f) != "PLANE":
                continue
            vs = vertices(f)
            if (len(vs) == len(pts) and all(abs(u(v)-location) < _COORD_EPS for v in vs)
                    and all(any(math.dist(pos(v), q) < _COORD_EPS for q in pts) for v in vs)
                    and all(any(math.dist(pos(v), q) < _COORD_EPS for v in vs) for q in pts)):
                hits.append(f)
        _check(len(hits) == 1, "Could not uniquely bind the required cap or fixed face to native STEP trims")
        return hits[0]

    cap, fixed = bind(target["capVertices"], level), bind(target["fixedVertices"], datum)
    first = set()
    for edge,*_ in items[cap]:
        _check(len(adj[edge]) == 2, "Cap rim is not two-sided")
        first.update(adj[edge]-{cap})
    _check(len(first) == 4 and all(typ(f) == "CYLINDRICAL_SURFACE"
                               and abs(tuple(placement(surface(f))[1])[i]) < _COORD_EPS for f in first),
           "Rounded cap is not isolated from attachments along its four rim faces")

    def radius(f):
        return float(tab[surface(f)].rsplit(",",1)[1][:-1])

    r = radius(min(first))
    _check(r > _COORD_EPS and all(abs(radius(f)-r) < _COORD_EPS for f in first),
           "Terminal rim does not share a positive radius")
    seam = level-r
    _check(seam-datum > 8*_MEASURE_EPS and all(
           abs(min(u(v) for v in vertices(f))-seam) < _COORD_EPS and
           abs(max(u(v) for v in vertices(f))-level) < _COORD_EPS for f in first),
           "Terminal does not meet its shoulder on one common seam")
    moving = {cap}
    todo = [cap]
    while todo:
        f = todo.pop()
        for e,*_ in items[f]:
            for n in adj[e]-moving:
                if all(seam-_COORD_EPS <= u(v) <= level+_COORD_EPS for v in vertices(n)):
                    moving.add(n)
                    _check(len(moving) <= 9, "Terminal trim connects to a nonlocal attachment")
                    todo.append(n)
    joining = {n for f in moving for e,*_ in items[f] for n in adj[e]-moving}
    _check(Counter(typ(f) for f in moving) == {"PLANE":1,"CYLINDRICAL_SURFACE":4,"SPHERICAL_SURFACE":4}
           and Counter(typ(f) for f in joining) == {"PLANE":4,"CYLINDRICAL_SURFACE":4}
           and fixed not in moving|joining
           and all(abs(radius(f)-r) < _COORD_EPS for f in moving if typ(f)=="SPHERICAL_SURFACE"),
           "Terminal rim, corners and axial side rails do not form one isolated rounded rectangular patch")
    for f in joining:
        axial = abs(tuple(placement(surface(f))[1])[i])
        source_vertices = vertices(f)
        _check((axial < _COORD_EPS if typ(f) == "PLANE" else axial > 1-_COORD_EPS)
               and all(min(abs(u(v)-datum), abs(u(v)-seam))<_COORD_EPS for v in source_vertices),
               "Terminal side rail is tapered, obstructed, or not fully bounded by the fixed interface")
        roots = [e for e,a,b,_ in items[f] if max(abs(u(a)-datum),abs(u(b)-datum)) < _COORD_EPS]
        tips = [e for e,a,b,_ in items[f] if max(abs(u(a)-seam),abs(u(b)-seam)) < _COORD_EPS]
        _check(len(roots)==len(tips)==1 and adj[roots[0]]=={fixed,f}
               and len(adj[tips[0]])==2 and bool(adj[tips[0]]&moving),
               "Each rail must end on a native edge of the selected protected parent face")

    rendered = _motion_coordinates(tab, items, adj, moving, joining, surface, placement, i, move,
                                   allow_linear_spline_pcurve=True)
    _check(bool(rendered), "No terminal coordinates were changed")

    local = [pos(v) for f in moving|joining for v in vertices(f)]
    future = [tuple(Vector(*p)+move) for p in local]
    guard = r+0.125
    low = [min(p[k] for p in local+future)-guard for k in range(3)]
    high = [max(p[k] for p in local+future)+guard for k in range(3)]
    facts = {**target, "boxMm":[low,high], "terminalRadiusMm":r,
             "partitionMm":sign*(datum+seam)/2,
             "movingFaces":len(moving), "joiningFaces":len(joining)}
    if qualification_only:
        return None, facts

    def replace(m):
        k = int(m[1])
        return f"#{k} = {rendered.pop(k)};" if k in rendered else m[0]

    out = _ENTITY.sub(replace,text)
    _check(not rendered, "One or more coordinate records were not replaced")
    return out, facts


def _qualified_rewrite(source, target, *, qualification_only=False):
    try:
        return _rewrite(source, target, qualification_only=qualification_only)
    except UnsupportedRoundedBlock:
        raise
    except (UnsupportedTerminal, UnsupportedStepGraft, ArithmeticError, ValueError, KeyError, IndexError, UnicodeError) as exc:
        raise UnsupportedRoundedBlock(str(exc) or "No supported native terminal trim graph") from exc


def qualify_rounded_block_source(source, target):
    """Run the same native ownership gates without rendering a STEP candidate."""
    return _qualified_rewrite(source, target, qualification_only=True)[1]


def write_rounded_block_candidate(source, output, target):
    """Write an unapproved candidate. The caller must certify readback."""
    text, facts = _qualified_rewrite(source, target)
    output.write_text(text, encoding="ascii")
    return facts


def verify_rounded_block_readback(original, after, facts, mark=lambda _: None):
    """Local two-way sets, exact protected trims and a certified additive bridge."""
    # Import the existing strict kernel/volume conventions, not its exceptions:
    # this worker may be imported by edit.py running as __main__.
    from edit import material_mass, strict_material_boolean, strict_material_cut

    s = facts["selector"]
    i, sign, d = (facts[k] for k in ("index","direction","distanceMm"))
    center = list(s["expectedCenterMm"])
    center[i] = facts["targetPositionMm"]
    readback = list(_planar_matches(after, i, sign, center, s["expectedAreaMm2"]))
    _require_match(len(readback)==1 and rectangular_runs(readback[0]) is not None,
                   "The specified terminal did not grow to its measured target")
    p, q = facts["partitionMm"], facts["partitionMm"]+sign*d
    low, high = facts["boxMm"]
    inside, outside = (low[i],high[i]) if sign>0 else (high[i],low[i])
    shift = tuple(sign*d if k==i else 0 for k in range(3))
    fixeds = [list(_planar_matches(h,i,sign,s["expectedFixedCenterMm"],s["expectedFixedAreaMm2"])) for h in (original,after)]
    _require_match(all(len(a)==1 for a in fixeds), "The fixed parent face was not preserved")
    mark("rounded_block_unchanged_trimmed_boundary")
    try:
        builder = BRep_Builder()
        _require_match(_face_signature(fixeds[0][0],builder)==_face_signature(fixeds[1][0],builder),
                       "The fixed parent face or root trim changed")
        boundary = verify_unchanged_boundary_outside(original,after,[(low,high)])
    except BoundaryProofError as exc:
        raise UnsupportedRoundedBlock(str(exc)) from exc

    def clip(h, a, b):
        origin, limit = low.copy(),high.copy()
        origin[i],limit[i] = sorted((a,b))
        box = Solid.make_box(*(v-u for u,v in zip(origin,limit)), Plane(origin=tuple(origin)))
        return strict_material_boolean(h,box,"common")

    def compare(a,b):
        return [material_mass(strict_material_cut(a,b)), material_mass(strict_material_cut(b,a))]

    try:
        mark("rounded_block_prismatic_and_partitioned_material_proof")
        old_tip, new_tip = clip(original,p,outside), clip(after,q,outside)
        actual, span = clip(after,p,outside), clip(after,p,q)
        _check(all(len(h.solids())==1 for h in (old_tip,new_tip,actual,span)),
               "The local extending terminal is not an isolated single chamber")
        for h in (old_tip,new_tip,actual,span):
            bounds = h.bounding_box()
            _check(all(min(tuple(bounds.min)[k]-low[k],high[k]-tuple(bounds.max)[k])>_MEASURE_EPS
                       for k in range(3) if k!=i),
                   "Terminal geometry meets a lateral proof boundary")
        cuts = [f for f in old_tip.faces().filter_by(GeomType.PLANE)
                if -sign*tuple(f.normal_at())[i]>1-1e-9 and abs(tuple(f.center())[i]-p)<_MEASURE_EPS]
        _check(len(cuts)==1 and len(cuts[0].wires())==1,
               "No unique closed terminal cross-section at the proof partition")
        prism = Solid.extrude(cuts[0], shift)
        expected = cuts[0].area*d
        bridge = compare(span,prism)
        protected = compare(clip(after,inside,p),clip(original,inside,p))
        replacement = compare(new_tip,old_tip.translate(shift))
        added, removed = compare(actual,old_tip)
        closure = abs(material_mass(after)-material_mass(original)-added+removed)
        error = (sum(bridge)+sum(protected)+sum(replacement)+removed
                 +abs(added-expected)+abs(material_mass(prism)-expected)+closure)
    except UnsupportedRoundedBlock:
        raise
    except (ArithmeticError, RuntimeError, ValueError) as exc:
        raise UnsupportedRoundedBlock("Kernel could not certify the local terminal's material sets") from exc
    _require_match(added>_MATERIAL_LIMIT_MM3 and expected>_MATERIAL_LIMIT_MM3
                   and error<=_MATERIAL_LIMIT_MM3, "Local terminal grew outside the verified additive material budget")
    p_measured = tuple(readback[0].center())[i]
    height = sign*(p_measured-tuple(fixeds[1][0].center())[i])
    _require_match(abs(height-s["targetHeightMm"])<_MEASURE_EPS,
                   "Readback did not reach the requested fixed-datum height")
    return {"measuredPositionMm":p_measured, "measuredHeightMm":height, "outsideChangeMm3":sum(protected), "outsideEditBoxMm3":0,
            "roundtripProof": {**boundary, "bridgeMm3":bridge, "protectedMm3":protected,
                               "replacementMm3":replacement, "addedMm3":added, "removedMm3":removed,
                               "expectedAddedMm3":expected, "massClosureErrorMm3":closure,
                               "totalEvidenceErrorMm3":error}}
