"""Conservative source selection for explicit off-axis exterior shrink requests."""
import math
import re

COUNT_WORDS = dict(zip(("one", "two", "three", "four", "five", "six", "seven", "eight"), range(1, 9)))
COUNT = "|".join(COUNT_WORDS)
MM = r"(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)"
INSTRUCTION = re.compile(
    r"(?:shrink|reduce|decrease) (?:the )?diameters? of (?:the )?"
    rf"(?P<count>[1-8]|{COUNT}) (?:outer )?cylindrical (?:segments|stages)"
    r" that do not share the main(?: [a-z][a-z-]{0,20}){0,2} cent(?:er|re) ?line"
    rf" from (?P<original>{MM})\s*mm to (?P<target>{MM})\s*mm\.?"
)


class OuterSelectionConflict(ValueError):
    def __init__(self, message, candidates):
        super().__init__(message)
        self.candidates = [dict(feature, id=i) for i, feature in candidates][:32]


def compile_outer_shrink(features, text, eps):
    match = INSTRUCTION.fullmatch(text)
    if not match:
        return None
    d0, d1 = float(match["original"]), float(match["target"])
    if not 0 < d1 < d0 <= 100000:
        raise ValueError("An exterior reduction needs a positive smaller target diameter")
    count = COUNT_WORDS.get(match["count"]) or int(match["count"])
    same_size = [
        (i, f) for i, f in enumerate(features)
        if f["kind"] in ("boss", "partial cylinder") and f.get("inside") is False
        and abs(f["diameter"] - d0) < eps
    ]
    if len(same_size) > 128:
        raise OuterSelectionConflict("Too many exterior cylinder candidates for automatic binding", same_size)
    if any(f["kind"] != "boss" for _, f in same_size):
        raise OuterSelectionConflict("An exterior cylinder at the stated diameter is incomplete", same_size)
    if not same_size or len({f["axis"] for _, f in same_size}) != 1:
        raise OuterSelectionConflict("No single common orientation for measured exterior cylinders", same_size)
    families = {
        tuple(j for j, candidate in same_size if math.dist(f["center"], candidate["center"]) < eps)
        for _, f in same_size
    }
    # Reject a chain of almost-coaxial centres rather than merging inconsistent families.
    if sum(map(len, families)) != len(same_size):
        raise OuterSelectionConflict("Coaxial grouping is not uniquely resolved", same_size)
    largest = max(map(len, families))
    main = [group for group in families if len(group) == largest]
    if largest < 2 or len(main) != 1:
        raise OuterSelectionConflict("No unique repeated main centreline at the stated diameter", same_size)
    others = [i for i, _ in same_size if i not in main[0]]
    if len(others) != count:
        raise OuterSelectionConflict(f"Expected {count} off-axis cylinders; found {len(others)}", same_size)
    return {
        "kind": "resizeOuterCylinders", "referenceFeatureId": main[0][0],
        "featureIds": others, "expectedDiameterMm": d0, "targetDiameterMm": d1,
    }
