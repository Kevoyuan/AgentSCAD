"""Source-bound shortening of free annular terminals to an inner shell datum.

The three kinds of evidence are separate: actual annular end, two coaxial
cylindrical walls, and an outer root fillet joined to the same inward shell
plane. Never infer the inner datum from the global bounding box or the opposite
end of a through bore. Material freestandingness is proved by the caller over
the full requested removal and a short retained guard.
"""
from collections import Counter, defaultdict
import math
import re

from build123d import GeomType, Vector
from step_graft import (UnsupportedStepGraft, _edge, _edges, _entities, _ENTITY, _kind,
                        _point, _refs, _SENSE, _shell, _vector)
from terminal_shorten import UnsupportedTerminal, _motion_coordinates, _require

_COUNTS={"one":1,"two":2,"three":3,"four":4}
_AXES="XYZ"
_EPS=1e-6
_MATCH=1e-4
_REQUEST=re.compile(
    r"inside the shell of the part, there are (one|two|three|four|[1-8]) freestanding bosses "
    r"not attached to the walls of the part, visible when viewing the part in the ([+-])([xyz]) "
    r"direction\. shorten these bosses so that they are ((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+))\s*mm "
    r"from base \(the inner surface of the part shell\) to end\.?"
)


def request_for(text):
    m=_REQUEST.fullmatch(" ".join(text.lower().split()))
    if not m:
        return None
    count, direction, axis, span=m.groups()
    height=float(span)
    _require(math.isfinite(height) and 1e-4<height<=100000,"Invalid freestanding boss height")
    return axis.upper(),(-1 if direction=="+" else 1),_COUNTS[count] if count in _COUNTS else int(count),height


def _surface(table,f):
    return _refs(table[f])[-1]


def _frame(table,s):
    frame,=_refs(table[s])
    p,n,u=_refs(table[frame])
    origin,axis,radial=(_vector(table[v]) for v in (p,n,u))
    _require(abs(axis.length-1)<_EPS and abs(radial.length-1)<_EPS and abs(axis.dot(radial))<_EPS,
             "Unexpected analytic boss coordinate frame")
    return p,origin,axis,radial


def _radius(table,s):
    return float(table[s].rsplit(",",1)[-1][:-1])


def _trace_circle(table,k):
    if _kind(table[k]) in {"SURFACE_CURVE","SEAM_CURVE"}:
        k=_refs(table[k])[0]
    if _kind(table[k])!="CIRCLE":
        return None
    _,c,n,_=_frame(table,k)
    return c,n,_radius(table,k)


def _circle_wire(wire,i,level):
    es=wire.edges()
    if not es or any(e.geom_type!=GeomType.CIRCLE for e in es):
        return None
    radius=es[0].radius
    center=tuple(es[0].arc_center)
    if abs(center[i]-level)>=_EPS or abs(sum(x.length for x in es)-math.tau*radius)>=_MATCH:
        return None
    if all(abs(e.radius-radius)<_EPS and math.dist(tuple(e.arc_center),center)<_EPS for e in es):
        return center,radius
    return None


def _native_annuli(shape,i,sign):
    result=[]
    for f in shape.faces().filter_by(GeomType.PLANE):
        n=tuple(f.normal_at())[i]
        c=list(f.center())
        if len(f.wires())!=2 or abs(n-sign)>=_EPS:
            continue
        loops=[_circle_wire(w,i,c[i]) for w in f.wires()]
        if any(a is None for a in loops):
            continue
        (a,ri),(b,ro)=sorted(loops,key=lambda v:v[1])
        if math.dist(a,b)<_EPS and math.dist(a,c)<_EPS and ro-ri>_EPS and math.isclose(
          f.area,math.pi*(ro*ro-ri*ri),rel_tol=1e-8,abs_tol=_MATCH):
            result.append((c,ri,ro,f.area))
    return result


def _axial_tuple(v,i):
    return tuple(x if j!=i else 0. for j,x in enumerate(v))


def _matching_circle(table,k,target,i,r=None):
    item=_trace_circle(table,k)
    if item is None:
        return False
    c,n,rr=item
    return (math.dist(tuple(c),target[0])<_EPS and abs(abs(tuple(n)[i])-1)<_EPS
            and (min(abs(rr-target[1]),abs(rr-target[2]))<_EPS if r is None else abs(rr-r)<_EPS))


def _qualify(table,items,adj,f,target,i,sign,height):
    surface=lambda k:_surface(table,k)
    center,ri,ro,area=target
    level=center[i]
    supporters=set().union(*(adj[e]-{f} for e,_,_,_ in items[f]))
    _require(len(supporters)==2,"Annular radial profile needs two proven opposing cylindrical walls")
    pair={}
    for wall in supporters:
        surf=surface(wall)
        _require(_kind(table[surf])=="CYLINDRICAL_SURFACE","Terminal annulus does not attach to two cylindrical walls")
        _,c,n,_=_frame(table,surf)
        radius=_radius(table,surf)
        orientation=_SENSE.search(table[wall])
        _require(abs(abs(tuple(n)[i])-1)<_EPS and math.dist(_axial_tuple(c,i),_axial_tuple(center,i))<_EPS
                 and orientation is not None,"Terminal wall is not a coaxial analytic surface")
        if abs(radius-ri)<_EPS and orientation[1]=="F":
            pair["inner"]=wall
        elif abs(radius-ro)<_EPS and orientation[1]=="T":
            pair["outer"]=wall
    _require(len(pair)==2,"No unique inward and outward cylindrical wall pair")
    roots=set()
    outer=pair["outer"]
    for e,_,_,_ in items[outer]:
        for transition in adj[e]-supporters-{f}:
            torus=surface(transition)
            if _kind(table[torus])!="TOROIDAL_SURFACE":
                continue
            _,c,n,_=_frame(table,torus)
            major,minor=table[torus].rsplit(",",2)[1:]
            r0,r1=float(major),float(minor[:-1])
            if (abs(abs(tuple(n)[i])-1)>=_EPS or math.dist(_axial_tuple(c,i),_axial_tuple(center,i))>=_EPS
                or r1<=_EPS or abs(ro+r1-r0)>=_MATCH or (level-tuple(c)[i])*sign<=_EPS):
                continue
            for g,_,_,_ in items[transition]:
                for root in adj[g]-{transition,outer}:
                    cap=surface(root)
                    if _kind(table[cap])!="PLANE":
                        continue
                    _,c0,n0,_=_frame(table,cap)
                    sense=_SENSE.search(table[root])
                    oriented=tuple(n0)[i]*(1 if sense and sense[1]=="T" else -1)
                    if abs(oriented-sign)<_EPS and abs(tuple(c0)[i]-(tuple(c)[i]-sign*r1))<_MATCH:
                        roots.add((root,tuple(c0)[i]))
    _require(len(roots)==1,"No unique inward shell datum connected via the coaxial outer root fillet")
    root,base=roots.pop()
    current=sign*(level-base)
    requested_end=base+sign*height
    _require(current-height>_MATCH,"Requested height does not strictly shorten the free terminal")
    axes=[tuple(_point(table,v))[i] for wall in supporters for _,a,b,_ in items[wall] for v in (a,b)]
    low=[u-ro-.125 for u in center]
    high=[u+ro+.125 for u in center]
    low[i],high[i]=min(axes)-.125,max(axes)+.125
    return {"centerMm":center,"areaMm2":area,"innerRadiusMm":ri,"outerRadiusMm":ro,
            "sourceEndMm":level,"targetEndMm":requested_end,"innerBaseMm":base,
            "oldHeightMm":current,"targetHeightMm":height,"boxMm":[low,high],
            "moving":{f},"joining":supporters,"datumFace":root}


def write_candidate(source,shape,request,output):
    try:
        axis,sign,count,height=request
        i=_AXES.index(axis)
        source_bytes=source.read_bytes()
        _require(len(source_bytes)<=16_000_000,"Freestanding boss STEP exceeds the bounded parser budget")
        data=source_bytes.decode("ascii")
        tab=_entities(data)
        _,fs=_shell(tab)
        _require(0<len(fs)<=4000,"Exceeds the bounded shell face count")
        items,adj,occ={},defaultdict(set),Counter()
        for f in fs:
            items[f]=tuple(_edge(tab,o) for o in _edges(tab,f))
            for e,_,_,_ in items[f]:
                adj[e].add(f)
                occ[e]+=1
        annuli=_native_annuli(shape,i,sign)
        plans=[]
        for f in fs:
            surf=_surface(tab,f)
            if _kind(tab[surf])!="PLANE" or len(_refs(tab[f]))!=3:
                continue
            a,plane,n,_=_frame(tab,surf)
            sense=_SENSE.search(tab[f])
            if sense is None or abs(tuple(n)[i]*(1 if sense[1]=="T" else -1)-sign)>=_EPS:
                continue
            hits=[t for t in annuli if all(_matching_circle(tab,k,t,i) for _,_,_,k in items[f])]
            if not hits:
                continue
            _require(len(hits)==1,"Raw annular cap does not uniquely match measured geometry")
            try:
                plans.append(_qualify(tab,items,adj,f,hits[0],i,sign,height))
            except UnsupportedTerminal:
                # Not every annulus is a freestanding terminal. Only qualified
                # roots can satisfy the exact requested count.
                continue
        _require(len(plans)==count and len({p["datumFace"] for p in plans})==1,
                 "The requested annular termini do not uniquely bind to a shared inner shell datum")
        updates={}
        def motion_frame(entity):
            p,_,n,u=_frame(tab,entity)
            return p,n,u
        plans.sort(key=lambda t:t["centerMm"])
        for t in plans:
            d=t["targetEndMm"]-t["sourceEndMm"]
            move=Vector(*(d if j==i else 0 for j in range(3)))
            fixed=_motion_coordinates(tab,items,adj,t["moving"],t["joining"],
                lambda f:_surface(tab,f),motion_frame,i,move,allow_periodic=True,occurrences=occ,
                allow_linear_spline_rail=True)
            _require(not (updates.keys() & fixed.keys()),"Two annular termini share edited source coordinates")
            updates.update(fixed)
        def replace(m):
            k=int(m[1])
            return f"#{k} = {updates.pop(k)};" if k in updates else m[0]
        candidate=_ENTITY.sub(replace,data)
        _require(not updates,"Could not bind every changed coordinate")
        output.write_text(candidate,encoding="ascii")
        return [{k:u for k,u in t.items() if k not in {"moving","joining","datumFace"}} for t in plans]
    except UnsupportedTerminal:
        raise
    except (UnsupportedStepGraft,ArithmeticError,UnicodeError,KeyError,IndexError,ValueError,TypeError) as exc:
        raise UnsupportedTerminal("The annular post support is not provably editable") from exc
