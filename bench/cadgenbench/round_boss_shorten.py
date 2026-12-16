"""Finite raw STEP support for isolated circular terminals with a toroidal top.

Bind +Z circular planar tips, complete coaxial outer walls and their analytic
roundovers. Coordinate rewriting is shared with the hex terminal operator.
The caller independently proves the prismatic bridge, preserved torus/cap and
both directions of material change inside the bounded edit boxes.
"""
from collections import Counter, defaultdict
from pathlib import Path
import math
import re

from build123d import GeomType, Vector
from step_graft import (UnsupportedStepGraft, _edge, _edges, _entities, _ENTITY, _kind,
                        _point, _refs, _SENSE, _shell, _vector)
from terminal_shorten import UnsupportedTerminal, _motion_coordinates, _require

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
        super().__init__("The rounded bosses have coaxial interior pockets. Should the interior ceilings "
                         "stay fixed, or move with the tops to preserve roof thickness?")


def distance_for(text):
    m = _REQUEST.fullmatch(" ".join(text.lower().split()))
    if not m:
        return None
    d = float(m[1])
    _require(math.isfinite(d) and 1e-4 < d <= 100000, "Invalid boss shortening distance")
    return d


def _native_disks(shape):
    result = []
    for face in shape.faces().filter_by(GeomType.PLANE):
        n = tuple(face.normal_at())
        if len(face.wires()) != 1 or n[2] < 1-_EPS:
            continue
        c = tuple(face.center())
        edges = face.outer_wire().edges()
        if not edges or any(e.geom_type != GeomType.CIRCLE for e in edges):
            continue
        r = edges[0].radius
        if (all(abs(e.radius-r) < _EPS and math.dist(tuple(e.arc_center),c) < _EPS for e in edges)
                and abs(sum(e.length for e in edges)-math.tau*r) < _MATCH
                and math.isclose(face.area, math.pi*r*r, rel_tol=1e-8, abs_tol=_MATCH)):
            result.append((c,r,face.area))
    return result


def _surface(table, f):
    return _refs(table[f])[-1]


def _placement(table, entity):
    frame, = _refs(table[entity])
    p, axis, radial = _refs(table[frame])
    c, n, u = (_vector(table[v]) for v in (p, axis, radial))
    _require(abs(n.length-1) < _EPS and abs(u.length-1) < _EPS and abs(n.dot(u)) < _EPS,
             "Terminal analytic support has an invalid coordinate frame")
    return c, n, u


def _radius(table, entity):
    return float(table[entity].rsplit(",",1)[-1][:-1])


def _torus_radii(table, entity):
    major, minor = table[entity].rsplit(",",2)[1:]
    return float(major), float(minor[:-1])


def _same_circle(table, key, center, radius, level):
    if _kind(table[key]) in {"SURFACE_CURVE","SEAM_CURVE"}:
        key = _refs(table[key])[0]
    if _kind(table[key]) != "CIRCLE":
        return False
    c,n,_ = _placement(table,key)
    return abs(abs(n.Z)-1) < _EPS and abs(c.Z-level) < _EPS and math.dist(tuple(c)[:2],center[:2]) < _EPS and abs(_radius(table,key)-radius) < _EPS


def _validate_raw_patch(table, f, frame, items, adj, distance, features):
    c, cap_radius, area = frame
    surface=lambda face:_surface(table,face)
    position=lambda entity:_placement(table,entity)
    seed=surface(f)
    origin,n,_=position(seed)
    sense=_SENSE.search(table[f])
    _require(sense is not None and n.Z*(1 if sense[1]=="T" else -1)>1-_EPS
             and abs(origin.Z-c[2])<_EPS,"Source circular cap is not the measured top-facing plane")
    _require(all(_same_circle(table,k,c,cap_radius,c[2]) for _,_,_,k in items[f]),
             "Source cap does not have the measured exact circular rim")
    fillets=set().union(*(adj[e]-{f} for e,_,_,_ in items[f]))
    _require(0<len(fillets)<=4 and all(_kind(table[surface(k)])=="TOROIDAL_SURFACE" for k in fillets),
             "No uniquely connected toroidal top blend")
    minor=None
    for face in fillets:
        a, n, _=position(surface(face))
        r0, r1=_torus_radii(table,surface(face))
        _require(abs(abs(n.Z)-1)<_EPS and math.dist(tuple(a)[:2],c[:2])<_EPS
                 and abs(r0-cap_radius)<_EPS and r1>_EPS and abs(a.Z-(c[2]-r1))<_EPS,
                 "Top blend is not one coaxial analytic roundover")
        if minor is None:
            minor=r1
        _require(abs(r1-minor)<_EPS,"Top blend radii differ")
    moving={f}|fillets
    wall=set().union(*(adj[e]-moving for face in moving for e,_,_,_ in items[face]))
    _require(0<len(wall)<=4 and all(_kind(table[surface(k)])=="CYLINDRICAL_SURFACE" for k in wall),
             "Top blend has no isolated coaxial straight wall")
    joins=[]
    radius=cap_radius+minor
    seam=c[2]-minor
    for face in wall:
        k=surface(face)
        a,n,_=position(k)
        sense=_SENSE.search(table[face])
        _require(sense is not None and sense[1]=="T" and abs(abs(n.Z)-1)<_EPS
                 and math.dist(tuple(a)[:2],c[:2])<_EPS and abs(_radius(table,k)-radius)<_EPS,
                 "Attached straight wall is not the outer support of the same boss")
        stations=[_point(table,v).Z for _,v1,v2,_ in items[face] for v in (v1,v2)]
        _require(abs(max(stations)-seam)<_EPS,"Wall does not end at the measured toroidal seam")
        joins.append(min(stations))
    base=min(joins)
    _require(max(joins)-base<_EPS,"The boss wall has no common unbroken axial base")
    candidates=[t for t in features if t["axis"]=="Z" and t["kind"]=="boss"
                and math.dist(t["center"][:2],c[:2])<_EPS and abs(t["diameter"]/2-radius)<_EPS
                and abs(t["start"]-base)<_MATCH and abs(t["end"]-seam)<_MATCH]
    _require(len(candidates)==1,"No measured full cylindrical exterior matches the raw rim")
    span=seam-base-distance
    _require(span>4*_MATCH,"No full prismatic bridge is long enough to keep the roundover")
    q=seam-span/2
    p=q-distance
    pockets=[t for t in features if t["axis"]=="Z" and t["inside"]
             and math.dist(t["center"][:2],c[:2])<_EPS and t["diameter"]/2<radius-_EPS
             and t["end"]>p+_EPS and t["start"]<c[2]-_EPS]
    low=(c[0]-radius-.125,c[1]-radius-.125,base-.125)
    high=(c[0]+radius+.125,c[1]+radius+.125,c[2]+.125)
    return {"centerMm":list(c),"areaMm2":area,"sourcePositionMm":c[2],
            "targetPositionMm":c[2]-distance,"terminalRadiusMm":minor,
            "outerRadiusMm":radius,"sourceBridgeMm":[p,q],"boxMm":[low,high],
            "interiorPocketEvidence":pockets,"moving":moving,"joining":wall}


def _prepare(source,shape,distance,features):
    src=source.read_bytes()
    _require(len(src)<=16_000_000,"Rounded terminal source exceeds bounded parser budget")
    raw=src.decode("ascii")
    table=_entities(raw)
    _,fs=_shell(table)
    _require(0<len(fs)<=4000,"Too many shell faces for bounded round terminal binding")
    items={}
    adj=defaultdict(set)
    occurrences=Counter()
    for f in fs:
        items[f]=tuple(_edge(table,o) for o in _edges(table,f))
        for e,_,_,_ in items[f]:
            adj[e].add(f)
            occurrences[e]+=1
    disks=_native_disks(shape)
    patches=[]
    for f in fs:
        if _kind(table[_surface(table,f)])!="PLANE":
            continue
        neighbors=set().union(*(adj[e]-{f} for e,_,_,_ in items[f]))
        if not neighbors or any(_kind(table[_surface(table,j)])!="TOROIDAL_SURFACE" for j in neighbors):
            continue
        matches=[disk for disk in disks if all(_same_circle(table,k,disk[0],disk[1],disk[0][2])
                                               for _,_,_,k in items[f])]
        if not matches:
            continue
        _require(len(matches)==1,"A toroidal cap cannot be uniquely registered to its native disk")
        patches.append(_validate_raw_patch(table,f,matches[0],items,adj,distance,features))
    _require(0<len(patches)<=8,"Expected one to eight independently bound top-rounded cylindrical bosses")
    patches.sort(key=lambda hit:hit["centerMm"])
    hollow=[{k:v for k,v in patch.items() if k not in {"moving","joining"}} for patch in patches
            if patch["interiorPocketEvidence"]]
    if hollow:
        raise HollowRoundBoss(hollow)
    return raw,table,items,adj,occurrences,patches


def write_candidate(source,shape,caps,output):
    """Write all scoped solid rounded boss edits atomically; still unverified."""
    distance, features=caps
    try:
        raw,table,items,adj,occurrences,patches=_prepare(source,shape,distance,features)
        updates={}
        def motion_frame(entity):
            placement, = _refs(table[entity])
            origin = _refs(table[placement])[0]
            _, n, u = _placement(table, entity)
            return origin,n,u
        for patch in patches:
            rendered=_motion_coordinates(
                table,items,adj,patch["moving"],patch["joining"],lambda f:_surface(table,f),
                motion_frame,2,Vector(0,0,-distance),
                allow_periodic=True,occurrences=occurrences,
            )
            _require(not (updates.keys() & rendered.keys()),"Rounded bosses share source coordinate ownership")
            updates.update(rendered)
        def replace(m):
            k=int(m[1])
            return f"#{k} = {updates.pop(k)};" if k in updates else m[0]
        candidate=_ENTITY.sub(replace,raw)
        _require(not updates,"Could not bind each changed terminal record")
        output.write_text(candidate,encoding="ascii")
        return [{k:v for k,v in patch.items() if k not in {"moving","joining","interiorPocketEvidence"}}
                for patch in patches]
    except UnsupportedTerminal:
        raise
    except (UnsupportedStepGraft,ArithmeticError,UnicodeError,KeyError,IndexError,ValueError,TypeError) as exc:
        raise UnsupportedTerminal("The rounded cylindrical boss support is not provably editable") from exc
