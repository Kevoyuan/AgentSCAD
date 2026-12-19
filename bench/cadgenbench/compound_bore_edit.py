"""Atomic composition of existing straight through-bore and planar-cap edits.

All queries are resolved against the original. Each subsequent source is
re-imported and the locked geometry is rebound, never ranked again.
"""
import json
import math
from pathlib import Path
import tempfile
from build123d import import_step

from typed_bore_selector import (KIND as SELECTOR, AXES, EPS, SelectorConflict,
                                bind_set, certified_inventory, compile_target)

KIND = "composeStraightThroughBoreEdits"
MIXED_KIND = "composeStepEdits"
VERSION = "compound-straight-through-bore/1"
MAX_TARGETS = 8
OUTSIDE_BUDGET_MM3 = 0.001


def bind_compound(shape,features,operation):
    from typed_plane_selector import bind_set as bind_planes, same_plane
    from typed_slot_selector import bind as bind_slot, same_slot, compile_locked_slot
    from region_clearance import bore_region, plane_region, slot_region, disjoint
    if (not isinstance(operation,dict) or set(operation)!={"kind","actions"} or operation["kind"] not in (KIND,MIXED_KIND)
            or not isinstance(operation["actions"],list) or not 1<=len(operation["actions"])<=MAX_TARGETS):
        raise SelectorConflict("INVALID_COMPOUND","Provide one to eight selector actions.",complete=False)
    mixed=operation["kind"]==MIXED_KIND
    slots=[]
    inventory=certified_inventory(shape,features,slot_evidence=slots)
    targets=[]; seen=set(); regions=[]; clearances=[]
    original=[dict(features[b["stageIds"][0]],id=b["stageIds"][0]) for b in inventory]
    protected_bores=[bore_region(f,{}) for f in original]
    protected_slots=[(c["feature"],slot_region(c["feature"],bounds=c["boundsMm"])) for c in slots]
    for action_index,action in enumerate(operation["actions"]):
        keys={"selector","mutation","expectedCount"} | ({"family"} if mixed else set())
        if not isinstance(action,dict) or set(action)!=keys or action.get("family","bore") not in ("bore","plane","slot"):
            raise SelectorConflict("INVALID_COMPOUND","Each action requires selector, mutation and exact expectedCount; mixed actions also require family.",complete=False)
        family=action.get("family","bore")
        query={"kind":{"bore":SELECTOR,"plane":"selectPlanarFace","slot":"selectThroughSlot"}[family],
               "selector":action["selector"],"mutation":action["mutation"]}
        if family=="bore":
            plans,evidence=bind_set(shape,features,query,action["expectedCount"],inventory=inventory,slots=slots)
            clearances.extend(evidence["nativeClearances"])
        elif family=="plane":
            plans,evidence=bind_planes(shape,query,action["expectedCount"])
        else:
            if type(action["expectedCount"]) is not int or action["expectedCount"]!=1:
                raise SelectorConflict("INVALID_COUNT","A slot action binds exactly one slot.",complete=False)
            evidence=bind_slot(shape,query)
            f=evidence["candidates"][0]
            if len([c for c in slots if same_slot(c["feature"],f)])!=1:
                raise SelectorConflict("INCOMPLETE_INVENTORY","The original slot lacks a complete wall/material certificate.",[f],complete=False)
            plans=[compile_locked_slot(f,evidence["targetLengthMm"],evidence["targetWidthMm"])]
        for plan,f in zip(plans,evidence["candidates"]):
            if family=="bore":
                if f["id"] in seen:
                    raise SelectorConflict("DUPLICATE_TARGET","Two compound actions select the same original bore.",[f])
                seen.add(f["id"])
                region=bore_region(f,action["mutation"])
            elif family=="plane":
                if any(t.get("family")=="plane" and same_plane(f,t["sourceFeature"]) for t in targets):
                    raise SelectorConflict("DUPLICATE_TARGET","Two compound actions select the same original planar cap.",[f])
                region=plane_region(shape,f,action["mutation"])
                if any(not disjoint(region,b,clearances) for b in protected_bores):
                    raise SelectorConflict("INTERACTING_TARGETS","Planar extension touches an original bore region. Review the edit separately.",[f])
                if any(not disjoint(region,c,clearances) for _,c in protected_slots):
                    raise SelectorConflict("INTERACTING_TARGETS","Planar extension touches an original slot region.",[f])
            else:
                if any(t.get("family")=="slot" and same_slot(f,t["sourceFeature"]) for t in targets):
                    raise SelectorConflict("DUPLICATE_TARGET","Two compound actions select the same original slot.",[f])
                region=slot_region(f,evidence["targetLengthMm"],evidence["targetWidthMm"])
                if (any(not disjoint(region,b,clearances) for b in protected_bores)
                    or any(not same_slot(g,f) and not disjoint(region,c,clearances) for g,c in protected_slots)):
                    raise SelectorConflict("INTERACTING_TARGETS","Affected slot region touches an original bore or other slot.",[f])
            target=dict(actionIndex=action_index,sourceFeature=f,mutation=action["mutation"],
                        originalBoundOperation=plan,affectedBoundsMm=region.bounds)
            if mixed:target["family"]=family
            if family=="slot":
                target["mutation"]=plan["mutation"]
            if any(not disjoint(region,old,clearances) for old in regions):
                raise SelectorConflict("INTERACTING_TARGETS","Affected regions overlap or touch. Separate and review the edit.",[f])
            targets.append(target);regions.append(region)
    if not 2<=len(targets)<=MAX_TARGETS:
        raise SelectorConflict("INVALID_COMPOUND","A compound edit must bind two to eight distinct original targets.",complete=False)
    return {"version":"compound-step-edit/1" if mixed else VERSION,"targets":targets,
            "originalInventory":original,"originalSlots":slots,"nativeClearances":clearances}

def _same_location(a,b):
    return a["axis"]==b["axis"] and math.dist(a["center"],b["center"])<EPS


def _same_geometry(a,b,diameter=None):
    if diameter is None:diameter=a["diameter"]
    return (_same_location(a,b) and abs(b["diameter"]-diameter)<EPS
            and abs(a["start"]-b["start"])<EPS and abs(a["end"]-b["end"])<EPS)


def _current(source,*,with_slots=False):
    from edit import inspect_features
    shape=import_step(source)
    if not shape.is_valid or len(shape.solids())!=1:
        raise ValueError("An intermediate STEP is not one valid solid.")
    features=inspect_features(shape)
    slots=[]
    inventory=certified_inventory(shape,features,slot_evidence=slots)
    bores=[dict(features[b["stageIds"][0]],id=b["stageIds"][0]) for b in inventory]
    return (bores,slots) if with_slots else bores


def execute_one(source,folder,operation):
    from edit import edit_with_failure_record,sha256_file
    from workspace import check_step
    envelope={"version":1,"sourceSha256":sha256_file(source),"operation":operation}
    (folder/"edit-plan.json").write_text(json.dumps(envelope))
    edit_with_failure_record(source,"Structured STEP edit",folder)
    candidate=folder/"output.step"
    gate=check_step(candidate,expected_solid_count=1,preview=False)
    report=json.loads((folder/"report.json").read_text())
    outside=report.get("outsideChangeMm3")
    if (report.get("reviewRequired") or not report.get("verification")
            or type(outside) not in (int,float) or not math.isfinite(outside) or outside<0):
        raise ValueError("An intermediate edit lacks accepted material proof.")
    return candidate,{"plan":envelope,"report":report,"nativeReadback":gate,"outputSha256":sha256_file(candidate)}


def execute_compound(source,folder,envelope,binding,mark):
    from edit import sha256_file,MaterialMismatch
    digest=envelope["sourceSha256"]
    steps=[]; outside=0.; candidate=folder/"candidate.step"
    failed_step=None
    from typed_plane_selector import catalogue, same_plane, compile_target as compile_plane, moved_face
    from typed_slot_selector import same_slot, compile_locked_slot
    affected={t["sourceFeature"]["id"]:t for t in binding["targets"] if t.get("family","bore")=="bore"}
    try:
        # Never publish an intermediate file into the outer destination.
        with tempfile.TemporaryDirectory(prefix="compound-",dir=folder) as temp:
            current=source
            for i,target in enumerate(binding["targets"]):
                failed_step=i+1
                mark(f"compound_step_{i+1}")
                original=target["sourceFeature"]
                is_plane=target.get("family")=="plane"
                is_slot=target.get("family")=="slot"
                if is_slot:
                    _,current_slots=_current(current,with_slots=True)
                    matches=[c["feature"] for c in current_slots if same_slot(original,c["feature"])]
                else:
                    matches=([f for f in catalogue(import_step(current)) if same_plane(original,f)] if is_plane
                             else [f for f in _current(current) if _same_geometry(original,f)])
                if len(matches)!=1:
                    raise MaterialMismatch("An original target is no longer uniquely bound after an earlier edit.")
                step=Path(temp)/f"step-{i+1}";step.mkdir()
                if is_slot:
                    op=compile_locked_slot(matches[0],target["mutation"]["targetLengthMm"],target["mutation"]["targetWidthMm"])
                else:
                    op=(compile_plane(matches[0],target["mutation"]) if is_plane
                        else compile_target(matches[0]["id"],matches[0],target["mutation"]))
                current,evidence=execute_one(current,step,op)
                steps.append(evidence)
                outside+=evidence["report"]["outsideChangeMm3"]
                if outside>OUTSIDE_BUDGET_MM3:
                    raise MaterialMismatch("Combined outside material changes exceed the existing 0.001 mm³ budget.")
            failed_step=None
            mark("compound_final_inventory")
            final,final_slots=_current(current,with_slots=True)
            original_slots=binding.get("originalSlots",[])
            slot_targets=[t for t in binding["targets"] if t.get("family")=="slot"]
            for cert in original_slots:
                f=cert["feature"]
                target=next((t for t in slot_targets if same_slot(f,t["sourceFeature"])),None)
                l=target["mutation"]["targetLengthMm"] if target else f["lengthMm"]
                w=target["mutation"]["targetWidthMm"] if target else f["widthMm"]
                if len([c for c in final_slots if same_slot(f,c["feature"],l,w)])!=1:
                    raise MaterialMismatch("Final slot inventory does not preserve the locked target or original slot.")
            if len(final_slots)!=len(original_slots):
                raise MaterialMismatch("Unexpected final certified slot inventory.")
            plane_targets=[t for t in binding["targets"] if t.get("family")=="plane"]
            if plane_targets:
                final_planes=catalogue(import_step(current))
                for t in plane_targets:
                    target_face=moved_face(t["sourceFeature"],t["mutation"])
                    if len([f for f in final_planes if same_plane(target_face,f)])!=1:
                        raise MaterialMismatch("Final planar cap no longer matches the original locked target and displacement.")
            expected_count=len(binding["originalInventory"])
            for f in binding["originalInventory"]:
                target=affected.get(f["id"])
                if target and target["mutation"]["kind"]=="fill":
                    expected_count-=1
                    if any(_same_location(f,g) for g in final):
                        raise MaterialMismatch("A filled target still appears in the final bore inventory.")
                    continue
                diameter=(target["mutation"]["targetDiameterMm"] if target else f["diameter"])
                if len([g for g in final if _same_geometry(f,g,diameter)])!=1:
                    raise MaterialMismatch("Final inventory did not preserve the expected bore geometry.")
            if len(final)!=expected_count or sha256_file(source)!=digest:
                raise MaterialMismatch("Unexpected final bore inventory or changed original STEP.")
            # Byte-preserving transfer of the last verified step; outer runner
            # still executes its separate structural checker before delivery.
            current.rename(candidate)
        proof={"version":binding["version"],"status":"PASS","scope":"isolated verified sequential edits with original-target locks",
               "steps":steps,"finalStraightThroughBoreCount":expected_count,
               "finalStraightThroughSlotCount":len(final_slots),"outsideChangeMm3":outside,
               "outsideBudgetMm3":OUTSIDE_BUDGET_MM3}
        mark("complete")
        return {"operation":"compoundStepEdit" if envelope["operation"]["kind"]==MIXED_KIND else "compoundBoreEdit","structuredPlan":envelope,"compoundBinding":binding,
                "compoundProof":proof,"outsideChangeMm3":outside,"verification":"composed-native-proofs"}
    except Exception as exc:
        candidate.unlink(missing_ok=True)
        (folder/"compound-failure.json").write_text(json.dumps({
            "version":"compound-bore-failure/1","sourceSha256":digest,
            "completedSteps":len(steps),"targetCount":len(binding["targets"]),
            "failedStep":failed_step,"candidateVerified":False,
            "message":str(exc)[:500],
        }))
        if not isinstance(exc,ValueError):
            raise ValueError(f"Compound edit failed and was rolled back: {exc}") from exc
        raise
