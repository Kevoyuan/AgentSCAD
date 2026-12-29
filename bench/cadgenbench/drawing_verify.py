"""Fresh STEP and DXF readback. Never import projection or feature-selection code."""
import hashlib
import json
import math
import sys
from collections import Counter
from pathlib import Path

from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Section
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
from OCP.gp import gp_Dir, gp_Lin, gp_Pln, gp_Pnt, gp_Vec
from OCP.IFSelect import IFSelect_RetDone
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import (TopAbs_EDGE, TopAbs_FACE, TopAbs_IN, TopAbs_OUT, TopAbs_REVERSED,
                        TopAbs_SHELL, TopAbs_SOLID, TopAbs_VERTEX, TopAbs_WIRE)
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

from step_graft import _entities

MM = 1e-3
AXES = ((1, 0, 0), (0, 1, 0), (0, 0, 1))


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def unique(items, what):
    matches = list(items)
    require(len(matches) == 1, f"{what}: expected one match, found {len(matches)}")
    return matches[0]


def explore(shape, kind):
    it = TopExp_Explorer(shape, kind)
    while it.More():
        yield it.Current()
        it.Next()


def read_step(path, expected):
    data = Path(path).read_bytes()
    require(hashlib.sha256(data).hexdigest() == expected, "STEP sourceSha256 mismatch")
    _entities(data.decode("latin1"))
    reader = STEPControl_Reader()
    require(reader.ReadFile(str(path)) == IFSelect_RetDone and reader.TransferRoots()
            and reader.NbShapes() == reader.NbRootsForTransfer(), "Incomplete STEP transfer")
    shape = reader.OneShape()
    solid = unique(explore(shape, TopAbs_SOLID), "STEP solid")
    for kind in (TopAbs_SHELL, TopAbs_FACE, TopAbs_WIRE, TopAbs_EDGE, TopAbs_VERTEX):
        require(not TopExp_Explorer(shape, kind, TopAbs_SOLID).More(), "Loose STEP geometry")
    shells = list(explore(solid, TopAbs_SHELL))
    require(shells and all(BRep_Tool.IsClosed_s(s) for s in shells)
            and BRepCheck_Analyzer(solid).IsValid(), "Invalid or open STEP solid")
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(solid, box, False, False)
    require(not box.IsVoid() and not box.IsOpen(), "Invalid STEP bounds")
    bounds = box.Get()
    return solid, bounds[:3], bounds[3:]


def dot(a, b):
    return sum(x*y for x, y in zip(a, b, strict=True))


def offset(p, axis, distance):
    return tuple(x + distance*v for x, v in zip(p, axis, strict=True))


def close(a, b):
    return math.dist(a, b) <= MM


def axis_index(direction):
    return unique((i for i, a in enumerate(AXES) if math.dist(direction, a) < 1e-8), "XYZ axis")


def surfaces(solid):
    planes, cylinders = [], []
    for item in explore(solid, TopAbs_FACE):
        face = TopoDS.Face_s(item)
        surf = BRepAdaptor_Surface(face)
        if surf.GetType() == GeomAbs_Plane:
            plane = surf.Plane()
            normal = plane.Axis().Direction().Coord()
            if face.Orientation() == TopAbs_REVERSED:
                normal = tuple(-x for x in normal)
            planes.append((face, normal, plane.Location().Coord()))
        elif surf.GetType() == GeomAbs_Cylinder:
            cylinder = surf.Cylinder()
            axis = cylinder.Axis().Direction().Coord()
            origin = cylinder.Location().Coord()
            # Project actual patch endpoints onto the analytic axis, independent of seam orientation.
            u = (surf.FirstUParameter()+surf.LastUParameter())/2
            ends = []
            for v in (surf.FirstVParameter(), surf.LastVParameter()):
                p = surf.Value(u, v).Coord()
                ends.append(offset(origin, axis, dot(p, axis)-dot(origin, axis)))
            mid = tuple((a+b)/2 for a, b in zip(*ends))
            if surf.LastUParameter()-surf.FirstUParameter() < math.tau-1e-7:
                kind = "radius"
            else:
                kind = "bore" if face.Orientation() == TopAbs_REVERSED else "cylinder"
            cylinders.append((kind, axis, mid, ends, cylinder.Radius(), surf))
    return planes, cylinders


def line_hits(solid, origin, axis, start, end):
    probe = IntCurvesFace_ShapeIntersector()
    probe.Load(solid, 1e-7)
    probe.Perform(gp_Lin(gp_Pnt(*origin), gp_Dir(*axis)), start, end)
    require(probe.IsDone(), "Failed intersection")
    return [(probe.WParameter(i), probe.Face(i)) for i in range(1, probe.NbPnt()+1)]


def check_passage(solid, axis, center, ends, radius, reach, anchor):
    classifier = BRepClass3d_SolidClassifier(solid)
    states = []
    for end in ends:
        classifier.Perform(gp_Pnt(*offset(end, axis, math.copysign(1e-4, dot(end, axis)-dot(center, axis)))), 1e-7)
        states.append(classifier.State())
    hits = line_hits(solid, center, axis, -reach, reach)
    if anchor["passageVerified"]:
        require(states == [TopAbs_OUT, TopAbs_OUT] and not hits, "THRU ends obstructed")
        # Also test near the rim to reject a smaller coaxial exit.
        radial = gp_Vec(*axis).Crossed(gp_Vec(*min(AXES, key=lambda a: abs(dot(a, axis))))).Normalized()
        for v in (radial, gp_Vec(*axis).Crossed(radial)):
            for sign in (-1, 1):
                p = offset(center, v.Coord(), sign*(radius-1e-4))
                require(not line_hits(solid, p, axis, -reach, reach), "THRU shoulder or obstruction")
    if "blindDepthMm" in anchor:
        require(not anchor["passageVerified"] and TopAbs_IN in states and TopAbs_OUT in states
                and abs(math.dist(*ends)-anchor["blindDepthMm"]) <= MM, "Blind depth mismatch")
        # A ray extending through the stock also hits its far exterior wall.
        stop = ends[states.index(TopAbs_IN)]
        floor_at = dot(stop, axis)-dot(center, axis)
        t, floor = unique((hit for hit in hits if abs(hit[0]-floor_at) <= MM), "blind floor")
        require(all((u-floor_at)*floor_at >= -1e-7 for u, _ in hits), "Obstructed blind opening")
        surface = BRepAdaptor_Surface(floor)
        require(abs(abs(t)*2-anchor["blindDepthMm"]) <= 2*MM and surface.GetType() == GeomAbs_Plane
                and abs(dot(surface.Plane().Axis().Direction().Coord(), axis)) > 1-1e-9, "Invalid blind floor")


def measure(d, feature, solid, low, high, planes, cylinders, anchors):
    a, kind = d["anchor"], d["kind"]
    p, q = a["pointsMm"]
    require(close(a["centerMm"], [(x+y)/2 for x, y in zip(p, q)]), "Anchor midpoint mismatch")
    axis = a["axis"]
    if kind in ("overall", "step", "location"):
        i = axis_index(axis)
        require(close(offset(p, axis, q[i]-p[i]), q), "Off-axis endpoints")
    if kind == "overall":
        require(close(p, low) and abs(q[i]-high[i]) <= MM, "Overall endpoints")
        anchors[d["id"]] = low, offset(low, axis, high[i]-low[i])
        return high[i]-low[i]
    if kind == "step":
        coords = []
        for point in (p, q):
            face, n, origin = unique((row for row in planes if abs(row[1][i]) > 1-1e-9
                                   and abs(row[2][i]-point[i]) <= MM), "step plane")
            if point is p:
                start = min(BRep_Tool.Pnt_s(TopoDS.Vertex_s(v)).Coord() for v in explore(face, TopAbs_VERTEX))
                require(close(start, p), "Step vertex mismatch")
                require(close(n, a["normal"]), "Step face orientation")
            coords.append(origin[i])
        anchors[d["id"]] = start, offset(start, axis, coords[1]-coords[0])
        return abs(coords[1]-coords[0])
    if kind == "angle":
        face, normal, _ = unique((row for row in planes if close(row[1], a["normal"])
                                  and all(abs(dot(v, row[1])-dot(row[2], row[1])) <= MM
                                          for v in (p, q))), "bevel face")
        # The angle is referenced to the first in-plane coordinate direction.
        k = axis_index(axis)
        require(abs(normal[k]) < 1e-8, "Bevel axis")
        ref = max(j for j in range(3) if j != k)
        edges = list(explore(face, TopAbs_EDGE))
        _, base, _ = unique((row for row in planes if abs(row[1][ref]) > 1-1e-9
                             and any(e.IsSame(f) for e in edges for f in explore(row[0], TopAbs_EDGE))),
                            "adjacent bevel reference")
        return math.degrees(math.acos(min(1, abs(dot(normal, base)))))
    target = feature if kind == "location" else a
    matched = unique((c for c in cylinders if c[0] == feature["kind"]
                      and abs(abs(dot(c[1], target["axis"]))-1) < 1e-9
                      and close(c[2], target["centerMm"])), "cylindrical face")
    _, direction, center, ends, radius, surf = matched
    require(abs(radius-target["radiusMm"]) <= MM and
            all(any(close(v, e) for e in ends) for v in target["pointsMm"]), "Cylinder anchor mismatch")
    if kind == "location":
        require(abs(direction[i]) < 1e-8 and close(q, center) and abs(p[i]-a["datumOriginMm"][i]) <= MM,
                "Bore location anchor")
        anchors[d["id"]] = offset(center, axis, a["datumOriginMm"][i]-center[i]), center
        return abs(center[i]-a["datumOriginMm"][i])
    rim = surf.Value((surf.FirstUParameter()+surf.LastUParameter())/2, surf.FirstVParameter()).Coord()
    radial = offset(rim, direction, dot(p, direction)-dot(rim, direction))
    require(close(radial, a["rimPointMm"]), "Cylinder rim mismatch")
    if kind == "bore":
        check_passage(solid, direction, center, ends, radius, math.dist(low, high)+1, a)
    anchors[d["id"]] = center, radial
    return radius if kind == "radius" else 2*radius


def number(value):
    return f"{value:.6f}".rstrip("0").rstrip(".") or "0"


def check_label(d, tolerance):
    kind, a = d["kind"], d["anchor"]
    label = number(d["nominalValue"])
    if kind in ("bore", "cylinder"):
        label = "Ø"+label
    if kind == "radius":
        label = "R"+label
    if kind == "angle":
        label += "°"
    if a.get("passageVerified"):
        require(kind == "bore", "Invalid THRU feature")
        label += " THRU"
    if "blindDepthMm" in a:
        require(kind == "bore", "Invalid blind feature")
        label += " ↧"+number(a["blindDepthMm"])
    if tolerance:
        from decimal import Decimal
        upper, lower = (Decimal(str(tolerance[k])) for k in ("upperMm", "lowerMm"))
        require(upper >= lower and kind != "angle", "Invalid dimension tolerance")
        places = max(2, -upper.as_tuple().exponent, -lower.as_tuple().exponent)
        if upper == -lower:
            label += f" ±{abs(upper):.{places}f}"
        else:
            lo_sign = "-" if lower <= 0 else "+"
            label += f" {upper:+.{places}f}/{lo_sign}{abs(lower):.{places}f}"
    require(d["label"] == label, "Dimension label mismatch")


def check_section(solid, low, high, cut):
    i = "xyz".index(cut["planeAxis"])
    pos = cut["positionMm"]
    require(low[i] < pos < high[i] and cut["hatch"], "Invalid section plane or empty hatch")
    origin = offset((0, 0, 0), AXES[i], pos)
    section = BRepAlgoAPI_Section(solid, gp_Pln(gp_Pnt(*origin), gp_Dir(*AXES[i])))
    require(section.IsDone() and TopExp_Explorer(section.Shape(), TopAbs_EDGE).More(), "No material cut")
    basis = cut["basis"]
    x, y = basis["xAxis"], basis["yAxis"]
    require(abs(x[i])+abs(y[i]) < 1e-8 and abs(dot(x, y)) < 1e-8
            and abs(dot(x, x)-1)+abs(dot(y, y)-1) < 1e-8
            and abs(gp_Vec(*x).Crossed(gp_Vec(*y)).Coord()[i]+cut["keepSide"]) < 1e-8, "Section basis")
    classifier = BRepClass3d_SolidClassifier(solid)
    for h in cut["hatch"]:
        a, b = [offset(offset(origin, x, h["x"+k]), y, h["y"+k]) for k in ("1", "2")]
        mid = tuple((u+v)/2 for u, v in zip(a, b))
        classifier.Perform(gp_Pnt(*mid), 1e-7)
        require(classifier.State() == TopAbs_IN, "Hatch midpoint outside cut material")
        delta = [v-u for u, v in zip(a, b)]
        require(math.dist(a, b) > 1e-7 and not line_hits(solid, a, delta, 0, math.dist(a, b)),
                "Hatch crosses cut boundary")
    return len(cut["hatch"])


def verify_geometry(path, sheet, measured=None):
    anchors = {}
    sha = sheet["sourceSha256"]
    solid, low, high = read_step(path, sha)
    require(sheet["unit"] == "mm" and close(low, sheet["modelBoundsMm"]["min"])
            and close(high, sheet["modelBoundsMm"]["max"]), "Model bounds or unit mismatch")
    config = sheet["dimensioning"]
    dims = sheet.get("dimensions", [])
    require(bool(dims) == (config["mode"] != "none") and len({d["id"] for d in dims}) == len(dims),
            "Missing or duplicate dimensions")
    features = sheet.get("features", [])
    tolerances = {t["dimensionId"]: t for t in sheet.get("manufacturingIntent", {}).get("dimensionTolerances", [])}
    planes, cylinders = surfaces(solid) if dims else ([], [])
    errors = {"mm": 0, "deg": 0}
    for d in dims:
        anchor, kind = d["anchor"], d["kind"]
        feature = unique((f for f in features if f["id"] == anchor["featureId"]), "feature anchor")
        require(anchor["sourceSha256"] == sha and anchor["entityType"] == kind
                and kind in ("step", "overall", "location", "bore", "cylinder", "radius", "angle")
                and feature["kind"] == ("bore" if kind == "location" else kind)
                and d["unit"] == ("deg" if kind == "angle" else "mm")
                and anchor["datumMode"] == ("declared" if "datumOriginMm" in config else "part-min-corner")
                and close(anchor["datumOriginMm"], config.get("datumOriginMm", low)), "Feature binding mismatch")
        if kind != "location":
            require(close(feature["axis"], anchor["axis"]) and close(feature["pointsMm"][0], anchor["pointsMm"][0]),
                    "Feature identity mismatch")
        actual = measure(d, feature, solid, low, high, planes, cylinders, anchors)
        if measured is not None and kind != "angle":
            measured[d["id"]] = actual, anchors[d["id"]]
        error = abs(actual-d["nominalValue"])
        require(error <= (0.01 if kind == "angle" else MM), f"{d['id']} nominal mismatch")
        errors[d["unit"]] = max(errors[d["unit"]], error)
        check_label(d, tolerances.pop(d["id"], None))
    require(not tolerances, "Unbound dimension tolerance")
    hatch = check_section(solid, low, high, sheet["section"]) if sheet.get("section") else 0
    return dict(sourceSha256=sha, dimensions=len(dims), hatchSegments=hatch, maxError=errors)


def check_native(doc, sheet, measured, style, factor):
    from ezdxf.lldxf.encoding import decode_dxf_unicode

    dims = sheet.get("dimensions") or []
    native = [d for d in dims if d["kind"] != "angle"]
    entities = doc.modelspace().query("DIMENSION")
    require(len(entities) == len(native), "DXF dimension count mismatch")
    blocks = []
    for d, entity in zip(native, entities):
        attrs = entity.dxf
        name = attrs.get("geometry", "")
        require(name.startswith("*D") and name[2:].isdigit() and name not in blocks
                and name in doc.blocks and len(doc.blocks[name]), "Missing or reused dimension block")
        blocks.append(name)
        block = doc.blocks[name]
        require(attrs.layer == "DIMS" and attrs.dimstyle == style, "Dimension style or layer mismatch")
        require(decode_dxf_unicode(attrs.text) == d["label"] and
                [decode_dxf_unicode(t.dxf.text) for t in block.query("TEXT")] == [d["label"]],
                "Dimension text mismatch")
        view = unique((v for v in sheet["views"] + ([sheet["section"]] if sheet.get("section") else [])
                       if v["name"] == d["preferredView"]), "dimension view")
        transform = view["sheetTransform"]

        def project(point):
            return tuple(transform["origin"+axis.upper()] + dot(point, view["basis"][axis+"Axis"])/factor
                         for axis in "xy")

        def check_point(point, expected):
            require(math.dist(point, (*expected, 0)) <= 0.01, "Dimension definition point mismatch")

        value, pair = measured[d["id"]]
        a, b = map(project, pair)
        if d["kind"] in ("radius", "bore", "cylinder"):
            kind = 4 if d["kind"] == "radius" else 3
            require(entity.dimtype == kind, "Dimension type mismatch")
            # A diameter can be drafted in any direction. Use the leader direction
            # but derive both chord endpoints from the measured center and radius.
            leader = block.query("LINE")[0].dxf
            if kind == 3:
                delta = [v-u for u, v in zip(a, leader.end)]
                b = tuple(u + v*value/(2*factor*math.hypot(*delta)) for u, v in zip(a, delta))
            check_point(leader.start, b)
            check_point(attrs.defpoint4, b)
            check_point(attrs.defpoint, a if kind == 4 else tuple(2*u-v for u, v in zip(a, b)))
        else:
            vertical = abs(a[0]-b[0]) < 1e-8
            rotated = vertical or abs(a[1]-b[1]) < 1e-8
            require(entity.dimtype == (0 if rotated else 1), "Dimension type mismatch")
            if rotated:
                require(abs(attrs.angle-(90 if vertical else 0)) < 1e-8, "Dimension rotation mismatch")
            check_point(attrs.defpoint2, a)
            check_point(attrs.defpoint3, b)
            line = block.query("LINE")[0].dxf
            check_point(attrs.defpoint, tuple(line.end)[:2])
            along = int(vertical)
            require(abs(line.start[along]-a[along]) <= 0.01 and abs(line.end[along]-b[along]) <= 0.01,
                    "Dimension line mismatch")
        require(abs(entity.get_measurement()*factor-value) <= MM, "DXF measurement mismatch")
    return blocks, native


def verify_dxf(path, sheet, measured):
    import ezdxf
    from ezdxf.lldxf.encoding import decode_dxf_unicode

    doc = ezdxf.readfile(path)
    require(doc.dxfversion == "AC1015" and doc.header["$INSUNITS"] == 4
            and doc.header["$MEASUREMENT"] == 1, "Expected R2000 DXF in mm")
    audit = doc.audit()
    require(not audit.errors and not audit.fixes, "DXF requires repair")
    scale = sheet["scale"]
    style = f"AGENTSCAD_{scale['numerator']}_{scale['denominator']}"
    require(style in doc.dimstyles, "Missing dimension style")
    factor = doc.dimstyles.get(style).dxf.dimlfac
    require(abs(factor-scale["denominator"]/scale["numerator"]) <= 1e-9, "Dimension scale mismatch")
    blocks, native = check_native(doc, sheet, measured, style, factor)
    ids = {d["id"] for d in native}
    layers = {"VISIBLE", "BORDER", "HIDDEN", "CENTER", "DIMS", "HATCH", "TEXT", "BRANDING"}
    require(all(name in doc.layers for name in layers), "Missing DXF layer")
    model = doc.modelspace()
    counts = Counter(e.dxf.layer for e in model)
    types = Counter(e.dxftype() for e in model)
    require(set(types) <= {"LINE", "CIRCLE", "ARC", "LWPOLYLINE", "TEXT", "DIMENSION"}, "Unexpected DXF entity")
    # Frame, title grid, projection cone, two end circles and two centerlines.
    expected = Counter(BORDER=9, VISIBLE=3, CENTER=2)
    expected_types = Counter(LWPOLYLINE=2, CIRCLE=2, LINE=10)
    m, intent = sheet.get("metadata", {}), sheet.get("manufacturingIntent", {})
    datums, controls = intent.get("datums", []), intent.get("gdtCallouts", [])
    if datums or controls:
        expected["BORDER"] += 1+2*len(datums)+sum(3+len(c.get("datumRefs", [])) for c in controls)
        expected_types["LWPOLYLINE"] += 1
        expected_types["LINE"] += expected["BORDER"]-10
    expected["DIMS"] += len(native)
    expected_types["DIMENSION"] = len(native)
    labels = []
    for view in sheet["views"] + ([sheet["section"]] if sheet.get("section") else []):
        expected.update(p["layer"].upper() for p in view["primitives"])
        expected["HATCH"] += len(view.get("hatch", []))
        for p in view["primitives"]:
            expected_types[("LWPOLYLINE" if len(p["points"]) > 2 else "LINE")
                           if p["kind"] == "polyline" else p["kind"].upper()] += 1
        ann = {key: [item for item in view["annotations"][key] if item.get("dimensionId") not in ids]
               for key in ("lines", "arrows", "labels")}
        expected_types["LINE"] += len(ann["lines"])+len(view.get("hatch", []))
        expected_types["LWPOLYLINE"] += len(ann["arrows"])
        expected.update("CENTER" if l["style"] == "center" else "DIMS" for l in ann["lines"])
        expected["DIMS"] += len(ann["arrows"])
        labels.extend(l["text"] for l in ann["labels"])
    expected["TEXT"] = (5 + len(labels) + int(bool(datums or controls)) + 2*len(datums)
                        + sum(2+len(c.get("datumRefs", []))+int("target" in c) for c in controls)
                        + sum(k in m for k in ("title", "surfaceFinish", "notes", "sheetNumber",
                                               "drawnBy", "standardReference"))
                        + int(any(k in m for k in ("drawingNumber", "partNumber", "revision"))))
    expected["BRANDING"] = int(sheet["branding"]["enabled"])
    expected_types["TEXT"] = expected["TEXT"]+expected["BRANDING"]
    require(counts == expected and counts["VISIBLE"] > 3 and counts["BORDER"], "DXF layer counts mismatch")
    require(types == expected_types, "DXF entity counts mismatch")
    texts = [decode_dxf_unicode(e.dxf.text) for e in model.query("TEXT")]
    require(len(texts) == expected["TEXT"]+expected["BRANDING"]
            and all(t.strip() and t.isprintable() for t in texts), "Unreadable DXF text")
    for datum in datums:
        labels.extend([datum["label"], datum["description"]])
    for control in controls:
        labels.extend([control["symbol"].upper(), *control.get("datumRefs", [])])
        if "target" in control:
            labels.append(control["target"])
    require(not (Counter(labels)-Counter(texts)) and all(any(v in t for t in texts) for v in m.values()),
            "DXF labels or metadata mismatch")
    if expected["BRANDING"]:
        require(any(e.dxf.layer == "BRANDING" and decode_dxf_unicode(e.dxf.text) == sheet["branding"]["text"]
                    for e in model.query("TEXT")), "DXF attribution missing")
    return dict(layers=dict(counts), entities=dict(types), total=len(model), ezdxf=ezdxf.__version__,
                dimstyles={style: dict(dimlfac=factor)}, dimensionBlocks=blocks,
                nativeDimensions=dict(count=len(native), byKind=dict(Counter(d["kind"] for d in native))),
                unsupportedDimensions=[dict(id=d["id"], kind=d["kind"], reason="Angular leader only")
                                       for d in sheet.get("dimensions") or [] if d["kind"] == "angle"],
                associativeDimensions=False, autocadValidated=False)


if __name__ == "__main__":
    stage = "geometry-dimensions"
    try:
        step, sheet_path, *extra = sys.argv[1:]
        data = Path(sheet_path).read_bytes()
        sheet = json.loads(data)
        measured = {}
        report = verify_geometry(step, sheet, measured)
        report["sheetSha256"] = hashlib.sha256(data).hexdigest()
        if extra:
            stage = "export-dxf"
            report["dxf"] = verify_dxf(extra[0], sheet, measured)
            report["dxfSha256"] = hashlib.sha256(Path(extra[0]).read_bytes()).hexdigest()
        print(json.dumps(report, allow_nan=False))
    except ImportError:
        raise
    except Exception as exc:
        print(json.dumps({"stage": stage, "error": str(exc)[:1000] or type(exc).__name__}))
