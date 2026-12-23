"""Reconstruct local circular transitions from two independently bound supports.

Only a complete orthogonal plane/coaxial-cylinder corner is supported. Work in a
local meridian section, revolve analytic wedges, and prove the source cell,
the requested serialized trim, and both directed material changes.
"""
from collections import defaultdict
from dataclasses import dataclass
import math
import os
import tempfile

from build123d import Axis, Compound, Edge, Face, GeomType, Plane, Solid, Vector, Wire, export_step, import_step
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
from OCP.TopTools import TopTools_ListOfShape

from bore_relations import _complete_rim

KIND = "replaceCircularTransitions"
AXES = "XYZ"
_EPS = 1e-4
_ANG = 1e-8
_LIMIT = .001
_KEYS = {"kind","axis","normalDirection","planePositionMm","transitions"}
_MEMBER = {"axisCenterMm","supportRadiusMm","from","to"}


class UnsupportedCircularTransition(ValueError):
    """The measured supports do not uniquely fit this bounded operator."""


class CircularTransitionMismatch(ValueError):
    """An independently measured source or readback contradicts the plan."""


@dataclass(frozen=True)
class Corner:
    axis: int
    direction: int
    radial_direction: int
    quadrant: int
    center: tuple
    station: float
    support_radius: float
    visible_radius: float
    original: dict
    target: dict
    member: dict
    original_faces: int
    ring_outer: bool
    radial_width: float
    axial_width: float


@dataclass(frozen=True)
class Region:
    corner: Corner
    rect: Solid
    original: Solid
    target: Solid | None
    canonical_error: float


def _require(ok, reason, error=UnsupportedCircularTransition):
    if not ok:
        raise error(reason)


def _signed_number(x, maximum=1000000):
    return type(x) in (float,int) and -maximum <= x <= maximum


def _size(x):
    return type(x) in (float,int) and _EPS < x <= 100000


def _profile_size(spec):
    if spec["kind"] == "sharp":
        return 0.,0.
    if spec["kind"] == "fillet":
        return spec["radiusMm"],spec["radiusMm"]
    return spec["radialMm"],spec["axialMm"]


def _profile_ok(profile, kinds):
    if not isinstance(profile,dict) or profile.get("kind") not in kinds:
        return False
    kind=profile["kind"]
    if kind=="sharp":
        return set(profile)=={"kind"}
    if kind=="fillet":
        return set(profile)=={"kind","radiusMm"} and _size(profile["radiusMm"])
    return set(profile)=={"kind","radialMm","axialMm"} and all(_size(profile[k]) for k in ("radialMm","axialMm"))


def validate(operation):
    _require(isinstance(operation,dict) and set(operation)==_KEYS and operation["kind"]==KIND
             and operation["axis"] in tuple(AXES) and type(operation["normalDirection"]) is int
             and operation["normalDirection"] in (-1,1) and _signed_number(operation["planePositionMm"]),
             "Specify an exact circular transition plan and signed native plane.")
    members=operation["transitions"]
    _require(isinstance(members,list) and 1 <= len(members) <= 2,
             "Provide one or two original transitions of the same plane and axis.")
    axis=AXES.index(operation["axis"])
    for member in members:
        _require(isinstance(member,dict) and set(member)==_MEMBER and _size(member["supportRadiusMm"]),
                 "Specify a measured cylinder radius and old/new profile for each transition.")
        center=member["axisCenterMm"]
        _require(isinstance(center,list) and len(center)==3 and all(_signed_number(v) for v in center)
                 and abs(center[axis])<_EPS,"Specify the two transverse coordinates of the original cylinder axis.")
        _require(_profile_ok(member["from"],("fillet","chamfer"))
                 and _profile_ok(member["to"],("sharp","fillet"))
                 and member["from"]!=member["to"],"Use a measured old fillet/chamfer and a different sharp or fillet target.")
    first=members[0]
    _require(all(math.dist(first["axisCenterMm"],m["axisCenterMm"])<_EPS for m in members),
             "Batch transitions must share one axis.")
    if len(members)==2:
        _require(abs(members[0]["supportRadiusMm"]-members[1]["supportRadiusMm"])>=_EPS,
                 "The same cylinder support cannot occur twice.")


def _transverse(p,k):
    return tuple(x if i!=k else 0. for i,x in enumerate(p))


def _position(f,k):
    return tuple(f.center())[k]


def _surface_location(s,k):
    return _transverse(s.Location().Coord(),k)


def _on_axis(d,k):
    xyz=d.Coord()
    return abs(abs(xyz[k])-1)<_ANG and all(abs(x)<_ANG for i,x in enumerate(xyz) if i!=k)


def _near(a,b):
    return abs(a-b)<_EPS


def _circle(edges, center, k, position, radius):
    coords=list(center)
    coords[k]=position
    return bool(edges) and _complete_rim(list(range(len(edges))),dict(enumerate(edges)),coords,k,radius)


def _circular_wire(w, center, k, p, radius):
    return _circle(list(w.edges()),center,k,p,radius)


def _owners(faces):
    result=defaultdict(list)
    for f in faces:
        for e in f.edges():
            result[e].append(f)
    return result


def _planar_caps(faces,k,d,p):
    return [f for f in faces if f.geom_type==GeomType.PLANE and _near(_position(f,k),p)
            and max(abs(x-(d if i==k else 0)) for i,x in enumerate(f.normal_at()))<_ANG]


def _other(owners, e, f):
    adj=owners[e]
    if len(adj)==1 and BRep_Tool.IsClosed_s(e.wrapped,f.wrapped):
        return None
    candidates=[g for g in adj if not g.wrapped.IsSame(f.wrapped)]
    _require(len(adj)==2 and len(candidates)==1,"The transition trim is not a two-owner manifold boundary.")
    return candidates[0]


def _radial_normal(face,e,k,center):
    point=e.position_at(.5)
    radial=Vector(*_transverse(point,k))-Vector(*center)
    return face.normal_at(point).dot(radial.normalized())


def _bind_ring(cap,wire,faces,owners,operation,member):
    axis=AXES.index(operation["axis"])
    direction=operation["normalDirection"]
    station=_position(cap,axis)
    center=_transverse(member["axisCenterMm"],axis)
    radius=member["supportRadiusMm"]
    old=member["from"]
    radial,axial=_profile_size(old)
    visible=wire.edges()[0].radius
    rim=list(wire.edges())
    _require(_circle(rim,center,axis,station,visible),"The source rim is not one complete measured circle.")
    initial={_other(owners,e,cap) for e in rim}
    kind=GeomType.TORUS if old["kind"]=="fillet" else GeomType.CONE
    _require(None not in initial and all(f.geom_type==kind for f in initial),
             "The selected source rim does not belong wholly to the requested torus or cone.")
    wall_edges,cap_edges=set(),set()
    walls={}
    for f in initial:
        for e in f.edges():
            adj=_other(owners,e,f)
            if adj is None or adj in initial:
                continue
            if adj.wrapped.IsSame(cap.wrapped):
                cap_edges.add(e)
                continue
            _require(adj.geom_type==GeomType.CYLINDER,
                     "Transition connects to a third support, not just the two measured supports.")
            support=BRepAdaptor_Surface(adj.wrapped).Cylinder()
            _require(_on_axis(support.Axis().Direction(),axis) and _near(support.Radius(),radius)
                     and math.dist(_surface_location(support,axis),center)<_EPS and e.geom_type==GeomType.CIRCLE,
                     "The connected wall is not the measured coaxial cylindrical support.")
            normal=_radial_normal(adj,e,axis,center)
            _require(abs(abs(normal)-1)<_ANG,"The cylindrical support orientation is not radial.")
            walls[adj]=1 if normal>0 else -1
            wall_edges.add(e)
    _require(cap_edges==set(rim) and len(set(walls.values()))==1 and wall_edges,
             "The whole transition must bind one cap loop and one cylindrical orientation.")
    radial_direction,=set(walls.values())
    wall_edge=next(iter(wall_edges))
    wall_pos=tuple(wall_edge.arc_center)[axis]
    quadrant=1 if (wall_pos-station)*direction>0 else -1
    _require(_near(wall_pos,station+quadrant*direction*axial)
             and _near(visible,radius+quadrant*radial_direction*radial)
             and _circle(list(wall_edges),center,axis,wall_pos,radius),
             "The measured radial and axial trim legs contradict the old profile or omit part of its circumference.")
    for f in initial:
        surf=BRepAdaptor_Surface(f.wrapped)
        if kind==GeomType.TORUS:
            t=surf.Torus()
            _require(_near(t.MinorRadius(),radial) and _near(t.MajorRadius(),visible)
                     and _near(t.Location().Coord()[axis],wall_pos)
                     and math.dist(_surface_location(t,axis),center)<_EPS and _on_axis(t.Axis().Direction(),axis),
                     "The old fillet is not the exact quarter-round support at the measured rim.")
        else:
            c=surf.Cone()
            _require(abs(abs(c.SemiAngle())-math.atan2(radial,axial))<_ANG
                     and math.dist(_surface_location(c,axis),center)<_EPS and _on_axis(c.Axis().Direction(),axis),
                     "The old chamfer is not the measured conical support.")
    measured_area=sum(f.area for f in initial)
    expected_area=(math.tau*radial*(visible*math.pi/2+(radius-visible)) if kind==GeomType.TORUS else
                   math.pi*(radius+visible)*math.hypot(radial,axial))
    _require(abs(measured_area-expected_area)<_EPS,
             "The selected transition trims are not the complete single-turn meridian surface.")
    dr,dz=_profile_size(member["to"])
    width,depth=max(radial,dr),max(axial,dz)
    _require(radius+quadrant*radial_direction*width>_EPS,
             "The requested section crosses the revolution axis.")
    for wall in walls:
        bb=wall.bounding_box()
        limits=sorted((quadrant*direction*(tuple(v)[axis]-station) for v in (bb.min,bb.max)))
        _require(_near(limits[0],axial) and limits[1]>depth+_EPS,
                 "The measured cylindrical wall does not reach past the requested transition.")
    return Corner(axis,direction,radial_direction,quadrant,center,station,radius,visible,old,member["to"],member,
                  len(initial),wire.wrapped.IsSame(cap.outer_wire().wrapped),width,depth)


def bind(shape,operation):
    validate(operation)
    _require(shape.is_valid and len(shape.solids())==len(shape.shells())==1 and len(shape.faces())<=4000,
             "A circular transition requires one valid bounded source shell.")
    faces=list(shape.faces())
    owners=_owners(faces)
    k=AXES.index(operation["axis"])
    direction,station=operation["normalDirection"],operation["planePositionMm"]
    caps=_planar_caps(faces,k,direction,station)
    corners=[]
    for member in operation["transitions"]:
        center,ref=member["axisCenterMm"],member["supportRadiusMm"]
        width,_=_profile_size(member["from"])
        matches=[]
        for cap in caps:
            for wire in cap.wires():
                if any(_circular_wire(wire,center,k,_position(cap,k),r) for r in (ref-width,ref+width) if r>_EPS):
                    matches.append((cap,wire))
        _require(len(matches)==1,"The original signed circular rim could not be bound uniquely.")
        c,w=matches[0]
        corners.append(_bind_ring(c,w,faces,owners,operation,member))
    for i,c in enumerate(corners):
        def interval(r,a,b):
            return sorted((r,r+a*b))
        for d in corners[:i]:
            x,y=interval(c.support_radius,c.radial_direction*c.quadrant,c.radial_width)
            a,b=interval(d.support_radius,d.radial_direction*d.quadrant,d.radial_width)
            u,v=interval(c.station,c.direction*c.quadrant,c.axial_width)
            p,q=interval(d.station,d.direction*d.quadrant,d.axial_width)
            _require(y+_EPS<a or b+_EPS<x or v+_EPS<p or q+_EPS<u,
                     "Circular transition proof cells overlap or touch.")
    return tuple(corners)


def _revolve(c, w, h, kind):
    unit=[0.,0.,0.]
    unit[c.axis]=1.
    radial=[0.,0.,0.]
    radial[(c.axis+1)%3]=1.
    radial=Vector(*radial)
    pole=Vector(*c.center)+Vector(*unit)*c.station
    p=pole+radial*c.support_radius
    u=radial*c.quadrant*c.radial_direction
    v=Vector(*unit)*c.quadrant*c.direction
    a,b=p+u*w,p+v*h
    edges=[Edge.make_line(p,a)]
    if kind=="cell":
        free=a+v*h
        edges.extend([Edge.make_line(a,free),Edge.make_line(free,b)])
    elif kind=="chamfer":
        edges.append(Edge.make_line(a,b))
    else:
        mid=p+(u+v)*(w*(1-1/math.sqrt(2)))
        edges.append(Edge.make_three_point_arc(a,mid,b))
    edges.append(Edge.make_line(b,p))
    solid=Solid.revolve(Face(Wire(edges)),360.,Axis(pole,unit))
    _require(solid.is_valid and len(solid.solids())==1,"Could not make an independent solid meridian wedge.")
    return solid


def _analytic(c,profile):
    w,h=_profile_size(profile)
    if profile["kind"]=="fillet":
        cross=w*w*(1-math.pi/4)
        moment=w**3*(5/6-math.pi/4)
    else:
        cross=.5*w*h
        moment=cross*w/3
    return math.tau*(c.support_radius*cross+c.radial_direction*c.quadrant*moment)


def references(shape,corners,*,cut,common,mass):
    result=[]
    for c in corners:
        rect=_revolve(c,c.radial_width,c.axial_width,"cell")
        old=_revolve(c,*_profile_size(c.original),c.original["kind"])
        target=None if c.target["kind"]=="sharp" else _revolve(c,*_profile_size(c.target),c.target["kind"])
        canonical=abs(mass(old)-_analytic(c,c.original))
        if target is not None:
            canonical+=abs(mass(target)-_analytic(c,c.target))
        source_cell=common(shape,rect)
        expected_old=cut(rect,old) if c.quadrant<0 else old
        # The complete pre-edit cell, not just two measured support equations,
        # must contain exactly the existing profile and no intersecting feature.
        canonical+=mass(cut(source_cell,expected_old))+mass(cut(expected_old,source_cell))
        _require(canonical<=_LIMIT,"The old meridian fails its no-edit replay or intersects another feature.",
                 CircularTransitionMismatch)
        result.append(Region(c,rect,old,target,canonical))
    _require(sum(r.canonical_error for r in result)<=_LIMIT,"Source cells exceeded the shared proof budget.",
             CircularTransitionMismatch)
    return tuple(result)


def _fuse(left,right):
    args,tools=TopTools_ListOfShape(),TopTools_ListOfShape()
    args.Append(left.wrapped)
    tools.Append(right.wrapped)
    op=BRepAlgoAPI_Fuse()
    op.SetArguments(args)
    op.SetTools(tools)
    op.SetNonDestructive(True)
    op.Build()
    _require(op.IsDone() and not op.Shape().IsNull(),"The CAD kernel could not close the restored circular corner.")
    result=Compound.cast(op.Shape())
    _require(result.is_valid and len(result.solids())==len(result.shells())==1,
             "The reconstructed corner does not form one valid closed shell.")
    return result


def build_result(shape,regions,*,cut):
    result=shape
    for r in regions:
        # Convex originals have an empty wedge, concave originals a filled one.
        result=_fuse(result,r.original) if r.corner.quadrant<0 else cut(result,r.original)
        if r.target is not None:
            result=cut(result,r.target) if r.corner.quadrant<0 else _fuse(result,r.target)
        _require(result.is_valid and len(result.solids())==len(result.shells())==1,
                 "The requested profile did not preserve one valid closed shell.")
    return result


def verify_dimensions(candidate,op,corners):
    _require(candidate.is_valid and len(candidate.solids())==len(candidate.shells())==1,
             "The final STEP is not one valid closed shell.",CircularTransitionMismatch)
    faces=list(candidate.faces())
    owners=_owners(faces)
    for c in corners:
        matched=[]
        caps=_planar_caps(faces,c.axis,c.direction,c.station)
        radius=c.support_radius
        target=c.target
        if target["kind"]=="fillet":
            radius+=c.quadrant*c.radial_direction*target["radiusMm"]
        for cap in caps:
            for w in cap.wires():
                if w.wrapped.IsSame(cap.outer_wire().wrapped)!=c.ring_outer:
                    continue
                if _circular_wire(w,c.center,c.axis,_position(cap,c.axis),radius):
                    matched.append((cap,w))
        _require(len(matched)==1,"The new circular trim was not located uniquely after STEP readback.",
                 CircularTransitionMismatch)
        face,wire=matched[0]
        if target["kind"]=="fillet":
            try:
                witness=_bind_ring(face,wire,faces,owners,op,
                                   {**c.member,"from":target,"to":{"kind":"sharp"}})
            except UnsupportedCircularTransition as exc:
                raise CircularTransitionMismatch("The serialized fillet is not the requested full toroidal transition.") from exc
            _require((witness.quadrant,witness.radial_direction)==(c.quadrant,c.radial_direction),
                     "The readback toroidal trim has a different material orientation.",CircularTransitionMismatch)
        else:
            for e in wire.edges():
                adjacent=_other(owners,e,face)
                _require(adjacent is not None and adjacent.geom_type==GeomType.CYLINDER,
                         "A blend remains at the requested sharp circle.",CircularTransitionMismatch)
                cylinder=BRepAdaptor_Surface(adjacent.wrapped).Cylinder()
                _require(_near(cylinder.Radius(),c.support_radius) and _on_axis(cylinder.Axis().Direction(),c.axis)
                         and math.dist(_surface_location(cylinder,c.axis),c.center)<_EPS
                         and abs(_radial_normal(adjacent,e,c.axis,c.center)-c.radial_direction)<_ANG,
                         "The sharp rim does not meet the two locked original supports.",CircularTransitionMismatch)


def _edit_bounds(regions):
    boxes = [r.rect.bounding_box() for r in regions]
    width = max(max(c.radial_width, c.axial_width, *map(abs, _profile_size(c.target)))
                for c in (r.corner for r in regions))
    pad = max(2., 2. * width)
    lo = [min(values) - pad for values in zip(*(b.min for b in boxes))]
    hi = [max(values) + pad for values in zip(*(b.max for b in boxes))]
    return lo, hi


def _exterior_faces(shape, lo, hi):
    _require(len(shape.solids()) == 1 and len(shape.shells()) == 1,
             "Exterior proof requires one solid with one shell.", CircularTransitionMismatch)
    faces = []
    for face in shape.faces():
        bounds = face.bounding_box()
        low, high = tuple(bounds.min), tuple(bounds.max)
        if any(b < l or a > h for a, b, l, h in zip(low, high, lo, hi)):
            faces.append((str(face.geom_type), face.area, (*face.center(), *low, *high)))
    return faces


def _face_matches(left, right):
    kind, area, coords = left
    other_kind, other_area, other_coords = right
    return (kind == other_kind
            and abs(area - other_area) <= max(.001, 1e-5 * max(abs(area), abs(other_area)))
            and all(abs(x - y) <= .001 for x, y in zip(coords, other_coords)))


def _verify_exterior(source, result, lo, hi):
    before = _exterior_faces(source, lo, hi)
    after = _exterior_faces(result, lo, hi)
    _require(before and len(before) == len(after),
             "Exterior faces are absent or their count changed.", CircularTransitionMismatch)

    # Overlapping tolerances can require reassigning an earlier match.
    matches = [[j for j, other in enumerate(after) if _face_matches(face, other)]
               for face in before]
    owner = {}

    def assign(i, seen):
        for j in matches[i]:
            if j in seen:
                continue
            seen.add(j)
            if j not in owner or assign(owner[j], seen):
                owner[j] = i
                return True
        return False

    _require(all(assign(i, set()) for i in range(len(before))),
             "Exterior face geometry changed.", CircularTransitionMismatch)
    return len(before)


def _verify_material_local_box(original, after, regions, candidate, common, cut, mass, compare):
    lo, hi = _edit_bounds(regions)
    box = Solid.make_box(*(h - l for l, h in zip(lo, hi)), plane=Plane(origin=tuple(lo)))
    local_original = common(original, box)
    local_after = common(after, box)
    report = compare(cut(local_after, local_original), cut(local_original, local_after))
    exterior_count = _verify_exterior(original, candidate, lo, hi)

    with tempfile.NamedTemporaryFile(suffix=".step", delete=False) as tmp:
        path = tmp.name
    try:
        export_step(original, path)
        orig_rt = import_step(path)
    finally:
        os.unlink(path)
    roundtrip_count = _verify_exterior(orig_rt, after, lo, hi)
    local_net = report["addedMm3"] - report["removedMm3"]
    error = abs((mass(after) - mass(orig_rt)) - local_net)
    _require(error <= max(.1, 1e-4 * max(abs(local_net), 1.)),
             "STEP roundtrip mass balance failed.", CircularTransitionMismatch)
    return {**report, "verification": "local-edit-box-and-noop-roundtrip-exterior",
            "unchangedExteriorFaces": exterior_count, "roundtripExteriorFaces": roundtrip_count,
            "roundtripMassBalanceErrorMm3": error, "localEditBoxMm": [lo, hi]}


def verify_material(original,after,regions,mark,*,cut,mass,common=None,candidate=None,inconclusive_exc=()):
    expected_add,expected_remove=[],[]
    for region in regions:
        old,new=region.original,region.target
        former_only=cut(old,new) if new is not None else old
        latter_only=cut(new,old) if new is not None else None
        add,remove=(former_only,latter_only) if region.corner.quadrant<0 else (latter_only,former_only)
        expected_add.extend(add.solids() if add is not None else [])
        expected_remove.extend(remove.solids() if remove is not None else [])

    def compare(actual_add, actual_remove):
        return _compare_material(actual_add, actual_remove, expected_add, expected_remove,
                                 regions, mark, cut, mass)

    fallback_errors = ()
    if common is not None and candidate is not None and inconclusive_exc:
        fallback_errors = inconclusive_exc
    mark("circular_transition_directed_addition")
    try:
        actual_add=cut(after,original)
        mark("circular_transition_directed_removal")
        actual_remove=cut(original,after)
    except fallback_errors:
        return _verify_material_local_box(original, after, regions, candidate, common, cut, mass, compare)
    return compare(actual_add, actual_remove)


def _fuzzy_cut(left, right, fuzzy=1e-5):
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut

    args, tools = TopTools_ListOfShape(), TopTools_ListOfShape()
    args.Append(left.wrapped)
    tools.Append(right.wrapped)
    op = BRepAlgoAPI_Cut()
    op.SetArguments(args)
    op.SetTools(tools)
    op.SetNonDestructive(True)
    op.SetFuzzyValue(fuzzy)
    op.Build()
    _require(op.IsDone() and not op.Shape().IsNull(),
             "Fuzzy verification cut did not yield a shape.", CircularTransitionMismatch)
    result = Compound.cast(op.Shape())
    _require(result.is_valid,
             "Fuzzy verification cut yielded invalid geometry.", CircularTransitionMismatch)
    return result


def _compare_material(actual_add, actual_remove, expected_add, expected_remove, regions, mark, cut, mass):
    mark("circular_transition_relative_material")
    source_error=sum(r.canonical_error for r in regions)
    total=source_error
    added,removed=mass(actual_add),mass(actual_remove)
    report={}
    for name,actual,expected in (("addition",actual_add,expected_add),("removal",actual_remove,expected_remove)):
        if expected:
            reference=Compound(expected)
            extra,missing=mass(cut(actual,reference)),mass(cut(reference,actual))
            nominal=mass(reference)
            closure=abs(mass(actual)-(nominal+extra-missing))
            if closure>_LIMIT:
                # Retry solely when exact OCCT cut dropped a coincident solid
                # and contradicted the closed volume balance.
                f_extra=mass(_fuzzy_cut(actual,reference))
                f_missing=mass(_fuzzy_cut(reference,actual))
                f_closure=abs(mass(actual)-(nominal+f_extra-f_missing))
                if f_closure<closure:
                    extra,missing,closure=f_extra,f_missing,f_closure
        else:
            extra,missing,nominal=mass(actual),0.,0.
            closure=abs(mass(actual)-(nominal+extra-missing))
        report[name]={"actualMm3":mass(actual),"expectedMm3":nominal,"extraMm3":extra,
                      "missingMm3":missing,"closureErrorMm3":closure}
        total+=extra+missing+closure
    _require(math.isfinite(total) and total<=_LIMIT and added+removed>_LIMIT,
             "The STEP change exceeded the scoped circular transition material budget.",
             CircularTransitionMismatch)
    return {**report,"addedMm3":added,"removedMm3":removed,"sourceCellErrorMm3":source_error,
            "outsideMm3":report["addition"]["extraMm3"]+report["removal"]["extraMm3"],
            "totalErrorMm3":total,"strictLimitMm3":_LIMIT}
