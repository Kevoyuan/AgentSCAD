"""Experimental, offline host-agent bridge. Never returns an accepted STEP.

The caller supplies the original file and instruction *again* at draft time.
Never read either from the model. The only model input to the executor is a
closed JSON vocabulary of references, not source code or a native plan.
"""
from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
AXES = "XYZ"
FILL_PAIR = "fillThroughBorePair"
PAIR, FILL, RESIZE, TRIM = "relocateBorePair", "fillThroughBore", "resizeBore", "trimToAxialBounds"
# Lexical unit conversion only. Language interpretation belongs to the host.
NUMBER = re.compile(r"(?P<n>[+\-−]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+))"
                    r"(?:[ \t]*(?P<unit>mm|cm|inches|inch|in|毫米|厘米|英寸)(?![a-zA-Z]))?", re.I)
SCALE = {"mm":1, "cm":10, "in":25.4, "inch":25.4, "inches":25.4,
         "毫米":1, "厘米":10, "英寸":25.4}
COORD = re.compile(r"(?<![A-Za-z])([XYZ])\s*(?:[=:：]\s*)?$", re.I)


class Refusal(ValueError):
    """No executable candidate under the declared scope."""


def need(ok, reason):
    if not ok:
        raise Refusal(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, allow_nan=False).encode("utf-8")


def numbers(raw):
    result = []
    for m in NUMBER.finditer(raw):
        unit = (m["unit"] or "mm").lower()
        value = float(m["n"].replace("−","-")) * SCALE[unit]
        need(math.isfinite(value) and abs(value) <= 1e6, "out-of-range dimension")
        prefix = COORD.search(raw[:m.start()])
        result.append(dict(text=m[0], start=m.start(), end=m.end(), mm=round(value,11),
                           coordinate=prefix[1].upper() if prefix else None))
    return result


def packet(report, raw):
    need(report["sourceStatus"]["eligibleForSingleSolidEdit"] is True, "ineligible STEP")
    need(raw.strip() and len(raw) <= 8192 and "\x00" not in raw, "invalid request")
    need(not report["boreRelations"].get("truncated"), "incomplete bore inventory")
    through = {b["stageIds"][0] for b in report["boreRelations"]["bores"]
               if b["access"] == "through" and len(b["stageIds"]) == 1
               and len(b["ends"]) == 2 and all(e["kind"] == "planarOpening" for e in b["ends"])}
    features = [{k: f[k] for k in ("id","axis","center","start","end","diameter")}
                for f in report["features"] if f["kind"] == "bore" and f["id"] in through]
    data = dict(version="step-intent/2", sourceSha256=report["sourceSha256"],
                request=raw, requestSha256=digest(raw.encode("utf-8")), numbers=numbers(raw),
                frame="native", features=features, extremeFaces=report["extremeFaces"])
    return {**data,"contextSha256":digest(encode(data))}


def unique(pairs):
    need(len(dict(pairs)) == len(pairs), "duplicate JSON key")
    return dict(pairs)


def parse(data):
    def invalid(_):
        raise Refusal("invalid JSON number")
    return json.loads(data, object_pairs_hook=unique, parse_constant=invalid)


def cli(work, *args):
    result = subprocess.run(["bun",str(ROOT / "src/cli/agentscad.ts"),
                             "--workspace",str(work),"--json","step",*args],
                            cwd=ROOT, capture_output=True, timeout=180, check=False)
    if result.returncode:
        raise Refusal(f"native {args[0]} failed: {result.stdout[-1400:].decode(errors='replace')}")
    response = parse(result.stdout)
    need(response["success"] is True and response["status"] == "COMPLETED"
         and response["execution"]["llmCalls"] == 0, "native gate did not complete offline")
    return response["result"]


def inspect(work, name):
    report = cli(work,"inspect",name)
    need(report["sourceSha256"] == digest((work / name).read_bytes()), "inspection SHA mismatch")
    return report


def bridge():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)
    for command in ("prepare","draft","compare","audit-compound"):
        p = sub.add_parser(command)
        p.add_argument("source",type=Path)
        p.add_argument("--request",required=True,type=Path, help="original UTF-8 file; no normalization")
        if command in ("draft","compare","audit-compound"):
            p.add_argument("--proposal",required=True,type=Path)
        if command in ("draft","compare"):
            p.add_argument("--out",required=True,type=Path,help="new directory only")
        if command in ("compare","audit-compound"): p.add_argument("--intent",required=True,type=Path,help="independently elicited intent record")
    opt = ap.parse_args()
    with tempfile.TemporaryDirectory(prefix="step-intent-") as tmp:
        work = Path(tmp)
        raw = opt.request.read_bytes().decode("utf-8")
        (work / "source.step").write_bytes(opt.source.read_bytes())
        if opt.command == "audit-compound":
            from step_compound_review import audit
            need(0<len(raw)<=8192 and opt.intent.stat().st_size<=131072 and opt.proposal.stat().st_size<=131072,"oversized review input")
            receipt=audit(work/"source.step",raw,parse(opt.intent.read_bytes()),parse(opt.proposal.read_bytes()))
            print(encode(receipt).decode())
            return 10  # advisory match only; this command never creates a STEP
        context = packet(inspect(work,"source.step"),raw)
        if opt.command == "prepare":
            print(encode(context).decode())
            return 0
        data = opt.proposal.read_bytes()
        need(len(data) <= 131072, "oversize proposal")
        proposal=parse(data)
        if opt.command=="compare":
            raw_intent=opt.intent.read_bytes()
            need(len(raw_intent)<=131072,"oversize intent record")
            intent=parse(raw_intent)
            plan=agreement(context,intent,proposal)
            return draft(work,context,intent,opt.out,agreement_plan=plan,independent_proposal=proposal)
        return draft(work, context, proposal, opt.out)


def close(a,b):
    return abs(a-b) <= 1e-5


def dimensions(ctx, proposal):
    """Treat every quantitative token as an obligation, including coordinates."""
    p = proposal
    need(type(p) is dict and p.get("contextSha256") == ctx["contextSha256"],
         "stale source, request or inventory")
    if set(p) == {"contextSha256","unresolved"}:
        raise Refusal("unresolved by planner: " + str(p["unresolved"])[:400])
    need(set(p) == {"contextSha256","kind","frame","axis","spacingAxis","featureIds",
                    "anchor","roles","clauses","assumptions","protections"}, "unexpected proposal fields")
    kind, axis, spacing = p["kind"],p["axis"],p["spacingAxis"]
    need(p["frame"] == "native" and axis in tuple(AXES), "unknown or unverified frame")
    need(type(p["featureIds"]) is list and all(type(i) is int and i>=0 for i in p["featureIds"]),
         "invalid feature references")
    need(kind in (RESIZE,FILL,PAIR,FILL_PAIR,TRIM), "unsupported operation")
    if kind in (PAIR,FILL_PAIR):
        need(spacing in tuple(AXES) and spacing != axis, "invalid spacing direction")
    else:
        need(spacing is None, "unexpected spacing axis")
    anchors = {TRIM:("midpoint","min","max"), PAIR:("midpoint","fixed")}
    need(p["anchor"] in anchors.get(kind, ("center",)), "unsupported anchor")
    need(type(p["assumptions"]) is list and all(isinstance(s,str) and s.strip()
         for s in p["assumptions"]), "malformed assumptions")
    need(type(p["clauses"]) is list and 0 < len(p["clauses"]) <= 96, "missing clause evidence")
    for clause in p["clauses"]:
        need(type(clause) is dict and set(clause)=={"text","role"}
             and type(clause["text"]) is str and clause["text"].strip()
             and clause["role"] in ("operation","selector","anchor","preserve"),
             "invalid or unresolved clause")
    labels = [c["role"] for c in p["clauses"]]
    need("operation" in labels and "".join(c["text"] for c in p["clauses"]) == ctx["request"],
         "missing or altered original instruction span")
    if kind in (PAIR,TRIM):
        need("anchor" in labels or p["assumptions"], "missing anchor evidence or explicit assumption")

    protected = p["protections"]
    need(type(protected) is list and len(protected) <= 32, "invalid protection list")
    need(not protected or "preserve" in labels, "missing preserve clause")
    for item in protected:
        need(type(item) is dict and set(item)=={"kind","axis","spacingAxis","featureIds"}
             and item["kind"] in ("bore","pair","extent","otherBores")
             and item["axis"] in tuple(AXES) and type(item["featureIds"]) is list
             and all(type(i) is int and i>=0 for i in item["featureIds"]), "invalid protection")
        if item["kind"]=="pair":
            need(item["spacingAxis"] in tuple(AXES) and item["spacingAxis"]!=item["axis"],
                 "invalid protected pitch direction")
        else:
            need(item["spacingAxis"] is None, "unexpected protected pitch direction")

    roles=p["roles"]
    need(type(roles) is list and len(roles)==len(ctx["numbers"]) and all(
        type(r) is str for r in roles), "every original number needs one role")
    # Each fact lives in a scope. Never reuse an unrelated bore's size or
    # coordinates to choose the target (or silently discard a protection).
    slots = {"":(p,{})}
    slots.update({f"keep{i}":(item,{}) for i,item in enumerate(protected)})
    cursor = 0
    intervals = []
    for c in p["clauses"]:
        end = cursor+len(c["text"])
        intervals.append((cursor,end,c["role"]))
        cursor = end
    for token,label in zip(ctx["numbers"],roles):
        scope,_,role=label.rpartition(".")
        need(scope in slots and label==(scope+"." if scope else "")+role,
             "unbound dimension scope")
        item,values=slots[scope]
        span = next((name for lo,hi,name in intervals if lo<=token["start"] and token["end"]<=hi),None)
        need(span is not None and (span=="preserve")==bool(scope), "dimension outside its clause")
        coord=token["coordinate"]
        if coord:
            need(role==coord or (role=="fixed" and coord==item["spacingAxis"])
                 or (role in ("min","max") and coord==item["axis"]), "coordinate label conflict")
        mm=token["mm"]
        need(role not in values or close(values[role],mm), "conflicting dimension claims")
        if role=="count":
            need(token["text"].isascii() and token["text"].isdecimal()
                 and mm > 0 and mm == len(item["featureIds"]), "wrong count or count unit")
        if role=="delta":
            need(token["text"][0] in "+-−" and mm!=0, "relative delta needs a literal sign")
        if role=="decrease":
            need(not token["text"].startswith("+"), "conflicting sign")
        if role in ("diameter","before","target","increase","decrease"):
            need(mm>0, "non-positive magnitude")
        values[role]=mm

    for scope,(item,values) in slots.items():
        usage=item["kind"]
        if usage in (TRIM,"extent"):
            allowed={"before","min","max"}
        else:
            allowed={"count","diameter"} | (set(AXES)-{item["axis"],item["spacingAxis"]})
            if usage in (PAIR,FILL_PAIR,"pair"):
                allowed.add("before")
        if usage==PAIR and p["anchor"]=="fixed":
            allowed.add("fixed")
            need("fixed" in values,"missing fixed coordinate")
        if usage in (TRIM,PAIR,RESIZE):
            changes={"increase","decrease","delta"} & set(values)
            need(len(changes)<=1 and (changes or "target" in values), "missing or conflicting change")
            allowed.update(changes | {"target"})
        need(set(values) <= allowed, "unsupported dimension role")
    return slots[""][1], [slots[f"keep{i}"][1] for i in range(len(protected))]


def resolve_target(source,v):
    """The host cannot submit an invented final dimension for a relative edit."""
    options=[]
    if "target" in v:
        options.append(v["target"])
    for role,sign in (("increase",1),("decrease",-1),("delta",1)):
        if role in v:
            options.append(source+sign*v[role])
    need(options and options[0]>0 and not close(options[0],source)
         and all(close(options[0],x) for x in options), "contradictory or invalid target")
    return options[0]


def validate_bounds(ctx,axis,vals):
    lo,hi = bounds(ctx,axis)
    for k,x in (("min",lo),("max",hi),("before",hi-lo)):
        need(k not in vals or close(vals[k],x), "conflicting source bounds")
    return lo,hi


def protections(ctx,p,claims,after=None):
    """Rebind each protection from physical properties, independent of target choice."""
    checks=[]
    for spec,v in zip(p["protections"],claims,strict=True):
        kind,axis = spec["kind"],spec["axis"]
        if kind=="extent":
            need(not spec["featureIds"],"unexpected extent IDs")
            lo,hi=validate_bounds(ctx,axis,v)
            need(not(p["kind"]==TRIM and axis==p["axis"]),"cannot trim protected extent")
            if after is not None:
                start,end=validate_bounds(after,axis,v)
                need(close(lo,start) and close(hi,end), "protected boundary moved")
            checks.append(dict(kind=kind,axis=axis,boundsMm=[lo,hi]))
            continue
        if kind=="otherBores":
            group=[f for f in ctx["features"] if f["axis"]==axis and f["id"] not in p["featureIds"]]
            need(group and all(matches(f,spec,v) for f in group), "other bore claims conflict")
        else:
            group=select_bores(ctx,spec,v)
        need(sorted(f["id"] for f in group)==sorted(spec["featureIds"])
             and not set(spec["featureIds"]).intersection(p["featureIds"]),
             "wrong or overlapping protection references")
        observed=[]
        if after is not None:
            for f in group:
                matches_after=[g for g in after["features"] if same_feature(f,g)]
                need(len(matches_after)==1, "protected bore moved or changed")
                observed.append(matches_after[0])
        checks.append(dict(kind=kind,source=group,observed=observed))
    return checks


def member(f):
    return dict(featureId=f["id"],axis=f["axis"],centerMm=f["center"],
                expectedDiameterMm=f["diameter"],expectedStartMm=f["start"],expectedEndMm=f["end"])


def bounds(ctx, axis):
    return tuple(next(f["positionMm"] for f in ctx["extremeFaces"]
                      if f["axis"]==axis and f["direction"]==d) for d in (-1,1))


def matches(f,spec,v):
    return (f["axis"]==spec["axis"]
            and ("diameter" not in v or close(f["diameter"],v["diameter"]))
            and all(close(f["center"][i], v[a]) for i,a in enumerate(AXES) if a in v))


def select_bores(ctx,p,v):
    """Resolve untrusted references by geometry, never by ID tie-breaking."""
    bores = [f for f in ctx["features"] if matches(f,p,v)]
    if p["kind"] not in (PAIR,FILL_PAIR,"pair"):
        need(len(bores)==1, "bore selection absent or ambiguous")
        return bores
    idx = AXES.index(p["spacingAxis"])
    # Avoid quadratic work on dense patterns outside this pilot's scope.
    need(len(bores)<=256, "pair search requires a narrower selector")
    pairs = []
    for a,b in itertools.combinations(sorted(bores,key=lambda f:f["center"][idx]),2):
        x,y = a["center"][idx],b["center"][idx]
        if (all(close(a[k],b[k]) for k in ("start","end","diameter"))
            and all(close(a["center"][i],b["center"][i]) for i in range(3) if i!=idx)
            and y-x > a["diameter"]
            and ("before" not in v or close(y-x, v["before"]))
            and ("fixed" not in v or close(x,v["fixed"]) or close(y,v["fixed"]))):
            pairs.append([a,b])
    need(len(pairs)==1, "pair selection absent or ambiguous")
    return pairs[0]


def bind(ctx,p):
    vals,claims = dimensions(ctx,p)
    protections(ctx,p,claims)
    axis,kind,anchor = p["axis"],p["kind"],p["anchor"]
    if kind == TRIM:
        lo,hi=validate_bounds(ctx,axis,vals)
        vals["target"]=resolve_target(hi-lo,vals)
        delta = hi-lo-vals["target"]
        need(delta>0 and not p["featureIds"], "not a valid axial trim")
        shift = {"min":0, "max":delta,"midpoint":delta/2}[anchor]
        op = dict(kind=kind,axis=axis,expectedMinMm=lo,expectedMaxMm=hi,
                  targetMinMm=lo+shift,targetMaxMm=lo+shift+vals["target"])
    else:
        group = select_bores(ctx,p,vals)
        need(sorted(p["featureIds"]) == sorted(f["id"] for f in group), "unbound or wrong feature")
        if kind == PAIR:
            idx = AXES.index(p["spacingAxis"])
            gap = group[1]["center"][idx]-group[0]["center"][idx]
            vals["target"]=resolve_target(gap,vals)
            op = dict(kind=kind,spacingAxis=p["spacingAxis"],expectedSpacingMm=gap,
                      targetSpacingMm=vals["target"],members=[member(f) for f in group])
            if anchor=="fixed":
                op["fixedFeatureId"] = next(f["id"] for f in group if close(f["center"][idx],vals["fixed"]))
        elif kind==FILL_PAIR:
            shared=next(a for a in AXES if a not in (axis,p["spacingAxis"]))
            op=dict(kind=kind,sharedCoordinateAxis=shared,members=[member(f) for f in group])
        else:
            op = dict(kind=kind,**member(group[0]))
            if kind==RESIZE:
                del op["expectedStartMm"],op["expectedEndMm"]
                op["targetDiameterMm"] = resolve_target(group[0]["diameter"],vals)
    return dict(version=1,sourceSha256=ctx["sourceSha256"],operation=op)


def same_feature(a,b):
    return (a["axis"] == b["axis"]
            and all(close(a[k],b[k]) for k in ("start","end","diameter"))
            and all(close(x,y) for x,y in zip(a["center"],b["center"],strict=True)))


def readback(ctx,p,after):
    """Check actual re-inspected bore inventory, not the executor's selected IDs."""
    vals,claims = dimensions(ctx,p)
    protected=protections(ctx,p,claims,after)
    axis,kind,s = p["axis"],p["kind"],p["spacingAxis"]
    expect = {f["id"]:{**f,"center":list(f["center"])} for f in ctx["features"]}
    envelope = {a:bounds(ctx,a) for a in AXES}
    if kind == TRIM:
        lo,hi = bounds(after,axis)
        old_lo,old_hi = envelope[axis]
        def datum(start,end):
            return {"min":start,"max":end,"midpoint":(start+end)/2}[p["anchor"]]
        need(close(hi-lo,resolve_target(old_hi-old_lo,vals)) and close(datum(lo,hi),datum(old_lo,old_hi)),
             "readback thickness or anchor mismatch")
        envelope[axis] = lo,hi
        for f in expect.values():
            if f["axis"]==axis:
                f["start"],f["end"] = max(lo,f["start"]),min(hi,f["end"])
    elif kind == PAIR:
        left,right = [expect[f["id"]] for f in select_bores(ctx,p,vals)]
        i = AXES.index(s)
        a,b = left["center"][i],right["center"][i]
        gap = resolve_target(b-a,vals)
        if "fixed" in vals:
            x = a if close(a,vals["fixed"]) else b-gap
        else:
            x = (a+b-gap)/2
        left["center"][i],right["center"][i] = x,x+gap
    elif kind == RESIZE:
        bore=expect[p["featureIds"][0]]
        bore["diameter"]=resolve_target(bore["diameter"],vals)
    else:
        for i in p["featureIds"]:
            del expect[i]
    for a in AXES:
        need(all(close(x,y) for x,y in zip(envelope[a],bounds(after,a))),
             "readback changed unrelated extent")
    remaining = list(after["features"])
    matches = []
    for source,f in expect.items():
        found = [g for g in remaining if same_feature(f,g)]
        need(len(found)==1, "readback lost, moved, or ambiguously matched a bore")
        remaining.remove(found[0])
        matches.append({"sourceId":source,"outputId":found[0]["id"]})
    need(not remaining, "unexplained new through-bore")
    return dict(protectionChecks=protected,extremaMm=envelope,throughBoreMatches=matches,
                measuredFeatures=after["features"],numericPostconditions="PASS")


def proof(result,plan):
    d = result["diagnostics"]
    gate = d["stepReadbackGate"]
    need(result.get("reviewRequired") is False and gate["solidCount"]==gate["shellCount"]==1
         and d["structuredPlan"] == plan and d["verification"], "missing native plan proof")
    outside = d["outsideChangeMm3"]
    need(type(outside) in (float,int) and 0 <= outside <= .001, "missing or failed outside proof")
    return d


def agreement(ctx, intent, proposal):
    """Compare separately supplied interpretations; never certify prose from agreement alone.

    This deliberately narrow domain is a single axial trim on a measured, single-solid
    source. There are no text patterns here: roles are data, numbers come from prepare.
    """
    for name,r in (("reader",intent),("planner",proposal)):
        need(type(r) is dict and r.get("contextSha256")==ctx["contextSha256"],name+": stale request/source")
        if set(r)=={"contextSha256","unresolved"}:
            need(isinstance(r["unresolved"],str) and r["unresolved"].strip(),name+": missing clarification")
            raise Refusal(name+" requests clarification: "+r["unresolved"][:400])
    need(set(intent)=={"contextSha256","kind","axis","fixedEnd","through","roles","clauses"}
         and intent["kind"]=="axialTrimIntent", "unsupported intent record")
    need(set(proposal)=={"contextSha256","plan"},"unexpected proposal fields")
    a,k=intent["axis"],intent["fixedEnd"]
    need(a in tuple(AXES) and k in ("min","max"),"missing native axis or unique anchor")
    lo,hi=bounds(ctx,a)
    extremes=[f for f in ctx["extremeFaces"] if f["axis"]==a]
    need(len(extremes)==2 and all(f["planarFaceCount"]==1 for f in extremes),"not one planar end at each extremum")
    fixed,old,sign=(lo,hi,1) if k=="min" else (hi,lo,-1)
    clauses=intent["clauses"]; roles=intent["roles"]
    need(type(clauses) is list and 0<len(clauses)<=96 and all(type(c) is dict
        and set(c)=={"text","role"} and type(c["text"]) is str and c["text"].strip()
        and c["role"] in ("operation","anchor","preserve","context") for c in clauses),"invalid clause evidence")
    labels={c["role"] for c in clauses}
    need({"operation","anchor"}<=labels and "".join(c["text"] for c in clauses)==ctx["request"],"unbound clauses or missing explicit anchor")
    need(intent["through"] in ("all","none") and (intent["through"]=="all")==("preserve" in labels),"unbound preservation obligation")
    need(type(roles) is list and len(roles)==len(ctx["numbers"]),"every number needs a role")
    choices=[];ends=[];pos=0
    for c in clauses:
        ends.append((pos,pos+len(c["text"]),c["role"]));pos+=len(c["text"])
    for n,r in zip(ctx["numbers"],roles):
        m=NUMBER.fullmatch(n["text"])
        need(m and m["unit"] is not None,"explicit units required")
        v=n["mm"]; coord=n["coordinate"]
        span=next((group for l,u,group in ends if l<=n["start"] and n["end"]<=u),None)
        need(r in ("sourceMin","sourceMax","fixedCoordinate","targetCoordinate","targetThickness","removeThickness")
             and span in ("operation","anchor","context"),"unsupported numeric role or span")
        if r in ("targetThickness","removeThickness"):
            need(coord is None and v>0 and span=="operation","coordinate is not a thickness")
            choices.append(fixed+sign*v if r=="targetThickness" else old-sign*v)
        elif r=="targetCoordinate":
            need(coord==a and span=="operation","destination must be an explicit native coordinate")
            choices.append(v)
        else:
            need(coord==a and abs(v-{"sourceMin":lo,"sourceMax":hi,"fixedCoordinate":fixed}[r])<=1e-8,
                 "source coordinate or fixed datum mismatch")
            if r=="fixedCoordinate":need(span=="anchor","fixed coordinate belongs to anchor evidence")
    need(choices and all(abs(x-choices[0])<=1e-8 for x in choices),"missing or contradictory targets")
    new=choices[0];need(lo<new<hi,"not an inward single-end trim")
    # Account for the complete simple-through-bore inventory; never use unstable
    # output IDs to prove preservation. Unsupported transverse geometry must abstain.
    fs=ctx["features"]
    need(intent["through"]!="all" or fs,"stated through-hole not found")
    need(all(f["axis"]==a and close(f["start"],lo) and close(f["end"],hi) for f in fs),"unsupported bore inventory")
    low,high=(lo,new) if k=="min" else (new,hi)
    expected=dict(kind=TRIM,axis=a,expectedMinMm=lo,expectedMaxMm=hi,targetMinMm=low,targetMaxMm=high)
    p=proposal["plan"]
    need(type(p) is dict and set(p)=={"version","sourceSha256","operation"}
         and type(p["version"]) is int and p["version"]==1 and p["sourceSha256"]==ctx["sourceSha256"],"invalid source-bound plan")
    op=p["operation"]
    need(type(op) is dict and op.keys()==expected.keys() and op["kind"]==TRIM and op["axis"]==a,
         "plan operator/axis does not match intent")
    for field in ("expectedMinMm","expectedMaxMm","targetMinMm","targetMaxMm"):
        v=op[field]
        need(type(v) in (float,int) and math.isfinite(v) and abs(v-expected[field])<=1e-8,"plan disagrees on "+field)
    return p

def agreement_readback(ctx,plan,after):
    op=plan["operation"]; axis=op["axis"]
    for a in AXES:
        required=(op["targetMinMm"],op["targetMaxMm"]) if a==axis else bounds(ctx,a)
        need(all(close(x,y) for x,y in zip(required,bounds(after,a))),"readback has wrong bounds")
    remaining=list(after["features"]); checked=[]
    for src in ctx["features"]:
        expected={**src,"start":op["targetMinMm"],"end":op["targetMaxMm"]}
        matched=[f for f in remaining if same_feature(f,expected)]
        need(len(matched)==1,"through-hole openness, axis, center or diameter changed")
        remaining.remove(matched[0]); checked.append(src["id"])
    need(not remaining,"unexpected through-hole")
    return {"axialBounds":"matched","unrelatedBounds":"matched","openThroughBoreSourceIds":checked}


def draft(work,ctx,p,out,*,agreement_plan=None,independent_proposal=None):
    need(not out.exists() and not out.is_symlink(), "output exists")
    plan = agreement_plan if agreement_plan is not None else bind(ctx,p)
    (work / "plan.json").write_bytes(encode(plan))
    result = cli(work,"edit","source.step","--plan","plan.json","--out","candidate",
                 "--no-preview","--no-vision")
    diagnostics = proof(result,plan)
    if agreement_plan is not None:
        need(diagnostics.get("verification")=="full","full native material proof required")
    name = "candidate/model.step"
    after = packet(inspect(work,name),ctx["request"])
    checks = agreement_readback(ctx,plan,after) if agreement_plan is not None else readback(ctx,p,after)
    step = (work / name).read_bytes()
    need(digest(step) == after["sourceSha256"] and
         digest((work/"source.step").read_bytes()) == ctx["sourceSha256"], "changed STEP")
    state = dict(status="PARTIAL",accepted=False,benchmarkEligible=False,reviewRequired=True,
                 intentVerification="NOT_RUN",hasAssumptions=bool(p.get("assumptions")),
                 draftSha256=digest(step))
    if agreement_plan is not None:
        state["typedPlanAgreement"]="MATCH"; state["readerIndependence"]="external-caller-responsibility"
    ledger = dict(**state,context=ctx,proposal=p,structuredPlan=plan,
                  numericBindings=[{**n,"role":r} for n,r in zip(ctx["numbers"],p["roles"])],
                  proseClaims=[{**c,"semanticCheck":"NOT_RUN"} for c in p["clauses"]],
                  readback=checks,nativeProof=diagnostics)
    if agreement_plan is not None:
        ledger["intentReader"]=ledger.pop("proposal"); ledger["proposal"]=independent_proposal
    # Reserve a *new* directory first; not even an empty directory may be reused.
    # Publish only a review artifact and never a model.step outside the temporary workspace.
    out.mkdir(mode=0o700)
    with (out / "draft.json").open("xb") as f:
        f.write(encode(ledger))
    with (out / "draft.step").open("xb") as f:
        f.write(step)
    print(encode(state).decode())
    return 10


if __name__ == "__main__":
    try:
        sys.exit(bridge())
    except (OSError,ValueError,TypeError,KeyError,IndexError,RecursionError,
            StopIteration,OverflowError,subprocess.TimeoutExpired) as exc:
        failure = {"status":"NO_DRAFT","accepted":False,"benchmarkEligible":False,"reason":str(exc)[:1600]}
        if sys.argv[1:2] == ["audit-compound"] and hasattr(exc,"reason_class"):
            failure["reasonClass"] = exc.reason_class
        print(json.dumps(failure))
        sys.exit(2)
