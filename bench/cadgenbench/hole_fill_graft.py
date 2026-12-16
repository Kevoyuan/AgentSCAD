"""Conservative source-owned through-hole fill and bounded material proof.

Only full straight circular passages with two oriented planar inner rims are
eligible. The STEP writer removes the passage walls and the existing paired
inner bounds; it does not re-export protected geometry. Exact oriented native
trim comparison certifies unchanged material outside disjoint edit boxes;
within each box both material-difference directions are explicitly measured.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass
import hashlib
import math
from pathlib import Path
import re

from build123d import GeomType, Plane, Solid
from cylinder_support import cylinder_support
from OCP.BRep import BRep_Builder
from step_boundary import BoundaryProofError, _face_signature
from step_graft import (
    UnsupportedStepGraft, _edge, _edges, _entities, _ENTITY, _kind,
    _point, _refs, _SENSE, _shell, _vector,
)


class UnsupportedHoleFill(ValueError):
    """The faster proof cannot bind the exact intended source openings."""


class HoleFillMismatch(ValueError):
    """The candidate does not correspond to the bound source operation."""


_AXES = "XYZ"
_EPS = 1e-4
_RAW_EPS = 1e-6
_BUDGET = 0.001
_COUNTS = {"one": 1, "two": 2, "three": 3, "four": 4}
_NUMBER = r"(?:one|two|three|four|[1-8])"
_LONG = re.compile(
    rf"on the furthest face(?: of the part)? in the ([+-])([xyz]) direction, lying on the "
    rf"([xyz]{{2}}) plane, there (?:are|is) ({_NUMBER}) holes? with centerlines parallel to the "
    rf"([xyz]) axis\. remove (?:these |the )?({_NUMBER}) holes?\.?"
)
_SHORT = re.compile(
    rf"on the furthest face(?: of the part)? in the ([+-])([xyz]) direction, "
    rf"remove (?:these |the )?({_NUMBER}) holes?\.?"
)
_STEP_LABEL = r"'(?:[^']|'')*'\s*,\s*"
_STEP_MEMBERS = r"\(\s*#\d+(?:\s*,\s*#\d+)*\s*\)"


def _count(token):
    return _COUNTS[token] if token in _COUNTS else int(token)


def request_for(text):
    """Recognize only bounded forms of the existing extreme-face remove route."""
    text = " ".join(text.lower().split())
    m = _LONG.fullmatch(text)
    if m:
        sign, axis, plane, n, line, repeat = m.groups()
        if set(plane) != set("xyz") - {axis} or line != axis or _count(n) != _count(repeat):
            return None
        return axis.upper(), 1 if sign == "+" else -1, _count(n)
    m = _SHORT.fullmatch(text)
    if m:
        sign, axis, n = m.groups()
        return axis.upper(), 1 if sign == "+" else -1, _count(n)
    return None


@dataclass(frozen=True)
class HoleFillPreparation:
    source: Path
    source_sha256: str
    candidate_text: str
    targets: tuple
    tools: tuple
    boxes: tuple
    expected_boundary: Counter
    removed_wall_faces: int
    updated_cap_faces: int
    unchanged_faces: int


def _require(test, reason):
    if not test:
        raise UnsupportedHoleFill(reason)


def _members(body, kind, ids):
    text = ", ".join(f"#{i}" for i in ids)
    out, n = re.subn(rf"^({kind}\(\s*{_STEP_LABEL}){_STEP_MEMBERS}",
                     lambda match: match[1] + f"({text})", body, count=1)
    _require(n == 1, "Could not safely rewrite affected STEP membership")
    return out


def _axis_frame(table, shape):
    placement, = _refs(table[shape])
    center, direction, _ = _refs(table[placement])
    return _vector(table[center]), _vector(table[direction])


def _coords(center, axis):
    return tuple(v if i != axis else 0. for i, v in enumerate(center))


def _raw_curve(table, oriented):
    _, _, _, key = _edge(table, oriented)
    return (_refs(table[key])[0] if _kind(table[key]) in {"SURFACE_CURVE", "SEAM_CURVE"} else key)


def _surface(table, f):
    return _refs(table[f])[-1]


def _radius(body):
    return float(body.rsplit(",", 1)[-1][:-1])


def _same_circle(table, oriented, idx, station, target):
    curve = _raw_curve(table, oriented)
    if _kind(table[curve]) != "CIRCLE":
        return False
    center, normal = _axis_frame(table, curve)
    return (abs(abs(tuple(normal)[idx])-1) < _RAW_EPS
            and abs(tuple(center)[idx]-station) < _RAW_EPS
            and math.dist(_coords(center, idx), target["center"]) < _RAW_EPS
            and abs(_radius(table[curve])-target["diameter"]/2) < _RAW_EPS)


def _raw_edits(table, shell, faces, targets):
    owners = defaultdict(list)
    face_edges = {}
    supports = {}
    for f in faces:
        face_edges[f] = tuple(_edges(table, f))
        for o in face_edges[f]:
            owners[_edge(table, o)[0]].append((f, o))
        s = _surface(table, f)
        if _kind(table[s]) == "CYLINDRICAL_SURFACE":
            c, n = _axis_frame(table, s)
            supports[f] = (c, n, _radius(table[s]))
    walls = set()
    affected = defaultdict(set)
    for target in targets:
        i = _AXES.index(target["axis"])
        stations = target["start"], target["end"]
        group = set()
        for f, (c, n, r) in supports.items():
            sense = _SENSE.search(table[f])
            if (not sense or sense[1] != "F" or abs(abs(tuple(n)[i])-1) >= _RAW_EPS
                or abs(r-target["diameter"]/2) >= _RAW_EPS
                or math.dist(_coords(c, i), target["center"]) >= _RAW_EPS):
                continue
            endpoints = [tuple(_point(table, v))[i] for o in face_edges[f] for v in _edge(table, o)[1:3]]
            if max(abs(j-k) for j,k in zip((min(endpoints), max(endpoints)), stations)) < _RAW_EPS:
                group.add(f)
        _require(group and not group & walls, "Opening wall is missing, unbound, or shared")
        adjacent = [defaultdict(set), defaultdict(set)]
        for f in group:
            for o in face_edges[f]:
                e, _, _, _ = _edge(table, o)
                all_uses = owners[e]
                _require(len(all_uses) == 2, "Opening has a non-manifold wall edge")
                for other, oriented in all_uses:
                    if other in group:
                        continue
                    s = _surface(table, other)
                    _require(_kind(table[s]) == "PLANE", "A removable through-hole must end on planar hosts")
                    center, normal = _axis_frame(table, s)
                    plane = tuple(center)[i]
                    sense = _SENSE.search(table[other])
                    ends = [k for k, station in enumerate(stations) if abs(plane-station) < _RAW_EPS]
                    _require(len(ends) == 1 and sense is not None, "A host plane is not bound to one axial endpoint")
                    k, = ends
                    oriented_normal = tuple(normal)[i]*(1 if sense[1] == "T" else -1)
                    _require(abs(oriented_normal-(-1 if k == 0 else 1)) < _RAW_EPS
                             and _same_circle(table, oriented, i, plane, target),
                             "An opening rim is not an oriented circle on its measured end plane")
                    adjacent[k][other].add(e)
        for k, caps in enumerate(adjacent):
            _require(len(caps) == 1, "A through-hole requires two unique planar host faces")
            cap, edges = next(iter(caps.items()))
            matching = []
            for bound in _refs(table[cap])[:-1]:
                loop, = _refs(table[bound])
                wires = _refs(table[loop])
                if {_edge(table, o)[0] for o in wires} != edges:
                    continue
                _require(_kind(table[bound]) in {"FACE_BOUND", "FACE_INNER_BOUND"}
                         and len(wires) == len(edges), "Selected rim is not a single removable inner bound")
                matching.append(bound)
            _require(len(matching) == 1 and matching[0] not in affected[cap],
                     "A cap inner loop is missing or multiply bound")
            affected[cap].add(matching[0])
        walls.update(group)
    edits = {shell: _members(table[shell], "CLOSED_SHELL", [f for f in faces if f not in walls])}
    for cap, inner in affected.items():
        keep = [b for b in _refs(table[cap])[:-1] if b not in inner]
        _require(keep, "A cap must retain its outer boundary")
        edits[cap] = _members(table[cap], "ADVANCED_FACE", keep)
    return walls, affected, edits


def _native_wire(wire, target, i, station):
    radius = target["diameter"]/2
    edges = list(wire.edges())
    if not edges:
        return False
    for edge in edges:
        if edge.geom_type != GeomType.CIRCLE or abs(edge.radius-radius) >= _RAW_EPS:
            return False
        c = tuple(edge.arc_center)
        if abs(c[i]-station) >= _RAW_EPS or math.dist(_coords(c, i), target["center"]) >= _RAW_EPS:
            return False
    return abs(sum(e.length for e in edges)-math.tau*radius) < _EPS


def _native_boundary(shape, targets, raw_wall_count, raw_caps_count):
    expected = Counter()
    builder = BRep_Builder()
    filled_rims = Counter()
    filled_lateral = defaultdict(float)
    walls = cap_count = untouched = 0
    for face in shape.faces():
        if face.geom_type == GeomType.CYLINDER:
            a, radius = cylinder_support(face)
            box = face.bounding_box()
            hits = [
                k for k,t in enumerate(targets)
                for i in (_AXES.index(t["axis"]),)
                if abs(abs(tuple(a.direction)[i])-1) < _RAW_EPS
                and math.dist(_coords(a.position, i), t["center"]) < _RAW_EPS
                and abs(radius-t["diameter"]/2) < _RAW_EPS
                and abs(tuple(box.min)[i]-t["start"]) < _EPS
                and abs(tuple(box.max)[i]-t["end"]) < _EPS
            ]
            if hits:
                _require(len(hits) == 1 and (face.position_at(.5,.5)-a.position).dot(face.normal_at()) < 0,
                         "Measured target does not uniquely own the inward wall")
                filled_lateral[hits[0]] += face.area
                walls += 1
                continue
        omitted = []
        if face.geom_type == GeomType.PLANE and face.inner_wires():
            point, normal = tuple(face.center()), tuple(face.normal_at())
            for k, t in enumerate(targets):
                i = _AXES.index(t["axis"])
                for side, endpoint in zip((-1,1),(t["start"],t["end"])):
                    if abs(endpoint-point[i]) >= _RAW_EPS or abs(normal[i]-side) >= _RAW_EPS:
                        continue
                    found = [w for w in face.inner_wires() if _native_wire(w, t, i, endpoint)]
                    _require(len(found) <= 1, "One source rim matches multiple native loops")
                    if found:
                        omitted.extend(found)
                        filled_rims[k, side] += 1
        if omitted:
            cap_count += 1
        else:
            untouched += 1
        expected[_face_signature(face, builder, exclude_wires=omitted)] += 1
    _require(walls == raw_wall_count and cap_count == raw_caps_count and untouched > 0,
             "Native trim ownership does not match the source STEP shell patch")
    for k,t in enumerate(targets):
        _require(filled_rims[k,-1] == filled_rims[k,1] == 1, "Native target lacks two full circular inner wires")
        expected_area = math.pi*t["diameter"]*(t["end"]-t["start"])
        _require(abs(filled_lateral[k]-expected_area) < _EPS, "Target is not a complete analytic cylindrical through-wall")
    return expected, untouched


def prepare_source(source, shape, targets, tube):
    try:
        _require(shape.is_valid and len(shape.solids()) == len(shape.shells()) == 1,
                 "Source shell topology is not eligible")
        _require(0 < len(targets) <= 8 and all(t["kind"] == "bore" and "facets" not in t for t in targets),
                 "Only one to eight complete analytic through-bores are bounded")
        data = source.read_bytes()
        _require(len(data) <= 16_000_000, "Source STEP exceeds the conservative shell parser bound")
        raw = data.decode("ascii")
        table = _entities(raw)
        shell, faces = _shell(table)
        _require(0 < len(faces) <= 4000, "Too many original shell faces")
        raw_walls, caps, edits = _raw_edits(table, shell, faces, targets)
        expected, unchanged = _native_boundary(shape, targets, len(raw_walls), len(caps))
        def substitute(match):
            k = int(match[1])
            return f"#{k} = {edits.pop(k)};" if k in edits else match[0]
        text = _ENTITY.sub(substitute, raw)
        _require(not edits, "Could not bind every changed record to the original source shell")
        tools = tuple(tube(target, target["diameter"]) for target in targets)
        boxes = []
        for tool in tools:
            box = tool.bounding_box()
            boxes.append((tuple(x-.125 for x in box.min), tuple(x+.125 for x in box.max)))
        for i, (low, high) in enumerate(boxes):
            _require(all(not all(a <= d and c <= b for a,b,c,d in zip(low, high, old[0], old[1]))
                         for old in boxes[:i]), "Hole proof boxes overlap or touch")
        return HoleFillPreparation(source, hashlib.sha256(data).hexdigest(), text, tuple(targets), tools,
                                   tuple(boxes), expected, len(raw_walls), len(caps), unchanged)
    except UnsupportedHoleFill:
        raise
    except (BoundaryProofError, UnsupportedStepGraft, KeyError, TypeError, IndexError, UnicodeError,
            ValueError, RuntimeError) as exc:
        raise UnsupportedHoleFill("Could not establish the analytic hole-shell preconditions") from exc


def write_candidate(prep, output):
    if hashlib.sha256(prep.source.read_bytes()).hexdigest() != prep.source_sha256:
        raise HoleFillMismatch("The source changed after hole binding")
    output.write_bytes(prep.candidate_text.encode("ascii"))


def verify_candidate(prep, source, after, candidate_path, *, boolean, cut, mass, mark):
    if candidate_path.read_bytes() != prep.candidate_text.encode("ascii"):
        raise HoleFillMismatch("The STEP candidate differs from the exact selected wall/inner-loop graft")
    mark("hole_unchanged_oriented_boundary")
    if not after.is_valid or len(after.solids()) != 1 or len(after.shells()) != 1:
        raise UnsupportedHoleFill("The graft is not one valid closed native shell")
    builder = BRep_Builder()
    try:
        measured_boundary = Counter(_face_signature(f, builder) for f in after.faces())
    except BoundaryProofError as exc:
        raise UnsupportedHoleFill(str(exc)) from exc
    if measured_boundary != prep.expected_boundary:
        raise UnsupportedHoleFill("Readback could not certify the full expected trimmed exterior")
    # Orientation and trim equivalence are exact outside all cap-loop disks and
    # removed cylinder walls. Both classes are entirely inside the disjoint
    # proof boxes, and their complement is connected to infinity. Therefore there
    # is no added or removed material outside those boxes. Inside them, ordinary
    # strict two-way kernel Booleans certify the same directed material volumes
    # as a whole-body comparison, without cancellation between boxes.
    cells = []
    total_added = total_removed = total_intended = total_error = outside = 0.
    for j, (tool, (low, high)) in enumerate(zip(prep.tools, prep.boxes, strict=True), 1):
        mark(f"hole_cell_{j}_material")
        box = Solid.make_box(*(b-a for a,b in zip(low, high)), Plane(origin=low))
        before_clip = boolean(source, box, "common")
        after_clip = boolean(after, box, "common")
        source_in_tool = mass(boolean(before_clip, tool, "common"))
        added = cut(after_clip, before_clip)
        removed = cut(before_clip, after_clip)
        plus, minus = mass(added), mass(removed)
        missing = mass(cut(tool, added))
        out = mass(cut(added, tool))
        intended = mass(tool)
        signed = abs(mass(after_clip)-mass(before_clip)-(plus-minus))
        discrepancy = abs(plus-intended-(out-missing))
        error = signed + discrepancy + source_in_tool + out + minus + missing
        total_error += error
        if intended <= _BUDGET or plus <= _BUDGET or total_error > _BUDGET:
            raise HoleFillMismatch("The bounded hole edit failed the shared 0.001 mm³ material proof budget")
        cells.append({
            "boxMm": [low, high], "addedMm3": plus, "removedMm3": minus,
            "outsideMm3": out, "missingMm3": missing, "sourceOccupancyMm3": source_in_tool,
            "expectedMm3": intended, "signedErrorMm3": signed, "differenceErrorMm3": discrepancy,
        })
        total_intended += intended
        total_added += plus
        total_removed += minus
        outside += out + minus
    return {
        "operation": "remove", "targets": prep.targets, "expected": 0, "measured": 0,
        "volumeDelta": total_intended, "measuredVolumeDelta": total_added-total_removed,
        "outsideChangeMm3": outside, "verification": "source-hole-loop-graft-and-local-material",
        "roundtripProof": {"unchangedTrimmedFaces": prep.unchanged_faces,
                           "updatedPlanarCaps": prep.updated_cap_faces,
                           "removedCylinderWallFaces": prep.removed_wall_faces,
                           "materialCells": cells, "totalErrorMm3": total_error},
    }
