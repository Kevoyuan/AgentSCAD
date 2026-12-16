"""Small, consume-all English compiler and typed adapter for one flange edit.

Clause recognition never edits or describes measured geometry. It only
transcribes stated facts into the same declared operation a caller can provide.
"""
from dataclasses import dataclass
import re

VERSION = "flange-perimeter-clauses/1"
KIND = "filletFlangePerimeter"
_AXES = "XYZ"
_MAX_TEXT = 4000
_FIELDS = {"kind", "referenceFrame", "requestedAxis", "requestedDirection", "boltCount", "radiusMm"}
_TRANSLATE = str.maketrans({"’": "'", "−": "-", "‐": "-", "‑": "-", "–": "-"})
_SIDE = r"([+-])\s*([xyz])"
_MM = r"([0-9]{1,6}(?:\.[0-9]{1,8})?|\.[0-9]{1,8})(?:\s*|\s*-\s*)mm"
_OUTER = r"(?:outer edge|outer rim|outer perimeter|outside rim|perimeter)"
_FLANGE_FACE = rf"(?:(?:this|the) flange's {_SIDE} face|(?:the )?{_SIDE} (?:flange )?face(?: of (?:this|the) flange)?)"
_SECTION = (
    re.compile(r"(?:the )?(?:widest|largest) (?:cross[- ])?section(?: of (?:the )?part)? "
               r"in (?:the )?([xyz]{2}) plane is (?:a |an )?flange "
               r"(?:(?:about|roughly) )?halfway down (?:the )?part (?:in|along) (?:the )?([xyz]) (?:direction|axis)"),
    re.compile(r"(?:(?:use|locate) (?:the )?|(?:the )?target is (?:the )?)"
               r"(?:widest|largest) (?:interior|internal|mid[- ]body) flange in (?:the )?([xyz]{2}) plane"
               r"(?: (?:along|normal to) (?:the )?([xyz]) (?:axis|direction))?"),
)
_BOLTS = (
    re.compile(r"(?:this|the) flange (?:contains|has|carries) (?:a )?(?:ring|circle) of "
               r"([a-z0-9 -]{1,24}?) (?:through[- ]?)?bolt holes"),
    re.compile(r"(?:this|the) flange (?:contains|has|carries) ([a-z0-9 -]{1,24}?) "
               r"(?:equally spaced |evenly spaced )?(?:through[- ]?)?bolt holes (?:on|in) (?:a|its|the) (?:bolt )?(?:ring|circle)"),
)
_BOUNDARY_SIDE = rf"(?:(?:the )?{_OUTER} of )?{_FLANGE_FACE}"
_SIDE_PATTERNS = {
    "rounded": re.compile(rf"{_BOUNDARY_SIDE} (?:is|has been) (?:already )?(?:filleted|rounded)"),
    "sharp": re.compile(rf"{_BOUNDARY_SIDE} (?:is|remains) (?:still )?(?:sharp|unfilleted|not filleted|not rounded)"),
    "ellipsis": re.compile(rf"{_BOUNDARY_SIDE} is not"),
}
_ACTIONS = (
    re.compile(rf"(?:add|apply) (?:a |an )?{_MM} fillet to (?:the )?{_OUTER} of {_FLANGE_FACE}"),
    re.compile(rf"fillet (?:the )?{_OUTER} of {_FLANGE_FACE} (?:with|to) (?:a )?radius(?: of)? {_MM}"),
)
# Keep decimal punctuation intact. Only separators between facts are discarded.
_SPLIT = re.compile(r";|\.(?=\s|$)|,\s*(?=(?:and|but)\b)", re.IGNORECASE)
_PREFIX = re.compile(r"(and|but)\s+")
_PERIMETER_HINT = re.compile(r"\b(?:rim|perimeter|circumference|(?:outer|outside|exterior) (?:edge|corner|boundary|loop))\b")
_TRANSITION_TERM = re.compile(r"\b(?:radius|fillet(?:ed)?|round(?:ed|ing|over)?|chamfer(?:ed)?|bevel(?:ed)?|blend(?:ed)?)\b|\br\s*(?=[0-9]|\.[0-9])")
_CHANGE_VERB = re.compile(r"\b(?:add|apply|cut|give|machine|make|put|remove|replace|resize|set|change|increase|reduce|decrease)\b")
_TRANSITION_VERB = re.compile(r"(?:^\s*(?:(?:and|but|please|then|also|do not)\s+)*|\b(?:to|must|should)\s+)"
                              r"(?:fillet|round(?:\s+(?:off|over))?|chamfer|bevel|blend)\b")
_SMALL = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen "
          "fifteen sixteen seventeen eighteen nineteen").split()
_TENS = "twenty thirty forty fifty sixty".split()


class FlangeIntentError(ValueError):
    """A missing, conflicting, or unsupported edit clause cannot be consumed."""


@dataclass(frozen=True)
class CompiledInstruction:
    operation: dict
    clauses: tuple


def _text(s):
    return " ".join(s.translate(_TRANSLATE).lower().split())


def looks_like_instruction(description):
    text = _text(description)
    if not re.search(r"\bflange\b", text) or not _PERIMETER_HINT.search(text):
        return False
    # This is a refusal latch, not another accepted grammar. A radius-only
    # perimeter clause with an earlier independent edit must not fall through
    # to the legacy executor, even when the exact target relation is unclear.
    return any(_TRANSITION_VERB.search(clause)
               or _CHANGE_VERB.search(clause) and _TRANSITION_TERM.search(clause)
               for clause in _SPLIT.split(text))


def validate_operation(operation):
    """Mirror the host schema even when the native runner is used directly."""
    if not isinstance(operation, dict) or set(operation) != _FIELDS or operation["kind"] != KIND:
        raise FlangeIntentError("Specify exactly one closed flange-perimeter plan with all required fields.")
    axis, direction = operation["requestedAxis"], operation["requestedDirection"]
    count, radius = operation["boltCount"], operation["radiusMm"]
    if (operation["referenceFrame"] not in ("native", "flange-relative") or axis not in ("X", "Y", "Z")
            or type(direction) is not int or direction not in (-1, 1)
            or type(count) is not int or not 3 <= count <= 64
            or type(radius) not in (int, float) or not .0001 < radius <= 100000):
        raise FlangeIntentError("Use an explicit STEP axis/frame and sign, 3–64 bolt holes, and a finite positive radius in mm.")
    return operation


def require_reference_frame(operation, measured_axis, measured_direction):
    if (operation["referenceFrame"] == "native"
            and (measured_axis, measured_direction) != (operation["requestedAxis"], operation["requestedDirection"])):
        raise FlangeIntentError("The intact flange witnesses do not match the explicitly requested native STEP axis and side.")


def _signed_side(groups):
    sign, axis = [g for g in groups if g is not None]
    return axis.upper(), 1 if sign == "+" else -1


def action_fact(text):
    """Return one explicit perimeter action; it cannot bind anything on its own."""
    first = _ACTIONS[0].fullmatch(text)
    if first:
        return (*_signed_side(first.groups()[1:]), float(first[1]))
    second = _ACTIONS[1].fullmatch(text)
    if second:
        return (*_signed_side(second.groups()[:-1]), float(second.groups()[-1]))
    return None


def _number_of_bolts(token):
    if re.fullmatch(r"[0-9]{1,2}", token):
        return int(token)
    names = token.replace("-", " ").split()
    if len(names) == 1 and names[0] in _SMALL:
        return _SMALL.index(names[0])
    if names and names[0] in _TENS and (len(names) == 1 or len(names) == 2 and names[1] in _SMALL[1:10]):
        return 10 * (2 + _TENS.index(names[0])) + (_SMALL.index(names[1]) if len(names) == 2 else 0)
    raise FlangeIntentError("The bolt circle needs an explicit integer hole count.")


def _fact(text):
    for pattern in _SECTION:
        m = pattern.fullmatch(text)
        if m:
            plane, axis = m.groups()
            opposite = set("xyz") - set(plane)
            if len(opposite) != 1 or axis is not None and axis not in opposite:
                raise FlangeIntentError("The flange section plane and stated axis conflict.")
            return "section", next(iter(opposite)).upper()
    for pattern in _BOLTS:
        m = pattern.fullmatch(text)
        if m:
            return "bolts", _number_of_bolts(m[1])
    for name, pattern in _SIDE_PATTERNS.items():
        m = pattern.fullmatch(text)
        if m:
            return name, _signed_side(m.groups())
    action = action_fact(text)
    if action is not None:
        return "action", action
    return None


def _clauses(description):
    start = 0
    for sep in (*_SPLIT.finditer(description), None):
        end = sep.start() if sep else len(description)
        raw = description[start:end]
        literal = raw.strip()
        if literal:
            low = start + len(raw) - len(raw.lstrip())
            yield low, low + len(literal), literal
        elif sep is not None:
            raise FlangeIntentError("Empty clauses or repeated delimiters are not supported.")
        start = sep.end() if sep else end


def compile_instruction(description, *, strict=True):
    """All substantive clauses must match once, agree, and cover the contract."""
    if not looks_like_instruction(description):
        return None
    try:
        if len(description) > _MAX_TEXT:
            raise FlangeIntentError("The flange instruction is too long to check completely.")
        facts, evidence = {}, []
        for start, end, literal in _clauses(description):
            text = _text(literal)
            prefix = _PREFIX.match(text)
            fact = _fact(text[prefix.end():] if prefix else text)
            if fact is None:
                raise FlangeIntentError("Unsupported flange instruction clause: " + literal[:150])
            key, value = fact
            if key == "ellipsis":
                if not prefix or prefix[1] != "but" or not evidence or evidence[-1]["fact"] != "rounded":
                    raise FlangeIntentError("State which rim is sharp; a trailing ‘is not’ needs the preceding rounded rim.")
                key = "sharp"
            if key in facts:
                raise FlangeIntentError("State each flange constraint once; repeated " + key + " clause.")
            facts[key] = value
            evidence.append({"fact": key, "start": start, "end": end, "verbatim": literal})
        needed = ("section", "bolts", "rounded", "sharp", "action")
        missing = [k for k in needed if k not in facts]
        if missing:
            raise FlangeIntentError("Missing flange constraints: " + ", ".join(missing) + ".")
        axis, direction, radius = facts["action"]
        if (facts["section"] != axis or facts["sharp"] != (axis, direction)
                or facts["rounded"] != (axis, -direction)):
            raise FlangeIntentError("The section plane, two opposed rim states and target face must agree.")
        operation = validate_operation({
            "kind": KIND, "referenceFrame": "flange-relative", "requestedAxis": axis,
            "requestedDirection": direction, "boltCount": facts["bolts"], "radiusMm": radius,
        })
        return CompiledInstruction(operation, tuple(evidence))
    except FlangeIntentError:
        if strict:
            raise
        return None
