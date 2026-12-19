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

_WALL_PAIR_COMPACT = re.compile(
    r"on the exterior -(?P<neg>[xyz]) wall, fill the two smaller through holes "
    r"on the \+(?P<offset>[xyz]) side of the single large hole that share the same "
    r"(?P<shared>[xyz]) coordinate\. the opposite \+(?P<pos>[xyz]) wall has "
    r"(?P<pos_count>one|two|three|[123]) large holes?\.?"
)

# Independent clause predicates: action/count, aligned centers, native wall,
# landmark offset, and the opposite-face count. Their axes must agree.
_SIGNED_WORD = r"(?:minus|negative|plus|positive)-[xyz]|[+-][xyz]"
_TARGETED = re.compile(
    r"(?:plug|fill|close) (?:the )?(?:small(?:er)? pair|two small(?:er)? (?:through )?holes)"
    r" whose (?:cent(?:re|er) lines|axes) (?:sit at|share|have) the same ([xyz])(?: coordinate)?"
    rf" on the ({_SIGNED_WORD}) (?:exterior(?: wall)?|wall|face)"
    rf", on the ({_SIGNED_WORD}) side of its (?:only|single) (?:big|large) (?:opening|hole)"
)
_OPPOSITE = re.compile(
    rf"(?:the )?(?:far|opposite) ({_SIGNED_WORD}) (?:wall|face) has "
    r"(one|two|three|[123]) (?:big|large) (?:holes?|openings?)"
)


def _signed(word):
    if word[0] in "+-":
        return word[0], word[-1]
    return ("-" if word.startswith(("minus", "negative")) else "+"), word[-1]


def _clause_intent(text):
    clauses = re.split(r";\s*|(?<=\.)\s+", text)
    if len(clauses) != 2:
        return None
    target = _TARGETED.fullmatch(clauses[0].removesuffix("."))
    opposite = _OPPOSITE.fullmatch(clauses[1].removesuffix("."))
    if not target or not opposite:
        return None
    shared, near_wall, offset = target.groups()
    far_wall, count = opposite.groups()
    sign, wall = _signed(near_wall)
    if sign != "-" or _signed(far_wall) != ("+",wall) or _signed(offset) != ("+",shared) or shared == wall:
        return None
    return _intent(wall,shared,1,_COUNT[count])


def classify_paired_wall(text):
    if not isinstance(text,str) or len(text)>8192:
        return None
    normalized = " ".join(text.casefold().split())
    compact = _WALL_PAIR_COMPACT.fullmatch(normalized)
    if compact:
        axis, shared = compact["pos"], compact["shared"]
        if compact["neg"] != axis or compact["offset"] != shared or axis == shared:
            return None
        return _intent(axis, shared, 1, _COUNT[compact["pos_count"]])
    m = _WALL_PAIR.fullmatch(normalized)
    if not m:
        return _clause_intent(normalized)
    a=m["pos"]
    b=m["shared"]
    if m["neg"]!=a or m["chosen"]!=a or m["offset"]!=b or b==a or set(m["plane"])!=set("xyz")-{a}:
        return None
    return _intent(a, b, _COUNT[m["neg_count"]], _COUNT[m["pos_count"]])


def _intent(wall, shared, negative_count, positive_count):
    return {"operationFamily": "wallReferencedBorePair", "requestedWallAxis": wall.upper(),
            "requestedSharedAxis": shared.upper(), "negativeLargeRimCount": negative_count,
            "positiveLargeRimCount": positive_count}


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


def qualify_native_pair(shape, features, intent):
    """Compile only a unique, completely observed native exterior-wall pair."""
    from bore_relations import bore_relations
    from planar_wall_evidence import planar_wall_evidence

    graph = bore_relations(shape, features)
    evidence = planar_wall_evidence(shape, graph)
    witness = find_frame_witnesses(evidence, intent)
    matches = witness["requestedFrameMatches"]
    if (not witness["inventoryComplete"] or len(matches) != 1
            or not matches[0]["atBothAxisExtents"]):
        return witness, None
    match = matches[0]
    walls = (match["negativeWallFaceId"], match["positiveWallFaceId"])
    hosts = [h for h in evidence["hosts"] if h["faceId"] in walls]
    if (len(hosts) != 2 or any(h["innerLoopCount"] != len(h["circularInnerLoops"]) for h in hosts)):
        return witness, None
    by_id = {b["id"]: b for b in graph["bores"]}
    members = []
    if len(match["boreIds"]) != 2 or len(set(match["featureIds"])) != 2:
        return witness, None
    for bore_id, feature_id in zip(match["boreIds"], match["featureIds"], strict=True):
        bore = by_id.get(bore_id)
        if (bore is None or bore["stageIds"] != [feature_id] or bore["access"] != "through"
                or {e["face"]["id"] for e in bore["ends"]} != set(walls)):
            return witness, None
        f = features[feature_id]
        members.append({
            "featureId": feature_id, "axis": f["axis"], "centerMm": f["center"],
            "expectedDiameterMm": f["diameter"], "expectedStartMm": f["start"],
            "expectedEndMm": f["end"],
        })
    if len(members) != 2:
        return witness, None
    return witness, {"kind": "fillThroughBorePair",
                     "sharedCoordinateAxis": intent["requestedSharedAxis"], "members": members}
