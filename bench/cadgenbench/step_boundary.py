"""Fail-closed certificate for comparing a closed B-Rep inside disjoint boxes.

Outside the boxes, identical oriented trimmed boundaries imply identical material:
the difference of the two solid winding counts is locally constant there and
is zero at infinity. The complement of disjoint boxes with positive separation
is connected. Unmatched faces must be enclosed in a box in their entirety;
sampled points and face areas are not sufficient. Numerical material comparisons
inside the boxes remain the caller's responsibility.
"""

from collections import defaultdict
from io import BytesIO

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepTools import BRepTools, BRepTools_WireExplorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS_Edge, TopoDS_Face, TopoDS_Iterator


class BoundaryProofError(ValueError):
    """Exact boundary equivalence outside the edit regions was not established."""


def _serialized(shape):
    result = BytesIO()
    BRepTools.Write_s(shape, result)
    return result.getvalue()


def _direct_edge_count(wire):
    iterator = TopoDS_Iterator(wire)
    count = 0
    while iterator.More():
        count += 1
        iterator.Next()
    return count


def _face_signature(face, builder, *, exclude_wires=()):
    original = face.wrapped
    isolated = TopoDS_Face()
    builder.MakeFace(isolated, BRep_Tool.Surface_s(original), TopLoc_Location(), 0.)
    wires = []
    for wire in face.wires():
        if any(wire.wrapped.IsSame(old.wrapped) for old in exclude_wires):
            continue
        explorer = BRepTools_WireExplorer(wire.wrapped, original)
        edges = []
        while explorer.More():
            current = explorer.Current()
            curve = BRep_Tool.CurveOnSurface_s(current, original, 0., 0.)
            if curve is None:
                raise BoundaryProofError("A trimmed face has no explicit parameter-space curve")
            interval = BRep_Tool.Range_s(current, original)
            edge = TopoDS_Edge()
            builder.MakeEdge(edge)
            builder.UpdateEdge(edge, curve, isolated, 0.)
            builder.Range(edge, isolated, *interval)
            edges.append((str(current.Orientation()), interval, _serialized(edge)))
            explorer.Next()
        if not edges or len(edges) != _direct_edge_count(wire.wrapped):
            raise BoundaryProofError("A wire could not be walked completely")
        # A cyclic change of first edge does not change the trimmed domain.
        # We never reverse the sequence or disregard the wire/face orientation.
        start = min(range(len(edges)), key=lambda i: edges[i:] + edges[:i])
        wires.append((str(wire.wrapped.Orientation()), tuple(edges[start:] + edges[:start])))
    if not wires:
        raise BoundaryProofError("An unbounded face cannot certify an exterior")
    return str(original.Orientation()), _serialized(isolated), tuple(sorted(wires))


def verify_unchanged_boundary_outside(original, candidate, boxes):
    """Return exact unchanged boundary evidence; no rounding or sampled geometry."""
    for shape in (original, candidate):
        if not shape.is_valid or len(shape.solids()) != 1 or len(shape.shells()) != 1:
            raise BoundaryProofError("Exterior certificate requires a single valid closed shell")
    for i, (low, high) in enumerate(boxes):
        if any(a >= b for a, b in zip(low, high)):
            raise BoundaryProofError("Invalid local verification box")
        if any(not any(b < c or d < a for a, b, c, d in zip(low, high, l2, h2))
               for l2, h2 in boxes[:i]):
            raise BoundaryProofError("Local verification boxes must have positive separation")
    builder = BRep_Builder()
    def grouped(shape):
        result = defaultdict(list)
        for f in shape.faces():
            result[_face_signature(f, builder)].append(f)
        return result
    old, new = grouped(original), grouped(candidate)
    n_exact = n_old = n_new = 0
    for signature in old.keys() | new.keys():
        a, b = old.get(signature, ()), new.get(signature, ())
        m = min(len(a), len(b))
        n_exact += m
        for faces in (a[m:], b[m:]):
            for f in faces:
                bound = f.bounding_box()
                if not any(all(a < c <= d < b for a, b, c, d in
                           zip(low, high, bound.min, bound.max)) for low, high in boxes):
                    raise BoundaryProofError("An unmatched trimmed face lies outside the local edit boxes")
        n_old += len(a) - m
        n_new += len(b) - m
    if not n_exact or not n_old or not n_new:
        raise BoundaryProofError("Could not establish a nontrivial localized boundary change")
    return {"unchangedTrimmedFaces": n_exact, "originalLocalFaces": n_old, "readbackLocalFaces": n_new}
