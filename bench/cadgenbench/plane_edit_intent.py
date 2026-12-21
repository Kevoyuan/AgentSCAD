"""Parse editing facts separately from source-bound plane selection.

Only fully consumed English forms below are executable. No axis remapping, guessing
coordinates, rendering/model dependency, or numerical proof changes.
"""
from dataclasses import dataclass
from decimal import Decimal
import re

VERSION = "step-plane-edit-intent/3"
AXES = "XYZ"
NUM = r"[+-]?(?:[0-9]{1,6}(?:\.[0-9]{1,8})?|\.[0-9]{1,8})"
# Only explicit length units; never infer a unit from preceding facts.
UNIT_SCALE_MM = {
    "mm": Decimal("1"), "millimeter": Decimal("1"), "millimeters": Decimal("1"),
    "millimetre": Decimal("1"), "millimetres": Decimal("1"),
    "cm": Decimal("10"), "centimeter": Decimal("10"), "centimeters": Decimal("10"),
    "centimetre": Decimal("10"), "centimetres": Decimal("10"),
    "in": Decimal("25.4"), "inch": Decimal("25.4"), "inches": Decimal("25.4"),
}
UNIT = "(?:" + "|".join(sorted(UNIT_SCALE_MM, key=len, reverse=True)) + ")"
MEASURE = rf"{NUM}\s*{UNIT}"
MEASURE_RE = re.compile(rf"({NUM})\s*({UNIT})")
SIDE = r"(?:top|bottom|[+-][xyz])"
SURFACE = r"(?: (?:surface|face|plane))?"
OBJECT = r"(?:post|cap|pad)"
FIX = re.compile(rf"(?:keep|leave) (?:the )?({SIDE}){SURFACE} at ([xyz])\s*=\s*({MEASURE}) (?:fixed|unchanged)")
ENDPOINTS = rf"from ([xyz])\s*=\s*({MEASURE}) (?:(up|down) )?to ([xyz])\s*=\s*({MEASURE})"
TRIM = re.compile(rf"(?:trim|shorten|cut back) (?:the )?({SIDE}){SURFACE} {ENDPOINTS}")
CAP = re.compile(rf"(raise|lift|extend) (?:just |only )?(?:the )?(shorter )?{OBJECT} (?:centered|centred) at "
                 rf"([xyz])\s*=\s*({MEASURE})\s*(?:,|and)\s*([xyz])\s*=\s*({MEASURE}) {ENDPOINTS}")
HOLE = r"(?:retain|preserve|keep) (?:the )?(?:round )?through[- ]hole(?: unchanged)?"
KEEP_REST = re.compile(rf"(?:leave|keep) (?:the )?(?:(?:taller {OBJECT} and (?:the )?base)|all other (?:material|geometry)|the rest) (?:alone|unchanged)")

class PlaneIntentConflict(ValueError):
    """Recognized family, but the stated facts cannot authorize an edit."""

@dataclass(frozen=True)
class Intent:
    kind: str
    axis: str
    direction: int
    original: float
    target: float
    clauses: tuple[str, ...]
    fixed: float | None = None
    center: tuple[float, ...] | None = None
    keep_bore: bool = False
    require_taller: bool = False


def _side(word):
    if word in ("top", "bottom"):
        return "Z", 1 if word == "top" else -1
    return word[1].upper(), 1 if word[0] == "+" else -1


def _mm(measure):
    matched = MEASURE_RE.fullmatch(measure)
    if not matched:
        raise PlaneIntentConflict("Specify an explicit length unit.")
    value = Decimal(matched[1])*UNIT_SCALE_MM[matched[2]]
    # Preserve the original coordinate range after normalization.
    if abs(value) >= Decimal("1000000"):
        raise PlaneIntentConflict("The converted coordinate exceeds the supported range.")
    return float(value)


def _direction(a, b, spoken, axis):
    if a == b or (spoken and (axis != "Z" or (spoken == "up") != (b > a))):
        raise PlaneIntentConflict("The requested movement and target coordinates disagree.")
    return 1 if b > a else -1


def parse(instruction):
    if not isinstance(instruction, str) or len(instruction) > 8192:
        return None
    text = " ".join(instruction.casefold().replace("−", "-").split())
    # Split complete clauses, not decimal points. Numbers and all extra actions
    # must either be consumed or rejected before legacy dispatch.
    clauses = tuple(c.strip().removesuffix(".") for c in re.split(r";\s*|(?<=\.)\s+", text))
    first, *rest = clauses
    if m := TRIM.fullmatch(first):
        side, x, a, up, y, b = m.groups()
        axis, sign = _side(side)
        a, b = _mm(a), _mm(b)
        if x.upper() != axis or y.upper() != axis or _direction(a,b,up,axis) != -sign:
            raise PlaneIntentConflict("Trim must move the named native face inward on its stated axis.")
        # Treat preservation/fixed-datum statements as independent facts.
        # Punctuation and fact order do not change the edit contract.
        facts = [fact.strip() for clause in rest
                 for fact in re.split(r" and (?=(?:retain|preserve|keep|leave)\b)", clause)]
        fixed_facts = []
        preserve = 0
        for fact in facts:
            if f := FIX.fullmatch(fact):
                if _side(f[1]) != (axis,-sign) or f[2].upper()!=axis:
                    raise PlaneIntentConflict("Confirm the signed opposite native plane.")
                fixed_facts.append(_mm(f[3]))
            elif re.fullmatch(HOLE,fact):
                preserve += 1
            else:
                raise PlaneIntentConflict("Confirm the signed opposite native plane and the exact preservation request.")
        if len(fixed_facts)!=1 or preserve>1:
            raise PlaneIntentConflict("Name one fixed opposite plane and at most one through-hole preservation fact.")
        return Intent("trimToAxialBounds",axis,sign,a,b,clauses,fixed=fixed_facts[0],keep_bore=bool(preserve))
    if m := CAP.fullmatch(first):
        verb, short, x, u, y, v, k, a, up, l, b = m.groups()
        axis = k.upper()
        a,b = _mm(a),_mm(b)
        sign = _direction(a,b,up,axis)
        if (k!=l or {x,y,k} != set("xyz") or (verb in ("raise","lift") and (axis!="Z" or sign!=1))
                or len(rest)>1 or (rest and not KEEP_REST.fullmatch(rest[0]))):
            raise PlaneIntentConflict("Confirm both transverse coordinates and one outward movement; extra edits are not applied.")
        coords = {x.upper():_mm(u),y.upper():_mm(v),axis:a}
        return Intent("extendPlanarFace",axis,sign,a,b,clauses,
                      center=tuple(coords[c] for c in AXES),
                      require_taller=bool(short) or bool(rest and "taller" in rest[0]))
    # Fence malformed or partial members of this new family from less-specific
    # legacy matchers (e.g. interpreting a final 'by n mm' as a different edit).
    if ((re.match(rf"(?:trim|shorten|cut back) (?:the )?{SIDE}{SURFACE}\b", first)
         and re.search(r"[xyz]\s*=", first))
            or (re.match(rf"(?:raise|lift|extend) (?:just |only )?(?:the )?(?:shorter )?{OBJECT}\b", first)
                and re.search(r"centr(?:ed)|centered|[xyz]\s*=", first))):
        raise PlaneIntentConflict("Complete the measured plane edit or supply a source-bound typed plan.")
    return None


def bind(shape, intent, features):
    from edit import EPS, axis_planar_faces

    axis, sign = intent.axis,intent.direction
    i = AXES.index(axis)
    faces = [row for _,row in axis_planar_faces(shape) if row["axis"] == axis]
    if intent.kind == "extendPlanarFace":
        from math import dist
        choices = [f for f in faces if f["direction"]==sign and dist(f["centerMm"], intent.center)<EPS]
        if len(choices)!=1:
            raise PlaneIntentConflict("The stated center and direction do not bind one native planar cap.")
        cap = choices[0]
        if intent.require_taller and not any(
                f["direction"]==sign and (f["centerMm"][i]-intent.original)*sign > EPS for f in faces):
            raise PlaneIntentConflict("The named cap has no taller same-facing cap in the source.")
        return {"kind":intent.kind,"axis":axis,"direction":sign,
                "expectedCenterMm":cap["centerMm"],"expectedAreaMm2":cap["areaMm2"],
                "distanceMm":(intent.target-cap["centerMm"][i])*sign}

    box = shape.bounding_box()
    lo,hi = tuple(box.min)[i],tuple(box.max)[i]
    measured, fixed = (hi,lo) if sign>0 else (lo,hi)
    if abs(intent.original-measured)>=EPS or abs(intent.fixed-fixed)>=EPS:
        raise PlaneIntentConflict("The original and fixed planes must match both measured native extrema.")
    if not lo+EPS < intent.target < hi-EPS:
        raise PlaneIntentConflict("The target plane must be strictly inside the source bounds.")
    if (sum(f["direction"]==sign and abs(f["centerMm"][i]-measured)<EPS for f in faces)!=1
            or not any(f["direction"]==-sign and abs(f["centerMm"][i]-fixed)<EPS for f in faces)):
        raise PlaneIntentConflict("The moving extreme must be one planar face and the fixed side must be measured.")
    if intent.keep_bore:
        from bore_relations import bore_relations
        graph = bore_relations(shape,features)
        bores = [b for b in graph["bores"] if b["access"]=="through" and len(b["stageIds"])==1
                 and b["ends"] and all(e["kind"]=="planarOpening" for e in b["ends"])
                 and features[b["stageIds"][0]]["axis"]==axis
                 and abs(features[b["stageIds"][0]]["start"]-lo)<EPS
                 and abs(features[b["stageIds"][0]]["end"]-hi)<EPS]
        if graph["truncated"] or len(bores)!=1:
            raise PlaneIntentConflict("The named through-hole does not bind uniquely across both trim planes.")
    return {"kind":intent.kind,"axis":axis,"expectedMinMm":lo,"expectedMaxMm":hi,
            "targetMinMm":lo if sign>0 else intent.target,"targetMaxMm":intent.target if sign>0 else hi}
