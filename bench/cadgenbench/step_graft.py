"""Conservative source-preserving STEP shell replacement for swept planar caps.

This is a candidate writer, not a geometry verifier. Only a separate strict
readback proof against the original B-Rep and the intended sweeps can release
its output. Unmatched, ambiguous, or unsupported files use the ordinary writer.
"""

import math
import re
from pathlib import Path

from build123d import Vector, export_step


class UnsupportedStepGraft(ValueError):
    """The source or sweep is outside the unambiguous shell-graft subset."""


_ENTITY = re.compile(r"#(\d+)\s*=\s*((?:[^;']|'(?:[^']|'')*')+);", re.S)
_REFERENCE_OR_STRING = re.compile(r"'(?:[^']|'')*'|#(\d+)")
_SENSE = re.compile(r",\.(T|F)\.\s*\)$")
_GEOMETRY_CONTEXT = re.compile(r"\bGEOMETRIC_REPRESENTATION_CONTEXT\s*\(\s*3\s*\)")
_ASSIGNED_UNITS = re.compile(r"\bGLOBAL_UNIT_ASSIGNED_CONTEXT\s*\(\s*\(\s*(#\d+(?:\s*,\s*#\d+)*)\s*\)\s*\)")
_STEP_LITERAL = re.compile(r"'(?:[^']|'')*'")
_UNIT_PART = re.compile(r"\b(LENGTH_UNIT|PLANE_ANGLE_UNIT|SOLID_ANGLE_UNIT)\s*\(")
_ORDINARY_MM = re.compile(
    r"\(\s*LENGTH_UNIT\s*\(\s*\)\s*NAMED_UNIT\s*\(\s*\*\s*\)"
    r"\s*SI_UNIT\s*\(\s*\.MILLI\.\s*,\s*\.METRE\.\s*\)\s*\)"
)
_SHAPE_REPRESENTATION = re.compile(
    r"\s*[A-Z_]*SHAPE_REPRESENTATION\s*\(\s*''\s*,\s*\(\s*"
    r"(#\d+(?:\s*,\s*#\d+)*)?\s*\)\s*,\s*#(\d+)\s*\)"
)


def _require(test, reason):
    if not test:
        raise UnsupportedStepGraft(reason)


def _refs(text):
    return [int(m[1]) for m in _REFERENCE_OR_STRING.finditer(text) if m[1] is not None]


def _kind(body):
    return body.split("(", 1)[0].strip()


def _require_millimetre_geometry(table):
    """Check bound 3D contexts, not unrelated unit definitions or metadata."""
    reason = "Expected unambiguous millimetre length units in each geometry context"
    contexts = set()
    for key, raw in table.items():
        body = _STEP_LITERAL.sub("''", raw)
        if not _GEOMETRY_CONTEXT.search(body):
            continue
        _require(len(_GEOMETRY_CONTEXT.findall(body)) == 1, reason)
        assigned = _ASSIGNED_UNITS.findall(body)
        _require(len(assigned) == 1 and body.count("GLOBAL_UNIT_ASSIGNED_CONTEXT") == 1, reason)
        units = _refs(assigned[0])
        _require(len(set(units)) == len(units) and all(u in table for u in units), reason)
        dimensions = {}
        for u in units:
            unit = _STEP_LITERAL.sub("''", table[u])
            tags = _UNIT_PART.findall(unit)
            _require(len(tags) == 1 and tags[0] not in dimensions, reason)
            dimensions[tags[0]] = unit
        _require(_ORDINARY_MM.fullmatch(dimensions.get("LENGTH_UNIT", "")), reason)
        contexts.add(key)

    # A millimetre declaration elsewhere cannot certify the grafted body.
    solids = {i for i, body in table.items() if _kind(body) == "MANIFOLD_SOLID_BREP"}
    represented = set()
    for raw in table.values():
        if not _kind(raw).endswith("SHAPE_REPRESENTATION"):
            continue
        representation = _SHAPE_REPRESENTATION.fullmatch(_STEP_LITERAL.sub("''", raw))
        _require(representation is not None and int(representation[2]) in contexts, reason)
        represented.update(_refs(representation[1] or ""))
    _require(bool(contexts) and bool(solids) and solids <= represented, reason)


def _entities(data):
    _require(data.count("DATA;") == 1 and data.rstrip().endswith("END-ISO-10303-21;"),
             "Expected one plain Part 21 DATA section")
    rows = [(int(m[1]), m[2].strip()) for m in _ENTITY.finditer(data.split("DATA;", 1)[1])]
    result = dict(rows)
    _require(bool(result) and len(rows) == len(result), "Missing or duplicate STEP entity IDs")
    _require_millimetre_geometry(result)
    return result


def _shell(table):
    solids = [body for body in table.values() if _kind(body) == "MANIFOLD_SOLID_BREP"]
    shells = [i for i, body in table.items() if _kind(body) == "CLOSED_SHELL"]
    _require(len(solids) == len(shells) == 1 and _refs(solids[0]) == shells,
             "Expected a single closed manifold shell")
    return shells[0], _refs(table[shells[0]])


def _edges(table, face):
    body = table[face]
    _require(_kind(body) == "ADVANCED_FACE", "Expected an advanced face")
    edges = []
    for bound in _refs(body)[:-1]:
        loop, = _refs(table[bound])
        _require(_kind(table[loop]) == "EDGE_LOOP", "Unsupported STEP face bound")
        edges.extend(_refs(table[loop]))
    _require(edges and len(edges) == len(set(edges)), "Expected distinct oriented edges")
    return edges


def _edge(table, oriented):
    _require(_kind(table[oriented]) == "ORIENTED_EDGE", "Expected an oriented edge")
    edge, = _refs(table[oriented])
    _require(_kind(table[edge]) == "EDGE_CURVE", "Expected a geometric edge")
    v1, v2, curve = _refs(table[edge])
    return edge, v1, v2, curve


def _vector(body):
    values = re.findall(r"\(([^()]*)\)", body)
    vector = tuple(map(float, values[-1].split(",")))
    _require(len(vector) == 3 and all(map(math.isfinite, vector)), "Invalid STEP coordinate")
    return Vector(*vector)


def _point(table, vertex):
    _require(_kind(table[vertex]) == "VERTEX_POINT", "Expected a geometric vertex")
    point, = _refs(table[vertex])
    return _vector(table[point])


def _edge_geometry(table, oriented):
    edge, v1, v2, item = _edge(table, oriented)
    start, stop = (_point(table, v) for v in (v1, v2))
    if _kind(table[item]) in {"SURFACE_CURVE", "SEAM_CURVE"}:
        item = _refs(table[item])[0]
    curve = _kind(table[item])
    mid = tangent = None
    if not curve and "B_SPLINE_CURVE" in table[item]:
        curve = "B_SPLINE_CURVE_WITH_KNOTS"
    if curve == "CIRCLE":
        placement, = _refs(table[item])
        origin, axis, *_ = _refs(table[placement])
        center, normal = _vector(table[origin]), _vector(table[axis]).normalized()
        u, v = start - center, stop - center
        _require(abs(u.length - v.length) < 1e-7, "Circular endpoints have different radii")
        sense = _SENSE.search(table[edge])
        _require(sense is not None, "Missing edge orientation")
        sign = 1 if sense[1] == "T" else -1
        if (start - stop).length < 1e-7:
            radius = float(table[item].rsplit(",", 1)[1].rstrip(")"))
            _require(v1 == v2 and radius > 1e-7 and abs(radius - u.length) < 1e-7
                     and abs(normal.dot(u)) < 1e-7,
                     "Closed circle must have a single on-curve seam vertex")
            # An equal endpoint alone is not evidence for a full circle.
            # Bind its opposite point and directed tangent at the common seam.
            mid = center - u
            tangent = normal.cross(u).normalized() * sign
        else:
            angle = math.atan2(sign * normal.dot(u.cross(v)), u.dot(v)) % math.tau
            mid = center + u * math.cos(angle / 2) + normal.cross(u) * (sign * math.sin(angle / 2))
    _require(curve in {"LINE", "CIRCLE", "B_SPLINE_CURVE_WITH_KNOTS"},
             "Unsupported attachment curve")
    return edge, v1, v2, start, stop, curve, mid, tangent


def _on_plane(table, oriented, axis, level):
    _, a, b, _ = _edge(table, oriented)
    return all(abs(tuple(_point(table, v))[axis] - level) < 1e-7 for v in (a, b))


def _attachment(old, old_edges, incoming, incoming_edges):
    match = {}
    reversed_edges = set()
    def same(a, b):
        return (a - b).length < 1e-7
    a = [_edge_geometry(old, o) for o in old_edges]
    for oriented in incoming_edges:
        ne, n1, n2, p, q, nc, nm, nt = _edge_geometry(incoming, oriented)
        options = []
        for oe, o1, o2, u, v, oc, om, ot in a:
            if nc != oc or ((nm is not None or om is not None)
                            and (nm is None or om is None or not same(nm, om))):
                continue
            if (ot is None) != (nt is None):
                continue
            if same(p, u) and same(q, v) and (nt is None or same(nt, ot)):
                options.append((oe, o1, o2, False))
            if same(p, v) and same(q, u) and (nt is None or same(nt, -ot)):
                options.append((oe, o2, o1, True))
        _require(len(options) == 1, "Ambiguous attachment edge")
        oe, o1, o2, reverse = options[0]
        for k, v in ((ne, oe), (n1, o1), (n2, o2)):
            _require(k not in match or match[k] == v, "Inconsistent attachment vertex")
            match[k] = v
        if reverse:
            reversed_edges.add(ne)
    _require(len(set(match.values())) == len(match), "Attachment mapping is not bijective")
    return match, reversed_edges


def write_source_shell_graft(source: Path, output: Path, sweeps, caps) -> None:
    try:
        _write_source_shell_graft(source, output, sweeps, caps)
    except UnsupportedStepGraft:
        raise
    except (ValueError, KeyError, IndexError, UnicodeError, RecursionError, RuntimeError) as exc:
        raise UnsupportedStepGraft("Could not map source STEP attachment entities") from exc


def _write_source_shell_graft(source, output, sweeps, caps):
    data = source.read_text(encoding="ascii")
    old = _entities(data)
    shell, faces = _shell(old)
    next_id = max(old)
    created = {}
    removed = set()
    added = []
    for index, (sweep, cap) in enumerate(zip(sweeps, caps, strict=True)):
        piece = output.with_name(f".step-graft-sweep-{index}.step")
        try:
            export_step(sweep, piece)
            incoming = _entities(piece.read_text(encoding="ascii"))
        finally:
            piece.unlink(missing_ok=True)
        _, incoming_faces = _shell(incoming)
        axis, level = "XYZ".index(cap["axis"]), cap["sourcePositionMm"]
        def on_plane(tab, edge_ids):
            return all(_on_plane(tab, o, axis, level) for o in edge_ids)
        base_ids = [f for f in incoming_faces if on_plane(incoming, _edges(incoming, f))]
        _require(len(base_ids) == 1, "Sweep must have one base face")
        base = base_ids[0]
        incoming_edges = _edges(incoming, base)
        candidates = []
        for face in faces:
            if face in removed or _kind(old[face]) != "ADVANCED_FACE":
                continue
            if _kind(old[_refs(old[face])[-1]]) != "PLANE":
                continue
            try:
                edge_ids = _edges(old, face)
                if len(edge_ids) != len(incoming_edges) or not on_plane(old, edge_ids):
                    continue
                binding, reversals = _attachment(old, edge_ids, incoming, incoming_edges)
            except UnsupportedStepGraft:
                continue
            candidates.append((face, binding, reversals))
        _require(len(candidates) == 1, "Could not uniquely identify the source cap shell entity")
        old_cap, binding, reversals = candidates[0]
        def clone(key):
            nonlocal next_id
            if key in binding:
                return binding[key]
            _require(key != base, "Unexpected reference to the removed sweep cap")
            body = incoming[key]
            if _kind(body) == "ORIENTED_EDGE" and _refs(body)[0] in reversals:
                body = _SENSE.sub(lambda m: ",.F.)" if m[1] == "T" else ",.T.)", body)
            body = _REFERENCE_OR_STRING.sub(
                lambda m: m[0] if m[1] is None else f"#{clone(int(m[1]))}", body
            )
            next_id += 1
            binding[key] = next_id
            created[next_id] = body
            return next_id
        for face in incoming_faces:
            if face != base:
                added.append(clone(face))
        removed.add(old_cap)
    _require(removed and added, "No caps replaced")
    members = ", ".join(f"#{i}" for i in [*filter(lambda f: f not in removed, faces), *added])
    value, count = re.subn(rf"(?m)^#{shell}\s*=\s*CLOSED_SHELL\s*\(.*?;",
                           f"#{shell} = CLOSED_SHELL('',({members}));", data, count=1, flags=re.S)
    _require(count == 1, "Could not replace the source shell")
    marker = value.rindex("ENDSEC;")
    new_entities = "\n".join(f"#{i} = {body};" for i, body in created.items()) + "\n"
    output.write_text(value[:marker] + new_entities + value[marker:], encoding="ascii")
