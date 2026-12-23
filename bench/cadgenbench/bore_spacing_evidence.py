"""Parse one spacing constraint set and inventory source bore-pair witnesses."""
from itertools import combinations
from math import dist
import re

_MM = r"([0-9]{1,6}(?:\.[0-9]{1,8})?)\s*mm"
_REQUEST = re.compile(
    r"(?:there are )?two holes (?:(with axes |\(axes ))?(?:collinear with|parallel to) ([xyz])(\))?"
    r"(?: are)? aligned along (?:the )?([xyz]) axis"
    r"(?: at the far end of the part in the ([xyz]) direction)?\."
    rf" (increase|decrease) (?:their )?spacing from {_MM}(?: apart)?(?: center-to-center)?"
    rf" to {_MM}(?: apart)?"
    r"(?:[.;,] keep (?:the )?(left|right) (?:hole|bore) fixed"
    r"(?: at x\s*=\s*([+-]?[0-9]{1,6}(?:\.[0-9]{1,8})?)\s*mm)?)?\.?")
_AXES = "XYZ"
_MAX_PAIRS = 192


class SpacingConflict(ValueError):
    """The complete instruction cannot bind a single verified spacing edit."""


def classify_spacing(text):
    m = _REQUEST.fullmatch(text.replace("−", "-"))
    if not m:
        return None
    prefix, bore, end_paren, line, far, verb, old, target, side, coordinate = m.groups()
    if (prefix == "(axes ") != bool(end_paren):
        return None
    old, target = float(old), float(target)
    if (bore == line or far in (bore, line) or min(old, target) <= 0
            or (target <= old if verb == "increase" else target >= old)
            or (side and (line != "x" or far))):
        return None
    request = {"operationFamily": "planarBorePairSpacing", "requestedBoreAxis": bore.upper(),
               "requestedSpacingAxis": line.upper(), "requestedFarAxis": far.upper() if far else None,
               "originalSpacingMm": old, "targetSpacingMm": target}
    if side:
        request["fixedSide"] = side
        if coordinate is not None:
            request["fixedCoordinateMm"] = float(coordinate)
    return request


def parse_spacing(text):
    """Consume the entire normalized instruction before any permissive edit route."""
    if not re.search(r"\bspacing\b", text):
        return None
    request = classify_spacing(text)
    if request is None:
        raise SpacingConflict(
            "Unsupported or conflicting spacing constraints. Specify the bore and spacing axes, "
            "old and new distances in mm and, for X only, one fixed left or right hole. "
            "Separate other edits or confirm a measured relocation plan."
        )
    return request


def matching_pairs(features, request, tolerance):
    """Yield IDs in increasing native coordinate order; never substitute axes or distances."""
    line = _AXES.index(request["requestedSpacingAxis"])
    old = request["originalSpacingMm"]
    ids = [i for i,f in enumerate(features) if f["kind"] == "bore" and "facets" not in f
           and f["axis"] == request["requestedBoreAxis"]]
    for i, j in combinations(ids, 2):
        a, b = features[i], features[j]
        difference = b["center"][line] - a["center"][line]
        if (abs(dist(a["center"], b["center"]) - old) >= tolerance
                or abs(abs(difference) - old) >= tolerance
                or any(abs(a["center"][k] - b["center"][k]) >= tolerance for k in range(3) if k != line)
                or any(abs(a[k] - b[k]) >= tolerance for k in ("diameter", "start", "end"))):
            continue
        yield (i, j) if difference > 0 else (j, i)


def spacing_evidence(walls, graph, request, tolerance):
    # The catalog covers only planar rim witnesses to single-stage through bores;
    # curved, oblique and partly represented geometry is outside this conclusion.
    bores = {b["id"]: b for b in graph["bores"] if b["access"] == "through" and len(b["stages"]) == 1}
    records = {}
    truncated = bool(walls["truncated"] or graph["truncated"])
    for host in walls["hosts"]:
        axis = host["axis"]
        candidates = [b for b in host["qualifiedBoreOpenings"] if b["boreId"] in bores]
        for a, b in combinations(candidates, 2):
            key = tuple(sorted((a["boreId"], b["boreId"])))
            if key[0] == key[1]:
                continue
            sta, stb = (bores[x]["stages"][0] for x in key)
            if any(abs(sta[k] - stb[k]) >= tolerance for k in ("startMm", "endMm", "diameterMm")):
                continue
            x, y = (bores[v]["axisCenterMm"] for v in key)
            lines = [i for i in range(3) if abs(x[i]-y[i]) >= tolerance]
            if len(lines) != 1 or _AXES[lines[0]] == axis:
                continue
            if key not in records:
                if len(records) >= _MAX_PAIRS:
                    truncated = True
                    continue
                ids = [sta["featureId"], stb["featureId"]]
                center_spacing = dist(x, y)
                spacing_axis = _AXES[lines[0]]
                records[key] = {"featureIds": ids, "hostFaceIds": [], "boreAxis": axis,
                                "spacingAxis": spacing_axis, "axisCentersMm": [x, y],
                                "centerSpacingMm": center_spacing, "diameterMm": sta["diameterMm"],
                                "matchesRequestedDistance": abs(center_spacing-request["originalSpacingMm"]) < tolerance,
                                "matchesRequestedAxes": axis == request["requestedBoreAxis"]
                                and spacing_axis == request["requestedSpacingAxis"]}
            records[key]["hostFaceIds"].append(host["faceId"])
    return {"scope": "Co-hosted, equal single-stage through bores with planar full-circle rims. "
                     "Does not resolve the far-end datum or classify other opening topology.",
            "catalogTruncated": truncated, "automaticFrameSelection": False,
            "distanceComparisonMm": tolerance, "pairs": list(records.values())}


def planar_witnesses(shape, features, request, tolerance):
    from bore_relations import bore_relations
    from planar_wall_evidence import planar_wall_evidence

    graph = bore_relations(shape, features)
    return spacing_evidence(planar_wall_evidence(shape, graph), graph, request, tolerance)


def unique_spacing_warning(evidence, request, tolerance, *, far_conflict=False):
    if (evidence["catalogTruncated"] or len(evidence["pairs"]) != 1
            or "fixedSide" in request):
        return None
    pair, = evidence["pairs"]
    if (pair["matchesRequestedDistance"] and pair["matchesRequestedAxes"] and not far_conflict
            or abs(pair["centerSpacingMm"] - request["targetSpacingMm"]) < tolerance):
        return None
    far = request.get("requestedFarAxis")
    return {
        **({"requestedFarAxis": far} if far else {}),
        "code": "BORE_PAIR_SOURCE_MISMATCH_UNIQUE_MATCH",
        "message": f"Requested {request['originalSpacingMm']:g} mm ({request['requestedBoreAxis']} bores "
                   f"along {request['requestedSpacingAxis']}). Using the unique pair measured at "
                   f"{pair['centerSpacingMm']:g} mm ({pair['boreAxis']} bores along {pair['spacingAxis']}). "
                   "Moving both holes symmetrically about their midpoint."
                   + (f" The requested {far} far end was not used." if far else ""),
        "requestedSpacingMm": request["originalSpacingMm"], "measuredSpacingMm": pair["centerSpacingMm"],
        "requestedBoreAxis": request["requestedBoreAxis"], "measuredBoreAxis": pair["boreAxis"],
        "requestedSpacingAxis": request["requestedSpacingAxis"], "measuredSpacingAxis": pair["spacingAxis"],
        "datum": "symmetricMidpoint",
    }
