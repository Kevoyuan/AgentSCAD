"""One explicitly selected convex orthogonal straight-edge fillet.

The OCC fillet and the verification wedge are independent constructions.
The verifier operates on the serialized STEP solid, not native fillet
history or net-volume agreement.
"""

from dataclasses import dataclass
import math
import re

from build123d import Compound, Edge, Face, GeomType, Solid, Vector, Wire
from cylinder_support import cylinder_support
from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet


class UnsupportedLinearFillet(ValueError):
    """The source or result is outside the unambiguous single-edge subset."""


class FilletMaterialMismatch(ValueError):
    """Two-way material measurements contradicted the intended local fillet."""


_NUMBER = r"[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)"
_POINT = rf"\(\s*({_NUMBER})\s*,\s*({_NUMBER})\s*,\s*({_NUMBER})\s*\)"
_EXPLICIT = re.compile(
    rf"fillet (?:the )?(?:straight )?edge from {_POINT} to {_POINT} "
    rf"with (?:a )?radius(?: of)? ({_NUMBER})\s*mm\.?"
)
_EPS = 1e-4
_ANGLE_EPS = 1e-9
_LIMIT = 0.001


@dataclass(frozen=True)
class BoundLinearFillet:
    edge: Edge
    start: Vector
    end: Vector
    inward: tuple[Vector, Vector]
    radius: float
    wedge: Solid
    analytical_volume: float


def explicit_fillet(description):
    """Compile only directly stated geometric endpoints and radius."""
    match = _EXPLICIT.fullmatch(" ".join(description.lower().split()))
    if match is None:
        return None
    data = list(map(float, match.groups()))
    return {"kind": "filletLinearEdge", "startMm": data[:3], "endMm": data[3:6], "radiusMm": data[6]}


def _coordinate(point):
    if (not isinstance(point, list) or len(point) != 3
            or any(type(v) not in (int, float) or not math.isfinite(v) for v in point)):
        raise UnsupportedLinearFillet("Expected two finite 3D original edge endpoints in millimetres")
    return Vector(*point)


def bind_edge(shape, request):
    if set(request) != {"kind", "startMm", "endMm", "radiusMm"} or request["kind"] != "filletLinearEdge":
        raise UnsupportedLinearFillet("Invalid source-bound linear edge plan")
    start, end = _coordinate(request["startMm"]), _coordinate(request["endMm"])
    radius = request["radiusMm"]
    if (type(radius) not in (int, float) or not _EPS < radius <= 100000
            or (end - start).length <= _EPS):
        raise UnsupportedLinearFillet("Expected distinct endpoints and a finite positive fillet radius")
    hits = []
    for edge in shape.edges().filter_by(GeomType.LINE):
        vertices = edge.vertices()
        if len(vertices) != 2:
            continue
        a, b = [v.center() for v in vertices]
        if (a - start).length < _EPS and (b - end).length < _EPS:
            hits.append((edge, a, b))
        elif (b - start).length < _EPS and (a - end).length < _EPS:
            hits.append((edge, b, a))
    if len(hits) != 1:
        raise UnsupportedLinearFillet(f"Expected a unique original straight edge; found {len(hits)}")
    edge, start, end = hits[0]
    axis = (end - start).normalized()
    incident = [face for face in shape.faces()
                if any(e.wrapped.IsSame(edge.wrapped) for e in face.edges())]
    if len(incident) != 2 or any(face.geom_type != GeomType.PLANE for face in incident):
        raise UnsupportedLinearFillet("The edge must be shared by exactly two planar face supports")
    u, v = [face.normal_at().normalized() * -1 for face in incident]
    if max(abs(u.dot(v)), abs(u.dot(axis)), abs(v.dot(axis))) > _ANGLE_EPS:
        raise UnsupportedLinearFillet("The original edge does not have two orthogonal planar supports")

    # The corner excluded by a cylinder tangent to both incident planes is
    # a square quadrant minus its quarter disk, extruded along the exact edge.
    a, b = start + u * radius, start + v * radius
    mid = start + (u + v) * (radius * (1 - 1 / math.sqrt(2)))
    wire = Wire([Edge.make_line(start, a), Edge.make_three_point_arc(a, mid, b),
                 Edge.make_line(b, start)])
    wedge = Solid.extrude(Face(wire), end - start)
    if not wedge.is_valid:
        raise UnsupportedLinearFillet("Could not construct a closed independent analytic fillet wedge")
    measured_length = (end - start).length
    return BoundLinearFillet(edge, start, end, (u, v), radius, wedge,
                             measured_length * radius * radius * (1 - math.pi / 4))


def build_native_fillet(shape, plan):
    builder = BRepFilletAPI_MakeFillet(shape.solids()[0].wrapped)
    builder.Add(plan.radius, plan.edge.wrapped)
    if builder.NbContours() != 1 or builder.NbEdges(1) != 1:
        raise UnsupportedLinearFillet("The kernel would extend the chosen edge into a tangent chain")
    builder.Build()
    if not builder.IsDone() or builder.Shape().IsNull():
        raise UnsupportedLinearFillet("The kernel could not fillet the single measured edge")
    candidate = Compound.cast(builder.Shape())
    if not candidate.is_valid or len(candidate.solids()) != 1:
        raise UnsupportedLinearFillet("The fillet did not yield one valid solid")
    return candidate


def _readback_radius(after, plan):
    axis = (plan.end - plan.start).normalized()
    center = plan.start + (plan.inward[0] + plan.inward[1]) * plan.radius
    radii = []
    for face in after.faces().filter_by(GeomType.CYLINDER):
        cylindrical_axis, radius = cylinder_support(face)
        if abs(abs(cylindrical_axis.direction.dot(axis)) - 1) > _ANGLE_EPS:
            continue
        delta = cylindrical_axis.position - center
        if (delta - axis * delta.dot(axis)).length >= _EPS:
            continue
        if abs(radius - plan.radius) >= _EPS:
            continue
        radii.append(radius)
    if len(radii) != 1:
        raise UnsupportedLinearFillet("The target cylindrical support is not unique on STEP readback")
    # Matching a support is not proof of trim coverage; the two-way material
    # comparison is mandatory even when this dimension matches.
    return radii[0]


def verify_fillet(source, after, plan, mark, *, mass, cut):
    if not after.is_valid or len(after.solids()) != 1:
        raise UnsupportedLinearFillet("Fillet STEP readback is not a single valid solid")
    mark("fillet_directed_material")
    added = mass(cut(after, source))
    removed_solid = cut(source, after)
    removed = mass(removed_solid)
    outside = mass(cut(removed_solid, plan.wedge))
    missing = mass(cut(plan.wedge, removed_solid))
    difference = added + outside + missing
    if difference > _LIMIT:
        raise FilletMaterialMismatch("STEP fillet removed material that is not the intended local wedge or changed material elsewhere")

    mark("fillet_readback_radius")
    actual_radius = _readback_radius(after, plan)
    intended = mass(plan.wedge)
    inferred = removed - (outside - missing)
    values = (inferred, intended, plan.analytical_volume)
    closure = max(values) - min(values)
    if min(values) <= _LIMIT or difference + closure > _LIMIT:
        raise UnsupportedLinearFillet("Independent wedge material accounting did not close within 0.001 mm³")
    return {
        "measuredRadiusMm": actual_radius, "addedMm3": added,
        "removedMm3": removed, "outsideMm3": outside, "missingMm3": missing,
        "analyticWedgeMm3": plan.analytical_volume, "kernelWedgeMm3": intended,
        "massErrorMm3": closure, "totalEvidenceErrorMm3": difference + closure,
    }
