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


def measure(stl, image, target, folder):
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
    for i, constraint in enumerate(expected):
        if i not in pairs or costs[i, pairs[i]] > max(0.5, 3 / masks["xy"][1]):
            errors.append(f"Unmatched vertical through bore {constraint}")
    bodies = int(mesh.body_count)
    if bodies != 1:
        errors.append(f"{bodies} disconnected shell components")
    return {
        "extents": mesh.extents.round(3).tolist(),
        "holes": holes,
        "errors": errors,
        "edgeSupport": views,
        "mmPerPixel": 1 / masks["xy"][1],
        "components": bodies,
    }
