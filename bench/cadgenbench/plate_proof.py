"""Complete material certificate for axis-aligned stock with disjoint round passages.

Instead of subtracting nearly coincident shells, decompose each solid independently
as a box minus through cylinders. Each two-stage passage must also supply the exact
annular shoulder and both opening trims. No hidden or unclassified faces allowed.
"""
from collections import Counter, defaultdict
from itertools import combinations, product
import math

from build123d import GeomType
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve


class UnsupportedPlate(ValueError):
    pass


def require(condition):
    if not condition:
        raise UnsupportedPlate("Incomplete analytic plate boundary")


def q(x):
    require(math.isfinite(x))
    return round(x, 9)


def transverse(point, axis):
    return tuple(q(x) for i, x in enumerate(point) if i != axis)


def aligned(direction, axis, span=10000):
    return math.hypot(*(x for i, x in enumerate(direction) if i != axis)) * max(100, span) <= 1e-10


def ring(edge, axis):
    require(edge.geom_type == GeomType.CIRCLE)
    circle = BRepAdaptor_Curve(edge.wrapped).Circle()
    center = circle.Location().Coord()
    require(aligned(circle.Axis().Direction().Coord(), axis)
            and abs(edge.length - math.tau * circle.Radius()) < 1e-8)
    return transverse(center, axis), q(circle.Radius()), q(center[axis])


def loop(wire, axis):
    edges = wire.edges()
    require(len(edges) == 1)
    return ring(edges[0], axis)


def passage(face, axis):
    # A moved shoulder can leave a jogged UV seam. Each genuine seam has
    # two p-curves on this very face; it is not a physical boundary.
    edges = [e for e in face.edges() if not BRep_Tool.IsClosed_s(e.wrapped, face.wrapped)]
    require(len(edges) == 2 and not face.inner_wires())
    (xy, r, lo), (other, r2, hi) = sorted(ring(e, axis) for e in edges)
    line = face.axis_of_rotation
    require(line is not None and face.radius is not None)
    require(xy == other == transverse(line.position, axis)
            and aligned(line.direction, axis) and abs(tuple(line.position)[axis]-lo) < 5000
            and (face.position_at(.5, .5) - line.position).dot(face.normal_at()) < 0
            and r == r2 == q(face.radius) and hi-lo > 1e-6 and r > 1e-6
            and abs(face.area - math.tau*r*(hi-lo)) < 1e-5)
    return xy, (lo, hi, r)


def decompose(shape, axis):
    solids = shape.solids()
    require(len(solids) == len(shape.shells()) == 1)
    box = shape.bounding_box()
    bounds = tuple((q(a), q(b)) for a, b in zip(box.min, box.max))
    require(all(1e-6 < hi-lo < 5000 for lo, hi in bounds))
    walls, openings, shoulders = Counter(), Counter(), Counter()
    stages = defaultdict(list)
    for face in shape.faces():
        if face.geom_type == GeomType.CYLINDER:
            xy, span = passage(face, axis)
            stages[xy].append(span)
            continue
        require(face.geom_type == GeomType.PLANE)
        normal = tuple(face.normal_at())
        i = max(range(3), key=lambda k: abs(normal[k]))
        sign = q(normal[i])
        require(abs(sign) == 1 and aligned(normal, i, math.dist(box.min, box.max)))
        outer, inner = face.outer_wire(), face.inner_wires()
        edges = outer.edges()
        if len(edges) == 1:
            require(i == axis and len(inner) == 1)
            shoulders[sign, loop(outer, axis), loop(inner[0], axis)] += 1
            continue
        # The four straight sides must trace exactly one entire box wall.
        level = bounds[i][int(sign > 0)]
        corners = set(product(*(b if j != i else (level,) for j, b in enumerate(bounds))))
        require(len(edges) == 4 and all(e.geom_type == GeomType.LINE for e in edges)
                and {tuple(map(q, v)) for v in outer.vertices()} == corners
                and (i == axis or not inner))
        walls[i, sign] += 1
        for wire in inner:
            center, radius, height = loop(wire, axis)
            require(height == level)
            openings[center, radius, level] += 1
    require(walls == Counter(product(range(3), (-1, 1))))
    radial_bounds = [b for i, b in enumerate(bounds) if i != axis]
    radii = {}
    for xy, spans in stages.items():
        spans.sort()
        require(len(spans) in (1, 2) and (spans[0][0], spans[-1][1]) == bounds[axis])
        openings[xy, spans[0][2], spans[0][0]] -= 1
        openings[xy, spans[-1][2], spans[-1][1]] -= 1
        if len(spans) == 2:
            (_, z, a), (z2, _, b) = spans
            require(z == z2 and a != b)
            shoulders[1 if b > a else -1, (xy, max(a, b), z), (xy, min(a, b), z)] -= 1
        r = radii[xy] = max(span[2] for span in spans)
        require(all(lo < p-r and p+r < hi for (lo, hi), p in zip(radial_bounds, xy)))
    require(not any(openings.values()) and not any(shoulders.values()))
    require(all(math.dist(a, b) > radii[a]+radii[b] for a, b in combinations(stages, 2)))
    require(bool(stages) and shape.is_valid and
            all(len(getattr(shape, attr)()) == len(getattr(solids[0], attr)())
                for attr in ("faces", "edges", "vertices")))
    return bounds, dict(stages)


def rounding_bound(bounds, stages):
    # A canonical coordinate is within 0.5e-9 mm of its measurement. Reserve
    # another 0.2e-9 for axis drift over the bounded span. Bound each boundary
    # layer by its *outer* surface times layer thickness; sum, never average.
    t = .7e-9
    sides = [hi-lo+2*t for lo, hi in bounds]
    total = 4*t*sum(a*b for a, b in combinations(sides, 2))
    radial = t*(1+math.sqrt(2))  # radius and both transverse coordinates
    for spans in stages.values():
        for lo, hi, r in spans:
            outer = r+radial
            total += 4*t*math.pi*outer**2 + 2*radial*math.tau*outer*(hi-lo+2*t)
    return total


def compare(reference, candidate):
    """Read-only analytic control; never changes the global Boolean verdict."""
    for axis, name in enumerate("XYZ"):
        try:
            expected = decompose(reference, axis)
            actual = decompose(candidate, axis)
        except (UnsupportedPlate, RuntimeError):
            continue
        budget = rounding_bound(*expected) + rounding_bound(*actual)
        if budget > .001:
            continue
        same = expected == actual
        return dict(roundingBoundMm3=budget, status="EQUIVALENT" if same else "MISMATCH", axis=name,
                    protectedPassages=len(expected[1]), coordinateDecimals=9,
                    reason="Identical stock and disjoint passages" if same
                    else "Stock bounds or passage geometry differ")
    return dict(status="INCONCLUSIVE", axis=None, protectedPassages=0,
                reason="No common complete plate decomposition within the precision budget")


def prepare(shape, report):
    """Choose this proof by source geometry, never by the result of a failed cut."""
    resize = report["operation"] == "resize"
    if not resize and report["operation"] != "setCounterboreDepth":
        return None
    target = report["target" if resize else "outer"]
    axis = "XYZ".index(target["axis"])
    xy = transverse(target["center"], axis)
    try:
        bounds, stages = decompose(shape, axis)
        original = stages.get(xy, [])
        if resize:
            lo, hi = bounds[axis]
            require(original == [(lo, hi, q(target["diameter"]/2))])
            desired = [(lo, hi, q(report["expected"]/2))]
        else:
            desired = sorted((q(f["start"]), q(f["end"]), q(f["diameter"]/2))
                             for f in (target, report["pilot"]))
            (lo, z, a), (z2, hi, b) = desired
            old = q(report["shoulderBeforeMm"])
            require(z == z2 == q(report["shoulderAfterMm"])
                    and original == [(lo, old, a), (old, hi, b)])
    except (UnsupportedPlate, RuntimeError):
        return None
    expected = {**stages, xy: desired}
    budget = rounding_bound(bounds, stages) + 2*rounding_bound(bounds, expected)
    if budget > .001:
        return None
    return axis, bounds, expected, original, desired, budget


def prove(certificate, source, result, after, report, mass, mismatch, inconclusive):
    axis, bounds, expected, before, desired, budget = certificate
    for name, part in (("construction", result), ("readback", after)):
        try:
            observed = decompose(part, axis)
        except (UnsupportedPlate, RuntimeError) as exc:
            raise inconclusive(f"Cannot certify complete plate {name} boundary") from exc
        if observed != (bounds, expected):
            raise mismatch(f"Unexpected plate material in {name}: stock or passage changed")
    # Integrate the symmetric difference on every affected axial interval.
    # Elsewhere stock and all disjoint negative primitives are identical.
    levels = sorted({v for span in before + desired for v in span[:2]})
    added = removed = 0.
    for low, high in zip(levels, levels[1:]):
        old, new = (next(r for lo, hi, r in spans if lo <= low < high <= hi)
                    for spans in (before, desired))
        delta = math.pi * (old**2-new**2) * (high-low)
        added += max(0., delta)
        removed += max(0., -delta)
    actual_delta = mass(after) - mass(source)
    residual = sum(abs(v - report["volumeDelta"])
                   for v in (actual_delta, mass(result)-mass(source), added-removed))
    if not math.isfinite(residual) or residual + budget > .001:
        raise inconclusive("Plate mass and precision budget did not close")
    if min(added, removed) > 0:
        raise mismatch("Plate edit changed material in both directions")
    report.update(verification="analytic-plate-boundary", measuredVolumeDelta=actual_delta,
                  outsideChangeMm3=0., plateProof=dict(
                      roundingBoundMm3=budget, addedMm3=added, removedMm3=removed, massResidualMm3=residual,
                      protectedPassages=len(expected)-1,
                      sourceStagesMm=before, targetStagesMm=desired, coordinateDecimals=9))
