"""Finite raw STEP support for isolated circular terminals with a toroidal top.

Bind axis-aligned circular planar tips, complete coaxial outer walls and their
analytic roundovers. Typed plans may explicitly choose how coaxial interior
pockets behave (``fixed`` or ``preserveRoofThickness``). The legacy English path
continues to request clarification when interior pockets are present.
The caller independently proves the prismatic bridge, preserved torus/cap,
interior pocket behavior, and both directions of material change inside the
bounded edit boxes.
"""
from collections import Counter, defaultdict
import math
import re

from build123d import GeomType, Vector
from step_graft import (
    UnsupportedStepGraft, _edge, _edges, _entities, _ENTITY, _kind,
    _point, _refs, _SENSE, _shell, _vector,
)
from terminal_shorten import UnsupportedTerminal, _motion_coordinates, _require

_AXES = "XYZ"
_REQUEST = re.compile(
    r"(?:reduce|decrease) the height of the top-rounded,? cylindrical bosses by "
    r"((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+))\s*mm each\.?"
)
_EPS = 1e-6
_MATCH = 1e-4


class HollowRoundBoss(UnsupportedTerminal):
    """The instruction leaves the disposition of a coupled inner pocket open."""

    def __init__(self, targets):
        self.targets = targets
        super().__init__(
            "The rounded bosses have coaxial interior pockets. Should the interior ceilings "
            "stay fixed, or move with the tops to preserve roof thickness?"
        )


def distance_for(text):
    m = _REQUEST.fullmatch(" ".join(text.lower().split()))
    if not m:
        return None
    d = float(m[1])
    _require(math.isfinite(d) and 1e-4 < d <= 100000, "Invalid boss shortening distance")
    return d


def _perp_indices(ax_idx):
    return tuple(i for i in range(3) if i != ax_idx)


def _axis_unit(ax_idx, sign):
    vals = [0.0, 0.0, 0.0]
    vals[ax_idx] = float(sign)
    return Vector(*vals)


def _perp_dist(p, q, ax_idx):
    perp = _perp_indices(ax_idx)
    return math.hypot(p[perp[0]] - q[perp[0]], p[perp[1]] - q[perp[1]])


def _native_disks(shape, ax_idx=2, sign=1):
    result = []
    for face in shape.faces().filter_by(GeomType.PLANE):
        n = tuple(face.normal_at())
        if len(face.wires()) != 1 or n[ax_idx] * sign < 1 - _EPS:
            continue
        c = tuple(face.center())
        edges = face.outer_wire().edges()
        if not edges or any(e.geom_type != GeomType.CIRCLE for e in edges):
            continue
        r = edges[0].radius
        if (all(abs(e.radius - r) < _EPS and _perp_dist(tuple(e.arc_center), c, ax_idx) < _EPS for e in edges)
                and abs(sum(e.length for e in edges) - math.tau * r) < _MATCH
                and math.isclose(face.area, math.pi * r * r, rel_tol=1e-8, abs_tol=_MATCH)):
            result.append((c, r, face.area))
    return result


def _surface(table, f):
    return _refs(table[f])[-1]


def _placement(table, entity):
    frame, = _refs(table[entity])
    p, axis, radial = _refs(table[frame])
    c, n, u = (_vector(table[v]) for v in (p, axis, radial))
    _require(abs(n.length - 1) < _EPS and abs(u.length - 1) < _EPS and abs(n.dot(u)) < _EPS,
             "Terminal analytic support has an invalid coordinate frame")
    return c, n, u


def _radius(table, entity):
    return float(table[entity].rsplit(",", 1)[-1][:-1])


def _torus_radii(table, entity):
    major, minor = table[entity].rsplit(",", 2)[1:]
    return float(major), float(minor[:-1])


def _same_circle(table, key, center, radius, level, ax_idx=2):
    if _kind(table[key]) in {"SURFACE_CURVE", "SEAM_CURVE"}:
        key = _refs(table[key])[0]
    if _kind(table[key]) != "CIRCLE":
        return False
    c, n, _ = _placement(table, key)
    ct = tuple(c)
    nt = tuple(n)
    return (
        abs(abs(nt[ax_idx]) - 1) < _EPS
        and abs(ct[ax_idx] - level) < _EPS
        and _perp_dist(ct, center, ax_idx) < _EPS
        and abs(_radius(table, key) - radius) < _EPS
    )


def _find_interior_ceiling_patch(table, fs, items, adj, center, ax_idx, sign, pocket, distance):
    """Locate the coaxial interior pocket ceiling plane, concave roof fillet, and straight wall."""
    pocket_r = pocket["diameter"] / 2.0
    p_start, p_end = pocket["start"], pocket["end"]
    # The ceiling lies at the inward extreme of the pocket (towards the boss cap).
    ceil_side_wall_end = p_end if sign > 0 else p_start
    pocket_base = p_start if sign > 0 else p_end

    # Collect cylindrical wall faces matching the pocket.
    inner_walls = set()
    for f in fs:
        surf = _surface(table, f)
        if _kind(table[surf]) != "CYLINDRICAL_SURFACE":
            continue
        a, n, _ = _placement(table, surf)
        at, nt = tuple(a), tuple(n)
        if abs(abs(nt[ax_idx]) - 1) >= _EPS or _perp_dist(at, center, ax_idx) >= _EPS:
            continue
        if abs(_radius(table, surf) - pocket_r) >= _EPS:
            continue
        stations = [tuple(_point(table, v))[ax_idx] for _, v1, v2, _ in items[f] for v in (v1, v2)]
        if not stations:
            continue
        far = max(stations) if sign > 0 else min(stations)
        near = min(stations) if sign > 0 else max(stations)
        if abs(far - ceil_side_wall_end) < _MATCH and (ceil_side_wall_end - near) * sign > _MATCH:
            inner_walls.add(f)
    _require(0 < len(inner_walls) <= 4, "Interior pocket wall could not be uniquely bound")

    # Follow neighbors on the ceiling-end side of the pocket walls.
    neighbor_faces = set()
    for wf in inner_walls:
        for e, v1, v2, _ in items[wf]:
            s1 = tuple(_point(table, v1))[ax_idx]
            s2 = tuple(_point(table, v2))[ax_idx]
            if abs(s1 - ceil_side_wall_end) < _MATCH and abs(s2 - ceil_side_wall_end) < _MATCH:
                neighbor_faces.update(adj[e] - inner_walls)
    _require(bool(neighbor_faces), "Interior pocket has no closed ceiling or roof fillet")

    kinds = {_kind(table[_surface(table, f)]) for f in neighbor_faces}
    if kinds == {"TOROIDAL_SURFACE"}:
        inner_fillets = set(neighbor_faces)
        minor = None
        major = None
        ceil_pos = None
        for face in inner_fillets:
            a, n, _ = _placement(table, _surface(table, face))
            at, nt = tuple(a), tuple(n)
            r0, r1 = _torus_radii(table, _surface(table, face))
            _require(abs(abs(nt[ax_idx]) - 1) < _EPS and _perp_dist(at, center, ax_idx) < _EPS,
                     "Interior roof fillet is not coaxial")
            _require(r1 > _EPS and abs((r0 + r1) - pocket_r) < _MATCH,
                     "Interior roof fillet radii do not match pocket wall")
            expected_ceil = ceil_side_wall_end + sign * r1
            _require(abs(at[ax_idx] - ceil_side_wall_end) < _MATCH,
                     "Interior roof fillet axial origin does not match pocket wall seam")
            if minor is None:
                minor, major, ceil_pos = r1, r0, expected_ceil
            else:
                _require(abs(r1 - minor) < _EPS and abs(r0 - major) < _EPS,
                         "Interior roof fillet radii differ across patches")
        # Ceiling plane must be attached to the opposite edge loop of the torus.
        cap_candidates = set().union(*(adj[e] - inner_fillets - inner_walls
                                       for face in inner_fillets for e, _, _, _ in items[face]))
        cap_candidates = {f for f in cap_candidates if _kind(table[_surface(table, f)]) == "PLANE"}
        _require(len(cap_candidates) == 1, "Interior roof fillet has no single ceiling plane")
        inner_cap = next(iter(cap_candidates))
    elif kinds == {"PLANE"} and len(neighbor_faces) == 1:
        inner_fillets = set()
        inner_cap = next(iter(neighbor_faces))
        major = pocket_r
        minor = 0.0
        ceil_pos = ceil_side_wall_end
    else:
        raise UnsupportedTerminal("Unsupported interior pocket ceiling topology")

    # Verify ceiling plane faces inward (-direction).
    origin, n, _ = _placement(table, _surface(table, inner_cap))
    sense = _SENSE.search(table[inner_cap])
    _require(sense is not None and tuple(n)[ax_idx] * (1 if sense[1] == "T" else -1) * sign < -(1 - _EPS)
             and abs(tuple(origin)[ax_idx] - ceil_pos) < _MATCH,
             "Interior ceiling plane does not face into the pocket at the expected level")
    _require(all(_same_circle(table, k, center, major, ceil_pos, ax_idx) for _, _, _, k in items[inner_cap]),
             "Interior ceiling plane does not have a single circular rim")

    # Verify remaining straight prismatic pocket wall after shortening.
    remaining_span = (ceil_side_wall_end - pocket_base) * sign - distance
    _require(remaining_span > 4 * _MATCH,
             "Interior pocket cylindrical wall is too short to preserve roof thickness")
    q_int = ceil_side_wall_end - sign * (remaining_span / 2.0)
    p_int = q_int - sign * distance
    return {
        "radiusMm": pocket_r,
        "capRadiusMm": major,
        "terminalRadiusMm": minor,
        "baseMm": pocket_base,
        "seamMm": ceil_side_wall_end,
        "sourceCeilingMm": ceil_pos,
        "targetCeilingMm": ceil_pos - sign * distance,
        "sourceBridgeMm": sorted([p_int, q_int]),
        "moving": {inner_cap} | inner_fillets,
        "joining": inner_walls,
    }


def _validate_raw_patch(table, fs, f, frame, items, adj, distance, features,
                        ax_idx=2, sign=1, interior_mode=None):
    c, cap_radius, area = frame
    surface = lambda face: _surface(table, face)
    position = lambda entity: _placement(table, entity)
    seed = surface(f)
    origin, n, _ = position(seed)
    sense = _SENSE.search(table[f])
    _require(sense is not None and tuple(n)[ax_idx] * (1 if sense[1] == "T" else -1) * sign > 1 - _EPS
             and abs(tuple(origin)[ax_idx] - c[ax_idx]) < _EPS,
             "Source circular cap is not the measured outward-facing plane")
    _require(all(_same_circle(table, k, c, cap_radius, c[ax_idx], ax_idx) for _, _, _, k in items[f]),
             "Source cap does not have the measured exact circular rim")
    fillets = set().union(*(adj[e] - {f} for e, _, _, _ in items[f]))
    _require(0 < len(fillets) <= 4 and all(_kind(table[surface(k)]) == "TOROIDAL_SURFACE" for k in fillets),
             "No uniquely connected toroidal top blend")
    minor = None
    for face in fillets:
        a, n, _ = position(surface(face))
        at, nt = tuple(a), tuple(n)
        r0, r1 = _torus_radii(table, surface(face))
        _require(abs(abs(nt[ax_idx]) - 1) < _EPS and _perp_dist(at, c, ax_idx) < _EPS
                 and abs(r0 - cap_radius) < _EPS and r1 > _EPS
                 and abs(at[ax_idx] - (c[ax_idx] - sign * r1)) < _EPS,
                 "Top blend is not one coaxial analytic roundover")
        if minor is None:
            minor = r1
        _require(abs(r1 - minor) < _EPS, "Top blend radii differ")
    moving = {f} | fillets
    wall = set().union(*(adj[e] - moving for face in moving for e, _, _, _ in items[face]))
    _require(0 < len(wall) <= 4 and all(_kind(table[surface(k)]) == "CYLINDRICAL_SURFACE" for k in wall),
             "Top blend has no isolated coaxial straight wall")
    joins = []
    radius = cap_radius + minor
    seam = c[ax_idx] - sign * minor
    for face in wall:
        k = surface(face)
        a, n, _ = position(k)
        at, nt = tuple(a), tuple(n)
        sense = _SENSE.search(table[face])
        _require(sense is not None and sense[1] == "T" and abs(abs(nt[ax_idx]) - 1) < _EPS
                 and _perp_dist(at, c, ax_idx) < _EPS and abs(_radius(table, k) - radius) < _EPS,
                 "Attached straight wall is not the outer support of the same boss")
        stations = [tuple(_point(table, v))[ax_idx] for _, v1, v2, _ in items[face] for v in (v1, v2)]
        far = max(stations) if sign > 0 else min(stations)
        near = min(stations) if sign > 0 else max(stations)
        _require(abs(far - seam) < _EPS, "Wall does not end at the measured toroidal seam")
        joins.append(near)
    base = min(joins) if sign > 0 else max(joins)
    _require(max(joins) - min(joins) < _EPS, "The boss wall has no common unbroken axial base")
    f_lo, f_hi = min(base, seam), max(base, seam)
    candidates = [
        t for t in features if t["axis"] == _AXES[ax_idx] and t["kind"] == "boss"
        and _perp_dist(t["center"], c, ax_idx) < _EPS and abs(t["diameter"] / 2 - radius) < _EPS
        and abs(t["start"] - f_lo) < _MATCH and abs(t["end"] - f_hi) < _MATCH
    ]
    _require(len(candidates) == 1, "No measured full cylindrical exterior matches the raw rim")
    span = (seam - base) * sign - distance
    _require(span > 4 * _MATCH, "No full prismatic bridge is long enough to keep the roundover")
    q = seam - sign * (span / 2.0)
    p = q - sign * distance
    ext_lo, ext_hi = min(base, c[ax_idx]), max(base, c[ax_idx])
    pockets = [
        t for t in features if t["axis"] == _AXES[ax_idx] and t["inside"]
        and _perp_dist(t["center"], c, ax_idx) < _EPS and t["diameter"] / 2 < radius - _EPS
        and t["end"] > min(p, c[ax_idx]) + _EPS and t["start"] < max(p, c[ax_idx]) - _EPS
    ]
    # Also detect pockets whose wall starts inside the boss below p (for preserveRoofThickness).
    if not pockets and interior_mode is not None:
        pockets = [
            t for t in features if t["axis"] == _AXES[ax_idx] and t["inside"]
            and _perp_dist(t["center"], c, ax_idx) < _EPS and t["diameter"] / 2 < radius - _EPS
            and t["end"] > ext_lo + _EPS and t["start"] < ext_hi - _EPS
        ]
    interior_patch = None
    if pockets:
        if interior_mode is None:
            pass  # Legacy English path raises HollowRoundBoss after discovering all patches.
        else:
            _require(len(pockets) == 1,
                     "Multiple coaxial interior pockets are not supported for rounded boss shortening")
            pocket = pockets[0]
            interior_info = _find_interior_ceiling_patch(
                table, fs, items, adj, c, ax_idx, sign, pocket, distance
            )
            roof_before = (c[ax_idx] - interior_info["sourceCeilingMm"]) * sign
            _require(roof_before > _MATCH, "Interior ceiling is not strictly beneath exterior cap")
            if interior_mode == "fixed":
                roof_after = (c[ax_idx] - sign * distance - interior_info["sourceCeilingMm"]) * sign
                _require(roof_after > _MATCH,
                         "Shortening with a fixed interior ceiling would pierce the boss roof")
                if interior_info["radiusMm"] >= cap_radius - _MATCH:
                    seam_clearance = (seam - sign * distance - interior_info["sourceCeilingMm"]) * sign
                    _require(seam_clearance > _MATCH,
                             "Exterior roundover would pierce the fixed interior ceiling")
                interior_patch = {
                    k: v for k, v in interior_info.items() if k not in {"moving", "joining"}
                }
                interior_patch["mode"] = "fixed"
                interior_patch["roofThicknessBeforeMm"] = roof_before
                interior_patch["roofThicknessAfterMm"] = roof_after
            elif interior_mode == "preserveRoofThickness":
                interior_patch = interior_info
                interior_patch["mode"] = "preserveRoofThickness"
                interior_patch["roofThicknessBeforeMm"] = roof_before
                interior_patch["roofThicknessAfterMm"] = roof_before
            else:
                raise UnsupportedTerminal(f"Unsupported interiorCeilingMode: {interior_mode}")

    # Build proof bounding box enclosing exterior (and interior if shifting it).
    ax_lo = min(base, c[ax_idx])
    ax_hi = max(base, c[ax_idx])
    if interior_patch is not None:
        ax_lo = min(ax_lo, interior_patch["baseMm"], interior_patch["sourceCeilingMm"])
        ax_hi = max(ax_hi, interior_patch["baseMm"], interior_patch["sourceCeilingMm"])
    low = [c[i] - radius - 0.125 for i in range(3)]
    high = [c[i] + radius + 0.125 for i in range(3)]
    low[ax_idx] = ax_lo - 0.125
    high[ax_idx] = ax_hi + 0.125
    return {
        "axis": _AXES[ax_idx],
        "direction": sign,
        "centerMm": list(c),
        "areaMm2": area,
        "capRadiusMm": cap_radius,
        "sourcePositionMm": c[ax_idx],
        "targetPositionMm": c[ax_idx] - sign * distance,
        "terminalRadiusMm": minor,
        "outerRadiusMm": radius,
        "baseMm": base,
        "seamMm": seam,
        "sourceBridgeMm": sorted([p, q]),
        "boxMm": [tuple(low), tuple(high)],
        "interiorPocketEvidence": pockets,
        "interiorPatch": interior_patch,
        "interiorCeilingMode": interior_mode if pockets else "solid",
        "moving": moving,
        "joining": wall,
    }


def _prepare(source, shape, distance, features, *, ax_idx=2, sign=1,
             interior_mode=None, requested_targets=None):
    src = source.read_bytes()
    _require(len(src) <= 16_000_000, "Rounded terminal source exceeds bounded parser budget")
    raw = src.decode("ascii")
    table = _entities(raw)
    _, fs = _shell(table)
    _require(0 < len(fs) <= 4000, "Too many shell faces for bounded round terminal binding")
    items = {}
    adj = defaultdict(set)
    occurrences = Counter()
    for f in fs:
        items[f] = tuple(_edge(table, o) for o in _edges(table, f))
        for e, _, _, _ in items[f]:
            adj[e].add(f)
            occurrences[e] += 1
    disks = _native_disks(shape, ax_idx=ax_idx, sign=sign)
    patches = []
    for f in fs:
        if _kind(table[_surface(table, f)]) != "PLANE":
            continue
        neighbors = set().union(*(adj[e] - {f} for e, _, _, _ in items[f]))
        if not neighbors or any(_kind(table[_surface(table, j)]) != "TOROIDAL_SURFACE" for j in neighbors):
            continue
        matches = [
            disk for disk in disks
            if all(_same_circle(table, k, disk[0], disk[1], disk[0][ax_idx], ax_idx) for _, _, _, k in items[f])
        ]
        if not matches:
            continue
        _require(len(matches) == 1, "A toroidal cap cannot be uniquely registered to its native disk")
        disk = matches[0]
        if requested_targets is not None:
            hit = [
                t for t in requested_targets
                if _perp_dist(disk[0], t["centerMm"], ax_idx) < _MATCH
                and abs(disk[0][ax_idx] - t["sourcePositionMm"]) < _MATCH
                and abs(disk[1] - t["capRadiusMm"]) < _MATCH
            ]
            if not hit:
                continue
        patches.append(_validate_raw_patch(
            table, fs, f, disk, items, adj, distance, features,
            ax_idx=ax_idx, sign=sign, interior_mode=interior_mode,
        ))
    if requested_targets is not None:
        _require(len(patches) == len(requested_targets),
                 "Not all requested rounded boss targets uniquely matched the source STEP")
        for req in requested_targets:
            matched = [
                p for p in patches
                if _perp_dist(p["centerMm"], req["centerMm"], ax_idx) < _MATCH
                and abs(p["sourcePositionMm"] - req["sourcePositionMm"]) < _MATCH
                and abs(p["capRadiusMm"] - req["capRadiusMm"]) < _MATCH
                and abs(p["outerRadiusMm"] - req["outerRadiusMm"]) < _MATCH
            ]
            _require(len(matched) == 1,
                     "Requested target center/radii/position did not uniquely match one boss")
    else:
        _require(0 < len(patches) <= 8,
                 "Expected one to eight independently bound top-rounded cylindrical bosses")
    patches.sort(key=lambda hit: hit["centerMm"])
    if interior_mode is None:
        hollow = [
            {k: v for k, v in patch.items() if k not in {"moving", "joining", "interiorPatch"}}
            for patch in patches if patch["interiorPocketEvidence"]
        ]
        if hollow:
            raise HollowRoundBoss(hollow)
    return raw, table, items, adj, occurrences, patches


def _rewrite_patches(raw, table, items, adj, occurrences, patches, ax_idx, sign, distance):
    updates = {}
    move = _axis_unit(ax_idx, -sign * distance)

    def motion_frame(entity):
        placement, = _refs(table[entity])
        origin = _refs(table[placement])[0]
        _, n, u = _placement(table, entity)
        return origin, n, u

    for patch in patches:
        rendered = _motion_coordinates(
            table, items, adj, patch["moving"], patch["joining"],
            lambda f: _surface(table, f), motion_frame, ax_idx, move,
            allow_periodic=True, occurrences=occurrences,
        )
        _require(not (updates.keys() & rendered.keys()),
                 "Rounded bosses share source coordinate ownership")
        updates.update(rendered)
        ip = patch.get("interiorPatch")
        if ip is not None and ip.get("mode") == "preserveRoofThickness":
            inner_rendered = _motion_coordinates(
                table, items, adj, ip["moving"], ip["joining"],
                lambda f: _surface(table, f), motion_frame, ax_idx, move,
                allow_periodic=True, occurrences=occurrences,
            )
            _require(not (updates.keys() & inner_rendered.keys()),
                     "Boss exterior and interior share source coordinate ownership")
            updates.update(inner_rendered)

    def replace(m):
        k = int(m[1])
        return f"#{k} = {updates.pop(k)};" if k in updates else m[0]

    candidate = _ENTITY.sub(replace, raw)
    _require(not updates, "Could not bind each changed terminal record")
    return candidate


def _public_patch(patch):
    out = {k: v for k, v in patch.items() if k not in {"moving", "joining", "interiorPocketEvidence", "interiorPatch"}}
    ip = patch.get("interiorPatch")
    if ip is not None:
        out["interiorPatch"] = {k: v for k, v in ip.items() if k not in {"moving", "joining"}}
    return out


def write_candidate(source, shape, caps, output):
    """Write all scoped solid rounded boss edits atomically; still unverified."""
    distance, features = caps
    try:
        raw, table, items, adj, occurrences, patches = _prepare(source, shape, distance, features)
        candidate = _rewrite_patches(raw, table, items, adj, occurrences, patches, 2, 1, distance)
        output.write_text(candidate, encoding="ascii")
        return [_public_patch(patch) for patch in patches]
    except UnsupportedTerminal:
        raise
    except (UnsupportedStepGraft, ArithmeticError, UnicodeError, KeyError, IndexError, ValueError, TypeError) as exc:
        raise UnsupportedTerminal("The rounded cylindrical boss support is not provably editable") from exc


def write_candidate_plan(source, shape, operation, features, output):
    """Write typed shortenRoundedBosses edits (including hollow bosses) atomically."""
    try:
        axis = operation.get("axis")
        sign = operation.get("direction")
        distance = operation.get("distanceMm")
        mode = operation.get("interiorCeilingMode")
        targets = operation.get("targets")
        _require(axis in _AXES and type(sign) is int and sign in (-1, 1),
                 "Invalid shortenRoundedBosses axis or direction")
        _require(type(distance) in (int, float) and math.isfinite(distance) and 1e-4 < distance <= 100000,
                 "Invalid shortenRoundedBosses distance")
        _require(mode in ("fixed", "preserveRoofThickness"),
                 "Invalid shortenRoundedBosses interiorCeilingMode")
        _require(isinstance(targets, list) and 1 <= len(targets) <= 16,
                 "Expected 1 to 16 target rounded bosses")
        ax_idx = _AXES.index(axis)
        raw, table, items, adj, occurrences, patches = _prepare(
            source, shape, float(distance), features,
            ax_idx=ax_idx, sign=sign, interior_mode=mode, requested_targets=targets,
        )
        candidate = _rewrite_patches(raw, table, items, adj, occurrences, patches, ax_idx, sign, float(distance))
        output.write_text(candidate, encoding="ascii")
        return [_public_patch(patch) for patch in patches]
    except UnsupportedTerminal:
        raise
    except (UnsupportedStepGraft, ArithmeticError, UnicodeError, KeyError, IndexError, ValueError, TypeError) as exc:
        raise UnsupportedTerminal("The rounded cylindrical boss support is not provably editable") from exc
