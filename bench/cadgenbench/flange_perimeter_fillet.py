"""One analytically checkable circular-arc flange perimeter fillet.

A bolt-circle pair and the already rounded opposite rim witness the target
relation, including its sign. The candidate comes from the kernel; the
reference volume is made independently by revolving circular corner sectors.
"""

from collections import defaultdict
from dataclasses import dataclass
import math

from build123d import Axis, Compound, Edge, Face, GeomType, Solid, Vector, Wire
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet

from bore_relations import bore_relations

AXES = "XYZ"
_EPS = 1e-4
_ANGLE = 1e-8
_LIMIT = 0.001


class FlangeBindingError(ValueError):
    """The described flange or required analytic supports cannot be certified."""


class FlangeProofError(ValueError):
    """The serialized edit contradicts its bounded local fillet geometry."""


@dataclass(frozen=True)
class Arc:
    edge: Edge
    wall: Face
    inward: int
    center: Vector
    radius: float
    angle: float


@dataclass(frozen=True)
class Flange:
    target: Face
    opposite: Face
    target_id: int
    opposite_id: int
    axis: int
    direction: int
    arcs: tuple[Arc, ...]
    bolts: tuple
    existing_radius: float


def _require(ok, message, error=FlangeBindingError):
    if not ok:
        raise error(message)


def _coordinate(point, k):
    return tuple(point)[k]


def _projection(point, k):
    return tuple(x if j != k else 0. for j,x in enumerate(point))


def _rim_circle(edge, axis, station):
    if edge.geom_type != GeomType.CIRCLE or edge.radius <= _EPS:
        return False
    return (abs(_coordinate(edge.arc_center, axis)-station) < _EPS
            and abs(abs(_coordinate(edge.geom_adaptor().Circle().Axis().Direction().Coord(), axis))-1) < _ANGLE)


def _oriented_planes(faces):
    for idx, f in enumerate(faces):
        if f.geom_type != GeomType.PLANE:
            continue
        n = tuple(f.normal_at())
        k = max(range(3), key=lambda i: abs(n[i]))
        if abs(abs(n[k])-1) < _ANGLE and all(abs(x) < _ANGLE for i,x in enumerate(n) if i != k):
            yield idx, (f, k, 1 if n[k] > 0 else -1)


def _owners(faces):
    owners = defaultdict(list)
    for f in faces:
        for edge in f.edges():
            owners[edge].append(f)
    return owners


def _other(owners, edge, face, expected):
    adjacent = owners.get(edge, ())
    others = [f for f in adjacent if not f.wrapped.IsSame(face.wrapped)]
    _require(len(adjacent) == 2 and len(others) == 1 and others[0].geom_type == expected,
             "The selected outer loop has unsupported or non-manifold adjacency.")
    return others[0]


def _bolt_ring(rows, axis, count):
    if len(rows) != count:
        return None
    stages = [row["stages"][0] for row in rows]
    if any(abs(s["diameterMm"]-stages[0]["diameterMm"]) >= _EPS for s in stages):
        return None
    i,j = (k for k in range(3) if k != axis)
    centers = [tuple(row["axisCenterMm"][k] for k in (i,j)) for row in rows]
    mid = [sum(v)/count for v in zip(*centers)]
    radial = [(u-mid[0], v-mid[1]) for u,v in centers]
    ring_r = math.hypot(*radial[0])
    if ring_r <= stages[0]["diameterMm"] / 2 or any(abs(math.hypot(*p)-ring_r)>=_EPS for p in radial):
        return None
    angles = sorted(math.atan2(y,x) for x,y in radial)
    gaps = [b-a for a,b in zip(angles, angles[1:]+[angles[0]+math.tau])]
    if any(abs(gap-math.tau/count)*ring_r >= _EPS for gap in gaps):
        return None
    return tuple(sorted((tuple(r["axisCenterMm"]), s["diameterMm"], s["startMm"], s["endMm"])
                        for r,s in zip(rows,stages,strict=True)))


def _paired_rows(graph):
    pairs = defaultdict(list)
    for bore in graph["bores"]:
        if bore["access"] != "through" or len(bore["stages"]) != 1:
            continue
        ids = tuple(sorted(e["face"]["id"] for e in bore["ends"]))
        if len(ids) == 2 and ids[0] != ids[1]:
            pairs[ids].append(bore)
    return pairs


def _arcs(face, axis, owners):
    edges = list(face.outer_wire().edges())
    _require(1 <= len(edges) <= 128 and face.outer_wire().is_closed, "Expected one closed circular-arc perimeter.")
    station = _coordinate(face.center(),axis)
    arcs = []
    for edge in edges:
        _require(_rim_circle(edge,axis,station), "The perimeter has a noncircular or oblique segment.")
        wall = _other(owners, edge, face, GeomType.CYLINDER)
        cyl = BRepAdaptor_Surface(wall.wrapped).Cylinder()
        radial = (edge.position_at(.5)-edge.arc_center).normalized()
        orient = wall.normal_at(edge.position_at(.5)).dot(radial)
        _require(abs(abs(orient)-1) < _ANGLE and abs(cyl.Radius()-edge.radius) < _EPS
                 and abs(abs(cyl.Axis().Direction().Coord()[axis])-1) < _ANGLE
                 and math.dist(_projection(cyl.Location().Coord(),axis),_projection(edge.arc_center,axis)) < _EPS,
                 "The perimeter segment does not have a perpendicular extruded circular wall.")
        arcs.append(Arc(edge, wall, -1 if orient > 0 else 1, edge.arc_center, edge.radius, edge.length/edge.radius))
    _require(len({a.wall for a in arcs}) == len(arcs), "Perimeter segments do not own distinct wall trims.")
    return tuple(arcs)


def _same_arc(edge, arc, axis, station, radius):
    if not _rim_circle(edge,axis,station) or abs(edge.radius-radius)>=_EPS:
        return False
    if (math.dist(_projection(edge.arc_center,axis),_projection(arc.center,axis))>=_EPS
            or abs(edge.length/radius-arc.angle)*radius>=_EPS):
        return False
    if abs(arc.angle-math.tau)*radius < _EPS:
        return True
    def directions(e):
        return [tuple((e.position_at(t)-e.arc_center).normalized()) for t in (0.,.5,1.)]
    x,y=directions(edge),directions(arc.edge)
    return min(max(math.dist(p,q)*radius for p,q in zip(x,y)),
               max(math.dist(p,q)*radius for p,q in zip(x,y[::-1]))) < _EPS


def _rounded_perimeter(face, axis, direction, arcs, owners, expected=None, *, source_walls=None):
    """Match toroidal trims and stations for the independently predicted offset rim."""
    remaining = list(face.outer_wire().edges())
    station = _coordinate(face.center(),axis)
    _require(len(remaining) == len(arcs), "Rounded perimeter does not have matching arc coverage.")
    patches = []
    for arc in arcs:
        matches = []
        for edge in remaining:
            if edge.geom_type != GeomType.CIRCLE:
                continue
            support = owners.get(edge,())
            toroidal = [f for f in support if f.geom_type == GeomType.TORUS]
            if len(support) != 2 or len(toroidal) != 1 or not any(f.wrapped.IsSame(face.wrapped) for f in support):
                continue
            torus = BRepAdaptor_Surface(toroidal[0].wrapped).Torus()
            r = torus.MinorRadius()
            predicted = arc.radius+arc.inward*r
            if (predicted <= _EPS or r <= _EPS
                    or expected is not None and abs(r-expected) >= _EPS
                    or abs(torus.MajorRadius()-predicted) >= _EPS
                    or abs(_coordinate(torus.Location().Coord(),axis)-(station-direction*r)) >= _EPS
                    or abs(abs(torus.Axis().Direction().Coord()[axis])-1) >= _ANGLE
                    or math.dist(_projection(torus.Location().Coord(),axis),_projection(arc.center,axis)) >= _EPS
                    or not _same_arc(edge,arc,axis,station,predicted)):
                continue
            if source_walls is not None and not any(
                any(f.wrapped.IsSame(arc.wall.wrapped) for f in source_walls.get(e, ()))
                for e in toroidal[0].edges()
            ):
                continue
            matches.append((edge,toroidal[0],r))
        _require(len(matches) == 1, "The rounded rim has no unique predicted torus-to-edge match.")
        edge, patch, r = matches[0]
        remaining.remove(edge)
        patches.append((patch,r))
    radii = [r for _,r in patches]
    _require(not remaining and len({f for f,_ in patches}) == len(arcs) and max(radii)-min(radii)<_EPS,
             "Rounded-loop coverage or radius is inconsistent.")
    return sum(radii)/len(radii)


def _extent_matches(face, whole, k):
    bound=face.bounding_box()
    return all(abs(a-b)<_EPS for p,q in ((bound.min,whole.min),(bound.max,whole.max))
               for i,(a,b) in enumerate(zip(p,q)) if i!=k)


def bind_flange(shape, features, request):
    _require(shape.is_valid and len(shape.solids())==len(shape.shells())==1 and len(shape.faces()) <= 4000,
             "Flange fillet requires one bounded valid closed source shell.")
    faces=list(shape.faces())
    planes=dict(_oriented_planes(faces))
    graph=bore_relations(shape,features)
    _require(not graph["truncated"], "The source bolt-passage inventory was incomplete.")
    pairs=_paired_rows(graph)
    owners=_owners(faces)
    box=shape.bounding_box()
    witnesses=[]
    for (a,b),rows in pairs.items():
        if a not in planes or b not in planes:
            continue
        for first,second in ((a,b),(b,a)):
            cap,axis,sgn=planes[first]
            old,oldaxis,oldsign=planes[second]
            if axis != oldaxis or sgn != -oldsign or not all(row["axis"]==AXES[axis] for row in rows):
                continue
            if not _extent_matches(cap,box,axis):
                continue
            bolts=_bolt_ring(rows,axis,request["boltCount"])
            if bolts is None:
                continue
            top,bottom=(_coordinate(f.center(),axis) for f in (cap,old))
            lo,hi=_coordinate(box.min,axis),_coordinate(box.max,axis)
            # Interpret "about halfway" conservatively: the flange is internal
            # and its midplane is in the middle half, not an end datum.
            midpoint=(top+bottom)/2
            if not (lo+_EPS < min(top,bottom) and max(top,bottom) < hi-_EPS
                    and lo+(hi-lo)/4 < midpoint < hi-(hi-lo)/4 and sgn*(top-bottom)>_EPS):
                continue
            try:
                arcs=_arcs(cap,axis,owners)
                original_round=_rounded_perimeter(old,axis,oldsign,arcs,owners,source_walls=owners)
                r=request["radiusMm"]
                _require(r+original_round+_EPS < abs(top-bottom)
                         and all(arc.radius+arc.inward*r>_EPS for arc in arcs),
                         "The requested radius meets the opposite rim or a concavity limit.")
            except FlangeBindingError:
                continue
            witnesses.append(Flange(cap,old,first,second,axis,sgn,arcs,bolts,original_round))
    _require(len(witnesses) == 1, f"Expected one measured widest interior flange with the stated bolt ring and sharp/rounded opposition; found {len(witnesses)}.")
    witness, = witnesses
    _require(AXES[witness.axis] != request["requestedAxis"] or witness.direction == request["requestedDirection"],
             "The sharp side in the native STEP frame conflicts with the requested sign.")
    return witness


def build_native(shape, flange, radius):
    builder=BRepFilletAPI_MakeFillet(shape.solids()[0].wrapped)
    for arc in flange.arcs:
        builder.Add(radius,arc.edge.wrapped)
    _require(builder.NbContours()==1 and builder.NbEdges(1)==len(flange.arcs)
             and {Edge.cast(builder.Edge(1,i)) for i in range(1,builder.NbEdges(1)+1)}
             == {arc.edge for arc in flange.arcs}, "The kernel would extend or shorten the specified perimeter.")
    try:
        builder.Build()
    except RuntimeError as exc:
        raise FlangeBindingError("The kernel could not build the measured flange fillet.") from exc
    _require(builder.IsDone() and not builder.Shape().IsNull(), "The kernel could not build the measured flange fillet.")
    candidate=Compound.cast(builder.Shape())
    _require(candidate.is_valid and len(candidate.solids())==len(candidate.shells())==1, "Fillet did not yield one closed valid shell.")
    return candidate


def wedge_reference(flange, radius):
    """Revolve analytic corner wedges over exact source curve parameter spans."""
    normal=flange.target.normal_at()
    model=[]
    area=radius*radius*(1-math.pi/4)
    moment=radius**3*(5/6-math.pi/4)
    integral=0.
    for a in flange.arcs:
        pt=a.edge.position_at(0.)
        radial=(pt-a.center).normalized()
        inward=a.inward*radial
        tangent=a.edge.tangent_at(0.)
        sweep=radial.cross(tangent).dot(normal)
        _require(abs(abs(sweep)-1)<_ANGLE, "Unable to orient a source arc sector.")
        right,lower=pt+inward*radius,pt-normal*radius
        mid=pt+(inward-normal)*(radius*(1-1/math.sqrt(2)))
        profile=Face(Wire([Edge.make_line(pt,right),Edge.make_three_point_arc(right,mid,lower),
                           Edge.make_line(lower,pt)]))
        turned=Solid.revolve(profile,math.degrees(a.angle),Axis(a.center,normal if sweep>0 else -normal))
        _require(turned.is_valid, "Could not independently revolve a valid curved wedge.")
        model.append(turned)
        integral+=a.angle*(a.radius*area+a.inward*moment)
    return Compound(model),integral


def checked_readback(after, flange, radius, inspect):
    _require(after.is_valid and len(after.solids())==len(after.shells())==1,
             "STEP readback is not one closed valid solid.", FlangeProofError)
    k=flange.axis
    a,b=(_coordinate(f.center(),k) for f in (flange.target,flange.opposite))
    faces=list(after.faces())
    planes=dict(_oriented_planes(faces))
    graph=bore_relations(after,inspect(after))
    _require(not graph["truncated"], "STEP bolt protection inventory failed.", FlangeProofError)
    matches=[]
    for (i,j),rows in _paired_rows(graph).items():
        if i not in planes or j not in planes:
            continue
        for u,v in ((i,j),(j,i)):
            f,axis,sgn=planes[u]
            g,other,opposite=planes[v]
            if (axis!=k or other!=k or sgn!=flange.direction or opposite!=-sgn
                    or abs(_coordinate(f.center(),k)-a)>=_EPS or abs(_coordinate(g.center(),k)-b)>=_EPS):
                continue
            actual=_bolt_ring(rows,k,len(flange.bolts))
            if actual is not None and all(math.dist(x[0],y[0])<_EPS
                                     and max(abs(m-n) for m,n in zip(x[1:],y[1:]))<_EPS
                                     for x,y in zip(actual,flange.bolts,strict=True)):
                matches.append(f)
    _require(len(matches)==1, "Bolt passage positions, spans or diameters changed on STEP readback.", FlangeProofError)
    try:
        return _rounded_perimeter(matches[0],k,flange.direction,flange.arcs,_owners(faces),radius)
    except FlangeBindingError as exc:
        raise FlangeProofError("STEP readback does not contain the fully bound fillet: "+str(exc)) from exc


def verify_material(original, after, flange, radius, mark, *, cut, mass):
    mark("flange_fillet_independent_wedges")
    expected,analytical=wedge_reference(flange,radius)
    nominal=mass(expected)
    _require(0 < _LIMIT < nominal and abs(nominal-analytical)<=_LIMIT,
             "Independent flange wedge integration failed.", FlangeProofError)
    # Both comparisons are mandatory. Whole-solid integral subtraction is not
    # a robust substitute for an exact local directed material difference.
    mark("flange_fillet_directed_removal")
    actual=cut(original,after)
    removed=mass(actual)
    mark("flange_fillet_directed_addition")
    added=mass(cut(after,original))
    mark("flange_fillet_material_containment")
    extra,missing=mass(cut(actual,expected)),mass(cut(expected,actual))
    residual=abs(removed-(nominal+extra-missing))
    error=added+extra+missing+abs(nominal-analytical)+residual
    _require(math.isfinite(error) and error <= _LIMIT and removed > _LIMIT,
             "Fillet changed material outside the intended curved wedges or omitted required removal.", FlangeProofError)
    return {"addedMm3":added,"removedMm3":removed,"extraMm3":extra,"missingMm3":missing,
            "outsideMm3":added+extra,"kernelWedgesMm3":nominal,"analyticWedgesMm3":analytical,
            "closureErrorMm3":residual,"totalErrorMm3":error,"strictLimitMm3":_LIMIT}
