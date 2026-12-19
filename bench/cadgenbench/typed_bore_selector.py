"""Compile one declarative, source-bound selector to an existing native edit.

The selector is a target binding layer. No candidate mutation or verification
occurs here. Source slot classification may prove original material.
Ranking is applied after filtering, with no arbitrary tie break.
"""
import math
from bore_relations import bore_relations

KIND = "selectStraightThroughBore"
EPS = 1e-4
AXES = ("X", "Y", "Z")
VERSION = "straight-through-bore-selector/1"


class SelectorConflict(ValueError):
    def __init__(self, reason, message, candidates=(), *, complete=True):
        super().__init__(message)
        self.reason = reason
        self.candidates = list(candidates)[:128]
        self.complete = complete


def number(value, limit=1_000_000):
    return type(value) in (int,float) and math.isfinite(value) and abs(value)<=limit


def positive(value):
    return number(value,100_000) and value>0


def validate(operation):
    def require(ok,message):
        if not ok:
            raise SelectorConflict("INVALID_SELECTOR",message,complete=False)
    require(isinstance(operation,dict) and set(operation)=={"kind","selector","mutation"}
            and operation["kind"]==KIND,"Choose a typed straight through-bore selector")
    selector=operation["selector"]
    require(isinstance(selector,dict) and bool(selector) and set(selector)<= {
        "axis","coordinateMm","diameterMm","rank"},"Specify at least one measured selector predicate")
    axis=selector.get("axis")
    require("axis" not in selector or axis in AXES,"Use a native X/Y/Z bore axis")
    coords=selector.get("coordinateMm",{})
    require(isinstance(coords,dict) and ("coordinateMm" not in selector or len(coords)>0)
            and set(coords)<=set(AXES) and len(coords)<=2 and all(number(v) for v in coords.values())
            and axis not in coords,"Use one or two finite transverse coordinates")
    require("diameterMm" not in selector or positive(selector["diameterMm"]),"Use a positive measured diameter")
    rank=selector.get("rank")
    require("rank" not in selector or (isinstance(rank,dict) and set(rank)=={"by","order"}
            and rank["by"] in (*AXES,"diameter") and rank["order"] in ("min","max")
            and rank["by"]!=axis),"Ranking must use diameter or a transverse native coordinate")
    mutation=operation["mutation"]
    require(isinstance(mutation,dict) and (
        (set(mutation)=={"kind"} and mutation["kind"]=="fill") or
        (set(mutation)=={"kind","targetDiameterMm"} and mutation["kind"]=="resize"
         and positive(mutation["targetDiameterMm"]))),"Choose one fill or one finite absolute resize action")
    return selector,mutation


def certified_inventory(shape,features,*,slot_evidence=None):
    graph=bore_relations(shape,features)
    coverage=graph["coverage"]
    if (graph["truncated"] or graph["ungroupedFeatureIds"] or any(
            coverage[k] for k in ("unsupportedObliqueWallFaces","unrepresentedInwardWallFaces",
                                  "ambiguousNativeWallFaces","malformedFeatures"))):
        raise SelectorConflict("INCOMPLETE_INVENTORY","Through-bore inventory is incomplete. Inspect the source before choosing.",
                               complete=False)
    unresolved=[b for b in graph["bores"] if b["access"]=="unresolved"]
    if unresolved:
        from typed_slot_selector import classified_slot_walls
        slots=classified_slot_walls(shape,features,unresolved)
        accounted={i for slot in slots for i in slot["stageIds"]}
        if any(len(b["stageIds"])!=1 or b["stageIds"][0] not in accounted for b in unresolved):
            raise SelectorConflict("INCOMPLETE_INVENTORY","Through-bore inventory is incomplete. Inspect the source before choosing.",
                                   complete=False)
        if slot_evidence is not None:slot_evidence.extend(slots)
    # Scope is explicit: complete straight single-stage passages with two
    # planar openings. Blind, closed and stepped passages are not candidates.
    return [b for b in graph["bores"] if b["access"]=="through" and len(b["stageIds"])==1
            and features[b["stageIds"][0]]["kind"]=="bore"
            and "facets" not in features[b["stageIds"][0]]]


def bind_set(shape,features,operation,expected_count=1,*,inventory=None,slots=None):
    selector,mutation=validate(operation)
    if type(expected_count) is not int or not 1<=expected_count<=8:
        raise SelectorConflict("INVALID_COUNT","Specify an exact count between one and eight.",complete=False)
    if slots is None:slots=[]
    inventory=certified_inventory(shape,features,slot_evidence=slots) if inventory is None else inventory
    def details(items):
        return [dict(features[b["stageIds"][0]],id=b["stageIds"][0],basis="measured-straight-through-bore") for b in items]
    axis=selector.get("axis")
    coords=selector.get("coordinateMm",{})
    diameter=selector.get("diameterMm")
    candidates=[b for b in inventory if (axis is None or b["axis"]==axis)
                and b["axis"] not in coords
                and all(abs(b["axisCenterMm"][AXES.index(a)]-v)<EPS for a,v in coords.items())
                and (diameter is None or abs(b["stages"][0]["diameterMm"]-diameter)<EPS)]
    filtered_count=len(candidates)
    if not candidates:
        raise SelectorConflict("NO_MATCH","No certified straight through-bore matches every predicate.",
                               details(inventory))
    rank=selector.get("rank")
    if rank:
        key=rank["by"]
        if key in AXES and any(b["axis"]==key for b in candidates):
            raise SelectorConflict("AXIAL_RANK","A native axial coordinate is not a transverse bore location. Specify an axis filter.",
                                   details(candidates))
        def value(b):
            return b["stages"][0]["diameterMm"] if key=="diameter" else b["axisCenterMm"][AXES.index(key)]
        extreme=(min if rank["order"]=="min" else max)(value(b) for b in candidates)
        candidates=[b for b in candidates if abs(value(b)-extreme)<EPS]
    if len(candidates)!=expected_count:
        raise SelectorConflict("NON_UNIQUE_TARGET",
                               f"Expected exactly {expected_count} measured through-bore(s); found {len(candidates)}. Confirm the targets.",
                               details(candidates))
    # Stable execution order is allowed only after the entire set was explicitly confirmed.
    candidates.sort(key=lambda b:b["stageIds"][0])
    from region_clearance import bore_region, slot_region, disjoint
    clearances=[]
    if slots:
        protected=[slot_region(s["feature"],bounds=s["boundsMm"]) for s in slots]
        for b in candidates:
            region=bore_region(features[b["stageIds"][0]],mutation)
            if any(not disjoint(region,s,clearances) for s in protected):
                raise SelectorConflict("INTERACTING_TARGETS","Affected bore region touches a slot or separation could not be certified.",details([b]))
    compiled=[compile_target(b["stageIds"][0],features[b["stageIds"][0]],mutation) for b in candidates]
    evidence={"version":VERSION,"scope":"certified-straight-single-stage-through-bores",
              "inventoryComplete":True,"eligibleCount":len(inventory),"filteredCount":filtered_count,
              "candidates":details(candidates),"classifiedSlots":slots,"nativeClearances":clearances}
    return compiled,evidence


def compile_target(idx,f,mutation):
    compiled=dict(featureId=idx,axis=f["axis"],centerMm=f["center"],expectedDiameterMm=f["diameter"])
    if mutation["kind"]=="fill":
        compiled.update(kind="fillThroughBore",expectedStartMm=f["start"],expectedEndMm=f["end"])
    else:
        target=mutation["targetDiameterMm"]
        if abs(target-f["diameter"])<EPS:
            raise SelectorConflict("NO_CHANGE","Target diameter already matches the measured bore.",[dict(f,id=idx)])
        compiled.update(kind="resizeBore",targetDiameterMm=target)
    return compiled


def bind(shape,features,operation):
    compiled,evidence=bind_set(shape,features,operation)
    return compiled[0],evidence
