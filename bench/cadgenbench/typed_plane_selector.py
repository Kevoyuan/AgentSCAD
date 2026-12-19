"""Measured axial planar-cap selection, compiled to the existing native operator."""
import math
from typed_bore_selector import AXES, EPS, SelectorConflict, number, positive

KIND="selectPlanarFace"
VERSION="axis-planar-cap-selector/1"


def catalogue(shape):
    from edit import axis_planar_faces
    return [dict(entry,boundsMm=[list(face.bounding_box().min),list(face.bounding_box().max)])
            for face,entry in axis_planar_faces(shape) if entry["wireCount"]==1]


def same_plane(a,b):
    return (a["axis"]==b["axis"] and a["direction"]==b["direction"]
            and math.dist(a["centerMm"],b["centerMm"])<EPS
            and math.isclose(a["areaMm2"],b["areaMm2"],rel_tol=1e-8,abs_tol=EPS)
            and all(math.dist(x,y)<EPS for x,y in zip(a["boundsMm"],b["boundsMm"])))


def compile_target(f,mutation):
    return dict(kind="extendPlanarFace",axis=f["axis"],direction=f["direction"],
                expectedCenterMm=f["centerMm"],expectedAreaMm2=f["areaMm2"],
                distanceMm=mutation["distanceMm"])


def moved_face(f,mutation):
    i=AXES.index(f["axis"]);delta=f["direction"]*mutation["distanceMm"]
    target=dict(f,centerMm=list(f["centerMm"]),boundsMm=[list(p) for p in f["boundsMm"]])
    target["centerMm"][i]+=delta
    for p in target["boundsMm"]:p[i]+=delta
    return target


def affected_bounds(f,mutation):
    moved=moved_face(f,mutation)
    return [(min(a,c),max(b,d)) for a,b,c,d in zip(*f["boundsMm"],*moved["boundsMm"])]


def bind_set(shape,operation,expected_count=1):
    def require(ok,message):
        if not ok:raise SelectorConflict("INVALID_SELECTOR",message,complete=False)
    require(isinstance(operation,dict) and set(operation)=={"kind","selector","mutation"}
            and operation["kind"]==KIND,"Choose a typed planar cap selector.")
    s,m=operation["selector"],operation["mutation"]
    require(isinstance(s,dict) and {"axis","direction"}<=set(s)<=
            {"axis","direction","coordinateMm","areaMm2","rank"}
            and s["axis"] in AXES and type(s["direction"]) is int and s["direction"] in (-1,1),
            "Use a signed native X/Y/Z face normal.")
    coords=s.get("coordinateMm",{})
    require(isinstance(coords,dict) and ("coordinateMm" not in s or bool(coords))
            and set(coords)<=set(AXES) and all(number(v) for v in coords.values()),
            "Use finite measured native face coordinates.")
    require("areaMm2" not in s or (number(s["areaMm2"],1e10) and s["areaMm2"]>0),
            "Use positive measured face area.")
    rank=s.get("rank")
    require("rank" not in s or (isinstance(rank,dict) and set(rank)=={"by","order"}
            and rank["by"] in (*AXES,"area") and rank["order"] in ("min","max")),
            "Rank by native coordinate or area.")
    require(isinstance(m,dict) and set(m)=={"kind","distanceMm"} and m["kind"]=="extend"
            and positive(m["distanceMm"]) and m["distanceMm"]>EPS,
            "Choose a positive outward extension.")
    require(type(expected_count) is int and 1<=expected_count<=8,"Specify an exact count of one to eight.")
    inventory=catalogue(shape)
    hits=[f for f in inventory if f["axis"]==s["axis"] and f["direction"]==s["direction"]
          and all(abs(f["centerMm"][AXES.index(k)]-v)<EPS for k,v in coords.items())
          and ("areaMm2" not in s or abs(f["areaMm2"]-s["areaMm2"])<EPS)]
    filtered=len(hits)
    if not hits:raise SelectorConflict("NO_MATCH","No eligible single-wire axial planar cap matches.",inventory)
    if rank:
        key=rank["by"]
        val=lambda f:f["areaMm2"] if key=="area" else f["centerMm"][AXES.index(key)]
        extreme=(min if rank["order"]=="min" else max)(val(f) for f in hits)
        hits=[f for f in hits if abs(val(f)-extreme)<EPS]
    if len(hits)!=expected_count:
        raise SelectorConflict("NON_UNIQUE_TARGET",f"Expected {expected_count} planar cap(s), found {len(hits)}.",hits)
    # The existing executor binds by center and area on the whole axial face
    # catalogue (including faces with inner wires). Check that same signature.
    from edit import find_planar_face
    for f in hits:
        try:find_planar_face(shape,f["axis"],f["direction"],f["centerMm"],f["areaMm2"])
        except ValueError as exc:raise SelectorConflict("NON_UNIQUE_TARGET",str(exc),hits) from exc
    hits.sort(key=lambda f:(f["centerMm"],f["areaMm2"]))
    return [compile_target(f,m) for f in hits],{
        "version":VERSION,"scope":"single-wire-axis-aligned-planar-faces",
        "eligibleCount":len(inventory),"filteredCount":filtered,"candidates":hits}


def bind(shape,features,operation):
    plans,evidence=bind_set(shape,operation)
    return plans[0],evidence
