"""Preserve a STEP shell when resizing one analytic bore with two flat mouths.

Only a full circular wall with two single-circle inner rims and one direct
axial seam is eligible. No p-curves, neighboring features, source units or
shell membership are rewritten. The replaced records each have known owners.
The readback gate is independent of the ordinary whole-body difference.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass
import hashlib
import math
from pathlib import Path
import re

from build123d import Axis, GeomType, Plane, Solid, Vector
from OCP.BRepAdaptor import BRepAdaptor_Surface

from hole_fill_graft import (
    UnsupportedHoleFill, _axis_frame, _native_boundary, _native_wire, _radius,
    _raw_edits, _surface,
)
from step_boundary import BoundaryProofError
from step_graft import (
    UnsupportedStepGraft, _edge, _edges, _entities, _ENTITY, _kind, _point,
    _refs, _shell, _vector,
)

_EPS = 1e-7
_BUDGET = .001
_PADDING = .125


class Unsupported(ValueError):
    """The source is not in this strictly bounded STEP representation subset."""


class Mismatch(ValueError):
    """A readback observation contradicts the selected source or edit."""


class Inconclusive(ValueError):
    """The kernel could not prove the local edit."""


@dataclass(frozen=True)
class Preparation:
    source: Path
    source_sha256: str
    candidate: bytes
    bore: dict
    diameter: float
    updated: int
    protected: Counter
    ring_before: tuple | None


def _require(ok, reason, error=Unsupported):
    if not ok:
        raise error(reason)


def _closed(shape):
    return shape.is_valid and len(shape.solids()) == len(shape.shells()) == 1


def _frame(bore):
    i = "XYZ".index(bore["axis"])
    axis = Vector(*(int(j == i) for j in range(3)))
    center = Vector(*bore["center"])
    _require(abs(center.dot(axis)) < _EPS, "Invalid transverse bore center")
    return i, axis, center


def _radial(point, axis):
    return point - axis * point.dot(axis)


def _native_stock(shape, bore):
    """Entire four-face material partition, not a local cylinder heuristic."""
    _require(_closed(shape), "Ring proof requires one valid closed shell")
    faces = list(shape.faces())
    _require(len(faces) == 4, "Expected exactly four annular stock faces")
    _, axis, center = _frame(bore)
    wall, planes = {}, {}
    for face in faces:
        if face.geom_type == GeomType.CYLINDER:
            adaptor = BRepAdaptor_Surface(face.wrapped)
            native = adaptor.Cylinder()
            location = native.Location()
            direction = native.Axis().Direction()
            base = Vector(location.X(), location.Y(), location.Z())
            normal = Vector(direction.X(), direction.Y(), direction.Z())
            _require((_radial(base, axis) - center).length < _EPS
                     and normal.cross(axis).length < _EPS,
                     "Ring walls must be coaxial")
            _require(abs(adaptor.LastUParameter() - adaptor.FirstUParameter() - math.tau) < _EPS,
                     "Ring wall is not a full circular cylinder")
            vector = _radial(face.position_at(.5, .5), axis) - center
            side = 1 if vector.dot(face.normal_at()) > 0 else -1
            _require(side not in wall, "Duplicate inward or outward ring wall")
            extent = face.bounding_box()
            _require(abs(extent.min.dot(axis) - bore["start"]) < _EPS
                     and abs(extent.max.dot(axis) - bore["end"]) < _EPS,
                     "Both cylinders must span both opening planes")
            wall[side] = native.Radius()
        elif face.geom_type == GeomType.PLANE:
            normal = face.normal_at()
            side = 1 if normal.dot(axis) > 0 else -1
            station = face.center().dot(axis)
            _require(normal.cross(axis).length < _EPS and side not in planes
                     and abs(station - bore["end" if side > 0 else "start"]) < _EPS
                     and len(face.inner_wires()) == 1 and len(face.wires()) == 2,
                     "Ring ends must be complete fixed annular planes")
            planes[side] = face, station
        else:
            raise Unsupported("Ring faces must all be analytic")
    _require(set(wall) == set(planes) == {-1, 1} and wall[1] > wall[-1] > _EPS,
             "Ring requires distinct positive inner and outer radii")
    _require(abs(2 * wall[-1] - bore["diameter"]) < _EPS, "Unexpected ring aperture")
    i = "XYZ".index(bore["axis"])
    for face, station in planes.values():
        _require(_native_wire(face.outer_wire(), dict(bore, diameter=2 * wall[1]), i, station)
                 and _native_wire(face.inner_wires()[0], bore, i, station),
                 "Ring cap contains a noncircular or displaced trim")
    return wall[-1], wall[1], planes[-1][1], planes[1][1]


def _rewrite(text, table, shell, faces, bore, diameter):
    i, axis, center = _frame(bore)
    walls, hosts, _ = _raw_edits(table, shell, faces, [bore])
    _require(len(walls) == 1 and len(hosts) == 2, "Expected one wall and two planar inner rims")
    wall, = walls
    surface = _surface(table, wall)
    edges = [_edge(table, o) for o in _edges(table, wall)]
    ids = {x[0] for x in edges}
    circles = {edge: (a, b, curve) for edge, a, b, curve in edges
               if _kind(table[curve]) == "CIRCLE"}
    seams = {edge: (a, b, curve) for edge, a, b, curve in edges
             if _kind(table[curve]) == "LINE"}
    _require(len(edges) == 4 and len(ids) == 3 and len(circles) == 2 and len(seams) == 1,
             "Expected two direct circles and one shared direct axial seam")
    _, (v1, v2, line) = next(iter(seams.items()))
    _require(v1 != v2 and {a for a, _, _ in circles.values()} == {v1, v2}
             and all(a == b for a, b, _ in circles.values()),
             "The two rim circles must each close at the axial seam")
    p1, p2 = _point(table, v1), _point(table, v2)
    _require(all(abs(p - q) < _EPS for p, q in
                 zip(sorted([p1.dot(axis), p2.dot(axis)]), [bore["start"], bore["end"]])),
             "Seam does not span both measured mouth stations")
    origin, vector = _refs(table[line])
    direction, = _refs(table[vector])
    d = _vector(table[direction])
    _require(_kind(table[vector]) == "VECTOR" and _kind(table[direction]) == "DIRECTION"
             and abs(d.length - 1) < _EPS and d.cross(axis).length < _EPS,
             "Seam support does not follow the bore axis")
    radius = bore["diameter"] / 2
    radial = _radial(p1, axis) - center
    _require(abs(radial.length - radius) < _EPS and
             all((_radial(p, axis) - center - radial).length < _EPS
                 for p in (p2, _vector(table[origin]))),
             "Seam and both vertices must have the same polar location")
    movement = radial.normalized() * (diameter / 2 - radius)

    p, = _refs(table[v1])
    q, = _refs(table[v2])
    points = {p, q, origin}
    owners = defaultdict(set)
    for k, body in table.items():
        for ref in _refs(body):
            owners[ref].add(k)
    _require(owners[surface] == {wall}, "Bore surface has unrelated owners")
    for v in (v1, v2):
        _require(owners[v] <= ids, "A seam vertex has unrelated owners")
    for k in points:
        _require(_kind(table[k]) == "CARTESIAN_POINT" and owners[k] <= {v1, v2, line},
                 "An edited point has unrelated owners")
    for edge, (_, _, curve) in circles.items():
        c, n = _axis_frame(table, curve)
        _require(owners[curve] == {edge} and (_radial(c, axis) - center).length < _EPS
                 and n.cross(axis).length < _EPS and abs(_radius(table[curve]) - radius) < _EPS,
                 "Rim circle is not a source-owned coaxial curve")

    updates = {k: table[k].rsplit(",", 1)[0] + f",{diameter / 2:.17g})"
               for k in {surface, *(curve for _, _, curve in circles.values())}}
    for k in points:
        target = _vector(table[k]) + movement
        body, count = re.subn(
            r"\([^()]+\)\s*\)$", lambda _: "(" + ",".join(f"{x:.17g}" for x in target) + "))",
            table[k],
        )
        _require(count == 1, "Could not safely rewrite a seam point")
        updates[k] = body
    rendered = _ENTITY.sub(lambda m: f"#{m[1]}={updates[int(m[1])]};"
                           if int(m[1]) in updates else m[0], text)
    parsed = _entities(rendered)
    _require(set(parsed) == set(table) and {k for k in table if table[k] != parsed[k]} == set(updates),
             "STEP edit was not confined to the bound records")
    return rendered.encode("ascii"), len(updates)


def prepare(source, shape, bore, diameter, *, expected_sha):
    data = source.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    _require(digest == expected_sha, "Source STEP changed after bore selection", Mismatch)
    _require(_closed(shape) and bore["kind"] == "bore" and "facets" not in bore
             and math.isfinite(diameter) and diameter > _EPS
             and abs(diameter - bore["diameter"]) >= _EPS
             and len(data) <= 16_000_000, "Source is outside planar bore resize scope")
    try:
        text = data.decode("ascii")
        table = _entities(text)
        shell, faces = _shell(table)
        _require(0 < len(faces) <= 4000, "Too many original shell faces")
        native, _ = _native_boundary(shape, [bore], 1, 2)
        candidate, updated = _rewrite(text, table, shell, faces, bore, diameter)
        try:
            ring = _native_stock(shape, bore)
        except Unsupported:
            ring = None
    except (UnsupportedHoleFill, UnsupportedStepGraft, BoundaryProofError, TypeError, KeyError,
            IndexError, UnicodeError, ValueError, RuntimeError) as exc:
        if isinstance(exc, Unsupported):
            raise
        raise Unsupported(str(exc)) from exc
    return Preparation(source, digest, candidate, dict(bore), diameter, updated, native, ring)


def write(prep, output):
    _require(hashlib.sha256(prep.source.read_bytes()).hexdigest() == prep.source_sha256,
             "Source STEP changed after planar bore binding", Mismatch)
    output.write_bytes(prep.candidate)


def _ring_mass_bounds(frame, observed):
    r, R, low, high = frame
    span = high - low
    lo = math.pi * ((R - _EPS) ** 2 - (r + _EPS) ** 2) * (span - 2 * _EPS)
    hi = math.pi * ((R + _EPS) ** 2 - (r - _EPS) ** 2) * (span + 2 * _EPS)
    nominal = math.pi * (R ** 2 - r ** 2) * span
    _require(0 < lo <= observed <= hi, "Complete ring volume does not close", Mismatch)
    return nominal, max(nominal - lo, hi - nominal) + abs(observed - nominal)


def _prove_ring(prep, source, after, target, mass):
    old = prep.ring_before
    try:
        new = _native_stock(after, target)
    except Unsupported as exc:
        raise Mismatch(str(exc)) from exc
    _require(all(abs(a - b) < _EPS for a, b in zip(old[1:], new[1:])),
             "Outer ring wall or one of its attachment planes changed", Mismatch)
    vo, eo = _ring_mass_bounds(old, mass(source))
    vn, en = _ring_mass_bounds(new, mass(after))
    expected = math.pi * (old[0] ** 2 - new[0] ** 2) * (old[3] - old[2])
    # Two oriented complete ring decompositions identify the material
    # symmetrically; no whole-body Boolean, and never just equal total volume.
    residual = abs(vn - vo - expected)
    return {"method": "complete-analytic-coaxial-annulus", "expectedDeltaMm3": expected,
            "measuredDeltaMm3": vn - vo, "outsideChangeMm3": 0.0, "missingChangeMm3": 0.0,
            "oppositeChangeMm3": 0.0, "materialIntervalBoundMm3": eo + en,
            "totalErrorMm3": eo + en + residual}


def _compare_annulus(changed, annulus, bore, cut, mass, *, inconclusive):
    # A complete circular annulus is invariant under rotation around its own
    # axis. Its STEP/BRep seam is only a parameterization choice.
    # The worker may run as __main__; use the exact exception type of cut.
    def directions(expected, *, allow_inconclusive):
        result = []
        for left, right in ((changed, expected), (expected, changed)):
            try:
                volume = mass(cut(left, right))
            except inconclusive:
                if not allow_inconclusive:
                    raise
                volume = None
            if volume is not None:
                _require(math.isfinite(volume) and 0 <= volume <= _BUDGET,
                         "Measured annular difference exceeds the original material budget",
                         Mismatch)
            result.append(volume)
        return result

    direct = directions(annulus, allow_inconclusive=True)
    total = sum(v for v in direct if v is not None)
    if None not in direct:
        return dict(outsideMm3=direct[0], missingMm3=direct[1], errorMm3=total,
                    direct=direct, replays=[])

    _, direction, center = _frame(bore)
    axis = Axis(center, direction)
    box = annulus.bounding_box()
    nominal_mass = mass(annulus)
    trials = []
    for degrees in (15, 90):
        rotated = annulus.rotate(axis, degrees)
        rotated_box = rotated.bounding_box()
        _require(rotated.is_valid and
                 all(abs(a - b) <= _EPS for a, b in
                     zip((*box.min, *box.max), (*rotated_box.min, *rotated_box.max), strict=True)),
                 "Could not preserve the analytic annulus under exact axis rotation", Inconclusive)
        rotation_error = abs(mass(rotated) - nominal_mass)
        _require(math.isfinite(rotation_error) and rotation_error <= _BUDGET,
                 "Analytic annulus accounting changed under axis rotation", Inconclusive)
        outside, missing = directions(rotated, allow_inconclusive=False)
        total += rotation_error + outside + missing
        trials.append({"seamRotationDegrees": degrees, "outsideMm3": outside,
                       "missingMm3": missing, "representationMassErrorMm3": rotation_error})
    _require(total <= _BUDGET, "Replayed annular evidence exceeds the shared budget", Mismatch)
    return dict(outsideMm3=max([direct[0] or 0.0] + [x["outsideMm3"] for x in trials]),
                missingMm3=max([direct[1] or 0.0] + [x["missingMm3"] for x in trials]),
                errorMm3=total, direct=direct, replays=trials)


def _prove_local(prep, source, after, tube, boolean, cut, mass, inconclusive):
    bore = prep.bore
    old, new = bore["diameter"], prep.diameter
    grow_material = new < old
    annulus = cut(tube(bore, max(new, old)), tube(bore, min(new, old)))
    expected = math.pi * (old ** 2 - new ** 2) * (bore["end"] - bore["start"]) / 4
    box = annulus.bounding_box()
    cell = Solid.make_box(*(b - a + 2 * _PADDING for a, b in zip(box.min, box.max)),
                         Plane(origin=tuple(a - _PADDING for a in box.min)))
    before, edited = (boolean(shape, cell, "common") for shape in (source, after))
    added, removed = cut(edited, before), cut(before, edited)
    changed, opposing = (added, removed) if grow_material else (removed, added)
    actual = mass(changed)
    compare = _compare_annulus(changed, annulus, bore, cut, mass, inconclusive=inconclusive)
    outside, missing = compare["outsideMm3"], compare["missingMm3"]
    opposite = mass(opposing)
    declared = mass(annulus)
    signed = actual if grow_material else -actual
    residual = abs(mass(after) - mass(source) - signed)
    total = (compare["errorMm3"] + opposite + residual + abs(actual - declared)
             + abs(declared - abs(expected)))
    return {"method": "local-two-way-material", "expectedDeltaMm3": expected,
            "measuredDeltaMm3": signed, "outsideChangeMm3": outside, "missingChangeMm3": missing,
            "oppositeChangeMm3": opposite, "wholeMassResidualMm3": residual,
            "annulusComparison": compare, "totalErrorMm3": total}


def verify(prep, source, after, output, *, tube, boolean, cut, mass, mark, inconclusive):
    _require(hashlib.sha256(prep.source.read_bytes()).hexdigest() == prep.source_sha256
             and output.read_bytes() == prep.candidate,
             "STEP bytes changed after the selected source graft", Mismatch)
    _require(_closed(after), "Resized STEP is not one valid closed shell", Mismatch)
    target = dict(prep.bore, diameter=prep.diameter)
    mark("planar_bore_preserved_trimmed_faces")
    try:
        after_signatures, _ = _native_boundary(after, [target], 1, 2)
    except (UnsupportedHoleFill, BoundaryProofError, RuntimeError, ValueError) as exc:
        raise Inconclusive(str(exc)) from exc
    _require(after_signatures == prep.protected, "An oriented protected trim changed", Mismatch)
    if prep.ring_before is not None:
        mark("planar_bore_full_annular_partition")
        proof = _prove_ring(prep, source, after, target, mass)
    else:
        mark("planar_bore_local_two_way_material")
        proof = _prove_local(prep, source, after, tube, boolean, cut, mass, inconclusive)
    _require(math.isfinite(proof["totalErrorMm3"]) and 0 <= proof["totalErrorMm3"] <= _BUDGET,
             "Planar bore verification exceeded the unchanged 0.001 mm³ budget", Mismatch)
    return dict(proof, protectedOrientedFaces=sum(prep.protected.values()), rewrittenStepRecords=prep.updated)
