"""Source-preserving shortening for an isolated six-sided rounded terminal.

This narrow writer translates the terminal's analytic faces, shortens only the
ends of axial wall trims, and leaves every other STEP record byte-for-byte
intact. It is not a geometry verifier: the caller must independently verify a
prismatic bridge, the intended local cut, and the unchanged exterior.
"""
from collections import Counter, defaultdict
from decimal import Decimal
import math
import re

from build123d import GeomType, Vector
from step_graft import (
    UnsupportedStepGraft, _edge, _edges, _entities, _ENTITY, _kind, _point,
    _refs, _shell, _vector,
)


class UnsupportedTerminal(ValueError):
    """The measured source is outside the fail-closed terminal subset."""


_COORDS = re.compile(r"\(([-+0-9.Ee,\s]+)\)(?=\s*\)$)")
_REQUEST = re.compile(
    r"(?:decrease|reduce) the height of the (?:hex|hexagonal) boss by "
    r"((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+))\s*mm\.?",
)
_ALLOWED_ANCESTORS = {
    "CARTESIAN_POINT", "VERTEX_POINT", "AXIS2_PLACEMENT_3D", "CIRCLE", "LINE",
    "CYLINDRICAL_SURFACE", "PLANE", "SPHERICAL_SURFACE", "TOROIDAL_SURFACE", "SURFACE_CURVE",
    "SEAM_CURVE", "DEFINITIONAL_REPRESENTATION", "PCURVE", "EDGE_CURVE",
    "ORIENTED_EDGE", "EDGE_LOOP", "FACE_BOUND", "FACE_OUTER_BOUND",
    "B_SPLINE_CURVE_WITH_KNOTS",
}
_EPS = 1e-6


def terminal_distance(text):
    match = _REQUEST.fullmatch(" ".join(text.lower().split()))
    if match is None:
        return None
    d = float(match[1])
    if not math.isfinite(d) or not 1e-4 < d <= 100000:
        raise UnsupportedTerminal("The terminal shortening distance is outside the supported range")
    return d


def _require(test, reason):
    if not test:
        raise UnsupportedTerminal(reason)


def _regular_hex(face):
    edges = list(face.outer_wire().edges())
    if len(face.wires()) != 1 or len(edges) != 6 or any(e.geom_type != GeomType.LINE for e in edges):
        return None
    points = [tuple(v.center()) for v in face.outer_wire().vertices()]
    if len(points) != 6:
        return None
    c = tuple(face.center())
    radius = math.dist(points[0], c)
    if radius <= _EPS:
        return None
    if not all(abs(math.dist(p, c) - radius) < _EPS for p in points):
        return None
    if not all(abs(e.length - radius) < _EPS for e in edges):
        return None
    if not math.isclose(face.area, 1.5 * math.sqrt(3) * radius**2, abs_tol=_EPS):
        return None
    return points


def select_terminal(shape, planar_faces, distance, selector=None):
    if selector is not None:
        _require(set(selector) == {"kind", "axis", "direction", "expectedCenterMm", "expectedAreaMm2", "distanceMm"}
                 and selector["axis"] in ("X", "Y", "Z")
                 and type(selector["direction"]) is int and selector["direction"] in (-1, 1)
                 and isinstance(selector["expectedCenterMm"], list) and len(selector["expectedCenterMm"]) == 3
                 and all(type(v) in (float, int) and math.isfinite(v) for v in selector["expectedCenterMm"])
                 and type(selector["expectedAreaMm2"]) in (float, int) and 0 < selector["expectedAreaMm2"] <= 1e10,
                 "Invalid source-bound rounded terminal selector")
    _require(type(distance) in (int, float) and math.isfinite(distance) and 1e-4 < distance <= 100000,
             "The terminal shortening distance is outside the supported range")
    hits = []
    bounds = shape.bounding_box()
    for face, entry in planar_faces(shape):
        i = "XYZ".index(entry["axis"])
        sign = entry["direction"]
        level = entry["centerMm"][i]
        extreme = tuple(bounds.max if sign > 0 else bounds.min)[i]
        if abs(level - extreme) > _EPS:
            continue
        if selector is not None and (
            entry["axis"] != selector["axis"] or sign != selector["direction"]
            or math.dist(entry["centerMm"], selector["expectedCenterMm"]) >= 0.0001
            or not math.isclose(entry["areaMm2"], selector["expectedAreaMm2"], rel_tol=1e-8, abs_tol=0.0001)
        ):
            continue
        points = _regular_hex(face)
        if points is not None:
            hits.append({**entry, "index": i, "sourcePositionMm": level, "distanceMm": distance,
                         "capVertices": points})
    _require(len(hits) == 1, "Expected exactly one exterior axis-aligned regular hexagonal terminal")
    return hits[0]


def _motion_coordinates(tab, items, adjacency, moving, joining, surface, placement,
                        i, move, *, allow_periodic=False, occurrences=None,
                        allow_linear_spline_rail=False, allow_linear_spline_pcurve=False):
    """Translate a proved terminal's local analytic coordinate ownership."""
    points = {}
    def request(point, delta):
        _require(_kind(tab[point]) == "CARTESIAN_POINT", "Unexpected non-Cartesian curve control")
        delta = tuple(delta)
        prev = points.setdefault(point, delta)
        _require(len(prev) == len(delta) and math.dist(prev, delta) < _EPS,
                 "One coordinate has conflicting edit ownership")

    def move_curve(curve, delta):
        body = tab[curve]
        kind = _kind(body)
        if kind == "LINE":
            origin, _ = _refs(body)
            request(origin, delta)
        elif kind == "CIRCLE":
            frame, = _refs(body)
            origin, *_ = _refs(tab[frame])
            request(origin, delta)
        elif (allow_linear_spline_pcurve and len(delta) == 2 and kind == "B_SPLINE_CURVE_WITH_KNOTS"
              and re.search(r"B_SPLINE_CURVE_WITH_KNOTS\('(?:[^']|'')*',\s*1\s*,", body)
              and len(_refs(body)) == 2):
            # A two-pole degree-one parametric spline is a straight segment.
            # Offsetting both UV poles by the same vector translates its
            # complete restriction, without changing its knots or parameter.
            for pole in _refs(body):
                request(pole, delta)
        else:
            raise UnsupportedTerminal("Terminal or wall join has an unsupported trim curve")

    move_surfaces = {surface(f) for f in moving}
    join_surfaces = {surface(f) for f in joining}
    _require(len(move_surfaces) == len(moving) and not move_surfaces & join_surfaces,
             "Terminal face surfaces have ambiguous ownership")
    edges = {e: (a, b, c) for f in moving for e, a, b, c in items[f]}
    for s in move_surfaces:
        origin, _, _ = placement(s)
        request(origin, move)
    for edge, (a, b, c) in edges.items():
        use_count = len(adjacency[edge]) if not allow_periodic else occurrences[edge]
        _require(adjacency[edge] <= moving | joining and use_count == 2,
                 "A moved edge has a nonlocal or unpaired owner")
        for vertex in (a, b):
            point, = _refs(tab[vertex])
            request(point, move)
        _require(_kind(tab[c]) in {"SURFACE_CURVE", "SEAM_CURVE"}, "Missing explicit rim pcurves")
        curve, *pcurves = _refs(tab[c])
        move_curve(curve, move)
        for pc in pcurves:
            _require(_kind(tab[pc]) == "PCURVE", "Unsupported rim parameter curve")
            s, rep = _refs(tab[pc])
            if s in move_surfaces:
                continue
            _require(s in join_surfaces and _kind(tab[rep]) == "DEFINITIONAL_REPRESENTATION",
                     "Terminal trim references a nonlocal surface")
            param, _ = _refs(tab[rep])
            _, n, tangent = placement(s)
            delta = ((move.dot(tangent), move.dot(n.cross(tangent))) if _kind(tab[s]) == "PLANE"
                     else (0, move.dot(n)))
            move_curve(param, delta)

    # Axial rails keep their infinite geometry and pcurves. Only one endpoint
    # may move. No side taper, spline bridge, or shifted attachment is assumed.
    for f in joining:
        for edge, a, b, c in items[f]:
            count = sum(_refs(tab[v])[0] in points for v in (a, b))
            if edge in edges or not count:
                continue
            rail_types = {"SURFACE_CURVE", "SEAM_CURVE"} if allow_periodic else {"SURFACE_CURVE"}
            _require(count == 1 and _kind(tab[c]) in rail_types, "Unexpected stationary-side trim")
            line, *pcurves = _refs(tab[c])
            kind = _kind(tab[line])
            if kind == "LINE":
                _, vector = _refs(tab[line])
                direction, = _refs(tab[vector])
                _require(abs(tuple(_vector(tab[direction]))[i]) > 1 - _EPS,
                         "Stationary wall rail is not axial")
            else:
                _require(allow_linear_spline_rail and kind == "B_SPLINE_CURVE_WITH_KNOTS"
                         and re.search(r"B_SPLINE_CURVE_WITH_KNOTS\('(?:[^']|'')*',\s*1\s*,", tab[line])
                         and len(_refs(tab[line])) == 2,
                         "The terminal wall attachment is not a proved straight rail")
                a0,b0 = (_vector(tab[p]) for p in _refs(tab[line]))
                a1,b1 = (_point(tab,v) for v in (a,b))
                vector = a0-b0
                _require(vector.length > _EPS and abs(tuple(vector.normalized())[i]) > 1-_EPS
                         and min(max((a0-a1).length,(b0-b1).length),
                                 max((a0-b1).length,(b0-a1).length)) < _EPS,
                         "Linear spline rail endpoints or axial support differ")
                moved = a1 if _refs(tab[a])[0] in points else b1
                coordinate = tuple(moved+move)[i]
                lo,hi = sorted((tuple(a0)[i],tuple(b0)[i]))
                _require(lo+_EPS < coordinate < hi-_EPS,
                         "A linear spline rail may only be shortened within its original domain")
            for pc in pcurves:
                _, rep = _refs(tab[pc])
                param, _ = _refs(tab[rep])
                _require(_kind(tab[pc]) == "PCURVE" and _kind(tab[param]) == "LINE",
                         "Unsupported side rail parameter curve")

    reverse = defaultdict(set)
    for key, body in tab.items():
        for ref in _refs(body):
            reverse[ref].add(key)
    for point in points:
        todo, seen, owners = [point], set(), set()
        while todo:
            key = todo.pop()
            if key in seen:
                continue
            seen.add(key)
            kind = _kind(tab[key])
            if kind == "ADVANCED_FACE":
                owners.add(key)
                continue
            _require(kind in _ALLOWED_ANCESTORS and reverse[key] and len(seen) <= 1024,
                     "A moved coordinate has an unrecognized or unbounded consumer")
            todo.extend(reverse[key])
        _require(owners and owners <= moving | joining, "A moved coordinate is shared by a protected face")

    rendered = {}
    for key, delta in points.items():
        body = tab[key]
        m = _COORDS.search(body)
        _require(m is not None, "Unrecognized Cartesian point serialization")
        src = [Decimal(v) for v in m[1].split(",")]
        _require(len(src) == len(delta), "Coordinate dimension does not match the verified geometry")
        numbers = []
        for coordinate, change in zip(src, delta):
            number = format(coordinate + Decimal(str(change)), "f")
            numbers.append(number if "." in number else number + ".")
        rendered[key] = body[:m.start()] + "(" + ",".join(numbers) + ")" + body[m.end():]

    return rendered


def _rewrite(source, target):
    data = source.read_text(encoding="ascii")
    tab = _entities(data)
    _, faces = _shell(tab)
    items = {f: [_edge(tab, e) for e in _edges(tab, f)] for f in faces}
    i, sign = target["index"], target["direction"]
    distance = target["distanceMm"]
    level = sign * target["sourcePositionMm"]
    move = Vector(*(sign * -distance if j == i else 0 for j in range(3)))
    adjacency = defaultdict(set)
    for f, edges in items.items():
        for edge, *_ in edges:
            adjacency[edge].add(f)

    def vertices(f):
        return {v for _, a, b, _ in items[f] for v in (a, b)}

    def pos(v):
        return tuple(_point(tab, v))

    def u(v):
        return sign * pos(v)[i]

    def surface(f):
        return _refs(tab[f])[-1]

    def placement(s):
        frame, *_ = _refs(tab[s])
        origin, n, tangent = _refs(tab[frame])
        return origin, _vector(tab[n]), _vector(tab[tangent])

    original = target["capVertices"]
    candidates = []
    for f in faces:
        if _kind(tab[surface(f)]) != "PLANE" or len(items[f]) != len(original):
            continue
        v = vertices(f)
        if len(v) == len(original) and all(any(math.dist(pos(k), a) < _EPS for k in v) for a in original):
            candidates.append(f)
    _require(len(candidates) == 1, "Could not uniquely bind the measured cap to source shell records")
    cap, = candidates
    first = set()
    for edge, *_ in items[cap]:
        pair = adjacency[edge]
        _require(len(pair) == 2, "Terminal rim does not belong to a two-sided closed shell")
        first.update(pair - {cap})
    _require(len(first) == 6 and all(_kind(tab[surface(f)]) == "CYLINDRICAL_SURFACE"
                                     and abs(tuple(placement(surface(f))[1])[i]) < _EPS
                                     for f in first), "Expected six horizontal cylindrical rim blends")
    radii = [float(tab[surface(f)].rsplit(",", 1)[1][:-1]) for f in first]
    radius = radii[0]
    _require(radius > _EPS and all(abs(r - radius) < _EPS for r in radii),
             "Terminal blends do not have a common positive radius")
    seam = level - radius
    _require(all(abs(min(u(v) for v in vertices(f)) - seam) < _EPS
                 and abs(max(u(v) for v in vertices(f)) - level) < _EPS for f in first),
             "Terminal blends do not meet at one measured axial level")

    moving = {cap}
    queue = [cap]
    while queue:
        f = queue.pop()
        for edge, *_ in items[f]:
            for other in adjacency[edge] - moving:
                if all(seam - _EPS <= u(v) <= level + _EPS for v in vertices(other)):
                    moving.add(other)
                    _require(len(moving) <= 13, "Terminal is not an isolated analytic rim")
                    queue.append(other)
    joining = set().union(*(adjacency[e] - moving for f in moving for e, *_ in items[f]))
    _require(Counter(_kind(tab[surface(f)]) for f in moving) ==
             {"PLANE": 1, "CYLINDRICAL_SURFACE": 6, "SPHERICAL_SURFACE": 6},
             "Terminal is not a planar cap with six round sides and six round corners")
    _require(Counter(_kind(tab[surface(f)]) for f in joining) ==
             {"PLANE": 6, "CYLINDRICAL_SURFACE": 6}, "Adjacent walls are not an isolated axial band")
    _require(all(abs(float(tab[surface(f)].rsplit(",", 1)[1][:-1]) - radius) < _EPS
                 for f in moving if _kind(tab[surface(f)]) == "SPHERICAL_SURFACE"),
             "Terminal corners do not share the rim radius")
    for f in joining:
        node = surface(f)
        axial = abs(tuple(placement(node)[1])[i])
        _require(axial < _EPS if _kind(tab[node]) == "PLANE" else axial > 1 - _EPS,
                 "Stationary wall is not parallel to the shortening axis")

    local = [pos(v) for f in moving | joining for v in vertices(f)]
    bridge_end = max((u(v) for f in joining for v in vertices(f) if u(v) < seam - _EPS), default=seam)
    room = seam - bridge_end - distance
    _require(room > 0.0004, "Not enough axial wall to retain the entire terminal blend")
    q = seam - room / 2
    p = q - distance
    # Cover the full domains of remapped wall faces, not just the edited volume.
    # An independent unchanged-boundary certificate fails if a face escapes.
    guard = radius + 0.125
    low = [min(v[j] for v in local) - guard for j in range(3)]
    high = [max(v[j] for v in local) + guard for j in range(3)]

    rendered = _motion_coordinates(tab, items, adjacency, moving, joining,
                                   surface, placement, i, move)

    coordinate_count = len(rendered)

    def replace(m):
        key = int(m[1])
        return f"#{key} = {rendered.pop(key)};" if key in rendered else m[0]
    raw = _ENTITY.sub(replace, data)
    _require(not rendered, "One or more coordinate records were not replaced")
    return raw, {
        **target, "boxMm": [low, high], "sourceBridgeMm": [sign*p, sign*q],
        "targetPositionMm": sign*(level-distance), "terminalRadiusMm": radius,
        "movingFaces": len(moving), "joiningFaces": len(joining), "changedCoordinates": coordinate_count,
    }


def write_terminal_candidate(source, output, target):
    try:
        raw, facts = _rewrite(source, target)
    except UnsupportedTerminal:
        raise
    except (UnsupportedStepGraft, ArithmeticError, ValueError, KeyError, IndexError, UnicodeError) as exc:
        raise UnsupportedTerminal("The source terminal does not have a recognized local STEP trim graph") from exc
    output.write_text(raw, encoding="ascii")
    return facts
