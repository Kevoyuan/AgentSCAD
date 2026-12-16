"""Source measurements for flush extension: sharp annular ends and round mouths.

An opening is geometric evidence, not proof of engineering mounting function.
Keep unverified circular mouths in the raw distance ranking; a nearer one must
not be quietly skipped just because its wall cannot be certified.
"""
import math
from collections import defaultdict

from build123d import GeomType
from cylinder_support import cylinder_support


def _circle(wire, axis, depth, eps):
    edges = list(wire.edges())
    if not edges or any(e.geom_type != GeomType.CIRCLE for e in edges):
        return None
    r = edges[0].radius
    center = tuple(edges[0].arc_center)
    if (r <= eps or abs(center[axis] - depth) >= eps
            or any(abs(e.radius - r) >= eps or math.dist(tuple(e.arc_center), center) >= eps
                   for e in edges)
            or abs(sum(e.length for e in edges) - math.tau * r) >= eps):
        return None
    return center, r, edges


def scan_opening_datums(shape, planar_faces, eps):
    """Return bounded-purpose measurements; no inference or solid modification."""
    edge_faces = defaultdict(list)
    for face in shape.faces():
        for edge in face.edges():
            edge_faces[hash(edge.wrapped)].append((edge, face))

    def straight_wall(face, circle, axis, *, inward):
        center, radius, edges = circle
        for edge in edges:
            adjacent = [
                other for same, other in edge_faces[hash(edge.wrapped)]
                if same.wrapped.IsSame(edge.wrapped) and not other.wrapped.IsSame(face.wrapped)
            ]
            if len(adjacent) != 1 or adjacent[0].geom_type != GeomType.CYLINDER:
                return False
            wall = adjacent[0]
            orient, wall_radius = cylinder_support(wall)
            components = tuple(orient.direction)
            transverse = tuple(i for i in range(3) if i != axis)
            if (any(abs(components[i]) > 1e-8 for i in transverse)
                    or any(abs(tuple(orient.position)[i] - center[i]) >= eps for i in transverse)
                    or abs(wall_radius - radius) >= eps
                    or inward != ((wall.position_at(0.5, 0.5) - orient.position).dot(wall.normal_at()) < 0)):
                return False
        return True

    caps, mouths = [], []
    for face, entry in planar_faces:
        if entry["wireCount"] < 2:
            continue
        axis = "XYZ".index(entry["axis"])
        depth = entry["centerMm"][axis]
        wires = list(face.inner_wires())
        for wire in wires:
            inside = _circle(wire, axis, depth, eps)
            if inside is None:
                continue
            center, radius, _ = inside
            inner_straight = straight_wall(face, inside, axis, inward=True)
            common = {"axis": entry["axis"], "direction": entry["direction"],
                      "centerMm": list(center)}
            mouths.append({**common, "diameterMm": 2 * radius, "straightInwardWall": inner_straight})
            if len(wires) != 1 or not inner_straight:
                continue
            outer = _circle(face.outer_wire(), axis, depth, eps)
            if not outer or outer[1] - radius <= eps or math.dist(outer[0], center) >= eps:
                continue
            if (math.dist(entry["centerMm"], center) >= eps
                    or not math.isclose(entry["areaMm2"], math.pi * (outer[1]**2 - radius**2),
                                        rel_tol=1e-8, abs_tol=eps)
                    or not straight_wall(face, outer, axis, inward=False)):
                continue
            caps.append({**common, "outwardDiameterMm": 2 * outer[1], "boreDiameterMm": 2 * radius,
                         "areaMm2": entry["areaMm2"]})
    return {"sharpAnnularCaps": caps, "roundOpenings": mouths}
