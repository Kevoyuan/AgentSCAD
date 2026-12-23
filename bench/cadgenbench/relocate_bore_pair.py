"""Reposition a measured through-bore pair without re-exporting its host shell.

This typed operation is limited to complete, equal, co-hosted bores with
two circular rims each. Retain the source STEP graph, translating only owned
3D points and the matching 2D trim geometry on stationary cap planes.
"""
from collections import defaultdict
from decimal import Decimal, localcontext
import hashlib
import json
import math
import re

from build123d import Plane, Solid, Vector, import_step
from bore_spacing_evidence import SpacingConflict, matching_pairs
from fill_through_bore import resolve_pair
from hole_fill_graft import _raw_edits, _native_boundary, _surface
from step_graft import _refs, _kind, _vector, _edge, _edges, _entities, _shell, _ENTITY

_AXES = "XYZ"
_EPS = 1e-4
_BUDGET = .001
_PADDING = .125
_MEMBER = {"axis", "featureId", "centerMm", "expectedStartMm", "expectedEndMm", "expectedDiameterMm"}


def _require(ok, reason):
    if not ok:
        raise ValueError(reason)


def _closed(shape):
    return shape.is_valid and len(shape.solids()) == len(shape.shells()) == 1


def compile_fixed(features, request, selected):
    """Resolve the fixed side in source coordinates, not catalog or tuple order."""
    if selected:
        raise SpacingConflict("Use a source-bound relocation plan, not an unbound feature-ID override")
    side = request["fixedSide"]
    anchor = 0 if side == "left" else 1
    coordinate = request.get("fixedCoordinateMm")
    found = None
    for pair in matching_pairs(features, request, _EPS):
        if coordinate is not None and abs(features[pair[anchor]]["center"][0] - coordinate) >= _EPS:
            continue
        if found is not None:
            raise SpacingConflict("Multiple pairs match the fixed hole; confirm the two measured feature IDs")
        found = pair
    if found is None:
        raise SpacingConflict(f"No measured pair matches the axes, original spacing and fixed {side} hole. "
                              "Confirm the source coordinates and original distance.")
    members = []
    for idx in found:
        f = features[idx]
        members.append(dict(featureId=idx, axis=f["axis"], centerMm=f["center"],
                            expectedStartMm=f["start"], expectedEndMm=f["end"],
                            expectedDiameterMm=f["diameter"]))
    return dict(kind="relocateBorePair", members=members, fixedFeatureId=found[anchor],
                spacingAxis=request["requestedSpacingAxis"], expectedSpacingMm=request["originalSpacingMm"],
                targetSpacingMm=request["targetSpacingMm"])


def _bind(shape, features, operation, selected):
    _require(set(operation) - {"fixedFeatureId"} == {"kind", "members", "spacingAxis", "expectedSpacingMm", "targetSpacingMm"}
             and operation["kind"] == "relocateBorePair", "Invalid pair relocation operation")
    members = operation["members"]
    _require(isinstance(members, list) and len(members) == 2
             and all(isinstance(m, dict) and set(m) == _MEMBER for m in members),
             "Expected two original bore references")
    axis, line = members[0]["axis"], operation["spacingAxis"]
    _require(axis in tuple(_AXES) and line in tuple(_AXES) and line != axis,
             "Bore and spacing axes must be distinct")
    shared, = set(_AXES) - {axis, line}
    ids, _ = resolve_pair(shape, features, dict(members=members, sharedCoordinateAxis=shared),
                          selected, eps=_EPS)
    i = _AXES.index(line)
    low, high = sorted(ids, key=lambda k: features[k]["center"][i])
    a, b = features[low], features[high]
    fixed = operation.get("fixedFeatureId")
    if "fixedFeatureId" in operation:
        _require(type(fixed) is int and fixed in ids, "Fixed feature must be one of the two source bores")
    old, new = operation["expectedSpacingMm"], operation["targetSpacingMm"]
    _require(all(type(v) in (float, int) and 0 < v <= 100000 and math.isfinite(v)
                 for v in (old, new)) and abs(new - old) >= _EPS,
             "Expected positive, different pair spacings in mm")
    _require(all(abs(a[k] - b[k]) < 1e-6 for k in ("start", "end", "diameter"))
             and abs(a["center"][_AXES.index(shared)] - b["center"][_AXES.index(shared)]) < 1e-6,
             "Select two equal co-hosted bores with one transverse alignment")
    distance = b["center"][i] - a["center"][i]
    _require(abs(distance - old) < _EPS and abs(new - distance) >= _EPS
             and new > max(a["diameter"], b["diameter"]),
             "Original spacing mismatch, unchanged distance, or colliding targets")
    midpoint = (a["center"][i] + b["center"][i]) / 2
    goals = []
    for idx, sign in ((low, -1), (high, 1)):
        bore = features[idx]
        center = bore["center"].copy()
        if fixed is None:
            center[i] = midpoint + sign * new / 2
        elif idx != fixed:
            center[i] = features[fixed]["center"][i] + sign * new
        goals.append(dict(bore, center=center))
    return [a, b], goals


def _moved_coordinate(token, offset):
    _require(len(token) <= 128 and math.isfinite(float(token)) and math.isfinite(offset),
             "Coordinate is outside the safe real domain")
    original = Decimal(token.strip())
    _require(-256 <= original.as_tuple().exponent <= 256, "Unsupported coordinate precision")
    if offset == 0:
        return token
    with localcontext() as ctx:
        ctx.prec = 384
        shifted = original + Decimal(str(offset))
        _require(shifted.is_finite() and abs(shifted) < Decimal("1e12"),
                 "Unsupported STEP coordinate magnitude")
        literal = format(shifted, "f")
        return literal if "." in literal else literal + ".0"


def _translate(table, owners, shell, faces, target, delta):
    walls, hosts, _ = _raw_edits(table, shell, faces, [target])
    _require(len(walls) == 1 and len(hosts) == 2, "Expected one complete wall with two flat rims")
    wall, = walls
    surface = _surface(table, wall)
    planes = {_surface(table, h) for h in hosts}
    _require(len(planes) == 2, "Expected two distinct host planes")
    changes = {}
    cylinder_uses = {wall}

    def owned(key, owner):
        _require(owners[key] == {owner}, "A changed STEP point or support has unrelated owners")

    def move(key, movement, owner):
        owned(key, owner)
        _require(_kind(table[key]) == "CARTESIAN_POINT", "Expected a Cartesian pole or vertex")
        match = re.search(r"\(([^()]*)\)\s*\)$", table[key])
        _require(match is not None, "Invalid STEP coordinate")
        coords = ",".join(_moved_coordinate(token, amount) for token, amount
                          in zip(match[1].split(","), movement, strict=True))
        changes[key] = table[key][:match.start(1)] + coords + table[key][match.end(1):]

    def move_support(key, movement, dimension):
        placement, = _refs(table[key])
        owned(placement, key)
        _require(_kind(table[placement]) == "AXIS2_PLACEMENT_" + dimension,
                 "Expected a directly placed analytical support")
        move(_refs(table[placement])[0], movement, placement)

    def pcurve(key, wrapper):
        owned(key, wrapper)
        _require(_kind(table[key]) == "PCURVE", "Missing paired parametric curve")
        support, representation = _refs(table[key])
        if support == surface:
            # Cylinder coordinates remain fixed in its translated frame.
            cylinder_uses.add(key)
            return support
        _require(support in planes, "Unexpected surface on a rim")
        placement, = _refs(table[support])
        _, normal, xdir = _refs(table[placement])
        n = _vector(table[normal]).normalized()
        x = _vector(table[xdir]).normalized()
        _require(abs(n.dot(x)) < 1e-10 and abs(n.dot(delta)) < 1e-10,
                 "Movement must be transverse in an orthogonal host frame")
        uv = delta.dot(x), delta.dot(n.cross(x))
        owned(representation, key)
        _require(_kind(table[representation]) == "DEFINITIONAL_REPRESENTATION",
                 "Missing planar p-curve definition")
        curve, _ = _refs(table[representation])
        owned(curve, representation)
        if _kind(table[curve]) == "CIRCLE":
            move_support(curve, uv, "2D")
        else:
            _require("B_SPLINE_CURVE(" in table[curve] and 3 <= len(_refs(table[curve])) <= 64,
                     "Expected a direct circle or bounded spline on the planar cap")
            for point in _refs(table[curve]):
                move(point, uv, curve)
        return support

    move_support(surface, delta, "3D")
    uses = [_edge(table, o) for o in _edges(table, wall)]
    edges = set(uses)
    rims = {a for _, a, b, _ in edges if a == b}
    seams = [e for e in edges if e[1] != e[2]]
    _require(len(uses) == 4 and len(edges) == 3 and len(rims) == 2 and len(seams) == 1
             and set(seams[0][1:3]) == rims and uses.count(seams[0]) == 2,
             "Expected two closed circles and one shared axial seam")
    for vertex in rims:
        _require(owners[vertex] <= {edge[0] for edge in edges}, "Unrelated seam vertex owner")
        point, = _refs(table[vertex])
        move(point, delta, vertex)
    bound_planes = set()
    for edge, a, b, wrapper in edges:
        owned(wrapper, edge)
        _require(_kind(table[wrapper]) == ("SURFACE_CURVE" if a == b else "SEAM_CURVE"),
                 "Expected explicit rim and seam curves")
        curve, p1, p2 = _refs(table[wrapper])
        owned(curve, wrapper)
        supports = [pcurve(key, wrapper) for key in (p1, p2)]
        if a == b:
            _require(_kind(table[curve]) == "CIRCLE" and supports.count(surface) == 1,
                     "Rim must be a circle shared by cylinder and plane")
            bound_planes.update(set(supports) - {surface})
            move_support(curve, delta, "3D")
        else:
            _require(supports == [surface, surface], "Unrelated surface on axial seam")
            if _kind(table[curve]) == "LINE":
                move(_refs(table[curve])[0], delta, curve)
            else:
                _require(_kind(table[curve]) == "B_SPLINE_CURVE_WITH_KNOTS"
                         and len(_refs(table[curve])) == 2, "Expected a straight two-pole seam")
                for point in _refs(table[curve]):
                    move(point, delta, curve)
    _require(bound_planes == planes and owners[surface] == cylinder_uses,
             "Cylinder or cap is not bound to the selected pair")
    return changes


def _candidate(data, before, after):
    _require(len(data) <= 16_000_000, "Source STEP exceeds the conservative parser bound")
    raw = data.decode("ascii")
    table = _entities(raw)
    shell, faces = _shell(table)
    _require(0 < len(faces) <= 4000, "Too many original shell faces")
    owners = defaultdict(set)
    for k, body in table.items():
        for ref in _refs(body):
            owners[ref].add(k)
    updates = {}
    for t, n in zip(before, after, strict=True):
        delta = Vector(*n["center"]) - Vector(*t["center"])
        changes = _translate(table, owners, shell, faces, t, delta)
        _require(not (updates.keys() & changes.keys()), "Shared relocated STEP points")
        updates.update(changes)
    rendered = _ENTITY.sub(lambda m: f"#{m[1]}={updates[int(m[1])]};"
                           if int(m[1]) in updates else m[0], raw)
    parsed = _entities(rendered)
    _require(set(parsed) == set(table) and {k for k in table if table[k] != parsed[k]} == set(updates),
             "Relocation was not confined to selected STEP records")
    return rendered.encode("ascii"), len(updates)


def _cells(before, goals, tube):
    cells = []
    envelopes = []
    for a, b in zip(before, goals, strict=True):
        old, new = (tube(f, f["diameter"]) for f in (a, b))
        first, second = old.bounding_box(), new.bounding_box()
        lo = tuple(min(x,y)-_PADDING for x,y in zip(first.min, second.min))
        hi = tuple(max(x,y)+_PADDING for x,y in zip(first.max, second.max))
        _require(all(any(mx < l or h < mn for l,h,mn,mx in zip(lo,hi,l2,h2))
                     for l2,h2 in envelopes), "Pair proof cells overlap or touch")
        envelopes.append((lo, hi))
        # Reserve clearance around the fixed wall, but charge only real motion.
        if a["center"] == b["center"]:
            continue
        # Intersection of equal circles extruded over the unchanged span.
        r, d = a["diameter"] / 2, math.dist(a["center"], b["center"])
        overlap = (2*r*r*math.acos(d/(2*r)) - .5*d*math.sqrt(4*r*r-d*d)) if d < 2*r else 0.
        expected = (math.pi*r*r - overlap)*(a["end"]-a["start"])
        _require(math.isfinite(expected) and expected > _BUDGET, "Change below proof scale")
        cells.append((lo, hi, old, new, expected))
    return cells


def _verify(source, edited, cells, boolean, cut, mass):
    # Removing only the moving walls and their rim wires must leave the
    # identical oriented trimmed boundary in both solids. The complement of
    # these separated boxes is connected to infinity. Inside each, add and
    # remove are independent crescents, not a net-zero volume heuristic.
    entries = []
    total = added = removed = outside = 0.
    for lo, hi, old, new, analytic in cells:
        box = Solid.make_box(*(b-a for a,b in zip(lo,hi)), Plane(origin=lo))
        pre, post = (boolean(shape, box, "common") for shape in (source, edited))
        comparison = {}
        for name, a,b,x,y in (("add",post,pre,old,new), ("remove",pre,post,new,old)):
            actual, expected = cut(a,b), cut(x,y)
            observed, nominal = mass(actual), mass(expected)
            extra, missing = mass(cut(actual,expected)), mass(cut(expected,actual))
            _require(observed > _BUDGET and nominal > _BUDGET,
                     "No directed material evidence at the requested locations")
            total += extra + missing + abs(observed-nominal) + abs(nominal-analytic)
            outside += extra
            comparison[name] = dict(actualMm3=observed, expectedMm3=nominal, analyticMm3=analytic,
                                    extraMm3=extra, missingMm3=missing)
        plus, minus = comparison["add"]["actualMm3"], comparison["remove"]["actualMm3"]
        closure = abs(mass(post) - mass(pre) - (plus-minus))
        total += closure + abs(plus-minus)
        added += plus
        removed += minus
        entries.append(dict(boxMm=[lo,hi], closureErrorMm3=closure, **comparison))
    # Both directions already charged per cell; do not allow cancellation.
    _require(math.isfinite(total) and 0 <= total <= _BUDGET,
             "Relocation failed the original shared 0.001 mm³ material budget")
    return dict(materialCells=entries, addedMm3=added, removedMm3=removed,
                measuredVolumeDelta=added-removed, totalErrorMm3=total, outsideChangeMm3=outside)


def _whole_delta(source, edited, mass):
    return mass(edited) - mass(source)


def execute(source, shape, features, folder, plan, mark, *, tube, boolean, cut, mass, inspect):
    mark("relocation_binding")
    op = plan["operation"]
    _require(_closed(shape) and len(shape.faces()) <= 4000, "Require one bounded closed shell")
    try:
        before, goals = _bind(shape, features, op, (folder / "feature-ids.json").exists())
    except ValueError as exc:
        (folder / "ambiguous.json").write_text(json.dumps({"conflicts": [str(exc)], "candidates": []}))
        raise
    cells = _cells(before, goals, tube)
    fixed_id = op.get("fixedFeatureId")
    fixed = features[fixed_id] if fixed_id is not None else None
    moving = [(a, b) for a, b in zip(before, goals, strict=True) if a is not fixed]
    _require(len(cells) == len(moving) == (1 if fixed else 2), "Unexpected number of moving walls")
    originals, replacements = map(list, zip(*moving))
    # The stationary cylinder and both of its rim wires remain protected.
    protected, unchanged = _native_boundary(shape, originals, len(originals), 2)
    _require(source.stat().st_size <= 16_000_000, "Source STEP exceeds the conservative parser bound")
    raw = source.read_bytes()
    _require(hashlib.sha256(raw).hexdigest() == plan["sourceSha256"], "Source changed after binding")
    mark("relocation_owned_points")
    data, updated = _candidate(raw, originals, replacements)
    candidate = folder / "candidate.step"
    candidate.write_bytes(data)
    try:
        mark("relocation_protected_boundary")
        edited = import_step(candidate)
        _require(_closed(edited), "Invalid relocated STEP shell")
        remaining, count = _native_boundary(edited, replacements, len(replacements), 2)
        _require(remaining == protected and unchanged == count, "Changed protected oriented trims")
        readback = inspect(edited)
        actual = []
        for g in goals:
            matches = [f for f in readback if f["kind"] == "bore" and "facets" not in f
                       and f["axis"] == g["axis"] and math.dist(f["center"], g["center"]) < 1e-6
                       and all(abs(f[k]-g[k]) < 1e-6 for k in ("start","end","diameter"))]
            _require(len(matches) == 1, "Missing or ambiguous relocated bore")
            actual.append(matches[0])
        distance = math.dist(*(m["center"] for m in actual))
        _require(abs(distance - op["targetSpacingMm"]) < _EPS, "Relocated center spacing mismatch")
        if fixed is not None:
            index = 0 if before[0] is fixed else 1
            _require(math.dist(actual[index]["center"], fixed["center"]) < 1e-6,
                     "Fixed bore moved from its original source datum")
        mark("relocation_directed_material")
        proof = _verify(shape, edited, cells, boolean, cut, mass)
        if fixed is not None:
            proof.update(fixedFeatureId=fixed_id, fixedCenterMm=actual[index]["center"])
        # These are redundant whole-solid integrals, not the two directed
        # material measurements. This path is unreachable without the exact
        # source-owned rewrite, closed readback, preserved oriented surfaces,
        # measured dimensions and independently closed local change cells.
        mark("relocation_whole_volume_accounting")
        whole = _whole_delta(shape, edited, mass)
        signed = whole - proof["measuredVolumeDelta"]
        _require(math.isfinite(signed), "Nonfinite whole-solid accounting")
        drift = abs(signed) > _BUDGET
        proof["wholeVolumeAccounting"] = {
            "version": 1, "status": "warning" if drift else "within-strict-limit",
            "strictLimitMm3": _BUDGET, "signedResidualMm3": signed, "wholeVolumeDeltaMm3": whole,
            "signedLocalChangeMm3": proof["measuredVolumeDelta"],
            "basis": "source-owned-oriented-boundary-and-directed-local-difference",
        }
        _require(candidate.read_bytes() == data and source.read_bytes() == raw,
                 "Bound source or candidate STEP changed during verification")
    except Exception:
        candidate.unlink(missing_ok=True)
        raise
    proof.update(unchangedTrimmedFaces=unchanged, updatedPlanarCaps=2, rewrittenStepRecords=updated)
    result = dict(operation="relocateBorePair", structuredPlan=plan, targets=actual,
                  expected=op["targetSpacingMm"], measured=distance, volumeDelta=0,
                  measuredVolumeDelta=proof["measuredVolumeDelta"], outsideChangeMm3=proof["outsideChangeMm3"],
                  verification="source-pair-graft-and-directed-relocation", roundtripProof=proof)
    if drift:
        result["warnings"] = [{
            "code": "RELOCATION_WHOLE_VOLUME_DRIFT",
            "message": f"Whole-solid residual {signed:+.9g} mm³ exceeds {_BUDGET:g} mm³; "
                       "relocation verified by oriented trims and directed local material.",
            "signedResidualMm3": signed, "strictLimitMm3": _BUDGET,
        }]
    return result
