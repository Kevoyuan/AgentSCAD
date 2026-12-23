"""Conservative, copy-only repair of localized single-solid B-rep defects."""
from collections import Counter, defaultdict
import math
from pathlib import Path
from tempfile import NamedTemporaryFile

from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import (
    BRepBuilderAPI_Copy, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeSolid,
    BRepBuilderAPI_MakeWire, BRepBuilderAPI_Sewing,
)
from OCP.BRepCheck import BRepCheck_Analyzer, BRepCheck_NoError, BRepCheck_Shell
from OCP.BRepGProp import BRepGProp
from OCP.BRepTools import BRepTools
from OCP.GProp import GProp_GProps
from OCP.IFSelect import IFSelect_RetDone
from OCP.ShapeFix import ShapeFix_Shape
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Reader, STEPControl_Writer
from OCP.TopAbs import (
    TopAbs_COMPOUND, TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SHELL,
    TopAbs_SOLID, TopAbs_VERTEX, TopAbs_WIRE,
)
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.TopTools import TopTools_IndexedMapOfShape


def decompose_pinched_edge_cycles(edges, vertex_key_fn=lambda edge: edge):
    """Return cycles of original edges. The callback gives two hashable endpoint keys."""
    edges = list(edges)
    if not edges:
        return []
    adjacent = defaultdict(list)
    for i in range(len(edges)):
        a, b = vertex_key_fn(edges[i])
        adjacent[a].append((i, b))
        adjacent[b].append((i, a))
    for entries in adjacent.values():
        if len(entries) % 2:
            raise ValueError("Open wire")
        entries.reverse()

    # Each incidence is consumed once, including parallel edges and self-loops.
    used = set()
    cycles = []
    for start in adjacent:
        vertices = [start]
        positions = {start: 0}
        path = []
        while adjacent[vertices[-1]]:
            index, end = adjacent[vertices[-1]].pop()
            if index in used:
                continue
            used.add(index)
            path.append(edges[index])
            if end in positions:
                cut = positions[end]
                cycles.append(path[cut:])
                del path[cut:]
                while len(vertices) > cut + 1:
                    del positions[vertices.pop()]
            else:
                positions[end] = len(vertices)
                vertices.append(end)
        if path:
            raise ValueError("Incomplete cycle")
    return cycles


def _map(shape, kind):
    items = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, kind, items)
    return items


def _measure(shape, properties):
    props = GProp_GProps()
    properties(shape, props)
    return props.Mass()


def _bounds(shape):
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, box)
    return box.Get()


def _fix(shape):
    fixer = ShapeFix_Shape(shape)
    fixer.SetPrecision(1e-6)
    fixer.SetMaxTolerance(1e-2)
    wire = fixer.FixFaceTool().FixWireTool()
    wire.FixSelfIntersectionMode = 1
    wire.ModifyTopologyMode = 1
    wire.FixSmallMode = 1
    fixer.Perform()
    return fixer.Shape()


def _split(face):
    forward = TopoDS.Face_s(face.Oriented(TopAbs_FORWARD))
    outer = BRepTools.OuterWire_s(forward)
    vertices = _map(outer, TopAbs_VERTEX)
    edges = []
    explorer = TopExp_Explorer(outer, TopAbs_EDGE)
    while explorer.More():
        edges.append(TopoDS.Edge_s(explorer.Current()))
        explorer.Next()

    def endpoints(edge):
        return (vertices.FindIndex(TopExp.FirstVertex_s(edge, True)),
                vertices.FindIndex(TopExp.LastVertex_s(edge, True)))

    degrees = Counter(v for edge in edges for v in endpoints(edge))
    if not any(degree > 2 for degree in degrees.values()):
        return [face]
    surface = BRep_Tool.Surface_s(forward)
    makers = []
    for cycle in decompose_pinched_edge_cycles(edges, endpoints):
        wire = BRepBuilderAPI_MakeWire()
        for edge in cycle:
            wire.Add(edge)
            if not wire.IsDone():
                raise ValueError("Disconnected cycle")
        makers.append(BRepBuilderAPI_MakeFace(surface, wire.Wire(), True))
    largest = max(makers, key=lambda m: _measure(m.Face(), BRepGProp.SurfaceProperties_s))
    for wire in _map(forward, TopAbs_WIRE):
        if not wire.IsSame(outer):
            largest.Add(TopoDS.Wire_s(wire))
    return [maker.Face().Oriented(face.Orientation()) for maker in makers]


def _sew(shape):
    analyzer = BRepCheck_Analyzer(shape)
    sewing = BRepBuilderAPI_Sewing(0.05)
    changed = False
    for face in _map(shape, TopAbs_FACE):
        parts = [face] if analyzer.IsValid(face) else _split(TopoDS.Face_s(face))
        changed |= len(parts) > 1
        for part in parts:
            sewing.Add(part)
    if not changed:
        return None
    sewing.Perform()
    sewn = sewing.SewedShape()
    shells = _map(sewn, TopAbs_SHELL)
    if (sewn.ShapeType() not in (TopAbs_SHELL, TopAbs_COMPOUND)
            or shells.Extent() != _map(shape, TopAbs_SHELL).Extent()
            or TopExp_Explorer(sewn, TopAbs_FACE, TopAbs_SHELL).More()):
        return None
    builder = BRepBuilderAPI_MakeSolid()
    for shell in shells:
        builder.Add(TopoDS.Shell_s(shell))
    solid = builder.Solid()
    return solid if BRepCheck_Analyzer(solid).IsValid() else _fix(solid)


def _valid_topology(shape, shell_count):
    shells = _map(shape, TopAbs_SHELL)
    return (BRepCheck_Analyzer(shape).IsValid()
            and _map(shape, TopAbs_SOLID).Extent() == 1
            and shells.Extent() == shell_count
            and all(BRepCheck_Shell(TopoDS.Shell_s(s)).Closed() == BRepCheck_NoError
                    for s in shells))


def _roundtrip(shape, shell_count):
    with NamedTemporaryFile(suffix=".step", delete=False) as temp:
        path = Path(temp.name)
    try:
        writer = STEPControl_Writer()
        reader = STEPControl_Reader()
        return (writer.Transfer(shape, STEPControl_AsIs) == IFSelect_RetDone
                and writer.Write(str(path)) == IFSelect_RetDone
                and reader.ReadFile(str(path)) == IFSelect_RetDone
                and reader.TransferRoots() > 0
                and _valid_topology(reader.OneShape(), shell_count))
    finally:
        path.unlink(missing_ok=True)


def _verify(candidate, shell_count, bounds, volume):
    from build123d import Compound

    if candidate is None or not _valid_topology(candidate, shell_count):
        return None
    deltas = [abs(a - b) for a, b in zip(bounds, _bounds(candidate), strict=True)]
    new_volume = _measure(candidate, BRepGProp.VolumeProperties_s)
    relative = abs(new_volume - volume) / volume
    if not (all(d <= 1e-2 for d in deltas) and relative <= 0.002):
        return None
    if not _roundtrip(candidate, shell_count):
        return None
    result = Compound.cast(candidate)
    if not result.is_valid or len(result.solids()) != 1:
        return None
    return result, {
        "repairedFaceCount": _map(candidate, TopAbs_FACE).Extent(),
        "repairedVolumeMm3": new_volume, "relativeVolumeDelta": relative,
        "maxBboxDeltaMm": max(deltas), "stepRoundtripValid": True,
    }


def repair_single_solid_source(shape):
    """Leave the imported shape untouched unless a verified replacement is available."""
    try:
        raw = getattr(shape, "wrapped", None)
        if not isinstance(raw, TopoDS_Shape) or raw.IsNull():
            return None, {"reason": "missing_ocp_shape"}
        if _map(raw, TopAbs_SOLID).Extent() != 1:
            return None, {"reason": "not_single_solid"}
        analyzer = BRepCheck_Analyzer(raw)
        if analyzer.IsValid():
            return None, {"reason": "already_kernel_valid"}
        faces = _map(raw, TopAbs_FACE)
        bad = sum(not analyzer.IsValid(face) for face in faces)
        if not 1 <= bad <= min(10, max(1, int(0.02 * faces.Extent()))):
            return None, {"reason": "invalid_face_count", "originalBadFaces": bad}
        volume = _measure(raw, BRepGProp.VolumeProperties_s)
        if not math.isfinite(volume) or volume <= 0:
            return None, {"reason": "invalid_volume"}
        bounds = _bounds(raw)
        shells = _map(raw, TopAbs_SHELL).Extent()
    except Exception as exc:
        return None, {"reason": "source_check_failed", "error": type(exc).__name__}

    failures = {}
    for tier, repair in (("shapefix_self_intersection", _fix),
                         ("split_pinched_face_wires_and_sew", _sew)):
        try:
            candidate = repair(BRepBuilderAPI_Copy(raw, True, False).Shape())
            verified = _verify(candidate, shells, bounds, volume)
        except Exception as exc:
            failures[tier] = type(exc).__name__
            continue
        if verified:
            result, evidence = verified
            return result, {
                "repaired": True, "tier": tier, "originalBadFaces": bad,
                "originalFaceCount": faces.Extent(), "originalSolidCount": 1,
                "originalShellCount": shells, "originalVolumeMm3": volume, **evidence,
            }
        failures[tier] = "no_verified_candidate"
    return None, {"reason": "repair_failed", "tiers": failures}
