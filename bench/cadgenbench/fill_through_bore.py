"""Compile one source-bound through-bore fill; never broaden a failed binding."""
import math
import re

from build123d import Face, GeomType, Solid
from bore_relations import bore_relations
from hole_fill_graft import UnsupportedHoleFill


_COORD = r"[+-]?[0-9]+(?:\.[0-9]+)?"
_FILL = re.compile(
    r"fill (?:(?P<only_before>only) )?(?:the |a )?(?P<only>single |only )?(?:(?P<relative>smaller|smallest) )?(?:round |circular )?"
    r"(?:(?P<diameter>[0-9]+(?:\.[0-9]+)?)\s*mm diameter )?"
    r"through[- ](?:hole|bore)(?: completely)?"
    rf"(?: whose axis crosses (?P<a>[xyz])\s*=\s*(?P<u>{_COORD}) mm"
    rf" and (?P<b>[xyz])\s*=\s*(?P<v>{_COORD}) mm)?"
    r"(?:\. (?:keep (?:(?P<rectangle>the rectangular through opening and )?"
    r"all other material|everything else) unchanged"
    r"|keep the other openings and the rest of the plate unchanged"
    r"|keep the other (?:(?P<count>[1-8]|one|two|three|four|five|six|seven|eight) )?holes? open"
    r"|do not change any other hole))?\.?"
)
_COUNTS = {name: i for i, name in enumerate(("one","two","three","four","five","six","seven","eight"), 1)}


class FillTargetConflict(UnsupportedHoleFill):
    """No unique measured through-bore satisfies every stated constraint."""

    def __init__(self, message, choices):
        super().__init__(message)
        self.choices = choices


def _relative_conflict(choices, features, reason):
    choices = sorted(choices, key=lambda b: (b["axis"], tuple(b["axisCenterMm"])))
    labels = []
    for bore in choices[:4]:
        axis = bore["axis"]
        center = ", ".join(f"{a}={v:.8g} mm"
                           for a, v in zip("XYZ", bore["axisCenterMm"]) if a != axis)
        labels.append(f"Ø{bore['stages'][0]['diameterMm']:.8g} mm at {center} (axis {axis})")
    if len(choices) > 4:
        labels.append(f"{len(choices)-4} more")
    if labels:
        reason += ": " + "; ".join(labels)
    return FillTargetConflict(
        reason + ". Which through-hole should be filled? Specify the two transverse coordinates.",
        [dict(features[b["id"]], id=b["id"], basis="measured-bore") for b in choices[:128]],
    )


def _require(ok, reason):
    if not ok:
        raise UnsupportedHoleFill(reason)


def _rectangle(wire):
    edges = list(wire.edges())
    if len(edges) != 4 or any(e.geom_type != GeomType.LINE or e.length < 1e-4 for e in edges):
        return False
    # In a closed, simple quadrilateral, every direction must be parallel
    # to one other edge and perpendicular to the remaining two.
    directions = [edge.tangent_at(0) for edge in edges]
    for v in directions:
        dots = [abs(v.dot(w)) for w in directions]
        if sum(d < 1e-9 for d in dots) != 2 or sum(d > 1-1e-9 for d in dots) != 2:
            return False
    return True


def _rectangle_passage(shape, passage, common, mass):
    """Match two rectangular inner wires and check the whole connecting void."""
    faces = list(shape.faces())
    lo, hi = passage["ends"]
    bottom, top = (faces[e["face"]["id"]] for e in (lo, hi))
    axis = "XYZ".index(passage["axis"])
    delta = [0., 0., 0.]
    delta[axis] = hi["positionMm"] - lo["positionMm"]
    pairs = []
    for wire in bottom.inner_wires():
        if not _rectangle(wire):
            continue
        moved = [tuple(a+b for a,b in zip(pt.center(), delta)) for pt in wire.vertices()]
        for other in top.inner_wires():
            if _rectangle(other) and all(
                    any(math.dist(v, tuple(pt.center())) < 1e-6 for pt in other.vertices())
                    for v in moved):
                pairs.append(wire)
    _require(len(pairs) == 1, "Expected one paired rectangular opening on the same host planes")
    probe = Solid.extrude(Face(pairs[0]), delta)
    _require(probe.is_valid and mass(common(shape, probe, "common")) < 1e-8,
             "The rectangular opening is not clear over the full through span")


def _bind(features, op, eps):
    idx = op.get("featureId")
    _require(type(idx) is int and 0 <= idx < len(features), "Invalid through-bore feature ID")
    f = features[idx]
    _require(f["kind"] == "bore" and "facets" not in f, "Expected a complete analytic bore")
    center = op.get("centerMm")
    _require(isinstance(center,list) and len(center)==3 and
             all(type(n) in (int,float) and math.isfinite(n) for n in center) and
             op.get("axis") == f["axis"] and math.dist(f["center"],center) < eps,
             "Through-bore axis or center no longer matches the original STEP")
    for key, field in (("expectedDiameterMm","diameter"), ("expectedStartMm","start"),
                       ("expectedEndMm","end")):
        value = op.get(key)
        _require(type(value) in (int,float) and math.isfinite(value) and abs(value-f[field])<eps,
                 "Through-bore measurement does not match: " + key)
    _require(0 < op["expectedDiameterMm"] <= 100000 and op["expectedStartMm"] < op["expectedEndMm"],
             "Expected a positive bore diameter and ordered span")
    return idx


def resolve_pair(shape, features, operation, selected, *, eps):
    """Bind the entire pair to the same planar wall before any STEP mutation."""
    _require(not selected, "Use a source-bound pair instead of unbound feature IDs")
    members = operation.get("members")
    coordinate = operation.get("sharedCoordinateAxis")
    _require(isinstance(members, list) and len(members) == 2
             and all(isinstance(m, dict) for m in members)
             and coordinate in ("X", "Y", "Z"), "Specify two measured bores and a shared coordinate")
    ids = [_bind(features, m, eps) for m in members]
    _require(len(set(ids)) == 2, "Select two distinct measured bores")
    first, second = [features[i] for i in ids]
    index = "XYZ".index(coordinate)
    _require(first["axis"] == second["axis"] and first["axis"] != coordinate
             and abs(first["center"][index] - second["center"][index]) < 1e-4,
             "The measured bores do not share the stated transverse coordinate")
    graph = bore_relations(shape, features)
    _require(not graph["truncated"], "Through-bore inspection was incomplete")
    passages = []
    for idx in ids:
        matches = [b for b in graph["bores"] if b["stageIds"] == [idx] and b["access"] == "through"]
        _require(len(matches) == 1, "Each selected bore needs two verified planar openings")
        passages.append(matches[0])
    host_faces = [tuple(e["face"]["id"] for e in p["ends"]) for p in passages]
    _require(host_faces[0] == host_faces[1], "The bores are not on the same pair of planar host faces")
    return ids, passages


def resolve(shape, features, operation, description, selected, *, common, mass, eps):
    """Return None only for unrelated requests; an uncertain fill never falls through."""
    request = None
    if operation is not None:
        if operation.get("kind") != "fillThroughBore":
            return None
    else:
        text = " ".join(description.lower().split())
        if not re.search(r"\bfill\b", text):
            return None
        request = _FILL.fullmatch(text)
        _require(request, "Specify one straight through-bore fill, without secondary edits")
    _require(not selected, "Use a source-bound fillThroughBore plan instead of unbound feature IDs")
    graph = bore_relations(shape, features)
    _require(not graph["truncated"], "Through-bore inspection was incomplete")
    if request:
        coverage = graph["coverage"]
        _require(not graph["ungroupedFeatureIds"] and not any(
            coverage[k] for k in ("unsupportedObliqueWallFaces", "unrepresentedInwardWallFaces",
                                  "ambiguousNativeWallFaces", "malformedFeatures"))
            and all(b["access"] != "unresolved" for b in graph["bores"]),
            "Incomplete bore inventory; use a measured fillThroughBore plan")
        through = [b for b in graph["bores"] if b["access"] == "through"]
        candidates = through
        pos = request["a"] is not None
        relative = request["relative"]
        if relative:
            _require(not (request["diameter"] or request["only"] or request["only_before"]),
                     "Use either a relative diameter, an exact diameter, or a single-hole constraint")
            _require(all(len(b["stageIds"]) == 1 for b in through),
                     "Relative diameter requires straight single-stage through-bores")
            if len(through) < 2:
                raise _relative_conflict(through, features, "No second through-bore to compare")
            ordered = sorted(through, key=lambda b: b["stages"][0]["diameterMm"])
            smallest = ordered[0]["stages"][0]["diameterMm"]
            candidates = [b for b in ordered if b["stages"][0]["diameterMm"] - smallest < eps]
            # “Smaller” implies two size classes; “smallest” explicitly ranks any number.
            larger = ordered[len(candidates):]
            if relative == "smaller" and larger and (
                larger[-1]["stages"][0]["diameterMm"] - larger[0]["stages"][0]["diameterMm"] >= eps
            ):
                raise _relative_conflict(ordered, features, "More than two through-bore diameter classes")
        relative_matches = candidates
        if request["diameter"]:
            diameter = float(request["diameter"])
            candidates = [b for b in candidates if any(abs(s["diameterMm"]-diameter) < eps
                                                       for s in b["stages"])]
        if pos:
            a,b = request["a"].upper(),request["b"].upper()
            _require(a != b, "Specify two different coordinates transverse to the hole axis")
            frame = {a:float(request["u"]),b:float(request["v"])}
            _require(all(math.isfinite(v) for v in frame.values()), "Through-bore coordinates must be finite")
            candidates = [q for q in candidates if q["axis"] not in frame and all(
                abs(q["axisCenterMm"]["XYZ".index(axis)] - value) < 1e-4
                for axis,value in frame.items())]
        count = request["count"]
        if count:
            stated = int(count) if count.isdigit() else _COUNTS[count]
            _require(len(through) - 1 == stated, "Number of other through holes does not match the request")
        if (len(candidates) != 1
                or ((request["only"] or request["only_before"]) and not pos and len(through) != 1)):
            if relative:
                reason = ("Smallest measured through-bores tie within the CAD comparison tolerance"
                          if candidates else "The coordinates do not match a smallest through-bore")
                raise _relative_conflict(candidates or relative_matches, features, reason)
            choices = candidates or through
            raise FillTargetConflict(
                "No unique through bore matches the stated constraints; confirm its coordinates and diameter",
                [dict(features[b["id"]], id=b["id"], basis="measured-bore") for b in choices[:128]],
            )
        idx = candidates[0]["id"]
        f = features[idx]
        operation = dict(kind="fillThroughBore", featureId=idx, axis=f["axis"], centerMm=f["center"],
                         expectedDiameterMm=f["diameter"], expectedStartMm=f["start"], expectedEndMm=f["end"])
    idx = _bind(features, operation, eps)
    passages = [b for b in graph["bores"] if b["stageIds"] == [idx] and b["access"] == "through"]
    _require(len(passages) == 1, "Expected one straight bore with two verified planar openings")
    if request and request["rectangle"]:
        _rectangle_passage(shape, passages[0], common, mass)
    return operation, passages[0]
