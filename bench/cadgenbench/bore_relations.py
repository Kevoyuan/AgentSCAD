"""Read-only, source-native bore-stage and opening relationships.

An axis family is not a continuous bore. Consecutive stages join only through
a complete shared topological circular rim or through the two complete rims
of one correctly oriented planar annular shoulder. Circular rim, face sense,
and wire role are observed from the original B-Rep. A diameter, bounding box,
coincident coordinate, visible recess or coincident axis alone is not evidence.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass
from itertools import islice
import math

from build123d import GeomType
from cylinder_support import cylinder_support
from OCP.TopAbs import TopAbs_EDGE
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape

_AXES = "XYZ"
_EPS = 1e-4
_AXIS_TOL = 1e-9
_MAX_FEATURES = 512
_MAX_FACES = 4096
_MAX_EDGES = 32768
_MAX_WALL_PATCHES = 32
_MAX_RIM_ARCS = 32
_MAX_EDGE_FACE_COUNT = 64
_MAX_JOINTS = 1024
_MAX_ABS_MM = 1e9


@dataclass(frozen=True)
class Stage:
    feature_id: int
    axis: int
    center: tuple
    start: float
    end: float
    radius: float
    profile: str
    native_faces: tuple = ()

    def station(self, side):
        return self.start if side < 0 else self.end

    def cap_center(self, side):
        return tuple(self.station(side) if i == self.axis else x for i,x in enumerate(self.center))


@dataclass(frozen=True)
class Rim:
    stage: Stage
    side: int
    edge_ids: frozenset
    adjacent_planar_faces: tuple


def _feature_stage(raw, feature_id):
    axis=raw.get("axis")
    c=raw.get("center")
    inside=raw.get("inside")
    if (axis not in tuple(_AXES) or not isinstance(c,(list,tuple)) or len(c)!=3
            or (inside is not True and inside is not None)):
        return None
    start,end,diameter=(raw.get(k) for k in ("start","end","diameter"))
    if not all(type(v) in (float,int) and -_MAX_ABS_MM <= v <= _MAX_ABS_MM and math.isfinite(v)
               for v in [*c,start,end,diameter]):
        return None
    i=_AXES.index(axis)
    if diameter<=2*_EPS or end-start<=_EPS or abs(c[i])>=_EPS:
        return None
    profile=("regularFaceted" if "facets" in raw else
             "analyticCylinder" if raw.get("kind")=="bore" else "interruptedCylinder")
    return Stage(feature_id,i,tuple(float(v) if j!=i else 0. for j,v in enumerate(c)),
                 float(start),float(end),float(diameter)/2.,profile)


def _records(features):
    records=list(islice(features,_MAX_FEATURES+1))
    seen=len(records)>_MAX_FEATURES
    rows=[]
    bad=0
    for i,raw in enumerate(records[:_MAX_FEATURES]):
        if not isinstance(raw,dict):
            bad+=1
            continue
        if raw.get("kind")!="bore" and raw.get("inside") is not True:
            continue
        feature_id=raw.get("id",i)
        if type(feature_id) is not int or not 0<=feature_id<=2147483647:
            bad+=1
            continue
        stage=_feature_stage(raw,feature_id)
        if stage is None:
            bad+=1
        rows.append((feature_id,stage))
    counts=Counter(k for k,_ in rows)
    stages={k:v for k,v in rows if v is not None and counts[k]==1}
    unknown={k for k,_ in rows if k not in stages}
    return stages,unknown,bad,seen


def _native_cylinders(faces, want):
    by_axis=defaultdict(list)
    for s in want:
        if s.profile!="regularFaceted":
            by_axis[s.axis].append(s)
    owners=defaultdict(list)
    unsupported_oblique,unrepresented,ambiguous=0,0,0
    for i,face in enumerate(faces):
        if face.geom_type!=GeomType.CYLINDER:
            continue
        direction,radius=cylinder_support(face)
        if (face.position_at(.5,.5)-direction.position).dot(face.normal_at())>=0:
            continue
        d=tuple(direction.direction)
        ax=max(range(3),key=lambda j:abs(d[j]))
        if abs(abs(d[ax])-1)>_AXIS_TOL:
            unsupported_oblique+=1
            continue
        c=tuple(x if j!=ax else 0. for j,x in enumerate(direction.position))
        b=face.bounding_box()
        lo,hi=tuple(b.min)[ax],tuple(b.max)[ax]
        hits=[q.feature_id for q in by_axis[ax] if math.dist(c,q.center)<_EPS
              and abs(q.start-lo)<_EPS and abs(q.end-hi)<_EPS and abs(q.radius-radius)<_EPS]
        if len(hits)==1:
            owners[hits[0]].append(i)
        elif hits:
            ambiguous+=1
        else:
            unrepresented+=1
    return owners,unsupported_oblique,unrepresented,ambiguous


def _edge_index(shape,faces):
    edges=TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape.wrapped,TopAbs_EDGE,edges)
    if edges.Extent()>_MAX_EDGES:
        return None
    by_id,face_edges,face_owners={},[],defaultdict(set)
    max_owner=0
    for i,f in enumerate(faces):
        ids=set()
        for edge in f.edges():
            k=edges.FindIndex(edge.wrapped)
            if k<=0:
                return None
            ids.add(k)
            by_id.setdefault(k,edge)
            face_owners[k].add(i)
            max_owner=max(max_owner,len(face_owners[k]))
        face_edges.append(ids)
    if max_owner>_MAX_EDGE_FACE_COUNT:
        return None
    return edges,by_id,face_edges,face_owners


def _angle(point, center, i):
    p=tuple(point)
    a,b=(j for j in range(3) if j!=i)
    return math.atan2(p[b]-center[b],p[a]-center[a])%math.tau


def _circular_intervals(edge, center, axis, radius):
    """Compute angular coverage from exact circle support and analytic arc length.

    The midpoint only resolves the orientation of a known circular arc. It is
    not a fit to arbitrary geometry or a sampled test for material continuity.
    """
    if edge.geom_type!=GeomType.CIRCLE or abs(edge.radius-radius)>=_EPS:
        return None
    if math.dist(tuple(edge.arc_center),center)>=_EPS:
        return None
    n=edge.geom_adaptor().Circle().Axis().Direction()
    if abs(abs((n.X(),n.Y(),n.Z())[axis])-1)>_AXIS_TOL:
        return None
    domain=edge.length/radius
    tol=_EPS/radius
    if not math.isfinite(domain) or domain<=tol or domain>math.tau+tol:
        return None
    first,middle,last=[edge.position_at(t) for t in (0.,.5,1.)]
    if any(abs(tuple(v)[axis]-center[axis])>=_EPS
           or abs(math.dist(tuple(v),center)-radius)>=_EPS for v in (first,middle,last)):
        return None
    start,half,end=(_angle(p,center,axis) for p in (first,middle,last))
    if abs(domain-math.tau)<=tol:
        if math.dist(tuple(first),tuple(last))>=_EPS:
            return None
        return [(0.,math.tau)]
    # For arc sweep below 2π the parametric midpoint distinguishes the two
    # directions even in the semicircle and seam-crossing cases.
    forwards=abs(math.remainder(half-start-domain/2,math.tau))<=tol
    backwards=abs(math.remainder(half-start+domain/2,math.tau))<=tol
    if forwards==backwards:
        return None
    sign=1 if forwards else -1
    if abs(math.remainder(end-start-sign*domain,math.tau))>tol:
        return None
    lo=start if forwards else end
    hi=lo+domain
    if hi<=math.tau+tol:
        return [(lo,min(hi,math.tau))]
    return [(lo,math.tau),(0.,hi-math.tau)]


def _complete_rim(ids, by_id, center, axis, radius):
    if not ids or len(ids)>_MAX_RIM_ARCS:
        return False
    intervals=[]
    for key in ids:
        covered=_circular_intervals(by_id[key],center,axis,radius)
        if covered is None:
            return False
        intervals.extend(covered)
    target=math.tau
    tol=_EPS/radius
    end=0.
    for a,b in sorted(intervals):
        if abs(a-end)>tol:
            # Positive gaps and negative overlaps both invalidate the full rim.
            return False
        end=b
    return abs(end-target)<=tol and abs(sum(b-a for a,b in intervals)-target)<=tol


def _rims(stages, indexed, faces):
    _,by_id,face_edges,face_owners=indexed
    result={}
    for s in stages.values():
        native=set().union(*(face_edges[i] for i in s.native_faces))
        for side in (-1,1):
            center=s.cap_center(side)
            ids=frozenset(e for e in native if by_id[e].geom_type==GeomType.CIRCLE
                          and math.dist(tuple(by_id[e].arc_center),center)<_EPS
                          and abs(by_id[e].radius-s.radius)<_EPS)
            if not ids or any(len(face_owners[e])!=2 for e in ids):
                continue
            if not _complete_rim(ids,by_id,center,s.axis,s.radius):
                continue
            common=set.intersection(*(face_owners[e] for e in ids))-set(s.native_faces)
            face_ids=tuple(sorted(i for i in common if faces[i].geom_type==GeomType.PLANE))
            result[s.feature_id,side]=Rim(s,side,ids,face_ids)
    return result


def _face_wires(face,index):
    outer=face.outer_wire()
    rings=[("outer",outer)]
    rings.extend(("inner",w) for w in face.inner_wires())
    return [(role,frozenset(index.FindIndex(e.wrapped) for e in wire.edges()))
            for role,wire in rings]


def _face_evidence(face, fid, rim, role=None):
    s=rim.stage
    c=tuple(face.center())
    n=tuple(face.normal_at())
    if (abs(abs(n[s.axis])-1)>_AXIS_TOL or abs(c[s.axis]-s.station(rim.side))>=_EPS
            or not all(math.isfinite(x) for x in (*c,face.area))):
        return None
    data={"id":fid,"axis":_AXES[s.axis],"direction":1 if n[s.axis]>0 else -1,
          "positionMm":c[s.axis],"centerMm":list(c),"areaMm2":face.area}
    if role is not None:
        data["wireRole"]=role
    return data


def _qualified_openings(faces,rims,index):
    evidence={}
    for key,rim in rims.items():
        results=[]
        for fid in rim.adjacent_planar_faces:
            face=faces[fid]
            wires=_face_wires(face,index)
            for role,ids in wires:
                if ids!=rim.edge_ids:
                    continue
                rec=_face_evidence(face,fid,rim,role)
                if rec is None:
                    continue
                if role=="inner" and rec["direction"]==rim.side:
                    results.append(("planarOpening",rec))
                elif (role=="outer" and len(wires)==1 and rec["direction"]==-rim.side and
                      math.isclose(rec["areaMm2"],math.pi*rim.stage.radius**2,abs_tol=_EPS,rel_tol=0.)):
                    results.append(("blindFloor",rec))
        if len(results)==1:
            evidence[key]=results[0]
    return evidence


def _contiguous(a,b):
    s,t=a.stage,b.stage
    return (s.feature_id!=t.feature_id and a.side==1 and b.side==-1 and s.axis==t.axis and
            math.dist(s.center,t.center)<_EPS and abs(s.end-t.start)<_EPS and
            s.start<t.start and s.end<t.end)


def _stage_joints(faces,rims,index):
    results=[]
    by_edges=defaultdict(list)
    planar=defaultdict(list)
    for k,rim in rims.items():
        by_edges[rim.edge_ids].append(k)
        for fid in rim.adjacent_planar_faces:
            planar[fid].append(k)
    for candidates in by_edges.values():
        if len(candidates)!=2:
            continue
        r,s=sorted((rims[k] for k in candidates),key=lambda v:v.side,reverse=True)
        a,b=r.stage,s.stage
        if _contiguous(r,s) and abs(a.radius-b.radius)<_EPS:
            results.append((r,s,{"kind":"sharedCircularRim","nativeRimArcCount":len(r.edge_ids)}))
    for fid,keys in planar.items():
        face=faces[fid]
        wires=_face_wires(face,index)
        if len(keys)!=2 or len(wires)!=2:
            continue
        r,s=sorted((rims[k] for k in keys),key=lambda v:v.side,reverse=True)
        a,b=r.stage,s.stage
        if not _contiguous(r,s) or abs(a.radius-b.radius)<_EPS:
            continue
        larger,smaller=(r,s) if a.radius>b.radius else (s,r)
        observed=dict(wires)
        if observed.get("inner")!=smaller.edge_ids or observed.get("outer")!=larger.edge_ids:
            continue
        data=_face_evidence(face,fid,r)
        area=math.pi*(larger.stage.radius**2-smaller.stage.radius**2)
        if data and data["direction"]==-larger.side and math.isclose(
          data["areaMm2"],area,abs_tol=_EPS,rel_tol=0.):
            results.append((r,s,{"kind":"annularShoulder","face":data}))
    if len(results)>_MAX_JOINTS:
        return [],True
    used=Counter((q.stage.feature_id,q.side) for r,s,_ in results for q in (r,s))
    valid=[]
    for r,s,evidence in results:
        if used[r.stage.feature_id,r.side]!=1 or used[s.stage.feature_id,s.side]!=1:
            continue
        valid.append((r.stage.feature_id,s.stage.feature_id,
                      {**evidence,"stageIds":[r.stage.feature_id,s.stage.feature_id],
                       "positionMm":r.stage.end}))
    return valid,False


def _stage_data(stage):
    return {"featureId":stage.feature_id,"profile":stage.profile,
            "startMm":stage.start,"endMm":stage.end,"diameterMm":2*stage.radius,
            "nativeWallFaceIds":list(stage.native_faces)}


def _end_data(stage,side,opening):
    result={"featureId":stage.feature_id,"side":side,"positionMm":stage.station(side),
            "centerMm":list(stage.cap_center(side)),"diameterMm":2*stage.radius,
            "kind":"unresolved"}
    hit=opening.get((stage.feature_id,side))
    if hit:
        result.update(kind=hit[0],face=hit[1])
    return result


def _assembly(stages,joints,opening):
    by_next={a:(b,evidence) for a,b,evidence in joints}
    preceded={b for a,b,evidence in joints}
    result=[]
    for first in sorted(stages.keys()-preceded):
        ids=[first]
        connects=[]
        while ids[-1] in by_next:
            other,evidence=by_next[ids[-1]]
            if other in ids:
                break
            ids.append(other)
            connects.append(evidence)
        a,b=stages[ids[0]],stages[ids[-1]]
        ends=[_end_data(a,-1,opening),_end_data(b,1,opening)]
        kinds=sorted(e["kind"] for e in ends)
        access=({("planarOpening","planarOpening"):"through",
                 ("blindFloor","planarOpening"):"blind",
                 ("blindFloor","blindFloor"):"closedCavity"}.get(tuple(kinds),"unresolved"))
        result.append({"id":first,"axis":_AXES[a.axis],"axisCenterMm":list(a.center),
                       "stageIds":ids,"stages":[_stage_data(stages[k]) for k in ids],
                       "joints":connects,"ends":ends,"access":access})
    return result


def bore_relations(shape, features):
    """Return bounded native topology evidence without altering source or IDs.

    Entries with unresolved access are bore-stage candidates, not a claim that
    a cavity is open or that its visible stage is suitable for a blind edit.
    Only ends marked planarOpening establish a planar signed opening.
    """
    recorded,ungrouped,malformed,truncated=_records(features)
    coverage={"scope":"axisAlignedAnalyticNativeTopology","unsupportedObliqueWallFaces":0,
              "unrepresentedInwardWallFaces":0,"ambiguousNativeWallFaces":0,
              "malformedFeatures":malformed,"nativeFaceCount":0}
    result={"version":"step-bore-relations/1","bores":[],"ungroupedFeatureIds":[],
            "coverage":coverage,"truncated":truncated}

    def unavailable():
        return {**result,"truncated":True,"ungroupedFeatureIds":sorted(ungrouped|recorded.keys())}

    faces=list(shape.faces())
    coverage["nativeFaceCount"]=len(faces)
    if len(faces)>_MAX_FACES:
        return unavailable()
    attached,oblique,unrepresented,ambiguous=_native_cylinders(faces,recorded.values())
    coverage.update(unsupportedObliqueWallFaces=oblique,unrepresentedInwardWallFaces=unrepresented,
                    ambiguousNativeWallFaces=ambiguous)
    stages={}
    for k,s in recorded.items():
        native=tuple(attached.get(k,()))
        if not native or len(native)>_MAX_WALL_PATCHES:
            ungrouped.add(k)
            continue
        stages[k]=Stage(s.feature_id,s.axis,s.center,s.start,s.end,s.radius,s.profile,native)
    if stages:
        indexed=_edge_index(shape,faces)
        if indexed is None:
            return unavailable()
        rims=_rims(stages,indexed,faces)
        joints,limited=_stage_joints(faces,rims,indexed[0])
        if limited:
            return unavailable()
        opening=_qualified_openings(faces,rims,indexed[0])
        result["bores"]=_assembly(stages,joints,opening)
    result["ungroupedFeatureIds"]=sorted(ungrouped)
    return result
