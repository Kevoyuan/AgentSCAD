"""Native drawing regressions. Run in the pinned CAD Python environment."""
import json
import math
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Align, Box, Compound, Cylinder, Pos, export_step
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
from OCP.gp import gp_Ax2, gp_Circ, gp_Dir, gp_Pnt

import drawing_generate as drawing


def mounting_plate():
    corner = (Align.MIN,) * 3
    stock = Box(80, 46, 12, align=corner)
    notch = Pos(62, 33, 6) * Box(22, 17, 10, align=corner)
    bore = Pos(21, 17, 6) * Cylinder(6, 20)
    return stock - notch - bore


def bracket():
    corner = (Align.MIN,) * 3
    return Box(56, 32, 6, align=corner) + Box(8, 32, 43, align=corner)


SPEC = {"frontViewDirection": [0, -1, 0], "upDirection": [0, 0, 1],
        "requestedViews": ["front", "top", "right", "left", "iso"]}


class DrawingTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "plate.step"
        export_step(mounting_plate(), self.path)

    def test_exact_views(self):
        solid, bounds = drawing.read_single_solid_step(self.path)
        self.assertEqual(bounds, {"min": (0, 0, 0), "max": (80, 46, 12)})
        views = drawing.project_views(solid, SPEC)
        self.assertEqual(json.dumps(views), json.dumps(drawing.project_views(
            drawing.read_single_solid_step(self.path)[0], SPEC)))
        front, top, right, left, iso = [v["primitives"] for v in views]
        self.assertTrue(all(v["projectionMethod"] == "exact_hlr" for v in views))
        bore, = [p for p in top if p["kind"] == "circle"]
        self.assertEqual((bore["cx"], bore["cy"], bore["r"]), (21, 17, 6))
        self.assertEqual(bore["layer"], "visible")
        self.assertFalse(bore["approximated"])
        self.assertTrue(all(p["kind"] == "line" for p in front + right + left))
        self.assertTrue(any(p["kind"] == "polyline" and p["deflectionMm"] == 0.02 for p in iso))
        for edges, expected in [(front, {15, 27, 62}), (right, {11, 23}), (left, {-11, -23})]:
            xs = {p["x1"] for p in edges if p["layer"] == "hidden" and p["x1"] == p["x2"]}
            self.assertTrue(expected <= xs, xs)
        no_hidden = drawing.project_views(solid, {**SPEC, "includeHiddenLines": False})
        for v in no_hidden:
            self.assertTrue(all(p["layer"] == "visible" for p in v["primitives"]))

    def test_bracket_rotated(self):
        export_step(bracket(), self.path)
        solid, _ = drawing.read_single_solid_step(self.path)
        spec = {**SPEC, "frontViewDirection": [2, 0, 0], "upDirection": [0, 4, 0]}
        views = drawing.project_views(solid, spec)
        for v in views:
            b = v["basis"]
            self.assertAlmostEqual(drawing._dot(drawing._cross(b["xAxis"], b["yAxis"]), b["viewDir"]), 1)
        self.assertEqual(views[0]["basis"]["xAxis"], [0, 0, -1])
        self.assertEqual({p["x1"] for p in views[0]["primitives"]}, {-43, -6, 0})
        self.assertTrue(any(p["x1"] == 8 and p["y1"] == 6 or p["x2"] == 8 and p["y2"] == 6
                            for p in drawing.project_views(solid, SPEC)[0]["primitives"]))

    def test_arc_endpoints_and_orientation(self):
        for normal in (-1, 1):
            axis = gp_Ax2(gp_Pnt(9, -4, 0), gp_Dir(0, 0, normal), gp_Dir(0, 1, 0))
            circle = gp_Circ(axis, 3)
            for span in (math.pi/2, 1.5*math.pi):
                edge = BRepBuilderAPI_MakeEdge(circle, 0.1, 0.1+span).Edge()
                p = drawing.encode_curve_2d(edge, "visible", "sharp")
                self.assertEqual((p["kind"], p["cx"], p["cy"], p["r"]), ("arc", 9, -4, 3))
                self.assertEqual(p["sweep"], normal > 0)
                self.assertEqual(p["largeArc"], span > math.pi)
                for k in (0, 0.5, 1):
                    theta = p["startAngle"] + k*(p["endAngle"]-p["startAngle"])
                    x, y = 9+3*math.cos(theta), -4+3*math.sin(theta)
                    self.assertAlmostEqual(x, 9-normal*3*math.sin(0.1+k*span))
                    self.assertAlmostEqual(y, -4+3*math.cos(0.1+k*span))
                    if k != 0.5:
                        self.assertAlmostEqual(x, p["x"+str(k+1)])
                        self.assertAlmostEqual(y, p["y"+str(k+1)])

    def test_native_semicircular_cut(self):
        export_step(bracket() - Pos(27, 0, 3) * Cylinder(4, 10), self.path)
        solid, _ = drawing.read_single_solid_step(self.path)
        top = drawing.project_views(solid, SPEC)[1]
        arcs = [p for p in top["primitives"] if p["kind"] == "arc" and p["layer"] == "visible"]
        self.assertTrue(arcs)
        self.assertAlmostEqual(sum(abs(p["endAngle"]-p["startAngle"]) for p in arcs), math.pi)
        for p in arcs:
            self.assertEqual((p["cx"], p["cy"], p["r"]), (27, 0, 4))
            self.assertFalse(p["approximated"])
            self.assertGreater(math.sin((p["startAngle"]+p["endAngle"])/2), 0)

    def test_vectors(self):
        for up in ([0, 0, 0], [1, 1, 0], [0, 1, 0]):
            with self.assertRaises(ValueError):
                drawing.build_view_bases([0, 1, 0], up)

    def test_units(self):
        original = self.path.read_text()
        for replacement in ("CONVERSION_BASED_UNIT('INCH',#1)", "", "SI_UNIT(.MILLI.,.METRE.) LENGTH_UNIT()"):
            modified = original.replace("SI_UNIT(.MILLI.,.METRE.)", replacement)
            self.assertNotEqual(original, modified)
            self.path.write_text(modified)
            with self.assertRaisesRegex(ValueError, "millimetre"):
                drawing.read_single_solid_step(self.path)

    def test_multiple_solids(self):
        export_step(Compound([mounting_plate(), Pos(110, 0, 0)*bracket()]), self.path)
        with self.assertRaisesRegex(ValueError, "exactly one"):
            drawing.read_single_solid_step(self.path)

    def test_loose_face(self):
        loose = Pos(110, 0, 0) * bracket().faces()[0]
        export_step(Compound([mounting_plate(), loose]), self.path)
        with self.assertRaisesRegex(ValueError, "Loose geometry"):
            drawing.read_single_solid_step(self.path)

    def test_fallback_is_opt_in(self):
        solid, _ = drawing.read_single_solid_step(self.path)
        with patch.object(drawing, "project_view_exact", side_effect=RuntimeError("HLR failed")):
            with self.assertRaisesRegex(RuntimeError, "HLR failed"):
                drawing.project_views(solid, SPEC)
            for view in drawing.project_views(solid, {**SPEC, "allowDiscretizedFallback": True}):
                self.assertEqual(view["projectionMethod"], "discretized_poly_hlr")
                self.assertEqual(view["approximationToleranceMm"], 0.02)
                self.assertTrue(all(p["approximated"] and p["kind"] == "polyline" for p in view["primitives"]))


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--plate":
        export_step(mounting_plate(), sys.argv[2])
    else:
        unittest.main()
