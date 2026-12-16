"""Read-only inventory of original circular transitions in the v38 support domain.

A record is a geometry witness and inputs for a *partial* edit plan. No
replacement profile is inferred and no candidate solid is constructed.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass
import math

from build123d import GeomType
from OCP.BRepAdaptor import BRepAdaptor_Surface

from circular_transition import (
    AXES, KIND, UnsupportedCircularTransition, _ANG, _EPS, _bind_ring,
    _circular_wire, _on_axis, _other, _position, _surface_location, _transverse, validate,
)

VERSION = "step-circular-transition-inventory/1"
MAX_SOURCE_FACES = 4000
MAX_EDGE_INCIDENCES = 60000
MAX_PLANAR_WIRES = 8192
MAX_RETURNED_CANDIDATES = 128
_TRANSITION_SURFACES = (GeomType.TORUS, GeomType.CONE)


@dataclass(frozen=True)
class Rim:
    cap: object
    wire: object
    cap_id: int
    wire_id: int
    axis: int
    direction: int
    station: float
    center: tuple
    radius: float


def _report(digest, status, *, reason=None, scan=None, candidates=(), bounds=None):
    return {
        "version": VERSION, "sourceSha256": digest, "status": status, "reason": reason,
        "executionStatus": "notRun", "candidateVerified": False,
        "truncated": status == "truncated", "nativeBoundsMm": bounds,
        "scan": scan or {}, "candidates": list(candidates),
        "scope": "Native principal-axis planar caps and full circular rims on conical or toroidal "
                 "transitions with coaxial cylindrical support. No replacement profile, edit, "
                 "material proof, coordinate remapping or verified candidate is supplied.",
    }


def _principal(face):
    n = tuple(face.normal_at())
    k = max(range(3), key=lambda i: abs(n[i]))
    if abs(abs(n[k])-1) < _ANG and all(abs(x) < _ANG for i,x in enumerate(n) if i!=k):
        return k, 1 if n[k] > 0 else -1
    return None


def _rings(faces, scan, rejected):
    records = []
    possible = defaultdict(list)
    limit = False
    for i, face in enumerate(faces):
        if face.geom_type != GeomType.PLANE:
            continue
        scan["planarFaces"] += 1
        axes = _principal(face)
        if axes is None:
            continue
        scan["principalPlanarFaces"] += 1
        k, d = axes
        station = _position(face, k)
        for j, wire in enumerate(face.wires()):
            if scan["scannedPlanarWires"] >= MAX_PLANAR_WIRES:
                limit = True
                break
            scan["scannedPlanarWires"] += 1
            es = list(wire.edges())
            if not es or es[0].geom_type != GeomType.CIRCLE:
                continue
            center, radius = _transverse(es[0].arc_center,k), es[0].radius
            record = Rim(face,wire,i,j,k,d,station,center,radius)
            # The requested center/radius might fit every arc even when the
            # first arc's own dimension does not. Keep that wire for exact
            # v38 selector comparisons (but do not invent dimensions for it).
            possible[(k,d)].append(record)
            if radius <= _EPS or not _circular_wire(wire,center,k,station,radius):
                rejected["incompleteOrNoncircularWire"] += 1
                continue
            records.append(record)
        if limit:
            break
    scan["completeCircularWires"] = len(records)
    return records,possible,limit


def _measure(rim, faces, owners, face_ids, bounds):
    transition_faces = {_other(owners, e, rim.cap) for e in rim.wire.edges()}
    kinds = {f.geom_type for f in transition_faces if f is not None}
    if not kinds.intersection(_TRANSITION_SURFACES):
        return None, "noTransitionOnWire"
    if None in transition_faces or len(kinds)!=1:
        return None, "mixedTransitionBoundary"
    kind, = kinds
    k = rim.axis
    supports = []
    wall_faces = set()
    for f in transition_faces:
        for edge in f.edges():
            adj = _other(owners,edge,f)
            if adj is None or adj in transition_faces or adj.wrapped.IsSame(rim.cap.wrapped):
                continue
            if adj.geom_type != GeomType.CYLINDER or edge.geom_type != GeomType.CIRCLE:
                return None, "outsideTwoSupportDomain"
            cyl = BRepAdaptor_Surface(adj.wrapped).Cylinder()
            if not _on_axis(cyl.Axis().Direction(), k) or math.dist(_surface_location(cyl,k),rim.center)>=_EPS:
                return None, "nonCoaxialWall"
            wall_faces.add(adj)
            supports.append((cyl.Radius(), tuple(edge.arc_center)[k]))
    if not supports:
        return None, "missingCylinderSupport"
    radius, station = min(supports)
    if any(max(abs(r-radius), abs(p-station))>=_EPS for r,p in supports):
        return None, "inconsistentWallTrims"
    radial, axial = abs(radius-rim.radius), abs(rim.station-station)
    if kind == GeomType.TORUS:
        support_face = min(transition_faces, key=lambda x: face_ids[x])
        old = {"kind": "fillet", "radiusMm": BRepAdaptor_Surface(support_face.wrapped).Torus().MinorRadius()}
    else:
        old = {"kind": "chamfer", "radialMm": radial, "axialMm": axial}
    operation = {"kind":KIND, "axis":AXES[k], "normalDirection":rim.direction,
                 "planePositionMm":rim.station}
    member = {"axisCenterMm":list(rim.center), "supportRadiusMm":radius, "from":old}
    # A sharp target is used *only* to query the v38 source support recognizer
    # without imposing an unasked-for new radius. No target is returned or run.
    source_probe = {**member,"to":{"kind":"sharp"}}
    try:
        validate({**operation,"transitions":[source_probe]})
        c = _bind_ring(rim.cap,rim.wire,faces,owners,operation,source_probe)
    except UnsupportedCircularTransition:
        return None,"v38SourceSupportNotEstablished"
    bound = bounds["max" if rim.direction>0 else "min"][k]
    row = {
        "planOperationFields": operation, "planMemberFields": member,
        "capLoopRole": "outer" if c.ring_outer else "inner",
        "corner": "convex" if c.quadrant<0 else "concave",
        "radialMaterialNormalDirection": c.radial_direction,
        "cylindricalWallRole": "exteriorSurface" if c.radial_direction > 0 else "boreSurface",
        "visibleRimRadiusMm": rim.radius, "wallTrimPositionMm": station,
        "radialLegMm": radial, "axialLegMm": axial,
        "distanceFromFacingBoundingPlaneMm":abs(rim.station-bound),
        "sourceTopology": {"capFaceIndex": rim.cap_id, "capWireIndex": rim.wire_id,
                           "transitionFaceIndices": sorted(face_ids[f] for f in transition_faces),
                           "cylindricalFaceIndices": sorted(face_ids[f] for f in wall_faces)},
    }
    return row,None


def _selector_matches(row, possible):
    op, member = row["planOperationFields"], row["planMemberFields"]
    k, d, p = AXES.index(op["axis"]), op["normalDirection"], op["planePositionMm"]
    r, center = member["supportRadiusMm"], member["axisCenterMm"]
    previous = member["from"]
    radial = previous["radiusMm"] if previous["kind"] == "fillet" else previous["radialMm"]
    eligible_radii = (r-radial,r+radial)
    # Mirror v38's complete-wire selector, not face indices or display order.
    return [
        rim for rim in possible[(k,d)] if abs(rim.station-p)<_EPS and any(
            t>_EPS and abs(rim.radius-t)<_EPS and math.dist(rim.center,center)<_EPS
            and _circular_wire(rim.wire,center,k,rim.station,t) for t in eligible_radii)
    ]


def discover(shape, digest, *, source_status=None):
    """Report source facts only; this calls neither edits nor material Booleans."""
    count = len(shape.solids())
    if source_status is not None and source_status["status"] == "parseFailed":
        return _report(digest,"sourceUnsupported",reason="STEP_PARSE_FAILED")
    if count!=1 or len(shape.shells())!=1:
        return _report(digest,"sourceUnsupported",reason="EXPECTED_SINGLE_CLOSED_SOLID")
    if not shape.is_valid:
        return _report(digest,"sourceUnsupported",reason="INVALID_SOURCE_BREP")
    faces = list(shape.faces())
    scan = dict(faces=len(faces), edgeIncidences=0, planarFaces=0, principalPlanarFaces=0,
                scannedPlanarWires=0, completeCircularWires=0, observedCandidates=0,
                returnedCandidates=0, topologyScanComplete=False, excluded={})
    if len(faces)>MAX_SOURCE_FACES:
        return _report(digest,"truncated",reason="FACE_SCAN_LIMIT",scan=scan)
    face_ids = {f:i for i,f in enumerate(faces)}
    owners = defaultdict(list)
    for f in faces:
        for e in f.edges():
            if scan["edgeIncidences"]>=MAX_EDGE_INCIDENCES:
                return _report(digest,"truncated",reason="EDGE_SCAN_LIMIT",scan=scan)
            owners[e].append(f)
            scan["edgeIncidences"] += 1

    bb = shape.bounding_box()
    bounds = {"min":list(bb.min),"max":list(bb.max)}
    rejected = Counter()
    rings, possible, scan_truncated = _rings(faces,scan,rejected)
    measured=[]
    for r in rings:
        try:
            row, reason = _measure(r,faces,owners,face_ids,bounds)
        except (UnsupportedCircularTransition, RuntimeError, ValueError):
            row, reason = None, "unresolvedSupportGeometry"
        if row is not None:
            measured.append(row)
        else:
            rejected[reason] += 1
    measured.sort(key=lambda r: (
        r["planOperationFields"]["axis"], r["planOperationFields"]["normalDirection"],
        r["planOperationFields"]["planePositionMm"], r["planMemberFields"]["axisCenterMm"],
        r["planMemberFields"]["supportRadiusMm"], r["sourceTopology"]["capFaceIndex"],
        r["sourceTopology"]["capWireIndex"],
    ))
    limited = scan_truncated or len(measured)>MAX_RETURNED_CANDIDATES
    visible=measured[:MAX_RETURNED_CANDIDATES]
    for i,row in enumerate(visible):
        row["id"]=i
        matches=[] if limited else _selector_matches(row,possible)
        row["selectorStatus"]=("notEstablished" if not matches else
                               "unique" if len(matches)==1 else "ambiguous")
        if len(matches)>1:
            row["selectorMatchCount"]=len(matches)
            row["matchingWires"]=[{"capFaceIndex":m.cap_id, "capWireIndex":m.wire_id,
                                   "visibleRimRadiusMm":m.radius} for m in matches[:16]]
    for row in visible:
        cap=row["sourceTopology"]["capFaceIndex"]
        origin=row["planMemberFields"]["axisCenterMm"]
        row["coaxialCandidateIds"]=[
            r["id"] for r in visible if r is not row and r["sourceTopology"]["capFaceIndex"]==cap
            and math.dist(origin,r["planMemberFields"]["axisCenterMm"])<_EPS
        ]
    scan.update(observedCandidates=len(measured),returnedCandidates=len(visible),
                topologyScanComplete=not scan_truncated,excluded=dict(sorted(rejected.items())))
    reason="PLANAR_WIRE_SCAN_LIMIT" if scan_truncated else "CANDIDATE_RETURN_LIMIT" if limited else None
    return _report(digest,"truncated" if limited else "completed",reason=reason,
                   scan=scan,candidates=visible,bounds=bounds)
