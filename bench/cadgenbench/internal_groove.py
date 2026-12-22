"""Bind and construct a local oriented groove graft without publishing it.

The authoring interface only prepares source evidence and writes a *candidate*.
It does not certify material equivalence, and must not be used as a delivery
gate without a separate continuous geometric proof and native STEP validation.
"""
from collections import defaultdict
from dataclasses import dataclass
from decimal import Decimal
import hashlib
import math
import re
import tempfile
from pathlib import Path

from build123d import GeomType, Plane, Solid, Vector, export_step
from cylinder_support import cylinder_support
from step_graft import (
    UnsupportedStepGraft, _attachment, _edge, _edge_geometry, _edges, _entities,
    _kind, _point, _REFERENCE_OR_STRING, _refs, _SENSE, _shell, _vector,
)


class UnsupportedGroove(ValueError):
    """No unambiguous supported closed-shell source graft was established."""


class SourceTrimInconsistent(UnsupportedGroove):
    """Measured native source boundary cannot establish the existing protected trim."""

    code = "SOURCE_TRIM_INCONSISTENT"

    def __init__(self, findings):
        self.findings = tuple(findings)
        super().__init__(f"{self.code}: existing perpendicular-bore trim lacks a bounded native tolerance")


_AXES = "XYZ"
_EPS = 1e-6
_MATCH = 1e-4
# OCCT 3D intersection B-splines on valid native STEPs can carry edge tolerances
# up to ~0.05 mm; endpoint matching stays at _MATCH (1e-4) and the output groove
# fill proof budget remains 0.001 mm^3.
_SOURCE_EDGE_TOL_MAX = 0.05
_REQUEST = re.compile(
    r"there is a groove cut out of the inside of the largest-diameter bore\s*[-–—]\s*"
    r"remove the groove,? so that the diameter of the bore is uniform except where "
    r"intersected by perpendicular bores\.?"
)
_ALTERNATE_REQUEST = re.compile(
    r"(?:remove|fill) the (?:internal |annular |circumferential )?groove "
    r"(?:from|in) the largest(?:-diameter)? bore "
    r"(?:while preserving|and preserve|without blocking) (?:the )?"
    r"(?:intersecting )?(?:cross|perpendicular) (?:bores|holes)\.?"
)
_NUMBER_LIST = re.compile(r"\(([-+0-9.Ee,\s]+)\)(?=\s*\)$)")
_PLAN_FIELDS = {
    "kind", "axis", "axisCenterMm", "expectedBoreDiameterMm",
    "expectedGrooveDiameterMm", "expectedStartMm", "expectedEndMm",
}


def matches_instruction(text):
    normalized = " ".join(text.lower().split())
    return any(pattern.fullmatch(normalized) for pattern in (_REQUEST, _ALTERNATE_REQUEST))


def _require(test, reason):
    if not test:
        raise UnsupportedGroove(reason)


def _surface(table, f):
    return _refs(table[f])[-1]


@dataclass(frozen=True)
class CylinderFrame:
    surface_id: int
    center: Vector
    axial: Vector
    radial: Vector
    radius: float
    axis: int

    @property
    def line_center(self):
        return tuple(v if i != self.axis else 0. for i, v in enumerate(self.center))

    def tool(self, first, last):
        """Tool interval is given in signed world coordinates, not local v."""
        lo, hi = sorted((first, last))
        orientation = tuple(self.axial)[self.axis]
        v = (lo if orientation > 0 else hi) - tuple(self.center)[self.axis]
        return Solid.make_cylinder(
            self.radius, hi-lo,
            Plane(origin=self.center + self.axial * (v / orientation), x_dir=self.radial, z_dir=self.axial),
        )


@dataclass(frozen=True)
class Branch:
    face_id: int
    frame: CylinderFrame
    direction: int
    interior: float
    rim: float
    source_seam_edge_ids: tuple
    tool: Solid


@dataclass(frozen=True)
class GroovePreparation:
    source: Path
    raw: str
    shell: int
    faces: tuple
    source_members: tuple
    groove_face_id: int
    pilot_faces: tuple
    groove: CylinderFrame
    pilot: CylinderFrame
    branches: tuple
    operation: dict
    annulus: Solid
    fill: Solid
    bore_tool: Solid
    proof_box: tuple
    source_sha256: str
    source_trim_health: tuple

    @property
    def resolved_plan(self):
        return {"version": 1, "sourceSha256": self.source_sha256, "operation": self.operation}


def _frame(table, surface):
    body = table[surface]
    _require(_kind(body) in {"PLANE", "CIRCLE", "CYLINDRICAL_SURFACE"},
             "Surface is outside the analytic graft subset")
    place, = _refs(body)
    p, a, r = _refs(table[place])
    origin, axial, radial = (_vector(table[v]) for v in (p, a, r))
    _require(abs(axial.length-1) < _EPS and abs(radial.length-1) < _EPS
             and abs(axial.dot(radial)) < _EPS, "Invalid source analytic frame")
    return origin, axial, radial


def _cylinder(table, f):
    surface = _surface(table, f)
    body = table[surface]
    if _kind(body) != "CYLINDRICAL_SURFACE":
        return None
    center, axial, radial = _frame(table, surface)
    i = max(range(3), key=lambda k: abs(tuple(axial)[k]))
    if sum(abs(v) for j, v in enumerate(axial) if j != i) > _EPS:
        return None
    radius = float(body.rsplit(",", 1)[-1][:-1])
    _require(math.isfinite(radius) and radius > _EPS, "Invalid cylinder radius")
    return CylinderFrame(surface, center, axial, radial, radius, i)


def _curve(table, oriented):
    _, _, _, key = _edge(table, oriented)
    return _refs(table[key])[0] if _kind(table[key]) in {"SURFACE_CURVE", "SEAM_CURVE"} else key


def _circle(table, oriented):
    key = _curve(table, oriented)
    if _kind(table[key]) != "CIRCLE":
        return None
    center, direction, _ = _frame(table, key)
    radius = float(table[key].rsplit(",", 1)[-1][:-1])
    return center, direction, radius


def _graph(table, faces):
    items, owners = {}, defaultdict(set)
    for f in faces:
        items[f] = {}
        for oriented in _edges(table, f):
            edge, _, _, _ = _edge(table, oriented)
            items[f][edge] = oriented
            owners[edge].add(f)
    return items, owners


def _parts(table, ids, items):
    return [tuple(_point(table, vertex)) for f in ids for o in items[f].values()
            for vertex in _edge(table, o)[1:3]]


def _edge_neighbors(f, items, owners):
    return set().union(*(owners[e] - {f} for e in items[f]))


def _same_line(a, b):
    return a.axis == b.axis and math.dist(a.line_center, b.line_center) < _EPS


def _native_cylinders(shape):
    result = []
    for face in shape.faces().filter_by(GeomType.CYLINDER):
        axis, radius = cylinder_support(face)
        i = max(range(3), key=lambda k: abs(tuple(axis.direction)[k]))
        if sum(abs(v) for j, v in enumerate(axis.direction) if j != i) > _EPS:
            continue
        center = tuple(v if j != i else 0. for j, v in enumerate(axis.position))
        inner = (face.position_at(.5, .5)-axis.position).dot(face.normal_at()) < 0
        bounds = face.bounding_box()
        result.append((i, center, radius, inner, tuple(bounds.min)[i], tuple(bounds.max)[i]))
    return result


def _bind_matches(native, f, frame, table, items):
    points = _parts(table, (f,), items)
    lo, hi = (func(p[frame.axis] for p in points) for func in (min, max))
    candidates = [
        c for c in native
        if c[0] == frame.axis and math.dist(c[1], frame.line_center) < _MATCH
        and abs(c[2]-frame.radius) < _MATCH
        # Branch intersection can peak inside a spline, beyond seam vertices.
        and c[4] <= lo + _MATCH and c[5] >= hi - _MATCH
    ]
    return bool(candidates) and all(c[3] for c in candidates)


def _branch_for(table, raw_cyl, main, face, members, items, owners, native):
    branch = raw_cyl.get(face)
    _require(branch is not None and branch.axis != main.axis
             and abs(branch.axial.dot(main.axial)) < _EPS,
             "An unclassified face touches the groove; a perpendicular bore cannot be inferred")
    _require(_bind_matches(native, face, branch, table, items), "Perpendicular surface is not a measured internal void")
    seam = sorted(e for e in items[face] if owners[e] & members)
    j = branch.axis
    split = tuple(main.center)[j]
    local = [tuple(_point(table, v))[j] for e in seam for v in _edge(table, items[face][e])[1:3]]
    _require(seam and local, "No shared branch/groove trim")
    directions = {1 if q > split else -1 for q in local if abs(q-split) > _EPS}
    _require(len(directions) == 1 and all(abs(q-split) > _EPS for q in local),
             "Cross-bore orientation is not uniquely witnessed on one side of the main bore")
    direction, = directions
    rims = []
    for e, o in items[face].items():
        if e in seam or len(owners[e]) != 2:
            continue
        edge_id, v, w, *_ = _edge(table, o)
        circle = _circle(table, o)
        if circle is None or v != w:
            continue
        c, n, radius = circle
        if abs(abs(n.dot(branch.axial))-1) > _EPS or abs(radius-branch.radius) > _EPS:
            continue
        cxy = tuple(value if k != j else 0. for k, value in enumerate(c))
        level = tuple(c)[j]
        if math.dist(cxy, branch.line_center) < _EPS and all(direction*(level-q) > _EPS for q in local):
            # Also validate the closed analytic circle's actual radial seam witness.
            _edge_geometry(table, o)
            rims.append(level)
    _require(len(rims) == 1, "The perpendicular branch has no unique outward circular attachment rim")
    rim, = rims
    return Branch(face, branch, direction, split, rim, tuple(seam), branch.tool(split, rim))


def _qualify(table, f, frame, raw_cyl, items, owners, native):
    _require(_bind_matches(native, f, frame, table, items), "Groove is not a measured interior cylindrical face")
    i = frame.axis
    shoulders = {}
    for e, o in items[f].items():
        c = _circle(table, o)
        if c is None:
            continue
        at, n, radius = c
        center = tuple(v if j != i else 0. for j, v in enumerate(at))
        if (math.dist(center, frame.line_center) >= _EPS or
            abs(radius-frame.radius) >= _EPS or abs(abs(n.dot(frame.axial))-1) >= _EPS):
            continue
        for neighbor in owners[e] - {f}:
            surface = _surface(table, neighbor)
            if _kind(table[surface]) != "PLANE":
                continue
            origin, direction, _ = _frame(table, surface)
            level = tuple(origin)[i]
            if abs(tuple(at)[i]-level) < _EPS and abs(tuple(direction)[i]) > 1-_EPS:
                orientation = _SENSE.search(table[neighbor])
                _require(orientation is not None, "Missing shoulder plane orientation")
                shoulders[neighbor] = (level, (1 if orientation[1] == "T" else -1) * tuple(direction)[i])
    _require(len(shoulders) == 2, "Two axis-normal groove shoulders were not proved")
    ordered = sorted(shoulders, key=shoulders.get)
    lo, hi = (shoulders[q][0] for q in ordered)
    _require(hi-lo > _MATCH and shoulders[ordered[0]][1] > 0 and shoulders[ordered[1]][1] < 0,
             "Groove shoulders do not face inward at distinct planes")
    # Outside the groove both axial continuation walls must actually touch
    # their shoulder and have the same measured analytic bore support.
    pilots = []
    for s, sign in zip(ordered, (-1, 1)):
        hits = []
        for n in _edge_neighbors(s, items, owners) - {f} - set(ordered):
            shaft = raw_cyl.get(n)
            if shaft is None or not _same_line(frame, shaft) or shaft.radius >= frame.radius-_EPS:
                continue
            if not any(sign*(p[i]-shoulders[s][0]) > _MATCH for p in _parts(table, (n,), items)):
                continue
            if not _bind_matches(native, n, shaft, table, items):
                continue
            hits.append(n)
        _require(len(hits) == 1, "A shoulder has no unique outward coaxial pilot continuation")
        pilots.extend(hits)
    _require(len(set(pilots)) == 2 and abs(raw_cyl[pilots[0]].radius-raw_cyl[pilots[1]].radius) < _EPS,
             "The main bore does not have matching pilot diameters on both sides")
    members = {f, *ordered}
    neighbors = set().union(*(_edge_neighbors(g, items, owners) for g in members)) - members
    _require(set(pilots) <= neighbors, "Both pilots must be shell-adjacent to the groove")
    cross = sorted(neighbors - set(pilots))
    _require(len(cross) <= 4, "Too many intersecting branch trims for the bounded graft")
    branches = tuple(_branch_for(table, raw_cyl, frame, g, members, items, owners, native) for g in cross)
    _require(len({br.frame.surface_id for br in branches}) == len(branches), "Shared branch surface is ambiguous")
    return f, tuple(sorted(members)), tuple(pilots), frame, raw_cyl[pilots[0]], branches, lo, hi


def _operation(hit):
    _, _, _, groove, pilot, _, lo, hi = hit
    return {"kind": "removeInternalBoreGroove", "axis": _AXES[groove.axis],
            "axisCenterMm": list(groove.line_center), "expectedBoreDiameterMm": 2*pilot.radius,
            "expectedGrooveDiameterMm": 2*groove.radius, "expectedStartMm": lo, "expectedEndMm": hi}


def _selector_matches(selector, operation):
    _require(isinstance(selector, dict) and set(selector) == _PLAN_FIELDS
             and selector["kind"] == "removeInternalBoreGroove",
             "Invalid source-bound groove operation")
    numbers = _PLAN_FIELDS - {"kind", "axis", "axisCenterMm"}
    center = selector["axisCenterMm"]
    _require(selector["axis"] in tuple(_AXES) and isinstance(center, list) and len(center) == 3
             and all(type(v) in (float, int) and math.isfinite(v) for v in [*center, *(selector[n] for n in numbers)])
             and abs(center[_AXES.index(selector["axis"])]) < _MATCH,
             "Groove selector requires a measured signed axis and finite canonical center")
    return (selector["axis"] == operation["axis"] and math.dist(center, operation["axisCenterMm"]) < _MATCH
            and all(abs(selector[n]-operation[n]) < _MATCH for n in numbers))



def _source_trim_health(shape, table, items, owners, protected_faces, branches):
    """Map protected noncircular trim records to unique imported native edges.

    A kernel's permissible edge deviation is not a continuous equivalence
    proof. An oversized or unbound reported deviation is nonetheless a
    sufficient reason to refuse the operation, before any candidate is written.
    """
    from OCP.BRep import BRep_Tool
    from OCP.TopoDS import TopoDS

    native = []
    for edge in shape.edges().filter_by(GeomType.BSPLINE):
        points = [tuple(v.center()) for v in edge.vertices()]
        if len(points) == 2:
            native.append((points, BRep_Tool.Tolerance_s(TopoDS.Edge_s(edge.wrapped))))
    records = []
    for branch in branches:
        for edge_id, oriented in items[branch.face_id].items():
            if not (owners[edge_id] - {branch.face_id}) & protected_faces:
                continue
            curve_id = _curve(table, oriented)
            if "B_SPLINE_CURVE" not in table[curve_id]:
                continue
            a, b = [tuple(_point(table, v)) for v in _edge(table, oriented)[1:3]]
            matches = []
            for (p, q), tol in native:
                if min(max(math.dist(a,p), math.dist(b,q)),
                       max(math.dist(a,q), math.dist(b,p))) < _MATCH:
                    matches.append(tol)
            consistent = (
                len(matches) == 1
                and math.isfinite(matches[0])
                and 0 <= matches[0] <= _SOURCE_EDGE_TOL_MAX
            )
            records.append({
                "sourceEdgeId": edge_id, "sourceCurveId": curve_id,
                "sourceBranchSurfaceId": branch.frame.surface_id,
                "nativeEdgeMatches": len(matches),
                "reportedToleranceMm": matches[0] if len(matches) == 1 else None,
                "allowedToleranceMm": _SOURCE_EDGE_TOL_MAX,
                "allowedSourceEdgeToleranceMm": _SOURCE_EDGE_TOL_MAX,
                "status": "passes_preflight" if consistent else "unresolved_or_beyond_tolerance",
            })
    return tuple(sorted(records, key=lambda x: x["sourceEdgeId"]))


def require_healthy_source_trim(preparation):
    findings = [r for r in preparation.source_trim_health if r["status"] != "passes_preflight"]
    if findings:
        raise SourceTrimInconsistent(findings)


def _prepare_source(source, shape, selector):
    _require(shape.is_valid and len(shape.solids()) == len(shape.shells()) == 1,
             "A single valid source solid and shell are required")
    _require(source.stat().st_size <= 16_000_000, "Groove source exceeds bounded shell-parser budget")
    raw_bytes = source.read_bytes()
    raw = raw_bytes.decode("ascii")
    table = _entities(raw)
    shell, faces = _shell(table)
    _require(0 < len(faces) <= 4000, "Groove source exceeds bounded shell-face budget")
    items, owners = _graph(table, faces)
    native = _native_cylinders(shape)
    raw_cyl = {f: frame for f in faces if (frame := _cylinder(table, f)) is not None
               and _SENSE.search(table[f]) and _SENSE.search(table[f])[1] == "F"}
    hits = []
    for f, frame in raw_cyl.items():
        try:
            hit = _qualify(table, f, frame, raw_cyl, items, owners, native)
        except (UnsupportedGroove, UnsupportedStepGraft):
            continue
        if selector is not None and not _selector_matches(selector, _operation(hit)):
            continue
        if selector is None:
            i, center, radius = hit[4].axis, hit[4].line_center, hit[4].radius
            if any(ins and r >= radius-_EPS and (j != i or math.dist(pos, center) >= _EPS)
                   for j, pos, r, ins, *_ in native):
                continue
        hits.append(hit)
    _require(len(hits) == 1, "No unique source-bound internal groove with opposed shoulders and known bore branches")
    hit = hits[0]
    f, members, pilots, groove, pilot, branches, lo, hi = hit
    bore = pilot.tool(lo, hi)
    annulus = groove.tool(lo, hi).cut(bore)
    fill = annulus.cut(*(branch.tool for branch in branches)) if branches else annulus
    _require(getattr(fill, "is_valid", False) and len(fill.solids()) == 1,
             "The intended annular fill is not one valid solid")
    bounds = groove.tool(lo, hi).bounding_box()
    box = tuple(tuple(v + delta for v in bound) for bound, delta in ((bounds.min, -.125), (bounds.max, .125)))
    health = _source_trim_health(shape, table, items, owners, set(pilots) | set(members), branches)
    return GroovePreparation(source, raw, shell, tuple(faces), members, f, pilots, groove, pilot,
                             branches, _operation(hit), annulus, fill, bore, box,
                             hashlib.sha256(raw_bytes).hexdigest(), health)


def prepare_source(source, shape, selector=None):
    """Resolve raw shell membership using measured geometry and its face adjacency."""
    try:
        return _prepare_source(source, shape, selector)
    except UnsupportedGroove:
        raise
    except (UnsupportedStepGraft, UnicodeError, IndexError, KeyError, TypeError, ValueError, RuntimeError) as exc:
        raise UnsupportedGroove("Could not bind the measured groove to an analytic source shell") from exc


def _rim_edges(items, owners, members):
    result = []
    for edge, faces in owners.items():
        local = faces & members
        if local and faces - members:
            _require(len(local) == 1 and len(faces) == 2, "Unpaired manifold rim dependency")
            result.append(items[next(iter(local))][edge])
    return result


def _curve_supports(table, edge_id):
    _, _, curve = _refs(table[edge_id])
    body = table[curve]
    if _kind(body) not in {"SURFACE_CURVE", "SEAM_CURVE"}:
        return curve, {}
    curve, *pcurves = _refs(body)
    surfaces = defaultdict(list)
    for pc in pcurves:
        _require(_kind(table[pc]) == "PCURVE", "Non-analytic parametric seam reference")
        surface, _ = _refs(table[pc])
        surfaces[surface].append(pc)
    return curve, dict(surfaces)


def _branch_rim_evidence(old, new, preparation, e_map, old_rim, new_rim, supports):
    """Check curve ownership, not that two approximate splines are equivalent.

    Edges are reattached to the *original* edge entities at the interface;
    this records both cylindrical supports and parametric traces for review.
    """
    branch_surfaces = {b.frame.surface_id for b in preparation.branches}
    old_by_id = {_edge(old, o)[0]: o for o in old_rim}
    metadata = []
    for oriented in new_rim:
        new_id = _edge(new, oriented)[0]
        old_id = e_map[new_id]
        _, _, _, _, _, kind, _, _ = _edge_geometry(new, oriented)
        if kind != "B_SPLINE_CURVE_WITH_KNOTS":
            continue
        old_id3d, old_traces = _curve_supports(old, old_id)
        new_id3d, new_traces = _curve_supports(new, new_id)
        qualified = set(old_traces) & branch_surfaces
        _require(len(qualified) == 1 and preparation.groove.surface_id in old_traces
                 and len(old_traces) == 2, "An attachment spline is not uniquely the original groove/branch intersection")
        old_branch, = qualified
        fresh_branch = [k for k in new_traces if supports.get(k) == old_branch]
        other = [k for k in new_traces if k not in fresh_branch]
        _require(len(fresh_branch) == len(other) == 1, "The donor does not meet the same branch at the same type of rim")
        donor_outer = new[other[0]]
        _require(_kind(donor_outer) == "CYLINDRICAL_SURFACE"
                 and abs(float(donor_outer.rsplit(",", 1)[-1][:-1])-preparation.groove.radius) < _EPS,
                 "The donor spline does not meet the declared outer groove radius")
        _require(old_id in old_by_id, "The original spline is not a shared shell rim")
        metadata.append({"sourceEdgeId": old_id, "sourceCurveId": old_id3d,
                         "sourcePCurveIds": old_traces[old_branch],
                         "sourceGroovePCurveIds": old_traces[preparation.groove.surface_id],
                         "donorEdgeId": new_id, "donorCurveId": new_id3d,
                         "donorPCurveIds": new_traces[fresh_branch[0]],
                         "sourceBranchSurfaceId": old_branch})
    return metadata


def _render_2d_point(table, point, shift):
    body = table[point]
    m = _NUMBER_LIST.search(body)
    _require(_kind(body) == "CARTESIAN_POINT" and m is not None, "Unsupported pcurve coordinate")
    x, y = m[1].split(",")
    z = format(Decimal(y) + Decimal(str(shift)), "f")
    if "." not in z:
        z += "."
    return body[:m.start()] + "(" + x + "," + z + ")" + body[m.end():]


def _pcurve_points(table, pc):
    surface, representation = _refs(table[pc])
    curve, _ = _refs(table[representation])
    body = table[curve]
    if _kind(body) == "LINE":
        origin, _ = _refs(body)
        return surface, (origin,)
    if _kind(body) == "B_SPLINE_CURVE_WITH_KNOTS" or ("B_SPLINE_CURVE" in body and not _kind(body)):
        points = tuple(v for v in _refs(body) if _kind(table[v]) == "CARTESIAN_POINT")
        _require(points, "Missing spline parameter control points")
        return surface, points
    raise UnsupportedGroove("Cannot remap pcurve into the exact original analytic support frame")


def _writer(dst, preparation, donor_path):
    _require(hashlib.sha256(preparation.source.read_bytes()).hexdigest() == preparation.source_sha256,
             "Source STEP changed after measured groove binding")
    require_healthy_source_trim(preparation)
    raw = preparation.raw
    old = _entities(raw)
    shell, faces = _shell(old)
    members = set(preparation.source_members)

    # Export an isolated donor collar only, never re-export the source shell.
    export_step(preparation.fill, donor_path)
    donor_raw = donor_path.read_text(encoding="ascii")
    new = _entities(donor_raw)
    _, donor_faces = _shell(new)
    wants = [preparation.pilot, *(b.frame for b in preparation.branches)]
    kept, supports, shifts = set(), {}, {}
    for goal in wants:
        candidates = []
        for f in donor_faces:
            frame = _cylinder(new, f)
            if frame is None or abs(frame.radius-goal.radius) >= _EPS or not _same_line(frame, goal):
                continue
            sense = _SENSE.search(new[f])
            if sense and sense[1] == "F":
                candidates.append((f, frame))
        _require(len(candidates) == 1, "A donor wall has no unique inward analytic source support")
        f, frame = candidates[0]
        _require(f not in kept and frame.surface_id not in supports,
                 "A donor wall would attach to multiple source supports")
        _require((frame.axial-goal.axial).length < _EPS and (frame.radial-goal.radial).length < _EPS,
                 "Only exact axial shift of an unchanged analytic support frame is permitted")
        gap = frame.center-goal.center
        shift = gap.dot(goal.axial)
        _require((gap-goal.axial*shift).length < _EPS, "A donor analytic support is transversely displaced")
        kept.add(f)
        supports[frame.surface_id] = goal.surface_id
        shifts[frame.surface_id] = shift

    old_items, old_owners = _graph(old, faces)
    new_items, new_owners = _graph(new, donor_faces)
    old_rim = _rim_edges(old_items, old_owners, members)
    new_rim = _rim_edges(new_items, new_owners, kept)
    _require(len(old_rim) == len(new_rim) > 0, "Donor and source do not have the same closed rim topology")
    binding, reversed_edges = _attachment(old, old_rim, new, new_rim)
    # Strictly reuse the old edge *and* vertex entities, including the original
    # 3D curve and both associated old pcurves on retained neighboring faces.
    seam_evidence = _branch_rim_evidence(old, new, preparation, binding, old_rim, new_rim, supports)
    binding.update(supports)

    point_shifts = {}
    new_rim_ids = {_edge(new, o)[0] for o in new_rim}
    local_edge_ids = set().union(*(set(new_items[f]) for f in kept)) - new_rim_ids
    for edge in local_edge_ids:
        _, pcurves = _curve_supports(new, edge)
        _require(pcurves and set(pcurves) <= supports.keys(),
                 "A new interior edge was not bound to known original analytic pcurve supports")
        for pids in pcurves.values():
            for node in pids:
                src, points = _pcurve_points(new, node)
                for key in points:
                    delta = shifts[src]
                    prev = point_shifts.setdefault(key, delta)
                    _require(abs(prev-delta) < _EPS, "One parameter point has conflicting support shifts")
    replacements = {key: _render_2d_point(new, key, delta) for key, delta in point_shifts.items() if delta}
    next_id = max(old)
    created = {}
    cloning = set()

    def clone(key):
        nonlocal next_id
        if key in binding:
            return binding[key]
        _require(key not in cloning and (key not in donor_faces or key in kept),
                 "A donor reference escapes the closed local replacement")
        cloning.add(key)
        body = replacements.get(key, new[key])
        if _kind(body) == "ORIENTED_EDGE" and _refs(body)[0] in reversed_edges:
            body = _SENSE.sub(lambda m: ",.F.)" if m[1] == "T" else ",.T.)", body)
        body = _REFERENCE_OR_STRING.sub(
            lambda m: m[0] if m[1] is None else f"#{clone(int(m[1]))}", body,
        )
        cloning.remove(key)
        next_id += 1
        binding[key] = next_id
        created[next_id] = body
        return next_id

    added = [clone(f) for f in donor_faces if f in kept]
    names = ", ".join(f"#{i}" for i in [*filter(lambda f: f not in members, faces), *added])
    result, count = re.subn(rf"(?m)^#{shell}\s*=\s*CLOSED_SHELL\s*\(.*?;",
                           f"#{shell} = CLOSED_SHELL('',({names}));", raw, count=1, flags=re.S)
    _require(count == 1, "Could not replace the source shell face membership")
    marker = result.rindex("ENDSEC;")
    entities = "\n".join(f"#{i} = {body};" for i, body in created.items()) + "\n"
    dst.write_text(result[:marker] + entities + result[marker:], encoding="ascii")
    return {
        "resolvedPlan": preparation.resolved_plan,
        "proofBoxMm": preparation.proof_box,
        "oldLocalFaceIds": sorted(members),
        "newLocalFaceIds": added,
        "preservedRimEdgeIds": sorted(_edge(old, o)[0] for o in old_rim),
        "retainedSurfaceIds": sorted(supports.values()),
        "donorSurfaceBindings": supports,
        "sourceFrameVShiftMm": shifts,
        "branchTrimEvidence": seam_evidence,
        "sourceTrimHealth": preparation.source_trim_health,
        "newInternalSeams": [
            {"donorEdgeId": edge, "sourceGraftEdgeId": binding[edge],
             "donorCurveId": _curve_supports(new, edge)[0],
             "donorPCurveIds": _curve_supports(new, edge)[1],
             "graftPCurveIds": [binding[k] for ids in _curve_supports(new, edge)[1].values() for k in ids]}
            for edge in sorted(local_edge_ids) if len(new_owners[edge]) == 2
        ],
        "protectedBranches": [{
            "axis": _AXES[b.frame.axis], "direction": b.direction, "centerMm": list(b.frame.line_center),
            "diameterMm": 2*b.frame.radius, "insideDatumMm": b.interior, "outerRimMm": b.rim,
            "surfaceId": b.frame.surface_id,
        } for b in preparation.branches],
        "status": "UNVERIFIED_CANDIDATE",
    }


def write_source_graft(preparation, output, donor_evidence_path=None):
    """Generate an unpublished shell graft. Does not verify or authorize delivery."""
    try:
        if donor_evidence_path is not None:
            return _writer(output, preparation, donor_evidence_path)
        with tempfile.TemporaryDirectory(prefix="groove-donor-", dir=output.parent) as tmp:
            return _writer(output, preparation, Path(tmp) / "donor.step")
    except UnsupportedGroove:
        raise
    except (UnsupportedStepGraft, ArithmeticError, UnicodeError, IndexError, KeyError, TypeError,
            ValueError, RuntimeError) as exc:
        raise UnsupportedGroove("Could not establish an exact source-shell rim reattachment") from exc
