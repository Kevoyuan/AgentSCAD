"""Oriented boundary certificate for one source-preserving planar end extension.

For valid outward solids, the oriented trimmed boundary determines material:
the winding number is zero at infinity and one in the interior. If the
candidate boundary is exactly the original boundary plus a closed local
donor boundary, donor material is disjoint from original interior and
candidate contains both. The donor itself is compared in both directions
with the intended extrusion. No whole-body net volume is used as a proof.
"""

from collections import Counter, defaultdict
import math
import re

from build123d import Face, Solid
from OCP.BRep import BRep_Builder
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeSolid, BRepBuilderAPI_Sewing
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.TopAbs import TopAbs_OUT, TopAbs_SHELL
from OCP.TopoDS import TopoDS

from step_boundary import _face_signature, BoundaryProofError
from step_graft import _ENTITY


class UnsupportedExtremeGraft(ValueError):
    """Unable to prove the narrow oriented-shell identity."""


class ExtremeGraftMismatch(ValueError):
    """A two-way check witnessed wrong donor material."""


_REQUEST = re.compile(
    r"(?:the )?furthest (?:surface|face) of (?:the )?(?:part|body|solid) "
    r"in (?:the )?([+-])([xyz]) direction is flat (?:along|in) (?:the )?(xy|xz|yz) plane[.;]\s*"
    r"extend (?:this|that) (?:surface|face) in (?:the )?([+-])([xyz]) direction "
    r"by ((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+))\s*mm\.?"
)
_SHELL_RECORD = re.compile(r"(?m)^(#\d+)\s*=\s*CLOSED_SHELL\s*\([^;]*;", re.S)
_NATIVE_SEW_TOLERANCE_MM = 1e-7
_MATERIAL_LIMIT_MM3 = 0.001


def extreme_extension(description):
    match = _REQUEST.fullmatch(" ".join(description.lower().split()))
    if match is None:
        return None
    if match[1] != match[4] or match[2] != match[5] or match[2] in match[3]:
        raise ValueError("The specified end plane and the two extension directions disagree")
    distance = float(match[6])
    if not 1e-4 < distance <= 100000:
        raise ValueError("Expected a finite positive end extension in millimetres")
    return match[2].upper(), 1 if match[1] == "+" else -1, distance


def require_preserved_step_records(source, candidate):
    """Independently verify that only the one source shell record was rewritten."""
    original, actual = source.read_bytes(), candidate.read_bytes()
    try:
        original_text, actual_text = original.decode("ascii"), actual.decode("ascii")
        source_shell = list(_SHELL_RECORD.finditer(original_text))
        actual_shell = list(_SHELL_RECORD.finditer(actual_text))
        if len(source_shell) == len(actual_shell) == 1:
            old, = source_shell
            new, = actual_shell
            marker = b"ENDSEC;"
            old_prefix, old_tail = original.rsplit(marker, 1)
            actual_prefix, actual_tail = actual.rsplit(marker, 1)
            preserved = old_prefix[old.end():]
            if (old[1] == new[1] and original[:old.start()] == actual[:new.start()]
                    and actual_prefix[new.end():].startswith(preserved) and old_tail == actual_tail):
                reserved = {int(m[1]) for m in _ENTITY.finditer(original_text.split("DATA;", 1)[1])}
                additions = actual_prefix[new.end() + len(preserved):].decode("ascii")
                seen = set()
                end = 0
                for m in _ENTITY.finditer(additions):
                    identity = int(m[1])
                    if additions[end:m.start()].strip() or identity in reserved or identity in seen:
                        break
                    seen.add(identity)
                    end = m.end()
                else:
                    if seen and not additions[end:].strip():
                        return len(reserved) - 1
    except (ValueError, IndexError):
        pass
    raise UnsupportedExtremeGraft("The STEP graft did not preserve the original non-shell records")


def _outward_closed_solid(shape):
    solids = shape.solids()
    if len(solids) != 1 or len(shape.shells()) != 1 or not shape.is_valid:
        return False
    classifier = BRepClass3d_SolidClassifier(solids[0].wrapped)
    classifier.PerformInfinitePoint(_NATIVE_SEW_TOLERANCE_MM)
    return classifier.State() == TopAbs_OUT


def _signed_accounting(measured, kernel_expected, analytic_expected, extra, missing):
    # Three observations of one signed local mass term. Their diameter is a
    # conservative common bound; summing pairwise residuals counts that term
    # repeatedly. Directed material discrepancies are distinct and are summed.
    inferred = measured - (extra - missing)
    values = (inferred, kernel_expected, analytic_expected)
    if not all(map(math.isfinite, (*values, measured, extra, missing))):
        raise UnsupportedExtremeGraft("The local material accounting was not finite")
    if extra + missing > _MATERIAL_LIMIT_MM3:
        raise ExtremeGraftMismatch("The persisted local donor differs from the intended cap extrusion")
    error = max(values) - min(values)
    total = error + extra + missing
    if min(measured, kernel_expected, analytic_expected) <= _MATERIAL_LIMIT_MM3 or total > _MATERIAL_LIMIT_MM3:
        raise UnsupportedExtremeGraft("The signed local material accounting did not close")
    return error, total


def verify_oriented_addition(source, candidate, measured_face, expected_sweep, mark, *,
                             mass, cut, analytic_volume):
    """Readback proof; only actual persisted replacement faces provide the donor."""
    mark("extreme_oriented_boundaries")
    if not _outward_closed_solid(source) or not _outward_closed_solid(candidate):
        raise UnsupportedExtremeGraft("Boundary certificate requires two valid outward single shells")
    builder = BRep_Builder()

    def signature(face):
        return _face_signature(face, builder)

    def indexed(shape):
        result = defaultdict(list)
        for face in shape.faces():
            result[signature(face)].append(face)
        return result

    try:
        old, new = indexed(source), indexed(candidate)
        a = Counter({key: len(faces) for key, faces in old.items()})
        b = Counter({key: len(faces) for key, faces in new.items()})
        if a - b != Counter({signature(measured_face): 1}):
            raise UnsupportedExtremeGraft("The only removed source face must be the measured cap")
        replacement = b - a
        if not replacement:
            raise UnsupportedExtremeGraft("No persisted replacement boundary was found")
        selected = [face for key, count in replacement.items() for face in new[key][:count]]
        reverse_base = Face(TopoDS.Face_s(measured_face.wrapped.Reversed()))
        selected.append(reverse_base)
        before_sewing = replacement + Counter({signature(reverse_base): 1})

        mark("extreme_local_closed_donor")
        sewing = BRepBuilderAPI_Sewing(_NATIVE_SEW_TOLERANCE_MM)
        for face in selected:
            sewing.Add(face.wrapped)
        sewing.Perform()
        sewn = sewing.SewedShape()
        if (sewn.IsNull() or sewn.ShapeType() != TopAbs_SHELL or sewing.NbFreeEdges()
                or sewing.NbMultipleEdges()):
            raise UnsupportedExtremeGraft("Persisted patch and the reversed source cap do not close")
        donor = Solid(BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(sewn)).Solid())
        if not _outward_closed_solid(donor):
            raise UnsupportedExtremeGraft("Persisted patch does not form an outward valid solid")
        if Counter(signature(face) for face in donor.faces()) != before_sewing:
            raise UnsupportedExtremeGraft("Closing the donor altered an oriented trim")
    except (BoundaryProofError, RuntimeError) as exc:
        raise UnsupportedExtremeGraft("Cannot establish exact native oriented boundary cancellation") from exc

    mark("extreme_local_two_way_material")
    expected = mass(expected_sweep)
    measured = mass(donor)
    extra = mass(cut(donor, expected_sweep))
    missing = mass(cut(expected_sweep, donor))
    mass_error, total = _signed_accounting(measured, expected, analytic_volume, extra, missing)
    return {
        "unchangedTrimmedFaces": sum((a & b).values()), "originalLocalFaces": 1,
        "readbackLocalFaces": sum(replacement.values()),
        "donorOrientedTrimmedFaces": sum(before_sewing.values()),
        "addedMm3": extra, "missingMm3": missing, "removedSourceMm3": 0.0,
        "donorMm3": measured, "intendedMm3": expected, "analyticIntendedMm3": analytic_volume,
        "massErrorMm3": mass_error, "totalEvidenceErrorMm3": total,
    }
