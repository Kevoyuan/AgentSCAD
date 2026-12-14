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


def render_views(source, shape, folder):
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
    vertices = mesh.vertices - mesh.bounds.mean(axis=0)
    canvas = np.full((640, 800, 3), 255, np.uint8)
    for i, (name, indices) in enumerate(
        [("XY", (0, 1, 2)), ("XZ", (0, 2, 1)), ("YZ", (1, 2, 0)), ("ISO", None)]
    ):
        if indices:
            v = vertices[:, indices]
        else:
            v = vertices @ trimesh.transformations.euler_matrix(0.65, 0, 0.8)[:3, :3]
        scale = min(370 / np.ptp(v[:, 0]), 270 / np.ptp(v[:, 1]))
        x, y = i % 2 * 400, i // 2 * 320
        points = np.rint(v[:, :2] * [scale, -scale] + [x + 200, y + 173]).astype(
            np.int32
        )
        depth = v[mesh.faces, 2].mean(axis=1)
        shades = (170 - 100 * (depth - depth.min()) / np.ptp(depth)).astype(int)
        for j in np.argsort(depth):
            color = int(shades[j])
            cv2.fillConvexPoly(
                canvas, points[mesh.faces[j]], (color + 60, color + 20, color)
            )
        cv2.putText(
            canvas,
            name,
            (x + 12, y + 23),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.6,
            (25, 25, 25),
            1,
        )
    cv2.imwrite(str(folder / "views.png"), canvas)


def candidates(features, text):
    bores = [f for f in features if f["kind"] == "bore"]
    if "spacing from" not in text:
        return [[f] for f in bores]
    pairs = []
    for a, b in combinations(bores, 2):
        if a["axis"] != b["axis"] or any(
            abs(a[k] - b[k]) > 1e-4 for k in ("diameter", "start", "end")
        ):
            continue
        if sum(abs(x - y) > 1e-4 for x, y in zip(a["center"], b["center"])) == 1:
            pairs.append([a, b])
    return pairs


def select(source, shape, features, text, folder, model, cache):
    options = candidates(features, text)
    if not 1 <= len(options) <= 48:
        raise ValueError(
            f"Visual selection requires 1 to 48 candidates, found {len(options)}"
        )
    render_views(source, shape, folder)
    table = []
    for idx, group in enumerate(options):
        item = {
            "id": idx,
            "axis": group[0]["axis"],
            "diameter": round(group[0]["diameter"], 4),
            "centers": [[round(x, 3) for x in f["center"]] for f in group],
            "span": [round(group[0][k], 3) for k in ("start", "end")],
        }
        if len(group) == 2:
            item["spacing"] = round(math.dist(*[f["center"] for f in group]), 4)
        table.append(item)
    payload = folder / "choices.json"
    query = {"request": text, "options": table}
    if "central" in text:
        query["frameCheck"] = (
            "Evaluate a rotated coordinate frame as a separate hypothesis. Rank the central opening visible in projection independent of axis labels. Flag any axis change."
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
    axis = selected[0]["axis"]
    requested = re.search(
        r"(?:along the |collinear with |parallel to (?:the )?)([xyz])\b", text
    )
    if requested and requested[1].upper() != axis:
        record["conflicts"].append(f"Axis {requested[1].upper()} vs {axis}")
    if len(selected) == 2:
        old = float(re.search(r"spacing from ([\d.]+)", text)[1])
        actual = math.dist(*[f["center"] for f in selected])
        if abs(actual - old) > 1e-4:
            record["conflicts"].append(f"Spacing {old} vs {actual:.4f}")
            save()
            raise ValueError(
                "Measured starting spacing conflicts with request. See selection.json"
            )
        line = next(
            k
            for k in range(3)
            if abs(selected[0]["center"][k] - selected[1]["center"][k]) > 1e-4
        )
        new_text = re.sub(
            r"aligned along (?:the )?[xyz]", "aligned along the " + "xyz"[line], text
        )
        new_text = re.sub(
            r"(collinear with|parallel to)\s+[xyz]",
            lambda m: m[1] + " " + axis.lower(),
            new_text,
        )
    else:
        new_text = re.sub(r"\b[xyz] axis", axis.lower() + " axis", text)
        if "central" in text:
            new_text = new_text.replace("central", "")
            record["conflicts"].append("Visual center replaces bounding-box center")
    record["interpretedRequest"] = new_text
    save()
    return selected, new_text, record
