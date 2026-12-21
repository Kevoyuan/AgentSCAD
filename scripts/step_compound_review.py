"""Optional, no-write comparison for independent desk/furniture compound edit obligations.
Never decides that geometrically eligible work is an accepted edit or runs a model.
"""
from pathlib import Path
import math
import sys
from step_intent import AXES, NUMBER, Refusal, digest, encode, need, numbers


class ReviewRefusal(Refusal):
    """Machine category assigned at a checked branch, never from model prose."""
    def __init__(self, reason_class, message):
        super().__init__(message)
        self.reason_class = reason_class


def require(condition, reason_class, message):
    if not condition:
        raise ReviewRefusal(reason_class, message)


def compile_clauses(raw, clauses):
    """Bind all literal scalar spans, independently of planner actions and IDs."""
    need(isinstance(clauses,list) and 1<=len(clauses)<=32,"invalid obligation count")
    need(all(isinstance(c,dict) and set(c)=={"text","kind","axis","direction","roles"}
             and isinstance(c["text"],str) and c["text"].strip() for c in clauses)
         and "".join(c["text"] for c in clauses)==raw,"obligations do not cover the original request")
    edits,keeps=[],[]
    # Tokenize the complete request first, so splitting a token at a clause boundary
    # cannot change its coordinate, unit, value or number of required obligations.
    tokens=numbers(raw);pos=0;accounted=0
    for c in clauses:
        rawpart=c["text"]; end=pos+len(rawpart)
        items=[t for t in tokens if pos<=t["start"] and t["end"]<=end];pos=end;accounted+=len(items)
        roles=c["roles"];kind=c["kind"];axis=c["axis"]
        need(isinstance(roles,list) and len(roles)==len(items) and len(set(roles))==len(roles),"missing/duplicate fact roles")
        need(isinstance(axis,str) and axis in tuple(AXES) and kind in ("extend","resize","fill","keepBore"),"unsupported obligation")
        plane=kind=="extend"
        need((plane and type(c["direction"])is int and c["direction"] in(-1,1)) or
             (not plane and c["direction"]is None),"unsupported target direction")
        vals={};coords={}
        for t,r in zip(items,roles):
            m=NUMBER.fullmatch(t["text"]); v=t["mm"];co=t["coordinate"]
            if r=="count":
                need(m and m["unit"]is None and t["text"].isascii() and t["text"].isdigit()
                     and co is None and 1<=v<=8,"count requires an explicit positive integer")
            else:
                need(m and m["unit"]is not None and math.isfinite(v),"explicit measured units required")
            if r in ("X","Y","Z"):
                need(co==r and (plane or r!=axis),"selector must be an explicit native coordinate")
                coords[r]=v
            else:
                need(co is None and r in ("count","fromDiameter","toDiameter","distance"),"unknown numeric obligation")
                vals[r]=v
        require(coords or ("fromDiameter" in vals and not plane), "EVIDENCE_UNREPRESENTABLE",
                "a measured target selector is required")
        allowed={"count"}|({"distance"} if plane else {"fromDiameter"}|({"toDiameter"} if kind=="resize" else set()))
        need(set(vals)<=allowed and (kind!="resize" or vals.get("toDiameter",0)>0)
             and (not plane or vals.get("distance",0)>0) and vals.get("fromDiameter",1)>0,"unsupported/missing dimension")
        s={"axis":axis}
        if coords:s["coordinateMm"]=coords
        if plane:s["direction"]=c["direction"]
        if "fromDiameter" in vals:s["diameterMm"]=vals["fromDiameter"]
        count=int(vals.get("count",1))
        if kind=="keepBore":
            keeps.append((s,count));continue
        mutation={"kind":kind}
        if kind=="resize":mutation["targetDiameterMm"]=vals["toDiameter"]
        if plane:mutation["distanceMm"]=vals["distance"]
        edits.append({"family":"plane" if plane else "bore","selector":s,"mutation":mutation,"expectedCount":count})
    need(accounted==len(tokens),"a number crosses clause boundaries")
    return {"kind":"composeStepEdits","actions":edits},keeps


def audit(source,raw,reader,proposal):
    src=digest(source.read_bytes());req=digest(raw.encode("utf-8"))
    for name,r in (("reader",reader),("planner",proposal)):
        require(isinstance(r,dict) and {"sourceSha256","requestSha256"} <= r.keys(),
                "INVALID_CONTRACT", name+": missing input binding")
        require(r["sourceSha256"]==src, "STALE_SOURCE", name+": stale input")
        require(r["requestSha256"]==req, "STALE_REQUEST", name+": stale input")
    for name,r in (("reader",reader),("planner",proposal)):
        if set(r)=={"sourceSha256","requestSha256","unresolved"}:
            require(isinstance(r["unresolved"],str) and r["unresolved"].strip(),
                    "INVALID_CONTRACT", name+": missing reason")
            raise ReviewRefusal("EVIDENCE_INSUFFICIENT", name+" requests clarification: "+r["unresolved"][:400])
    require(set(reader)=={"sourceSha256","requestSha256","clauses"} and set(proposal)=={"sourceSha256","requestSha256","plan"},
            "INVALID_CONTRACT", "invalid agreement envelopes")
    plan=proposal["plan"]
    require(isinstance(plan,dict) and set(plan)=={"version","sourceSha256","operation"} and type(plan["version"]) is int
            and plan["version"]==1, "INVALID_CONTRACT", "invalid original plan")
    require(plan["sourceSha256"]==src, "STALE_SOURCE", "invalid original plan")
    opr=plan["operation"]
    require(isinstance(opr,dict) and isinstance(opr.get("kind"),str), "INVALID_CONTRACT", "needs compound plan")
    require(opr["kind"] in ("composeStraightThroughBoreEdits","composeStepEdits"),
            "REVIEW_SCOPE_UNSUPPORTED", "needs compound plan")
    expected,keeps=compile_clauses(raw,reader["clauses"])
    # Both sides use the existing native binder with a single import of the exact source.
    # No cached model-supplied inspection, no duplicate editor, and no new geometry operator.
    installation=Path(__file__).resolve().parents[1]
    packaged=installation/"runtime/step"
    kernel=str(packaged if (packaged/"workspace.py").is_file() else installation/"bench/cadgenbench")
    if kernel not in sys.path:sys.path.insert(0,kernel)
    from build123d import import_step
    from edit import inspect_features
    from compound_bore_edit import bind_compound
    from workspace import inspect_source_status
    shape=import_step(source)
    require(inspect_source_status(source,shape.is_valid,len(shape.solids()))["eligibleForSingleSolidEdit"],
            "SOURCE_INELIGIBLE", "ineligible STEP")
    fs=inspect_features(shape); actual=bind_compound(shape,fs,opr); want=bind_compound(shape,fs,expected)
    def by_effect(b):
        return [t["originalBoundOperation"] for t in sorted(b["targets"],key=lambda t:encode(t["sourceFeature"]))]
    require(by_effect(want)==by_effect(actual), "PLAN_INTENT_MISMATCH", "partial, extra, wrong-target or wrong-value edit")
    changed={t["sourceFeature"]["id"] for t in actual["targets"] if t.get("family","bore")=="bore"};protected=[]
    for s,count in keeps:
        found=[f["id"] for f in want["originalInventory"] if s["axis"]==f["axis"]
               and all(abs(f["center"][AXES.index(a)]-v)<1e-8 for a,v in s.get("coordinateMm",{}).items())
               and ("diameterMm" not in s or abs(s["diameterMm"]-f["diameter"])<1e-8)]
        require(len(found)==count,
                "BOUND_TARGET_AMBIGUOUS" if count==1 and len(found)>1 else "PROTECTION_TARGET_COUNT_MISMATCH",
                "protected bore absent, ambiguous or edited")
        # Only after matching both editable target sets and the exact keep set:
        # the bound obligations themselves require keeping and changing the same bore.
        require(not changed.intersection(found), "BOUND_OBLIGATIONS_CONFLICT", "protected bore absent, ambiguous or edited")
        protected.extend(found)
    require(digest(source.read_bytes())==src, "STALE_SOURCE", "source changed")
    return dict(status="REVIEW_ONLY",typedPlanAgreement="MATCH",reasonClass="AGREES_WITH_EVIDENCE",sourceSha256=src,requestSha256=req,
                planSha256=digest(encode(plan)),boundTargetCount=len(actual["targets"]),protectedBores=sorted(set(protected)),
                geometryVerification="NOT_RUN",intentVerification="NOT_RUN",accepted=False,benchmarkEligible=False)
