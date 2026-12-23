from types import SimpleNamespace
import unittest

from build123d import Box, chamfer
from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.TopAbs import TopAbs_FORWARD
from OCP.TopoDS import TopoDS
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeVertex
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.gp import gp_Pnt

from source_repair import (
    _split,
    decompose_pinched_edge_cycles, repair_single_solid_source,
)


class CycleTests(unittest.TestCase):
    def test_simple_loop(self):
        edges = [(0, 1), (1, 2), (2, 0)]
        cycles = decompose_pinched_edge_cycles(edges)
        self.assertEqual(len(cycles), 1)
        self.assertCountEqual(cycles[0], edges)

    def test_nested_hairpins(self):
        walk = [0, 1, 2, 3, 4, 5, 6, 7, 8, 4, 9, 10, 2, 11, 12, 13, 14, 15, 16, 0]
        edges = list(zip(walk, walk[1:]))
        cycles = decompose_pinched_edge_cycles(edges)
        self.assertCountEqual(map(len, cycles), [5, 5, 9])
        self.assertCountEqual([e for cycle in cycles for e in cycle], edges)
        for cycle in cycles:
            self.assertEqual(len({v for edge in cycle for v in edge}), len(cycle))

    def test_reversed_and_mixed_directions(self):
        edges = [(0, 1), (2, 1), (2, 0), (3, 0), (3, 4), (0, 4)]
        cycles = decompose_pinched_edge_cycles(reversed(edges))
        self.assertCountEqual(map(len, cycles), [3, 3])
        self.assertCountEqual([e for cycle in cycles for e in cycle], edges)

    def test_split_pinched_planar_face(self):
        origin = BRepBuilderAPI_MakeVertex(gp_Pnt()).Vertex()
        polygon = BRepBuilderAPI_MakePolygon()
        polygon.Add(gp_Pnt(1, 0, 0))
        polygon.Add(gp_Pnt(0, 1, 0))
        polygon.Add(origin)
        polygon.Add(gp_Pnt(-1, 0, 0))
        polygon.Add(gp_Pnt(0, -1, 0))
        polygon.Add(origin)
        polygon.Close()
        face = BRepBuilderAPI_MakeFace(polygon.Wire(), True).Face()
        pieces = _split(face)
        self.assertEqual(len(pieces), 2)
        self.assertTrue(all(BRepCheck_Analyzer(part).IsValid() for part in pieces))


class SourceRepairTests(unittest.TestCase):
    @staticmethod
    def reverse_smallest_wire(shape):
        smallest = min(shape.faces(), key=lambda face: face.area)
        face = TopoDS.Face_s(smallest.wrapped.Oriented(TopAbs_FORWARD))
        wire = BRepTools.OuterWire_s(face)
        face.Free(True)
        builder = BRep_Builder()
        builder.Remove(face, wire)
        builder.Add(face, wire.Reversed())

    def test_local_defect_roundtrips_without_mutating_source(self):
        box = Box(10, 5, 2)
        shape = chamfer(min(box.edges(), key=lambda edge: edge.length), length=0.01)
        self.reverse_smallest_wire(shape)
        repaired, report = repair_single_solid_source(shape)
        self.assertIsNotNone(repaired, report)
        self.assertFalse(shape.is_valid)
        self.assertTrue(repaired.is_valid)
        self.assertEqual(report["originalBadFaces"], 1)
        self.assertTrue(report["stepRoundtripValid"])
        self.assertLessEqual(report["relativeVolumeDelta"], 0.002)

    def test_reject_large_volume_change(self):
        box = Box(10, 5, 2)
        self.reverse_smallest_wire(box)
        self.assertIsNone(repair_single_solid_source(box)[0])

    def test_valid_box(self):
        self.assertEqual(repair_single_solid_source(Box(10, 5, 2)),
                         (None, {"reason": "already_kernel_valid"}))

    def test_missing_wrapped(self):
        self.assertIsNone(repair_single_solid_source(SimpleNamespace(is_valid=False))[0])

    def test_mock_invalid_flag(self):
        shape = SimpleNamespace(wrapped=Box(10, 5, 2).wrapped, is_valid=False)
        self.assertEqual(repair_single_solid_source(shape),
                         (None, {"reason": "already_kernel_valid"}))

    def test_open_face(self):
        self.assertEqual(repair_single_solid_source(Box(10, 5, 2).faces()[0]),
                         (None, {"reason": "not_single_solid"}))
