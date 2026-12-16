"""Drawing-space diagnostics. Scores are local selection heuristics only."""

import re

import cv2
import numpy as np
import trimesh
from scipy.optimize import linear_sum_assignment


def constraints(spec, observations):
    marks = {}
    for feature in spec["features"]:
        for count, diameter in re.findall(
            r"(?:(\d+)\s*[xX×]\s*)?[Ø⌀]?\s*(\d+(?:\.\d+)?)\s*(?:THRU|THROUGH)\b",
            feature["callout"],
            re.IGNORECASE,
        ):
            scale = {"mm": 1, "in": 25.4}.get(spec["units"])
            if scale:
                marks[float(diameter) * scale] = int(count or 1)
    holes = [h for h in observations["holes"] if marks.get(h["diameter"]) == h["count"]]
    return {**observations, "holes": holes}


def projection(mesh, axes):
    indices = ["xyz".index(a) for a in axes]
    scale = 768 / max(mesh.extents[indices])
    points = (mesh.vertices[:, indices] - mesh.bounds[0, indices]) * scale
    width, height = np.rint(mesh.extents[indices] * scale).astype(int)
    mask = np.zeros((height + 5, width + 5), np.uint8)
    points[:, 1] = height - points[:, 1]
    for tri in (np.rint(points).astype(np.int32) + 2)[mesh.faces]:
        cv2.fillConvexPoly(mask, tri, 255)
    return mask, scale


def through_holes(mask, scale):
    holes = []
    contours, hierarchy = cv2.findContours(
        mask, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE
    )
    for contour, relation in zip(contours, hierarchy[0]):
        if relation[3] < 0:
            continue
        (x, y), radius = cv2.minEnclosingCircle(contour)
        if radius < 4 or cv2.contourArea(contour) < 0.88 * np.pi * radius**2:
            continue
        holes.append(
            {
                "diameter": round((2 * radius - 1) / scale, 2),
                "center": [
                    round((x - (mask.shape[1] - 1) / 2) / scale, 2),
                    round(((mask.shape[0] - 1) / 2 - y) / scale, 2),
                ],
            }
        )
    return holes


def _projected_blocker(ring, height, flats):
    """One positive-area horizontal patch below a rim, not a clearance test."""
    inside = (flats[:, 0, 2] < height)
    xy = flats[:, :, :2]
    inside &= np.all(xy.max(axis=1) >= ring.min(axis=0), axis=1)
    inside &= np.all(xy.min(axis=1) <= ring.max(axis=0), axis=1)
    hits = flats[inside]
    origin = ring.mean(axis=0)
    polygon = np.asarray(ring - origin, dtype=np.float32)
    floor = cv2.contourArea(polygon) * 1e-5
    for tri in hits[np.argsort(-hits[:, 0, 2])[:512]]:
        area, _ = cv2.intersectConvexConvex(polygon, (tri[:, :2] - origin).astype(np.float32))
        if area > floor:
            return {"zMm": float(tri[0, 2]), "patchAreaMm2": float(area)}
    return None


def local_bore_evidence(mesh):
    """Look for circular material boundaries when an XY projection is ambiguous."""
    info = {"version": "stl-local-rims/1", "scope": "STL_LOCAL_RIMS_ONLY",
            "throughStatus": "NOT_RUN", "walls": [], "unpairedUpperRims": [],
            "truncated": False,
            "note": "Check overlapping depths before adding a missing hole. A projected "
                    "blocker is one horizontal patch below a rim. Absence of a witness "
                    "does not prove clearance. An unpaired upper rim can be blind."}
    if not mesh.is_volume:
        info["note"] = "Local rim inspection needs a closed, consistently wound mesh."
        return info
    normals = mesh.face_normals
    vertices = mesh.vertices
    vertical = np.abs(normals[:, 2]) < 1e-5  # Float32 STL split-edge noise; diagnostic only.
    pairs = mesh.face_adjacency
    on_wall = vertical[pairs]
    transitions = on_wall.sum(axis=1) == 1
    # Upper-rim edges border inward walls and upward horizontal lands.
    # A closed bottom of a blind recess is not a second open rim.
    tops, bottom = {}, set()
    for pair, edge in zip(pairs[transitions], mesh.face_adjacency_edges[transitions]):
        face, neighbour = pair if vertical[pair[0]] else pair[::-1]
        if normals[neighbour, 2] > 0.999999 and mesh.triangles_center[face, 2] < vertices[edge[0], 2]:
            tops[tuple(sorted(edge))] = face
        elif normals[neighbour, 2] < -0.999999:
            bottom.add(tuple(sorted(edge)))
    if not tops:
        return info
    midpoint = mesh.bounds[:, :2].mean(axis=0)
    flats = mesh.triangles[(normals[:, 2] > 0) & (np.ptp(mesh.triangles[:, :, 2], axis=1) == 0)]
    walls = {}
    links = pairs[on_wall.all(axis=1)]
    if len(links):
        for faces in trimesh.graph.connected_components(links, min_len=24, engine="scipy"):
            if len(faces) <= 1024:
                for f in faces:
                    walls[f] = faces
    for group in trimesh.graph.connected_components(np.asarray(list(tops)), min_len=12, engine="scipy"):
        if len(info["walls"]) + len(info["unpairedUpperRims"]) >= 32:
            info["truncated"] = True
            break
        if len(group) > 512 or np.ptp(vertices[group, 2]) != 0:
            continue
        coords = vertices[group, :2]
        center = coords.mean(axis=0)
        radii = np.linalg.norm(coords - center, axis=1)
        radius = radii.mean()
        if radius <= 0 or np.ptp(radii) > 1e-4 * radius:
            continue
        angles = np.arctan2(*(coords - center).T[::-1])
        order = np.argsort(angles)
        theta = angles[order]
        if not np.allclose(np.diff(np.r_[theta, theta[0] + 2 * np.pi]),
                           2 * np.pi / len(group), rtol=0.002, atol=1e-6):
            continue
        ids = np.asarray(group)[order]
        rim = [tops.get(tuple(sorted(edge))) for edge in zip(ids, np.roll(ids, 1))]
        if None in rim:
            continue
        delta = mesh.triangles_center[rim, :2] - center
        if not np.all(np.sum(delta * normals[rim, :2], axis=1) < 0):
            continue
        high = float(vertices[ids[0], 2])
        record = {"centerFromPlanMidpointMm": (center - midpoint).round(5).tolist(),
                  "circumscribedDiameterMm": round(float(2 * radius), 5), "sides": len(group),
                  "projectedBlocker": _projected_blocker(coords[order], high, flats)}
        # Only a single matching wall band with opposite outward flat lands
        # can be reported as two-rim geometry. Keep partial rims separate.
        band = walls.get(rim[0], [])
        if len(band) == 2 * len(ids) and all(walls.get(f) is band for f in rim):
            rest = np.setdiff1d(mesh.faces[band].ravel(), ids)
            low = vertices[rest]
            index = {tuple(vertices[j, :2]): j for j in rest}
            other = [index.get(tuple(vertices[j, :2])) for j in ids]
            if (len(rest) == len(ids) and np.ptp(low[:, 2]) == 0 and low[0, 2] < high
                    and None not in other and all(tuple(sorted(edge)) in bottom
                                                for edge in zip(other, np.roll(other, 1)))):
                info["walls"].append({**record, "zIntervalMm": [float(low[0, 2]), high]})
                continue
        info["unpairedUpperRims"].append({**record, "zMm": high})
    return info


def measure(stl, image, target, folder, *, expected_boundary_count=1):
    mesh = trimesh.load_mesh(stl)
    if mesh.is_empty or len(mesh.faces) > 200000:
        raise ValueError("Empty mesh or triangle budget exceeded")
    drawing = cv2.imread(str(image), cv2.IMREAD_GRAYSCALE)
    masks = {plane: projection(mesh, plane) for plane in ("xy", "xz", "yz")}
    holes = through_holes(*masks["xy"])
    views = []
    for i, view in enumerate(target["views"]):
        mask = masks[view["plane"]][0]
        x, y, u, v = np.rint(
            np.array(view["box"]) * np.array(list(drawing.shape[::-1]) * 2) / 1000
        ).astype(int)
        crop = drawing[y:v, x:u]
        if min(crop.shape) < 10:
            continue
        # Compare projected boundaries against nearby ink, penalizing aspect ratio mismatch.
        ink = cv2.resize(crop, (384, 384), interpolation=cv2.INTER_AREA)
        edge = cv2.morphologyEx(mask, cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8))
        edge = cv2.resize(edge, (384, 384), interpolation=cv2.INTER_AREA) > 20
        distance = cv2.distanceTransform((ink > 180).astype(np.uint8), cv2.DIST_L2, 5)
        ratio = (mask.shape[1] / mask.shape[0]) / (crop.shape[1] / crop.shape[0])
        support = float(np.mean(distance[edge] <= 5)) * min(ratio, 1 / ratio)
        overlay = cv2.cvtColor(ink, cv2.COLOR_GRAY2BGR)
        overlay[edge] = (0, 0, 255)
        cv2.imwrite(str(folder / f"overlay-{i}.png"), overlay)
        views.append(round(support, 3))
    errors = []
    if not mesh.is_volume:
        errors.append("STL volume check failed; avoid tangent or zero thickness joins")
    for axis, want, got in zip("xyz", target["size"], mesh.extents):
        if want and abs(got - want) > 0.5:
            errors.append(f"{axis} extent expected {want}, measured {got:.2f}")
    expected = [
        (h["diameter"], h["centers"][i] if i < len(h["centers"]) else None)
        for h in target["holes"]
        for i in range(h["count"])
    ]
    costs = np.zeros((len(expected), len(holes)))
    for i, (diameter, center) in enumerate(expected):
        for j, hole in enumerate(holes):
            costs[i, j] = abs(diameter - hole["diameter"])
            if center:
                costs[i, j] += np.linalg.norm(np.subtract(center, hole["center"]))
    pairs = dict(zip(*linear_sum_assignment(costs)))
    unmatched = False
    for i, constraint in enumerate(expected):
        if i not in pairs or costs[i, pairs[i]] > max(0.5, 3 / masks["xy"][1]):
            unmatched = True
            errors.append(f"Unmatched vertical through bore {constraint}")
    bodies = int(mesh.body_count)
    if bodies != expected_boundary_count:
        errors.append(f"{bodies} disconnected shell components")
    return {
        **({"localBoreEvidence": local_bore_evidence(mesh)} if unmatched else {}),
        "extents": mesh.extents.round(3).tolist(),
        "holes": holes,
        "errors": errors,
        "edgeSupport": views,
        "mmPerPixel": 1 / masks["xy"][1],
        "components": bodies,
    }
