"""Advisory comparison of orthographic drawing ink with projected model geometry."""

import argparse
import json
import math
import os
from pathlib import Path
import re
import sys
import time

import cv2
import numpy as np
import trimesh
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Bnd import Bnd_Box
from OCP.GCPnts import GCPnts_UniformDeflection
from OCP.GeomAbs import GeomAbs_Plane, GeomAbs_Line
from OCP.gp import gp_Ax2, gp_Pnt, gp_Dir
from OCP.HLRAlgo import HLRAlgo_Projector
from OCP.HLRBRep import HLRBRep_PolyAlgo, HLRBRep_PolyHLRToShape
from OCP.IFSelect import IFSelect_RetDone
from OCP.Standard import Standard_Failure
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS


class HlrDrawingDiffError(ValueError):
    """Invalid input or unusable geometry."""


def require(condition, message):
    if not condition:
        raise HlrDrawingDiffError(message)


def infer_kind(name):
    tokens = re.findall(r"[a-z0-9]+", name.lower())
    if any(t.startswith("detail") for t in tokens):
        return "detail"
    if any(t.startswith("sec") for t in tokens):
        return "section"
    if any(t in ("iso", "isometric", "axon", "3d") for t in tokens):
        return "iso"
    # All named orthographic directions and unlabeled views share the default.
    return "ortho"


def finite_vector(v):
    return isinstance(v, (list, tuple)) and len(v) == 3 and all(
        type(n) in (int, float) and math.isfinite(n) for n in v
    )


def validate_region(box):
    require(
        isinstance(box, (list, tuple)) and len(box) == 2 and all(map(finite_vector, box))
        and all(a < b for a, b in zip(*box)),
        "regionBoxMm requires two finite XYZ corners increasing on every axis",
    )
    return [list(point) for point in box]


def unit(v):
    v = np.asarray(v, float)
    length = np.linalg.norm(v)
    require(
        v.shape == (3,) and np.isfinite(length) and length > 1e-12,
        "Expected a finite nonzero direction and non-collinear up vector",
    )
    return v / length


def frame(view, up):
    v = unit(view)
    r = unit(np.cross(unit(up), v))
    basis = np.array([r, np.cross(v, r), v])
    require(np.isclose(np.linalg.det(basis), 1), "Invalid camera frame")
    return basis


def cameras(section, orientation):
    if orientation is not None:
        require(
            isinstance(orientation, dict) and set(orientation) == {"viewDir", "upDir"}
            and all(map(finite_vector, orientation.values())),
            "Invalid orientation",
        )
        yield frame(orientation["viewDir"], orientation["upDir"])
        return
    directions = np.vstack((np.eye(3), -np.eye(3)))
    if section:
        normal = np.eye(3)["XYZ".index(section["axis"])] * section["keepSide"]
        directions = [-normal, normal]
    for v in directions:
        up = np.eye(3)[np.argmin(abs(v))]
        for _ in range(4):
            basis = frame(v, up)
            yield basis
            up = basis[0]


def load_model(path):
    if path.suffix.lower() == ".stl":
        mesh = trimesh.load(str(path), force="mesh")
        if isinstance(mesh, trimesh.Scene):
            mesh = mesh.to_geometry()
        require(len(mesh.faces), "Empty STL")
        model, bounds = mesh, mesh.bounds
    else:
        reader = STEPControl_Reader()
        require(
            reader.ReadFile(str(path)) == IFSelect_RetDone and reader.TransferRoots(),
            "Could not read STEP roots",
        )
        model = reader.OneShape()
        require(not model.IsNull(), "Null STEP shape")
        box = Bnd_Box()
        BRepBndLib.AddOptimal_s(model, box)
        require(not box.IsVoid() and not box.IsOpen(), "Unbounded STEP")
        bounds = np.array(box.Get()).reshape(2, 3)
    require(
        np.isfinite(bounds).all() and np.linalg.norm(bounds[1] - bounds[0]) > 0,
        "Invalid model bounds",
    )
    return model, bounds


def validate_section(spec, bounds):
    if spec is None:
        return None
    axis, side = spec["axis"], spec.get("keepSide", 1)
    require(
        set(spec) <= {"axis", "positionMm", "keepSide"} and type(side) in (int, float)
        and type(spec.get("positionMm")) in (int, float),
        "Invalid section",
    )
    pos = float(spec["positionMm"])
    require(axis in ("X", "Y", "Z") and side in (-1, 1), "Invalid section axis or side")
    i = "XYZ".index(axis)
    require(bounds[0, i] < pos < bounds[1, i], "Section outside model extent")
    return dict(axis=axis, keepSide=int(side), positionMm=pos)


def explore(shape, kind):
    if shape is None or shape.IsNull():
        return
    it = TopExp_Explorer(shape, kind)
    while it.More():
        yield it.Current()
        it.Next()


def step_mesh(shape, normal, origin):
    triangles, caps = [], []
    planar = True
    for item in explore(shape, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face, loc)
        require(tri is not None, "Missing face triangulation")
        transform = loc.Transformation()
        points = np.array(
            [tri.Node(i + 1).Transformed(transform).Coord() for i in range(tri.NbNodes())]
        )
        indices = np.array([tri.Triangle(i + 1).Get() for i in range(tri.NbTriangles())])
        if not len(indices):
            continue
        reverse = face.Orientation() == TopAbs_REVERSED
        faces = points[indices - 1]
        if reverse:
            faces = faces[:, ::-1]
        triangles.extend(faces)
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() != GeomAbs_Plane:
            planar = False
        elif normal is not None:
            plane = surface.Plane()
            outward = np.array(plane.Axis().Direction().Coord()) * (-1 if reverse else 1)
            if (
                outward @ normal < -0.999999
                and abs((np.array(plane.Location().Coord()) - origin) @ normal) < 0.01
            ):
                caps.extend(faces)
    require(triangles, "Empty STEP mesh")
    return (
        trimesh.Trimesh(np.vstack(triangles), np.arange(len(triangles) * 3).reshape(-1, 3)),
        caps,
        planar,
    )


def prepare(model, bounds, section):
    diag = np.linalg.norm(bounds[1] - bounds[0])
    normal = origin = None
    paths = []
    if section:
        i = "XYZ".index(section["axis"])
        side, pos = section["keepSide"], section["positionMm"]
        normal = np.eye(3)[i] * side
        origin = np.eye(3)[i] * pos
    if isinstance(model, trimesh.Trimesh):
        mesh, caps = model, []
        if section:
            try:
                mesh = trimesh.intersections.slice_mesh_plane(model, normal, origin, cap=True)
            except (ImportError, ValueError, RuntimeError):
                # Some trimesh releases import shapely even for cap=False.
                vertices, faces, _ = trimesh.intersections.slice_faces_plane(
                    model.vertices, model.faces, normal, origin
                )
                mesh = trimesh.Trimesh(vertices, faces)
            caps = mesh.triangles[
                (mesh.face_normals @ normal < -0.999999)
                & (abs(mesh.triangles[:, :, i] - pos).max(axis=1) < 0.01)
            ]
            if not len(caps):
                paths = trimesh.intersections.mesh_plane(model, normal, origin)
        mesh = mesh.copy()
        mesh.merge_vertices()
        shape, planar = None, False
    else:
        shape = model
        if section:
            lo, hi = bounds[0] - diag, bounds[1] + diag
            (hi if side == 1 else lo)[i] = pos
            box = BRepPrimAPI_MakeBox(gp_Pnt(*lo), gp_Pnt(*hi)).Shape()
            cut = BRepAlgoAPI_Cut(model, box)
            require(cut.IsDone(), "Section cut failed")
            shape = cut.Shape()
        deflection = max(0.05, min(1.0, diag / 500))
        require(
            BRepMesh_IncrementalMesh(shape, deflection, False, 0.5, True).IsDone(),
            "STEP meshing failed",
        )
        mesh, caps, planar = step_mesh(shape, normal, origin)
    require(len(mesh.faces), "Empty mesh after slicing")
    return (
        shape,
        mesh,
        np.asarray(caps).reshape(-1, 3, 3),
        np.asarray(paths).reshape(-1, 2, 3),
        planar,
    )


def prepare_region(model, bounds, section, region):
    if region is None:
        return prepare(model, bounds, section), None
    lo, hi = np.array(region, float)
    clipped_bounds = np.array([np.maximum(bounds[0], lo), np.minimum(bounds[1], hi)])
    require(np.all(clipped_bounds[0] <= clipped_bounds[1]), "regionBoxMm outside model")
    if not isinstance(model, trimesh.Trimesh):
        try:
            box = BRepPrimAPI_MakeBox(gp_Pnt(*lo), gp_Pnt(*hi)).Shape()
            common = BRepAlgoAPI_Common(model, box)
            if common.IsDone() and not common.Shape().IsNull():
                return prepare(common.Shape(), clipped_bounds, section), "common"
        except (Standard_Failure, RuntimeError, ValueError):
            pass
        model = prepare(model, bounds, None)[1]

    # Clip triangles in model space so depth, silhouettes and sections use the
    # same geometry. Unlike the solid boolean, these cuts leave open boundaries.
    mesh = model
    for normal in np.eye(3):
        for direction, origin in ((normal, lo), (-normal, hi)):
            vertices, faces, _ = trimesh.intersections.slice_faces_plane(
                mesh.vertices, mesh.faces, direction, origin
            )
            require(len(faces), "Empty regionBoxMm intersection")
            mesh = trimesh.Trimesh(vertices, faces)
    return prepare(mesh, clipped_bounds, section), "mesh"


def segments(compounds):
    lines = []
    for compound in compounds:
        for item in explore(compound, TopAbs_EDGE):
            edge = TopoDS.Edge_s(item)
            loc = TopLoc_Location()
            poly = BRep_Tool.Polygon3D_s(edge, loc)
            if poly is not None:
                points = [
                    poly.Nodes().Value(i + 1).Transformed(loc.Transformation())
                    for i in range(poly.NbNodes())
                ]
            else:
                curve = BRepAdaptor_Curve(edge)
                if curve.GetType() == GeomAbs_Line:
                    points = [
                        curve.Value(t) for t in (curve.FirstParameter(), curve.LastParameter())
                    ]
                else:
                    sampler = GCPnts_UniformDeflection(curve, 0.01)
                    points = [sampler.Value(i + 1) for i in range(sampler.NbPoints())]
            xy = [p.Coord()[:2] for p in points]
            lines.extend(zip(xy, xy[1:]))
    return np.asarray(lines, float).reshape(-1, 2, 2)


def hlr(shape, basis, hidden):
    poly = HLRBRep_PolyAlgo(shape)
    poly.Projector(HLRAlgo_Projector(gp_Ax2(gp_Pnt(), gp_Dir(*basis[2]), gp_Dir(*basis[0]))))
    poly.Update()
    result = HLRBRep_PolyHLRToShape()
    result.Update(poly)
    outline = segments([result.OutLineVCompound()])
    visible = segments([result.VCompound(), result.Rg1LineVCompound()])
    back = segments([result.HCompound(), result.OutLineHCompound()] if hidden else [])
    return np.concatenate([visible, outline]), back, len(outline)


def mesh_lines(mesh, basis, size, hidden):
    """Interpolate frontmost triangle depth and split feature lines at occlusions."""
    xyz = mesh.vertices @ basis.T
    adjacency = mesh.face_adjacency
    dots = mesh.face_normals @ basis[2]
    facing = dots[adjacency]
    angles = np.degrees(mesh.face_adjacency_angles)
    silhouette = (facing.prod(axis=1) <= 0) & (angles >= 15)
    # Both faces facing away can only contribute hidden lines.
    front_facing = facing.max(axis=1) >= 0
    selected = silhouette | (angles > 20)
    edges = mesh.face_adjacency_edges[selected]
    front = front_facing[selected]
    boundary = mesh.edges_unique[np.bincount(mesh.edges_unique_inverse.ravel()) == 1]
    edges = np.vstack((edges, boundary))
    front = np.r_[front, np.ones(len(boundary), bool)]
    scale = (size - 2) / max(np.ptp(xyz[:, :2], axis=0).max(), 1e-12)
    pixels = (xyz - xyz.min(axis=0)) * scale
    depth = np.full((size, size), -np.inf)
    for a, b, c in pixels[mesh.faces[dots > 1e-9]]:
        low = np.ceil(np.minimum(np.minimum(a, b), c)[:2]).astype(int)
        high = np.floor(np.maximum(np.maximum(a, b), c)[:2]).astype(int)
        x0, y0 = low
        x1, y1 = high + 1
        y, x = np.ogrid[y0:y1, x0:x1]
        u, v = b - a, c - a
        det = u[0] * v[1] - v[0] * u[1]
        if abs(det) < 1e-12:
            continue
        s = ((x - a[0]) * v[1] - (y - a[1]) * v[0]) / det
        t = ((y - a[1]) * u[0] - (x - a[0]) * u[1]) / det
        z = depth[y0:y1, x0:x1]
        np.maximum(z, a[2] + s * u[2] + t * v[2], out=z, where=(s >= 0) & (t >= 0) & (s + t <= 1))
    groups = [[], []]
    for (i, j), potential in zip(edges, front):
        a, b = pixels[[i, j]]
        count = int(np.ceil(np.linalg.norm((a - b)[:2])))
        if not count:
            continue
        x, y, z = (a + (b - a) * ((np.arange(count) + 0.5) / count)[:, None]).T
        visible = potential & (z + 1.5 >= depth[np.rint(y).astype(int), np.rint(x).astype(int)])
        breaks = np.r_[0, np.flatnonzero(np.diff(visible)) + 1, count]
        for start, end in zip(breaks, breaks[1:]):
            if visible[start] or hidden:
                groups[int(not visible[start])].append(
                    xyz[i, :2] + (xyz[j, :2] - xyz[i, :2]) * np.array([[start], [end]]) / count
                )
    return [np.asarray(g).reshape(-1, 2, 2) for g in groups]


def project(data, basis, hidden, size):
    shape, mesh, caps, paths, planar = data
    if shape is not None:
        visible, back, outlines = hlr(shape, basis, hidden)
    if shape is None or planar or outlines < 4:
        extra, occluded = mesh_lines(mesh, basis, min(size, 768), hidden)
        # On faceted/polygonal BReps OCCT reports coplanar facet boundaries as hard edges.
        if shape is None or planar or (outlines == 0 and len(extra)):
            visible, back = extra, occluded
        else:
            visible = np.concatenate((visible, extra))
    xy = basis[:2].T
    return mesh.triangles @ xy, visible, back, caps @ xy, paths @ xy


def crop_image(image, box):
    if box is None:
        return image
    h, w = image.shape[:2]
    coords = np.array(box, float)
    require(coords.shape == (4,) and np.isfinite(coords).all(), "Invalid viewBox")
    if np.all((coords >= 0) & (coords <= 1)):
        coords *= [w, h, w, h]
    x, y, r, b = coords
    require(
        0 <= x < r <= w and 0 <= y < b <= h and r - x >= 16 and b - y >= 16,
        "viewBox must be inside image and at least 16 pixels per side",
    )
    x, y, r, b = np.rint(coords).astype(int)
    return image[y:b, x:r]


def geometry(gray):
    ink = gray[gray < 250]
    require(len(ink), "Empty drawing crop")
    if len(ink) >= 100 and np.mean((ink >= 215) & (ink <= 248)) >= 0.3 and np.any(ink <= 210):
        dark = ink[ink <= 210]
        threshold = np.clip(np.percentile(dark, 99) + 12, 155, 212)
        if len(dark) < min(200, 0.003 * gray.size):
            threshold = 228
    else:
        threshold = np.clip(cv2.threshold(gray, 0, 255, cv2.THRESH_OTSU)[0], 100, 215)
    raw = (gray <= threshold).astype(np.uint8)
    require(raw.any(), "No drawing geometry")
    mask = raw.copy()
    for plane in (mask, mask.T):
        margin = max(2, round(0.025 * len(plane)))
        rows = np.arange(len(plane))
        border = (rows < margin) | (rows >= len(plane) - margin)
        plane[border & (plane.mean(axis=1) > 0.85)] = 0
    _, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
    if len(stats) < 2:
        return raw
    x, y, w, h, area = stats[1:].T
    span = np.maximum(w, h)
    major = (span >= max(18, 0.3 * span.max())) & (area >= 0.08 * area.max())
    if not major.any():
        return mask
    margin = 0.08 * span.max()
    near = (
        (x + w >= x[major].min() - margin)
        & (x <= (x + w)[major].max() + margin)
        & (y + h >= y[major].min() - margin)
        & (y <= (y + h)[major].max() + margin)
    )
    keep = near & ((area >= 20) | (span >= 18))
    return np.r_[False, keep][labels].astype(np.uint8)


def distance(edges):
    return cv2.distanceTransform((edges == 0).astype(np.uint8), cv2.DIST_L2, 5)


def drawing_space(crop, gray, size):
    mask = geometry(gray)
    x, y, w, h = cv2.boundingRect(mask)
    scale = 0.8 * size / max(w, h)
    center = (size - 1) / 2
    matrix = np.array(
        [
            [scale, 0, center - scale * (x + (w - 1) / 2)],
            [0, scale, center - scale * (y + (h - 1) / 2)],
        ]
    )
    dim = size, size
    background = cv2.warpAffine(crop, matrix, dim, borderValue=(255, 255, 255))
    if scale < 1:
        k = math.ceil(1 / scale)
        mask = cv2.dilate(mask, np.ones((k, k), np.uint8))
    edges = cv2.warpAffine(mask, matrix, dim, flags=cv2.INTER_NEAREST)
    k_close = max(9, min(21, int(round(0.025 * max(w, h) * scale)) | 1))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_close, k_close))
    closed = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel)
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    sil = cv2.drawContours(np.zeros_like(edges), contours, -1, 1, cv2.FILLED)
    return (edges, sil, distance(edges), np.array([w, h]) * scale), background, (x, y, w, h)


def fill(triangles, size):
    mask = np.zeros((size, size), np.uint8)
    # Filling all triangles in one call would apply an even-odd rule to overlaps.
    for tri in triangles:
        cv2.fillConvexPoly(mask, tri, 1)
    return mask


def fit(projection, draw, params):
    edges, sil, dt, wh = draw
    size = len(edges)
    diag = np.linalg.norm(wh)
    points = projection[0].reshape(-1, 2)
    span = np.ptp(points, axis=0)
    if min(span) < 1e-9:
        return None
    factor, dx, dy = params
    scale = min(wh / span) * factor
    center = points.min(axis=0) + span / 2
    offset = (size - 1) / 2 + np.array([dx, dy])

    def place(array):
        return np.rint((array - center) * [scale, -scale] + offset).astype(np.int32)

    cad = fill(place(projection[0]), size)
    lines = cv2.polylines(np.zeros_like(edges), place(projection[1]), False, 1, 1)
    # Smooth tessellated surfaces may have no sharp edges. Their projected
    # boundary is visible even when all adjacent facet angles are below 15°.
    contours, _ = cv2.findContours(cad, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    cv2.drawContours(lines, contours, -1, 1, 1)
    if not lines.any():
        return None
    cad_dt = distance(lines)
    forward = dt[lines != 0]
    reverse = cad_dt[edges != 0]
    a, b = (float(np.mean(d <= 0.02 * diag)) for d in (forward, reverse))
    f1 = 2 * a * b / max(a + b, 1e-12)
    iou = np.count_nonzero(cad & sil) / max(1, np.count_nonzero(cad | sil))
    metrics = dict(
        silhouetteIou=iou,
        cadToDrawingRecall2Pct=a,
        drawingToCadRecall2Pct=b,
        edgeF1_2Pct=f1,
        symmetricEdgeChamferPct=50 * (float(forward.mean()) + float(reverse.mean())) / max(1, diag),
        aspectRatioError=abs(math.log(span[0] * wh[1] / (span[1] * wh[0]))),
        combinedScore=0.45 * iou + 0.55 * f1,
        scale=float(scale),
        translationPx=[float(dx), float(dy)],
    )
    return metrics, lines, cad_dt, place


def align(data, draw, section, orientation, hidden, cache):
    diag = np.linalg.norm(draw[3])
    candidates = []
    for basis in cameras(section, orientation):
        key = tuple(basis[2])
        if key not in cache:
            cache[key] = basis, project(data, basis, hidden, len(draw[0]))
        base, raw = cache[key]
        rotation = base[:2] @ basis[:2].T
        projected = tuple(part @ rotation for part in raw)
        result = fit(projected, draw, (1, 0, 0))
        if result:
            candidates.append((result[0]["combinedScore"], basis, projected))
    require(candidates, "No usable projection")
    winners = []
    for _, basis, projected in sorted(candidates, key=lambda c: -c[0])[:3]:
        params = np.array([1.0, 0.0, 0.0])
        best = fit(projected, draw, params)
        limits = np.array([0.08, 0.06 * diag, 0.06 * diag])
        # Coordinate search with progressively smaller steps in canvas units.
        for step in (1, 0.5, 0.25, 0.125):
            for axis in range(3):
                start = params.copy()
                for sign in (-1, 1):
                    trial = start.copy()
                    trial[axis] += sign * limits[axis] * step
                    if abs(trial[axis] - int(axis == 0)) > limits[axis] + 1e-9:
                        continue
                    result = fit(projected, draw, trial)
                    if result and result[0]["combinedScore"] > best[0]["combinedScore"]:
                        best, params = result, trial
        best[0].update(viewDir=basis[2].tolist(), upDir=basis[1].tolist())
        winners.append((best, projected))
    winners.sort(key=lambda c: -c[0][0]["combinedScore"])
    (metrics, lines, cad_dt, place), proj = winners[0]
    iou, f1 = metrics["silhouetteIou"], metrics["edgeF1_2Pct"]
    verdict = (
        "MATCH"
        if iou >= 0.85 and f1 >= 0.78
        else "WARN" if iou >= 0.70 and f1 >= 0.62 else "MISMATCH"
    )
    report = dict(
        metrics, verdict=verdict, top3=[r[0] for r, _ in winners], drawingDiagonalPx=float(diag)
    )
    return report, lines, cad_dt, tuple(place(p) for p in proj[2:])


def dashed(image, paths, color, length=7):
    phase = 0
    previous = None
    for a, b in paths:
        if previous is None or not np.array_equal(a, previous):
            phase = 0
        previous = b
        distance_px = np.linalg.norm(b - a)
        if not distance_px:
            continue
        direction = (b - a) / distance_px
        for start in np.arange(-phase, distance_px, 2 * length):
            if start + length > 0:
                p = a + direction * max(0, start)
                q = a + direction * min(distance_px, start + length)
                cv2.line(
                    image,
                    tuple(p.round().astype(int)),
                    tuple(q.round().astype(int)),
                    color,
                    1,
                    cv2.LINE_AA,
                )
        phase = (phase + distance_px) % (2 * length)


def render(crop, bbox, background, draw, result):
    report, lines, cad_dt, (hidden, caps, paths) = result
    size = len(lines)
    first = np.full((size, size, 3), 255, np.uint8)
    h, w = crop.shape[:2]
    ratio = size / max(w, h)
    width, height = max(1, round(w * ratio)), max(1, round(h * ratio))
    left, top = (size - width) // 2, (size - height) // 2
    first[top : top + height, left : left + width] = cv2.resize(crop, (width, height))
    x, y, w, h = bbox
    corners = np.rint(
        np.array([[x, y], [x + w - 1, y], [x + w - 1, y + h - 1], [x, y + h - 1]]) * ratio
        + [left, top]
    ).astype(int)
    dashed(first, zip(corners, np.roll(corners, -1, axis=0)), (135, 135, 15))
    second = np.full_like(first, 255)
    third = cv2.addWeighted(background, 0.3, second, 0.7, 0)
    green, red, amber, blue, pink = (
        (65, 164, 0),
        (44, 40, 230),
        (0, 145, 250),
        (220, 164, 106),
        (172, 0, 229),
    )
    dashed(second, hidden, (182, 182, 182))
    dashed(third, hidden, blue)
    second[lines != 0] = (40, 36, 32)
    tol = 0.02 * report["drawingDiagonalPx"]
    third[(draw[0] != 0) & (cad_dt > tol)] = amber
    third[(lines != 0) & (draw[2] <= tol)] = green
    third[(lines != 0) & (draw[2] > tol)] = red
    if len(caps) or len(paths):
        area = fill(caps, size)
        outline = cv2.morphologyEx(area, cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8))
        cv2.polylines(outline, paths, False, 1, 3)
        for panel in (second, third):
            panel[area != 0] = 0.7 * panel[area != 0] + 0.3 * np.array(pink)
            panel[outline != 0] = pink
    strip = np.full((720, 1920, 3), (49, 38, 28), np.uint8)
    strip[80:] = cv2.resize(
        np.hstack((first, second, third)), (1920, 640), interpolation=cv2.INTER_AREA
    )
    strip[80:, 639::640] = 220

    def label(x, y, message, color=(245, 245, 245), scale=0.55):
        cv2.putText(strip, message, (x, y), cv2.FONT_HERSHEY_SIMPLEX, scale, color, 1, cv2.LINE_AA)

    def vector(key):
        return ",".join(f"{n:.3g}" for n in report[key])

    title = "[" + report.get("kind", report["inferredKind"]).upper() + "]"
    if report["regionBoxMm"] is not None:
        title += " [ROI]"
    title += " " + report["name"][:26]
    width = cv2.getTextSize(title, cv2.FONT_HERSHEY_SIMPLEX, 1, 1)[0][0]
    label(18, 30, title, scale=min(0.72, 355 / width))
    label(390, 30, f"view ({vector('viewDir')})   up ({vector('upDir')})")
    label(
        1010,
        30,
        f"IoU {report['silhouetteIou']:.3f}    EdgeF1 {report['edgeF1_2Pct']:.3f}    "
        f"Chamfer {report['symmetricEdgeChamferPct']:.2f}%    AR_err {report['aspectRatioError']:.3f}",
    )
    verdict = report["verdict"]
    cv2.rectangle(
        strip, (1750, 8), (1902, 40), dict(MATCH=green, WARN=amber, MISMATCH=red)[verdict], -1
    )
    label(1775, 31, verdict)
    label(18, 65, "01    DRAWING / DETECTED BOUNDS")
    label(658, 65, "02    CAD PROJECTION")
    label(1040, 65, "03    DIFFERENCE")
    for j, (color, title) in enumerate(
        zip((green, red, amber, blue, pink), ("Matched", "Extra", "Missing", "Hidden", "Section"))
    ):
        x = 1280 + j * 125
        cv2.rectangle(strip, (x, 53), (x + 12, 65), color, -1)
        label(x + 20, 65, title, scale=0.48)
    return strip


def compare_drawing_to_model(
    drawing_path,
    model_path,
    output_dir,
    *,
    view_box=None,
    region_box_mm=None,
    views=None,
    section=None,
    orientation=None,
    include_hidden=True,
    canvas_size=640,
) -> dict:
    """Compare one or more drawing crops. All scores measure projected pixels only."""
    start = time.perf_counter()
    try:
        drawing, model, out = map(Path, (drawing_path, model_path, output_dir))
        require(
            drawing.is_file() and drawing.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"),
            "Missing or unsupported drawing",
        )
        require(
            model.is_file() and model.suffix.lower() in (".step", ".stp", ".stl"),
            "Missing or unsupported model",
        )
        require(
            isinstance(canvas_size, int) and 256 <= canvas_size <= 2048,
            "canvas_size must be 256..2048",
        )
        if region_box_mm is not None:
            region_box_mm = validate_region(region_box_mm)
        if views is None:
            views = [{"name": "view"}]
        require(isinstance(views, list) and views, "Expected nonempty views array")
        gray = cv2.imread(str(drawing), cv2.IMREAD_GRAYSCALE)
        image = cv2.imread(str(drawing))
        require(gray is not None and image is not None, "Unreadable drawing")
        source, bounds = load_model(model)
        out.mkdir(parents=True, exist_ok=True)
        models, used, results, strips = {}, set(), [], []
        for view in views:
            name = view["name"]
            require(isinstance(name, str) and name.strip(), "Invalid view name")
            stem = re.sub(r"[^a-zA-Z0-9_-]+", "_", name).strip("_")[:100] or "view"
            safe = stem
            index = 1
            while safe.lower() in used:
                index += 1
                safe = f"{stem}_{index}"
            used.add(safe.lower())
            box = view.get("viewBox", view_box)
            crop = crop_image(image, box)
            draw, bg, bbox = drawing_space(crop, crop_image(gray, box), canvas_size)
            cut = validate_section(view.get("section", section), bounds)
            inferred = infer_kind(name)
            kind = view.get("kind", inferred)
            require(kind in ("ortho", "section", "detail", "iso"), "Invalid view kind")
            region = validate_region(view["regionBoxMm"]) if "regionBoxMm" in view else region_box_mm
            key = (tuple(cut.values()) if cut else None, tuple(map(tuple, region)) if region else None)
            if key not in models:
                models[key] = prepare_region(source, bounds, cut, region), {}
            (data, method), cache = models[key]
            result = align(
                data, draw, cut, view.get("orientation", orientation), include_hidden, cache
            )
            path = out / f"{safe}_diff.png"
            report = result[0]
            warnings = []
            if "kind" in view:
                report["kind"] = kind
            if kind == "detail" and region is None:
                warnings.append(
                    "DETAIL view evaluated against full-part projection; "
                    "provide regionBoxMm for local comparison."
                )
                if report["verdict"] == "MISMATCH":
                    report["rawVerdict"] = "MISMATCH"
                    report["verdict"] = "WARN"
            if kind == "section" and cut is None:
                warnings.append(
                    "SECTION view has no section plane configured; comparing unsectioned projection."
                )
            if method == "mesh":
                warnings.append("ROI clipped on mesh triangles; cut boundaries may be open.")
            report.update(
                name=name,
                inferredKind=inferred,
                labelWarnings=warnings,
                regionBoxMm=region,
                roiClipSucceeded=True if method else None,
                roiClipMethod=method,
                viewBox=box,
                geometryBox=list(bbox),
                section=cut,
                sectionTriangleCount=len(data[2]),
                sectionSegmentCount=len(data[3]),
                artifactPath=str(path),
            )
            strip = render(crop, bbox, bg, draw, result)
            require(cv2.imwrite(str(path), strip), "Cannot write view PNG")
            results.append(report)
            strips.append(strip)
        contact = None
        if len(results) > 1:
            contact = str(out / "contact_sheet.png")
            require(cv2.imwrite(contact, np.vstack(strips)), "Cannot write contact sheet")
        n = len(results)
        summary = dict(
            viewCount=n,
            meanSilhouetteIou=sum(r["silhouetteIou"] for r in results) / n,
            meanEdgeF1_2Pct=sum(r["edgeF1_2Pct"] for r in results) / n,
            elapsedSeconds=time.perf_counter() - start,
        )
        for verdict in ("MATCH", "WARN", "MISMATCH"):
            summary[verdict.lower() + "Count"] = sum(r["verdict"] == verdict for r in results)
        path = out / "hlr_diff_report.json"
        payload = dict(
            drawing=str(drawing),
            model=str(model),
            views=results,
            summary=summary,
            contactSheetPath=contact,
            reportPath=str(path),
            canvasSize=canvas_size,
            includeHidden=include_hidden,
            advisoryOnly=True,
        )
        path.write_text(json.dumps(payload, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        return payload
    except HlrDrawingDiffError:
        raise
    except Exception as exc:
        raise HlrDrawingDiffError(f"Comparison failed: {exc}") from exc


def numbers(value):
    return [float(s) for s in value.split(",")]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("drawing", "model", "out"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--view-box", type=numbers)
    parser.add_argument("--region-box", type=numbers)
    parser.add_argument("--views", type=Path)
    parser.add_argument("--section", metavar="AXIS=MM[:SIDE]")
    parser.add_argument("--orientation", metavar="VX,VY,VZ:UX,UY,UZ")
    parser.add_argument("--no-hidden", action="store_true")
    parser.add_argument("--canvas-size", type=int, default=640)
    parser.add_argument("--json", action="store_true")
    # argparse otherwise treats a leading negative vector as another flag.
    argv = sys.argv[1:]
    for i in range(len(argv) - 2, -1, -1):
        if argv[i] in ("--orientation", "--view-box", "--region-box") and re.match(r"^-[.0-9]", argv[i + 1]):
            argv[i : i + 2] = [argv[i] + "=" + argv[i + 1]]
    args = parser.parse_args(argv)
    try:
        section = orientation = None
        if args.section is not None:
            axis, value = args.section.split("=")
            pos, sep, side = value.partition(":")
            section = dict(
                axis=axis.upper(), positionMm=float(pos), keepSide=int(side) if sep else 1
            )
        if args.orientation is not None:
            v, u = map(numbers, args.orientation.split(":"))
            orientation = dict(viewDir=v, upDir=u)
        views = json.loads(args.views.read_text(encoding="utf-8")) if args.views else None
        if args.views:
            require(isinstance(views, list), "Expected views array")
        # Native STEP readers may print diagnostics directly to file descriptor 1.
        saved = os.dup(1)
        try:
            os.dup2(2, 1)
            report = compare_drawing_to_model(
                args.drawing,
                args.model,
                args.out,
                view_box=args.view_box,
                region_box_mm=(
                    [args.region_box[:3], args.region_box[3:]] if args.region_box is not None else None
                ),
                views=views,
                section=section,
                orientation=orientation,
                include_hidden=not args.no_hidden,
                canvas_size=args.canvas_size,
            )
        finally:
            os.dup2(saved, 1)
            os.close(saved)
        print(json.dumps(report) if args.json else report["reportPath"])
        return 0
    except (ValueError, OSError) as exc:
        print(f"hlr_drawing_diff: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
