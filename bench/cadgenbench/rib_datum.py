"""Non-authoritative, bounded side-pair sampling for missing rib datums."""
import math
import re
from itertools import islice

from build123d import Edge, Vertex


def rib_request(text, mm_token):
    # No silent loss of other operations, datum clauses, orientation or units.
    phrase = re.fullmatch(
        r"(?:increase (?:the )?thickness of|thicken) (?:the )?"
        r"(?:(?:top|bottom|upper|lower|vertical|horizontal|rectangular|triangular|support|reinforcing) )*"
        r"ribs?(?: sections?)?(?: on (?:the )?(?:top|bottom))?"
        rf"(?: by (?P<delta>{mm_token})\s*mm(?: each)?)?"
        rf"(?:(?:,? taking (?:them|it)|,)? from (?P<old>{mm_token})\s*mm"
        rf" to (?P<new>{mm_token})\s*mm(?: thick)?)?\.?",
        text,
    )
    if not phrase or not (phrase["delta"] or phrase["old"]):
        return None
    if any(not 0 < float(x) <= 100000 for x in phrase.groups() if x):
        raise ValueError("Expected positive nominal dimensions in millimetres")
    if not phrase["old"]:
        return (None, None)
    old, new = float(phrase["old"]), float(phrase["new"])
    if new <= old or (phrase["delta"] and not math.isclose(new - old, float(phrase["delta"]), abs_tol=1e-9, rel_tol=0)):
        raise ValueError("Rib thickness dimensions are inconsistent")
    return old, new


def sampled_pairs(shape, catalogue, old, new, eps):
    """Offer hints, not a feature classification, full-wall proof or edit plan.

    Sample one chord per candidate. An interrupted or unproven chord is omitted.
    A centroid outside a concave face may therefore give no suggestion.
    """
    sides = list(islice(catalogue, 257))
    if len(sides) > 256:
        return
    probes = 0
    for a, minus in sides:
        if minus["direction"] != -1:
            continue
        axis = minus["axis"]
        i = "XYZ".index(axis)
        p = minus["centerMm"]
        for b, plus in sides:
            if plus["axis"] != axis or plus["direction"] != 1:
                continue
            q = p.copy()
            q[i] = plus["centerMm"][i]
            span = q[i] - p[i]
            if span <= eps or abs(span - old) >= eps:
                continue
            probes += 1
            if probes > 64:
                return
            try:
                if not (a.distance_to(Vertex(p)) < eps and b.distance_to(Vertex(q)) < eps):
                    continue
                section = shape.intersect(Edge.make_line(p, q))
                if not section or len(section.edges()) != 1:
                    continue
                chord = section.edges()[0]
                if not chord.is_valid or not abs(chord.length - span) < eps:
                    continue
                ends = list(chord.vertices())
                if not all(any(math.dist(v, pt) < eps for v in ends) for pt in (p, q)):
                    continue
            except (ValueError, RuntimeError):
                continue
            yield {
                "kind": "sampledOpposedPlanes", "axis": axis,
                "minusFace": minus, "plusFace": plus,
                "sampleEndsMm": [p, q], "materialChordMm": chord.length,
                "targetThicknessMm": new,
            }
