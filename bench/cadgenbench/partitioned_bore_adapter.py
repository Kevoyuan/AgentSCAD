"""Normalize only graph-certified split wall joins in a private STEP copy.

No raw feature ID is reinterpreted against the original STEP. The adapter is
limited to declarative source-bound bore/compound plans with existing selectors
and reuses their independent edit/roundtrip checks. A same-material proof and
one-to-one semantic inventory are required before execution.
"""
import json
import math
from pathlib import Path
import tempfile

KINDS={"selectStraightThroughBore","composeStraightThroughBoreEdits","composeStepEdits"}


def _partition(b):
    s=b["stages"]
    return (b["access"]=="through" and len(s)>1
            and all(a["profile"]=="analyticCylinder" for a in s)
            and all(abs(a["diameterMm"]-s[0]["diameterMm"])<1e-8 for a in s)
            and len(b["joints"])==len(s)-1
            and all(j["kind"]=="sharedCircularRim" for j in b["joints"]))


def _signature(b, merge=False):
    stages=b["stages"]
    data=[(s["profile"],s["startMm"],s["endMm"],s["diameterMm"]) for s in stages]
    if merge and _partition(b):
        data=[(stages[0]["profile"],stages[0]["startMm"],stages[-1]["endMm"],stages[0]["diameterMm"])]
    return dict(axis=b["axis"],center=b["axisCenterMm"],access=b["access"],stages=data,
                ends=[(e["kind"],e["positionMm"],e["diameterMm"]) for e in b["ends"]])


def _same(a,b):
    if (a["axis"],a["access"])!=(b["axis"],b["access"]) or math.dist(a["center"],b["center"])>=1e-4:
        return False
    return all(len(a[k])==len(b[k]) and all(x[0]==y[0] and
        all(abs(v-w)<1e-4 for v,w in zip(x[1:],y[1:])) for x,y in zip(a[k],b[k]))
        for k in ("stages","ends"))


def _bijection(a,b,same):
    return len(a)==len(b) and all(sum(same(x,y) for y in b)==1 for x in a) and all(
        sum(same(x,y) for x in a)==1 for y in b)


def _require(ok,message):
    from typed_bore_selector import SelectorConflict
    if not ok:
        raise SelectorConflict("PARTITION_NORMALIZATION_UNPROVEN",message,complete=False)


def prepare(source,shape,features,operation,directory):
    """Return a private canonical source and its proof, or None if unchanged."""
    if operation.get("kind") not in KINDS:return None
    from bore_relations import bore_relations,_edge_index
    from edit import inspect_features,strict_material_cut,material_mass,sha256_file
    from typed_plane_selector import catalogue,same_plane
    from typed_slot_selector import candidates,same_slot
    from build123d import GeomType,export_step,import_step
    # Cheap necessary condition: ordinary single-wall parts keep the existing
    # fast path. The full graph, not this geometric hint, qualifies any merge.
    bores=[f for f in features if f.get("kind")=="bore" and f.get("inside") is True
           and "facets" not in f]
    if not any(a["axis"]==b["axis"] and math.dist(a["center"],b["center"])<1e-4
        and abs(a["diameter"]-b["diameter"])<1e-8 and abs(a["end"]-b["start"])<1e-4
        for a in bores for b in bores if a is not b):return None
    graph=bore_relations(shape,features)
    targets=[b for b in graph["bores"] if _partition(b)]
    if not targets:return None
    def complete(g):
        return not g["truncated"] and not g["ungroupedFeatureIds"] and all(
            not g["coverage"][k] for k in ("unsupportedObliqueWallFaces","unrepresentedInwardWallFaces",
                                         "ambiguousNativeWallFaces","malformedFeatures"))
    _require(complete(graph),"Cannot normalize an incomplete original bore inventory.")
    faces=list(shape.faces());indexed=_edge_index(shape,faces)
    _require(indexed is not None,"Original wall-edge inventory is incomplete.")
    _,by_id,face_edges,face_owners=indexed
    allowed=set()
    for b in targets:
        by_stage={s["featureId"]:s for s in b["stages"]}
        i="XYZ".index(b["axis"])
        for j in b["joints"]:
            a,c=(by_stage[k] for k in j["stageIds"])
            ea=set().union(*(face_edges[f] for f in a["nativeWallFaceIds"]))
            ec=set().union(*(face_edges[f] for f in c["nativeWallFaceIds"]))
            center=list(b["axisCenterMm"]);center[i]=j["positionMm"]
            rim={k for k in ea&ec if by_id[k].geom_type==GeomType.CIRCLE
                 and math.dist(list(by_id[k].arc_center),center)<1e-4
                 and abs(by_id[k].radius*2-a["diameterMm"])<1e-4}
            _require(len(rim)==j["nativeRimArcCount"] and all(len(face_owners[k])==2 for k in rim),
                     "The exact shared wall join cannot be recovered.")
            allowed.update(rim)
    # Reimport a separate copy before normalizing. OCCT requires merging
    # connected seam fragments along the same wall; keeping each such edge
    # individually prevented the certified joins from collapsing. Retain the
    # original unchanged and accept only exact material and semantic parity.
    normalized=import_step(source).clean()
    _require(normalized.is_valid and len(normalized.solids())==1,"Canonical source must be one valid solid.")
    canonical=Path(directory)/"normalized.step"
    _require(bool(export_step(normalized,canonical)),"Canonical STEP serialization failed.")
    after=import_step(canonical)
    _require(after.is_valid and len(after.solids())==1,"Canonical STEP readback failed.")
    diffs=[material_mass(strict_material_cut(a,b)) for a,b in [(shape,after),(after,shape)]]
    _require(diffs==[0,0],"Canonical source differs in material from the original.")
    new=bore_relations(after,inspect_features(after))
    _require(complete(new) and not any(_partition(b) for b in new["bores"]) and
             _bijection([_signature(b,True) for b in graph["bores"]],
                        [_signature(b) for b in new["bores"]],_same),
             "Canonical bore inventory is not equivalent to the original.")
    _require(_bijection(catalogue(shape),catalogue(after),same_plane)
             and _bijection(candidates(shape),candidates(after),same_slot),
             "Canonical source does not preserve unrelated selectable planes and slots.")
    return canonical,after,{"version":"partitioned-bore-source/1","originalSourceSha256":sha256_file(source),
        "canonicalSourceSha256":sha256_file(canonical),"materialDifferencesMm3":diffs,
        "originalPassages":[dict(axis=b["axis"],centerMm=b["axisCenterMm"],stages=b["stages"],
                                  joints=b["joints"],ends=b["ends"]) for b in targets],
        "retainedUnrelatedSelectors":True,"originalSharedRimEdges":len(allowed)}


def run(source,shape,features,envelope,folder,mark):
    from edit import edit,sha256_file,MaterialMismatch
    from build123d import import_step
    with tempfile.TemporaryDirectory(prefix="bore-normalization-",dir=folder) as temp:
        prepared=prepare(source,shape,features,envelope["operation"],temp)
        if prepared is None:return False
        path,_,proof=prepared
        digest=envelope["sourceSha256"]
        if proof["originalSourceSha256"]!=digest:raise MaterialMismatch("Original STEP changed.")
        child=Path(temp)/"edit";child.mkdir()
        (child/"edit-plan.json").write_text(json.dumps({**envelope,"sourceSha256":proof["canonicalSourceSha256"]}))
        mark("canonical_source_proven")
        edit(path,"Structured STEP edit",child)
        output=child/"output.step";report=json.loads((child/"report.json").read_text())
        after=import_step(output);outside=report.get("outsideChangeMm3")
        if (not after.is_valid or len(after.solids())!=1 or report.get("reviewRequired")
            or not report.get("verification") or type(outside) not in (int,float)
            or not math.isfinite(outside) or not 0<=outside<=.001
            or sha256_file(source)!=digest):
            raise MaterialMismatch("Normalized-copy transaction failed its final source/geometry proof.")
        # Distinguish the inner canonical identity from the caller's original
        # source-bound plan. No original raw feature ID is emitted as a plan.
        report["canonicalExecution"]={k:report.pop(k) for k in ("structuredPlan","compiledPlan") if k in report}
        report["structuredPlan"]=envelope
        report["sourceNormalization"]=proof
        mark("canonical_edit_complete")
        candidate=folder/"candidate.step"
        try:
            output.rename(candidate)
            (folder/"report.json").write_text(json.dumps(report,indent=2))
            candidate.rename(folder/"output.step")
        except Exception:
            candidate.unlink(missing_ok=True)
            raise
        return True
