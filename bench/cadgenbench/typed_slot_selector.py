"""Scoped editing of paired straight capsule openings on ordinary flat plates.

Pairing is advisory; the native operation must prove the old passage, a local
material collar and the exact two-way material change before publishing.
"""
import math
from build123d import Plane, Solid, SlotOverall, export_step
from typed_bore_selector import AXES, EPS, SelectorConflict, number, positive

KIND="selectThroughSlot"
VERSION="straight-capsule-slot-selector/1"
BUDGET_MM3=.001
# Conservatively require a continuous local ligament around old/new contours.
COLLAR_MM=.05


def _axis(v):
    i=max(range(3),key=lambda j:abs(v[j]))
    return i if abs(v[i])>EPS and all(abs(v[j])<EPS for j in range(3) if j!=i) else None


def _parallel(a,b):
    # The capsule is invariant to reversal of the measured centerline.
    return min(math.dist(a,b),math.dist(a,[-x for x in b]))<1e-8


def candidates(shape):
    from edit import slot_openings
    openings=[]
    for f in slot_openings(shape):
        i=_axis(f["normal"])
        if i is None:continue
        p,q=f["centers"]
        delta=[b-a for a,b in zip(p,q)]
        span=math.sqrt(sum(v*v for v in delta))
        if span<=EPS or abs(delta[i])>=EPS:continue
        delta[i]=0
        norm=math.sqrt(sum(v*v for v in delta))
        if norm<=EPS:continue
        length_direction=[v/norm for v in delta]
        # Stable presentation, with sign-independent geometric comparison.
        if next(v for v in length_direction if abs(v)>1e-8)<0:
            length_direction=[-v for v in length_direction]
        j=_axis(length_direction)
        sign=1 if f["normal"][i]>0 else -1
        center=[(a+b)/2 for a,b in zip(p,q)]
        plane=center[i]
        center[i]=0
        if not (positive(f["width"]) and positive(f["length"]) and f["length"]-f["width"]>EPS):
            continue
        openings.append(dict(axis=AXES[i],lengthAxis=AXES[j] if j is not None else None,
                             lengthDirection=length_direction,centerMm=center,
                             lengthMm=f["length"],widthMm=f["width"],plane=plane,direction=sign))
    def matches(a,b):
        return (a["axis"]==b["axis"] and _parallel(a["lengthDirection"],b["lengthDirection"])
                and math.dist(a["centerMm"],b["centerMm"])<EPS
                and all(abs(a[k]-b[k])<EPS for k in ("lengthMm","widthMm")))
    paired=[]
    for a in openings:
        if a["direction"]!=-1:continue
        same=[b for b in openings if matches(a,b)]
        upper=[b for b in same if b["direction"]==1]
        lower=[b for b in same if b["direction"]==-1]
        if len(upper)!=1 or len(lower)!=1:continue
        b=upper[0]
        if b["plane"]-a["plane"]<=2*EPS:continue
        paired.append({k:v for k,v in a.items() if k not in ("direction","plane")}|
                      {"startMm":a["plane"],"endMm":b["plane"],"basis":"paired-planar-capsule-openings"})
    return paired


def bind(shape,operation):
    def require(ok,message):
        if not ok:raise SelectorConflict("INVALID_SELECTOR",message,complete=False)
    require(isinstance(operation,dict) and set(operation)=={"kind","selector","mutation"}
            and operation["kind"]==KIND,"Choose a typed through-slot operation.")
    s,m=operation["selector"],operation["mutation"]
    require(isinstance(s,dict) and "axis" in s and set(s)<={
        "axis","lengthAxis","coordinateMm","widthMm","lengthMm","rank"} and s["axis"] in AXES,
        "Specify a native passage axis.")
    axis=s["axis"]
    require("lengthAxis" not in s or s["lengthAxis"] in AXES and s["lengthAxis"]!=axis,
            "The length axis must be transverse.")
    coords=s.get("coordinateMm",{})
    require(isinstance(coords,dict) and ("coordinateMm" not in s or bool(coords))
            and set(coords)<=set(AXES)-{axis} and all(number(v) for v in coords.values()),
            "Use finite transverse coordinates.")
    require(all(k not in s or positive(s[k]) for k in ("widthMm","lengthMm")),"Use positive measured dimensions.")
    rank=s.get("rank")
    require("rank" not in s or (isinstance(rank,dict) and set(rank)=={"by","order"}
            and rank["by"] in (*AXES,"width","length") and rank["by"]!=axis
            and rank["order"] in ("min","max")),"Rank by transverse coordinate, width or length.")
    require(isinstance(m,dict) and "kind" in m and m["kind"]=="resize"
            and set(m)<={"kind","targetLengthMm","targetWidthMm"} and len(m)>1
            and all(positive(v) for k,v in m.items() if k!="kind"),
            "Provide one or both positive target dimensions.")
    inventory=candidates(shape)
    hits=[f for f in inventory if f["axis"]==axis
          and ("lengthAxis" not in s or f["lengthAxis"]==s["lengthAxis"])
          and all(abs(f["centerMm"][AXES.index(k)]-v)<EPS for k,v in coords.items())
          and all(k not in s or abs(s[k]-f[k])<EPS for k in ("lengthMm","widthMm"))]
    filtered=len(hits)
    if not hits:raise SelectorConflict("NO_MATCH","No paired native through-slot matches.",inventory)
    if rank:
        key=rank["by"]
        val=lambda f:f[key+"Mm"] if key in ("width","length") else f["centerMm"][AXES.index(key)]
        extreme=(min if rank["order"]=="min" else max)(val(f) for f in hits)
        hits=[f for f in hits if abs(val(f)-extreme)<EPS]
    if len(hits)!=1:
        raise SelectorConflict("NON_UNIQUE_TARGET",f"Expected one measured through-slot, found {len(hits)}.",hits)
    target=hits[0]
    l=m.get("targetLengthMm",target["lengthMm"]);w=m.get("targetWidthMm",target["widthMm"])
    require(l-w>2*EPS,"Target length must exceed width; this is a capsule, not a circle.")
    if abs(l-target["lengthMm"])<EPS and abs(w-target["widthMm"])<EPS:
        raise SelectorConflict("NO_CHANGE","Target dimensions already match.",hits)
    return dict(version=VERSION,scope="native-passage-axis-paired-planar-capsules",
                eligibleCount=len(inventory),filteredCount=filtered,candidates=hits,
                targetLengthMm=l,targetWidthMm=w)


def prism(feature,length,width):
    i=AXES.index(feature["axis"])
    origin=list(feature["centerMm"]);origin[i]=feature["startMm"]
    z=[0,0,0];z[i]=1;x=feature["lengthDirection"]
    direction=[0,0,0];direction[i]=feature["endMm"]-feature["startMm"]
    section=Plane(origin=origin,x_dir=x,z_dir=z)*SlotOverall(length,width).face()
    return Solid.extrude(section,direction)


def same_slot(a,b, length=None, width=None):
    return (a["axis"]==b["axis"] and _parallel(a["lengthDirection"],b["lengthDirection"])
            and math.dist(a["centerMm"],b["centerMm"])<EPS
            and all(abs(a[k]-b[k])<EPS for k in ("startMm","endMm"))
            and abs(b["lengthMm"]-(a["lengthMm"] if length is None else length))<EPS
            and abs(b["widthMm"]-(a["widthMm"] if width is None else width))<EPS)


def compile_locked_slot(f, length, width):
    return {"kind":KIND,"selector":{"axis":f["axis"],"coordinateMm":{
        a:f["centerMm"][i] for i,a in enumerate(AXES) if a!=f["axis"]},
        "lengthMm":f["lengthMm"],"widthMm":f["widthMm"]},
        "mutation":{"kind":"resize","targetLengthMm":length,"targetWidthMm":width}}


def swept_slot_collar(f,length,width):
    span=max(f["lengthMm"]-f["widthMm"],length-width)
    w=max(f["widthMm"],width)+2*COLLAR_MM
    return prism(f,span+w,w)


def affected_slot_bounds(f,length,width):
    bb=swept_slot_collar(f,length,width).bounding_box()
    return list(map(list,zip(bb.min,bb.max)))


def access_material(shape,f,length,width):
    """Prove an unblocked straight outward approach at each local opening.

    Global extreme planes are sufficient but not necessary: a lower local
    deck can still open directly to air. The approach from each mouth to
    the solid's outer bounds must be empty.
    """
    from edit import strict_material_boolean,material_mass
    i=AXES.index(f["axis"])
    bb=shape.bounding_box()
    ranges=[(list(bb.min)[i],f["startMm"]),(f["endMm"],list(bb.max)[i])]
    masses=[]
    for lo,hi in ranges:
        if hi-lo>EPS:
            corridor=prism(dict(f,startMm=lo,endMm=hi),length,width)
            masses.append(material_mass(strict_material_boolean(shape,corridor,"common")))
        else:
            masses.append(0.)
    return sum(masses)


def source_material_proof(shape, f, length=None, width=None):
    """Prove the measured original slot and its complete surrounding collar."""
    from edit import strict_material_boolean, strict_material_cut, material_mass, MaterialMismatch
    l,w=f["lengthMm"],f["widthMm"]
    target_l=l if length is None else length
    target_w=w if width is None else width
    old=prism(f,l,w)
    collar=swept_slot_collar(f,target_l,target_w)
    existing=material_mass(strict_material_boolean(shape,old,"common"))
    missing=material_mass(strict_material_cut(strict_material_cut(collar,old),shape))
    approach=access_material(shape,f,l,w)
    if existing+missing+approach>BUDGET_MM3:
        raise MaterialMismatch("Slot passage, surrounding material collar, or outward approach is not complete; another feature or boundary intersects it.")
    return old,collar,{"sourceVoidMaterialMm3":existing,"missingCollarMaterialMm3":missing,"sourceApproachMaterialMm3":approach}


def classified_slot_walls(shape, features, unresolved):
    """Account for unresolved stages only with two distinct certified slot ends.

    A pair of planar openings alone is not proof: require an empty whole
    capsule and complete surrounding material, matching the native cylinder
    support, span and half-circumference of both unresolved walls.
    """
    from edit import MaterialMismatch, ProofInconclusive
    if not unresolved:return []
    slots=candidates(shape)
    if len(slots)>64:return []
    assigned=set();certificates=[]
    for f in slots:
        half=(f["lengthMm"]-f["widthMm"])/2
        ends=[[v+sign*half*d for v,d in zip(f["centerMm"],f["lengthDirection"])] for sign in (-1,1)]
        matches=[]
        for end in ends:
            hits=[]
            for b in unresolved:
                if len(b["stageIds"])!=1 or len(b["stages"])!=1 or b["joints"]:continue
                idx=b["stageIds"][0]
                if not 0<=idx<len(features):continue
                stage=b["stages"][0];raw=features[idx]
                if (b["axis"]==f["axis"] and stage["profile"]=="interruptedCylinder"
                    and raw.get("kind")=="partial cylinder" and raw.get("inside") is True
                    and type(raw.get("coverage")) in (float,int) and abs(raw["coverage"]-.5)<EPS
                    and stage["nativeWallFaceIds"]
                    and math.dist(b["axisCenterMm"],end)<EPS
                    and abs(stage["diameterMm"]-f["widthMm"])<EPS
                    and abs(stage["startMm"]-f["startMm"])<EPS and abs(stage["endMm"]-f["endMm"])<EPS):
                    hits.append((idx,stage["nativeWallFaceIds"]))
            if len(hits)!=1:break
            matches.append(hits[0])
        if len(matches)!=2 or matches[0][0]==matches[1][0] or any(h[0] in assigned for h in matches):continue
        try:
            old,collar,proof=source_material_proof(shape,f)
        except (MaterialMismatch,ProofInconclusive,ValueError,RuntimeError):
            continue
        bb=collar.bounding_box()
        certificates.append({"feature":f,"stageIds":[h[0] for h in matches],
                             "nativeWallFaceIds":[i for _,ids in matches for i in ids],
                             "boundsMm":list(map(list,zip(bb.min,bb.max))),
                             "sourceProof":proof})
        assigned.update(h[0] for h in matches)
    return certificates


def execute(source,shape,folder,envelope,binding,mark):
    # Resolve at execution, not when advisory workspace inspection imports
    # the module; do not capture a temporary reader override.
    from build123d import import_step
    from edit import (sha256_file, strict_material_boolean,strict_material_cut,
                      material_mass,MaterialMismatch,ProofInconclusive)
    f=binding["candidates"][0]
    l,w=binding["targetLengthMm"],binding["targetWidthMm"]
    mark("slot_source_proof")
    old,collar,source_proof=source_material_proof(shape,f,l,w)
    new=prism(f,l,w)
    existing=source_proof["sourceVoidMaterialMm3"]
    missing=source_proof["missingCollarMaterialMm3"]
    source_approach=source_proof["sourceApproachMaterialMm3"]
    add=strict_material_cut(old,new);remove=strict_material_cut(new,old)
    mark("slot_construct")
    result=shape.fuse(old).cut(new)
    if not getattr(result,"is_valid",False) or len(result.solids())!=1:
        raise MaterialMismatch("Slot edit did not produce one valid solid.")
    mark("slot_intent_proof")
    actual_add=strict_material_cut(result,shape);actual_remove=strict_material_cut(shape,result)
    diffs=[material_mass(strict_material_cut(a,b)) for a,b in
           ((add,actual_add),(actual_add,add),(remove,actual_remove),(actual_remove,remove))]
    if existing+missing+source_approach+sum(diffs)>BUDGET_MM3:
        raise MaterialMismatch("Slot change differs from the intended added/removed material.")
    candidate=folder/"candidate.step"
    try:
        mark("slot_export_readback")
        if not export_step(result,candidate):raise ProofInconclusive("Slot STEP export failed.")
        after=import_step(candidate)
        if not after.is_valid or len(after.solids())!=1:
            raise MaterialMismatch("Slot STEP readback is not one valid solid.")
        final=[g for g in candidates(after) if g["axis"]==f["axis"] and _parallel(g["lengthDirection"],f["lengthDirection"])
               and math.dist(g["centerMm"],f["centerMm"])<EPS
               and all(abs(g[k]-f[k])<EPS for k in ("startMm","endMm"))
               and abs(g["lengthMm"]-l)<EPS and abs(g["widthMm"]-w)<EPS]
        # Edge partitioning is not an invariant of a STEP roundtrip. Verify
        # the entire target void and its surrounding material on the reimported
        # solid even if the opening is represented by more than four edges.
        # This is an additional material proof, not a bypass of a failed
        # geometric check. It requires the complete capsule and collar.
        target_void=material_mass(strict_material_boolean(after,new,"common"))
        target_collar=material_mass(strict_material_cut(strict_material_cut(collar,new),after))
        target_approach=access_material(after,f,l,w)
        if target_void+target_collar+target_approach>BUDGET_MM3 or len(final)>1:
            raise MaterialMismatch("The exported slot does not uniquely satisfy the intended capsule void and collar.")
        measured=final[0] if final else dict(f,lengthMm=l,widthMm=w,basis="material-verified-capsule")
        mark("slot_roundtrip_proof")
        roundtrip=[material_mass(strict_material_cut(a,b)) for a,b in ((result,after),(after,result))]
        total=existing+missing+source_approach+sum(diffs)+target_void+target_collar+target_approach+sum(roundtrip)
        if total>BUDGET_MM3 or sha256_file(source)!=envelope["sourceSha256"]:
            raise MaterialMismatch("Combined material or source integrity proof failed.")
        # Confirm actual material stayed outside the edited region even after export.
        mark("complete")
        return {"operation":"resizeStraightThroughSlot","structuredPlan":envelope,
                "slotBinding":binding,"measuredSlot":measured,
                "slotProof":{"sourceVoidMaterialMm3":existing,"missingCollarMaterialMm3":missing,
                    "intendedAddedMm3":material_mass(add),"intendedRemovedMm3":material_mass(remove),
                    "intentDifferencesMm3":diffs,"roundtripDifferencesMm3":roundtrip,
                    "targetVoidMaterialMm3":target_void,"missingTargetCollarMaterialMm3":target_collar,
                             "sourceApproachMaterialMm3":source_approach,"targetApproachMaterialMm3":target_approach,"budgetMm3":BUDGET_MM3},
                "outsideChangeMm3":total,"verification":"capsule-collar-and-two-way-material"}
    except Exception:
        candidate.unlink(missing_ok=True)
        raise
