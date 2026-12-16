"""Read-only hypotheses for a stated two-wall bore-pair relationship.

Never resolves a user coordinate frame or permits an edit on a guessed axis.
A circular inner rim is a wall landmark, not proof the large passage is open.
"""
import itertools
import re
from collections import defaultdict

from planar_wall_evidence import POSITION_MATCH_MM

_AXES = "XYZ"
_MAX_MATCHES = 96
_COUNT = {"one": 1, "two": 2, "three": 3, "1": 1, "2": 2, "3": 3}
_WALL_PAIR = re.compile(
    r"there are two primary walls parallel to the (?P<plane>[xyz]{2}) plane\. "
    r"the one further in the \+(?P<pos>[xyz]) direction has (?P<pos_count>one|two|three|[123]) large holes?, "
    r"the one further in the -(?P<neg>[xyz]) direction has (?P<neg_count>one|1) large hole\. "
    r"for the wall further in the -(?P<chosen>[xyz]) direction with (?:one|1) large hole, "
    r"there are (?:two|2) smaller holes in the \+(?P<offset>[xyz]) direction from that large hole "
    r"whose axes share the same (?P<shared>[xyz]) value\. (?:remove|fill) these two holes\.?"
)


def classify_paired_wall(text):
    if not isinstance(text,str) or len(text)>8192:
        return None
    m = _WALL_PAIR.fullmatch(" ".join(text.casefold().split()))
    if not m:
        return None
    a=m["pos"]
    b=m["shared"]
    if m["neg"]!=a or m["chosen"]!=a or m["offset"]!=b or b==a or set(m["plane"])!=set("xyz")-{a}:
        return None
    return {"operationFamily":"wallReferencedBorePair", "requestedWallAxis":a.upper(),
            "requestedSharedAxis":b.upper(), "negativeLargeRimCount":_COUNT[m["neg_count"]],
            "positiveLargeRimCount":_COUNT[m["pos_count"]]}


def _is_outer(face, bounds):
    interval=bounds.get(face["axis"])
    if interval is None:
        return False
    return abs(face["positionMm"]-interval[0 if face["outwardDirection"] < 0 else 1]) < POSITION_MATCH_MM


def find_frame_witnesses(evidence, intent):
    """Count circular landmarks larger than the candidate small holes.

    Enumerate right-handed signed axis permutations, never infer a coordinate
    transform. Incomplete inventories or interior support matches are explicit.
    """
    wall, shared = intent["requestedWallAxis"], intent["requestedSharedAxis"]
    by_direction = defaultdict(list)
    for f in evidence["hosts"]:
        by_direction[f["axis"],f["outwardDirection"]].append(f)
    bounds = evidence.get("axisBoundsMm",{})
    out = {"version":"step-wall-pair-frame-witness/1", "automaticFrameSelection":False,
           "inventoryComplete":not evidence["truncated"],
           "scope":"24 right-handed native axis mappings only; circular landmarks do not prove large passages.",
           "requestedFrameMatches":[], "alternateFrameMatches":[]}
    count = 0
    for perm in itertools.permutations(_AXES):
        mapping = dict(zip(_AXES,perm))
        axis, coord = mapping[wall],mapping[shared]
        i = _AXES.index(coord)
        permutation_sign = (-1)**sum(a>b for a,b in itertools.combinations(perm,2))
        remaining_axis, = set(_AXES)-{wall,shared}
        for wall_sign,transverse_sign in itertools.product((1,-1),repeat=2):
            signs={wall:wall_sign,shared:transverse_sign,
                   remaining_axis:permutation_sign*wall_sign*transverse_sign}
            unchanged=tuple(perm)==tuple(_AXES) and all(t==1 for t in signs.values())
            dest=out["requestedFrameMatches" if unchanged else "alternateFrameMatches"]
            for left in by_direction[axis,-wall_sign]:
                if not left["sameCoordinatePairs"]:
                    continue
                openings = {o["featureId"]:o for o in left["qualifiedBoreOpenings"]}
                for pair in left["sameCoordinatePairs"]:
                    if pair["coordinateAxis"]!=coord:
                        continue
                    ends = [openings.get(j) for j in pair["featureIds"]]
                    if len(ends)!=2 or not all(o and o["access"]=="through" for o in ends):
                        continue
                    threshold = max(o["diameterMm"] for o in ends)+POSITION_MATCH_MM
                    large = [c for c in left["circularInnerLoops"] if c["diameterMm"] > threshold]
                    if (len(large)!=intent["negativeLargeRimCount"] or len(large)!=1 or
                            not all((o["centerMm"][i]-large[0]["centerMm"][i])*transverse_sign > POSITION_MATCH_MM
                                    for o in ends)):
                        continue
                    for right in by_direction[axis,wall_sign]:
                        if (right["positionMm"]-left["positionMm"])*wall_sign<=POSITION_MATCH_MM:
                            continue
                        partner = [c for c in right["circularInnerLoops"] if c["diameterMm"] > threshold]
                        if len(partner)!=intent["positiveLargeRimCount"]:
                            continue
                        if count>=_MAX_MATCHES:
                            out["inventoryComplete"]=False
                            return out
                        dest.append({"requestedToStepAxes":mapping,
                                     "requestedToStepDirections":dict(sorted(signs.items())),
                                     "negativeWallFaceId":left["faceId"],
                                     "positiveWallFaceId":right["faceId"],
                                     "atBothAxisExtents":_is_outer(left,bounds) and _is_outer(right,bounds),
                                     "featureIds":pair["featureIds"],"boreIds":pair.get("boreIds",[]),
                                     "smallDiametersMm":[o["diameterMm"] for o in ends],
                                     "negativeLargeRims":large,"positiveLargeRims":partner})
                        count+=1
    for k in ("requestedFrameMatches","alternateFrameMatches"):
        out[k].sort(key=lambda m:(not m["atBothAxisExtents"], m["negativeWallFaceId"],m["positiveWallFaceId"],
                                  m["featureIds"],tuple(m["requestedToStepAxes"].values())))
    return out
