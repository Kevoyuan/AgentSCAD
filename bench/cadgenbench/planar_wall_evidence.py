"""Read-only inventory of openings on native planar faces.

A face with large area is not necessarily a task's "primary wall". These
entries expose each signed plane and its proven opening relations without
assigning a semantic wall role, guessing a target, or authorizing an edit.
"""
from collections import defaultdict
from itertools import combinations
from math import dist, isfinite

from build123d import GeomType
from bore_relations import _complete_rim

AXES = "XYZ"
AXIS_MATCH = 1e-9
POSITION_MATCH_MM = 1e-4  # Match the existing bore catalog; not an edit tolerance.
MAX_FACES = 4096
MAX_HOSTS_PER_AXIS = 32
MAX_LOOPS_PER_FACE = 48
MAX_PAIR_RECORDS = 192


def _loop_kind(wire, axis, station):
    edges = list(wire.edges())
    if not edges:
        return "unresolved", None
    if any(edge.geom_type != GeomType.CIRCLE for edge in edges):
        return "nonCircular", None
    radius = edges[0].radius
    center = tuple(edges[0].arc_center)
    if (not isfinite(radius) or radius <= POSITION_MATCH_MM or
            not all(isfinite(x) for x in center) or abs(center[axis]-station) >= POSITION_MATCH_MM):
        return "unresolved", None
    # Segmented rims must cover the entire supporting circle. An arc or
    # duplicated traversal does not establish a circular opening.
    if not _complete_rim(range(len(edges)), dict(enumerate(edges)), center, axis, radius):
        return "unresolved", None
    return "circular", {"centerMm": list(center), "diameterMm": 2*radius}


def _qualified_openings(graph):
    result = defaultdict(list)
    for bore in graph.get("bores", []):
        if bore["access"] not in ("through", "blind"):
            continue
        for end in bore["ends"]:
            if end["kind"] == "planarOpening" and end["face"]["wireRole"] == "inner":
                result[end["face"]["id"]].append({
                    "boreId": bore["id"], "featureId": end["featureId"],
                    "centerMm": end["centerMm"], "diameterMm": end["diameterMm"],
                    "access": bore["access"],
                })
    return result


def _same_coordinate_pairs(openings, axis):
    pairs = []
    for a,b in combinations(openings, 2):
        ca,cb = a["centerMm"],b["centerMm"]
        # Do not advertise co-located rims as a pair of different holes.
        if a["boreId"] == b["boreId"] or dist(ca,cb) < POSITION_MATCH_MM:
            continue
        for i,k in enumerate(AXES):
            if i != axis and abs(ca[i]-cb[i]) < POSITION_MATCH_MM:
                if len(pairs) == MAX_PAIR_RECORDS:
                    return pairs, True
                pairs.append({
                    "coordinateAxis": k, "coordinateMm": (ca[i]+cb[i])/2,
                    "coordinateDifferenceMm": abs(ca[i]-cb[i]),
                    "featureIds": [a["featureId"], b["featureId"]],
                    "boreIds": [a["boreId"], b["boreId"]],
                })
    return pairs, False


def planar_wall_evidence(shape, graph):
    """Report bounded native face/loop witnesses; never rename bore IDs."""
    faces = list(shape.faces())
    result = {"version": "step-planar-wall-evidence/1",
              "scope": "Native axis-aligned planar faces with inner loops; not primary-wall or edit claims.",
              "sameCoordinateMeasurementMm": POSITION_MATCH_MM,
              "nativeFaceCount": len(faces), "hosts": [],
              "truncated": bool(graph.get("truncated"))}
    if len(faces) > MAX_FACES:
        return {**result, "truncated": True}
    box=shape.bounding_box()
    result["axisBoundsMm"]={axis:[lo,hi] for axis,lo,hi in zip(AXES,box.min,box.max)
                            if isfinite(lo) and isfinite(hi) and lo<=hi}
    by_face = _qualified_openings(graph)
    candidates = defaultdict(list)
    for face_id, face in enumerate(faces):
        if face.geom_type != GeomType.PLANE:
            continue
        normal = tuple(face.normal_at())
        axis = max(range(3), key=lambda i: abs(normal[i]))
        if abs(abs(normal[axis])-1) >= AXIS_MATCH or any(
                abs(n) >= AXIS_MATCH for i,n in enumerate(normal) if i!=axis):
            continue
        wires = list(face.inner_wires())
        if not wires:
            continue
        center = tuple(face.center())
        if not all(isfinite(x) for x in (*center, face.area)):
            result["truncated"] = True
            continue
        candidates[axis].append((face_id, face.area, center, normal[axis], wires))
    for axis, group in sorted(candidates.items()):
        group.sort(key=lambda c:(-c[1],c[0]))
        if len(group) > MAX_HOSTS_PER_AXIS:
            result["truncated"] = True
        for face_id,area,center,normal,wires in group[:MAX_HOSTS_PER_AXIS]:
            incomplete = len(wires) > MAX_LOOPS_PER_FACE
            kinds = [_loop_kind(w,axis,center[axis]) for w in wires[:MAX_LOOPS_PER_FACE]]
            openings = by_face[face_id][:MAX_LOOPS_PER_FACE]
            pairs, pair_limited = _same_coordinate_pairs(openings,axis)
            incomplete |= pair_limited or len(by_face[face_id]) > MAX_LOOPS_PER_FACE
            result["truncated"] |= incomplete
            result["hosts"].append({
                "faceId": face_id, "axis": AXES[axis], "outwardDirection": 1 if normal > 0 else -1,
                "positionMm": center[axis], "centerMm": list(center), "areaMm2": area,
                "innerLoopCount": len(wires),
                "circularInnerLoops": [loop for kind,loop in kinds if kind=="circular"],
                "nonCircularInnerLoopCount": sum(kind=="nonCircular" for kind,loop in kinds),
                "unresolvedInnerLoopCount": sum(kind=="unresolved" for kind,loop in kinds),
                "qualifiedBoreOpenings": openings, "sameCoordinatePairs": pairs, "truncated": incomplete,
            })
    return result
