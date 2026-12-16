"""One visual selection over measured edit targets, with source-bound replay."""

import hashlib
import json
import math
import os
import re
import subprocess
from itertools import combinations
from pathlib import Path

import cv2
import numpy as np
import trimesh
from build123d import export_stl


# Columns are screen-right, screen-up, and toward-camera respectively.
VIEW_BASES = {
    "XY": np.eye(3),
    "XZ": np.eye(3)[:, [0, 2, 1]] * [1, 1, -1],
    "YZ": np.eye(3)[:, [1, 2, 0]],
    "ISO": np.array([[-1., -1., 1.], [1., -1., 1.], [0., 2., 1.]]) / np.sqrt([2, 6, 3]),
}
VIEW_HEADINGS = {
    "XY": "XY from +Z | +X right, +Y up",
    "XZ": "XZ from -Y | +X right, +Z up",
    "YZ": "YZ from +X | +Y right, +Z up",
    "ISO": "Isometric from +X, +Y, +Z",
}


def _labeled_endpoints(options):
    """The ID is the same zero-based index as choices.json, never an inferred target."""
    for index, group in enumerate(options):
        for member, feature in enumerate(group):
            axis = "XYZ".index(feature["axis"])
            points = np.tile(np.asarray(feature["center"], dtype=float), (2, 1))
            points[:, axis] = [feature["start"], feature["end"]]
            suffix = "ab"[member] if len(group) == 2 else ""
            yield f"B{index}{suffix}", points


def _draw_bore_labels(panel, marks, center, basis, scale):
    font, aa = cv2.FONT_HERSHEY_SIMPLEX, cv2.LINE_AA
    occupied = []
    overlays = []
    for label, ends in marks:
        projected = (ends - center) @ basis
        pixels = np.rint(projected[:, :2] * [scale, -scale] + [200, 166]).astype(int)
        # One landmark in an axial view; two in a side view. Draw only the
        # projected measurements, without claiming external visibility.
        first, second = map(tuple, pixels)
        if np.linalg.norm(pixels[1] - pixels[0]) > 4:
            cv2.line(panel, first, second, (65, 155, 230), 1, aa)
            cv2.circle(panel, first, 4, (255, 255, 255), 3, aa)
            cv2.circle(panel, first, 4, (30, 95, 190), 1, aa)
        cv2.circle(panel, second, 4, (255, 255, 255), 3, aa)
        cv2.circle(panel, second, 4, (30, 95, 190), 1, aa)
        if np.linalg.norm(pixels[1] - pixels[0]) <= 4:
            anchor = second
        else:
            anchor = tuple(pixels[np.argmax(projected[:, 2])])
        (w, h), baseline = cv2.getTextSize(label, font, 0.43, 1)
        x, y = anchor
        directions = ((1, -1), (-1, -1), (1, 1), (-1, 1))
        for gap, (dx, dy) in ((gap, direction) for gap in (9, 17, 26, 38) for direction in directions):
            tx = x + gap if dx > 0 else x - gap - w
            ty = y - gap if dy < 0 else y + gap + h
            box = (tx - 2, ty - h - 2, tx + w + 2, ty + baseline + 1)
            l, t, r, b = box
            if (l < 4 or t < 29 or r >= 396 or b >= 295
                    or any(not (r < a or l > c or b < j or t > d) for a, j, c, d in occupied)):
                continue
            occupied.append(box)
            overlays.append((label, anchor, (tx, ty), box))
            break
    for label, anchor, origin, (left, top, right, bottom) in overlays:
        cv2.line(panel, anchor, (left, (top + bottom) // 2), (30, 95, 190), 1, aa)
        cv2.rectangle(panel, (left, top), (right, bottom), (255, 255, 255), -1)
        cv2.putText(panel, label, origin, font, 0.43, (22, 59, 117), 1, aa)
    return len(marks) - len(overlays)


def render_views(source, shape, folder, options=()):
    mesh_path = source.with_suffix(".mesh.npz")
    if mesh_path.exists():
        with np.load(mesh_path) as data:
            mesh = trimesh.Trimesh(data["vertices"], data["triangles"], process=False)
        box = shape.bounding_box()
        if not np.allclose(mesh.bounds, [list(box.min), list(box.max)], atol=0.5):
            raise ValueError("Mesh and STEP bounds disagree")
    else:
        export_stl(shape, folder / "preview.stl", tolerance=0.05)
        mesh = trimesh.load_mesh(folder / "preview.stl")
    center = mesh.bounds.mean(axis=0)
    vertices = mesh.vertices - center
    marks = list(_labeled_endpoints(options)) if options else []
    canvas = np.full((640, 800, 3), 255, np.uint8)
    font, aa = cv2.FONT_HERSHEY_SIMPLEX, cv2.LINE_AA
    for i, (name, basis) in enumerate(VIEW_BASES.items()):
        v = vertices @ basis
        scale = min(352 / max(np.ptp(v[:, 0]), 1e-12), 248 / max(np.ptp(v[:, 1]), 1e-12))
        x, y = i % 2 * 400, i // 2 * 320
        panel = canvas[y:y+320, x:x+400]
        points = np.rint(v[:, :2] * [scale, -scale] + [200, 166]).astype(np.int32)
        depth = v[mesh.faces, 2].mean(axis=1)
        shades = (170 - 100 * (depth - depth.min()) / max(np.ptp(depth), 1e-12)).astype(int)
        for j in np.argsort(depth):
            color = int(shades[j])
            cv2.fillConvexPoly(panel, points[mesh.faces[j]], (color + 60, color + 20, color))
        omitted = _draw_bore_labels(panel, marks, center, basis, scale) if marks else 0
        cv2.putText(panel, VIEW_HEADINGS[name], (12, 21), font, 0.48, (25, 25, 25), 1, aa)
        if marks:
            legend = "B# = option ID (a/b = pair). Projected bore ends, may be hidden."
            if omitted:
                legend = f"Projected bore ends, may be hidden. {omitted} labels crowded; see table."
            cv2.putText(panel, legend, (12, 308), font, 0.32, (25, 25, 25), 1, aa)
        cv2.rectangle(panel, (0, 0), (399, 319), (222, 222, 222), 1)
    if not cv2.imwrite(str(folder / "views.png"), canvas):
        raise ValueError("Could not save bore preview")


def candidates(features, text):
    bores = [f for f in features if f["kind"] == "bore"]
    if "spacing from" not in text:
        axes = set(re.findall(r"\b([xyz])\s+axis\b", text))
        if len(axes) > 1:
            raise ValueError("Conflicting bore axes")
        return [[f] for f in bores if not axes or f["axis"].lower() in axes]
    axis = re.search(r"(?:collinear with|parallel to)\s+([xyz])\b", text)
    line = re.search(r"aligned along (?:the )?([xyz])\b", text)
    if not axis or not line or axis[1] == line[1]:
        raise ValueError("Expected distinct bore and spacing axes")
    spacing_index = "xyz".index(line[1])
    pairs = []
    for a, b in combinations(bores, 2):
        if a["axis"] != axis[1].upper() or b["axis"] != a["axis"] or any(
            abs(a[k] - b[k]) > 1e-4 for k in ("diameter", "start", "end")
        ):
            continue
        different = [i for i, (x, y) in enumerate(zip(a["center"], b["center"])) if abs(x-y) > 1e-4]
        if different == [spacing_index]:
            pairs.append([a, b])
    return pairs


def select(source, shape, features, text, folder, model, cache, *,
           source_feature_ids=None, source_bore_relations=None):
    options = candidates(features, text)
    if not 1 <= len(options) <= 48:
        raise ValueError(
            f"Visual selection requires 1 to 48 candidates, found {len(options)}"
        )
    render_views(source, shape, folder, options)
    table = []
    for idx, group in enumerate(options):
        item = {
            "id": idx,
            "axis": group[0]["axis"],
            "diameter": round(group[0]["diameter"], 4),
            "centers": [[round(x, 3) for x in f["center"]] for f in group],
            "span": [round(group[0][k], 3) for k in ("start", "end")],
        }
        if source_feature_ids is not None:
            item["sourceFeatureIds"] = [source_feature_ids[id(f)] for f in group]
        if len(group) == 2:
            item["spacing"] = round(math.dist(*[f["center"] for f in group]), 4)
        table.append(item)
    payload = folder / "choices.json"
    query = {"request": text, "options": table}
    if source_bore_relations is not None:
        query["sourceBoreRelations"] = source_bore_relations
        query["selectionRule"] = ("Return an option id only; source feature IDs are geometry references, "
                                  "not option ids. Preserve original dimensions, axis and constraints.")
    if "central" in text:
        query["frameCheck"] = (
            "Rank central openings visible in projection without changing a requested axis."
        )
        query["bounds"] = [
            list(shape.bounding_box().min),
            list(shape.bounding_box().max),
        ]
    payload.write_text(json.dumps(query))
    bridge = Path(__file__).with_name("model.ts")
    image = folder / "views.png"
    key = hashlib.sha256(
        source.read_bytes()
        + payload.read_bytes()
        + image.read_bytes()
        + model.encode()
        + bridge.read_bytes()
    ).hexdigest()
    cached = cache / f"{key}.json"
    if cached.exists():
        answer = json.loads(cached.read_text())
    else:
        if log := os.getenv("AGENTSCAD_IMPORT_CALL_LOG"):
            with Path(log).open("a") as stream:
                stream.write("1")
        call = subprocess.run(
            ["bun", str(bridge), "select", model, str(image), str(payload)],
            text=True,
            capture_output=True,
            timeout=90,
            check=True,
        )
        answer = json.loads(call.stdout)
        cache.mkdir(parents=True, exist_ok=True)
        tmp = folder / "selection.tmp"
        tmp.write_text(json.dumps(answer))
        tmp.replace(cached)
    decision = answer["result"]
    idx = decision["id"]
    record = {"response": answer, "cacheKey": key, "conflicts": []}

    def save():
        (folder / "selection.json").write_text(json.dumps(record, indent=2))

    save()
    if type(idx) is not int or not 0 <= idx < len(options):
        raise ValueError("No plausible visual target")
    selected = options[idx]
    new_text = text
    if len(selected) == 2:
        old = float(re.search(r"spacing from ([\d.]+)", text)[1])
        actual = math.dist(*[f["center"] for f in selected])
        if abs(actual - old) > 1e-4:
            record["conflicts"].append(f"Spacing {old} vs {actual:.4f}")
            save()
            raise ValueError(
                "Measured starting spacing conflicts with request. See selection.json"
            )
    elif "central" in text:
        new_text = new_text.replace("central", "")
        record["conflicts"].append("Visual center replaces bounding-box center")
    record["interpretedRequest"] = new_text
    save()
    return selected, new_text, record
