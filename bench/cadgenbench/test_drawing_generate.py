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


def bored_bracket():
    from build123d import fillet
    part = bracket()
    corner = [edge for edge in part.edges() if abs(edge.center().X-8) < 1e-6
              and abs(edge.center().Z-6) < 1e-6]
    return fillet(corner, 6) - Pos(38, 16, 3)*Cylinder(5, 12)


def bushing():
    return Cylinder(12, 36) + Pos(0, 0, -14)*Cylinder(15, 8) - Cylinder(8, 40)


SECTION = dict(label="A", planeAxis="y", positionMm=16, keepSide=1, parentView="top")


class DimensionTests(unittest.TestCase):
    def measure(self, part, **config):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"part.step"
            export_step(part, path)
            self.solid, self.bounds = drawing.read_single_solid_step(path)
        self.bases = drawing.build_view_bases(SPEC["frontViewDirection"], SPEC["upDirection"])
        self.features = drawing.extract_brep_features(self.solid, self.bounds)
        spec = dict(SPEC, dimensioning={"mode": "auto", **config})
        self.suppressed = []
        return drawing.select_dimensions(self.features, spec, self.bases, "0"*64,
                                         drawing.project_views(self.solid, spec), self.suppressed)

    def test_layout(self):
        for part, axis in [(mounting_plate(), 2), (bushing(), 2), (bracket(), 1)]:
            self.measure(part)
            hints = drawing.recommend_layout(self.solid, self.bounds, self.features)
            front, up = hints["recommendedFrontDirection"], hints["recommendedUpDirection"]
            self.assertEqual(abs(front[axis]), 1)
            self.assertEqual(math.hypot(*front), 1)
            self.assertEqual(math.hypot(*up), 1)
            self.assertEqual(drawing._dot(front, up), 0)
            if axis == 2:
                cut = hints["recommendedSection"]
                self.assertEqual(cut["parentView"], "front")
                self.assertNotEqual(cut["planeAxis"], "z")
            else:
                self.assertNotIn("recommendedSection", hints)
        self.measure(bushing())
        hints = drawing.recommend_layout(self.solid, self.bounds, self.features)
        self.assertNotIn("right", hints["recommendedViews"])
        self.assertEqual([d["kind"] for d in self.suppressed], ["location", "location"])

    def test_repeated_radii(self):
        from build123d import Axis, fillet
        block = Box(50, 30, 8)
        self.measure(fillet(block.edges().filter_by(Axis.Z), 3))
        self.assertEqual(sum(d["kind"] == "radius" for d in self.suppressed), 3)

    def test_plate(self):
        dims = self.measure(mounting_plate())
        self.assertEqual({d["id"]: d["nominalValue"] for d in dims},
                         dict(overall_x=80, overall_y=46, overall_z=12,
                              step_width=18, step_depth=13, step_height=6, bore=12,
                              bore_location_x=21, bore_location_y=17))
        bore, = [d for d in dims if d["kind"] == "bore"]
        self.assertEqual(bore["label"], "Ø12 THRU")
        self.assertTrue(bore["anchor"]["passageVerified"])
        self.assertTrue(all(d["anchor"]["datumMode"] == "part-min-corner" for d in dims))

    def test_blind(self):
        part = Box(50, 36, 20) - Pos(0, 0, 7)*Cylinder(5, 10) - Pos(22, 0, 9)*Box(10, 40, 8)
        bore, = [d for d in self.measure(part) if d["kind"] == "bore"]
        self.assertEqual(bore["label"], "Ø10 ↧8")
        self.assertFalse(bore["anchor"]["passageVerified"])
        self.assertEqual(bore["anchor"]["blindDepthMm"], 8)

    def test_section(self):
        self.assertIn("R6", [d["label"] for d in self.measure(bored_bracket())])
        section = drawing.project_section_view(self.solid, self.bounds, SECTION, self.bases)
        self.assertEqual(len(section["loops"]), 2)
        for loop in section["loops"]:
            self.assertEqual(loop["points"][0], loop["points"][-1])
        self.assertTrue(section["hatch"])
        self.assertTrue(section["primitives"])
        classifier = drawing.BRepClass3d_SolidClassifier(self.solid)
        for line in section["hatch"]:
            self.assertAlmostEqual(line["x2"]-line["x1"], line["y2"]-line["y1"])
            for i in range(21):
                x, z = [line[k+"1"]+(line[k+"2"]-line[k+"1"])*i/20 for k in "xy"]
                self.assertGreater(abs(x-38), 5)
                classifier.Perform(gp_Pnt(x, 16, z), 1e-7)
                self.assertEqual(classifier.State(), drawing.TopAbs_IN)

    def test_bushing(self):
        dims = self.measure(bushing())
        self.assertTrue({"Ø30", "Ø24", "Ø16 THRU"} <= {d["label"] for d in dims})
        self.assertIn(("step_height", 8), [(d["id"], d["nominalValue"]) for d in dims])
        centers = drawing.center_features(self.features, self.bases)
        self.assertTrue(any(c["kind"] == "centerline" and c["view"] == "front" for c in centers))
        self.assertTrue(any(c["kind"] == "mark" and c["view"] == "top" for c in centers))
        cut = dict(SECTION, planeAxis="z", positionMm=0, parentView="front")
        section = drawing.project_section_view(self.solid, self.bounds, cut, self.bases)
        self.assertEqual(sorted(x["kind"] for x in section["loops"]), ["material", "void"])
        for line in section["hatch"]:
            for i in range(51):
                r = math.hypot(*(line[k+"1"]+(line[k+"2"]-line[k+"1"])*i/50 for k in "xy"))
                self.assertTrue(8 < r < 12)

    def test_missed_section(self):
        self.measure(mounting_plate())
        for y in (-10, 0, 46, 60):
            with self.assertRaisesRegex(ValueError, "outside"):
                drawing.project_section_view(self.solid, self.bounds, dict(SECTION, positionMm=y), self.bases)

    def test_counterbore_is_not_through_at_large_diameter(self):
        part = Box(50, 36, 20) - Cylinder(3, 25) - Pos(0, 0, 9)*Cylinder(6, 8)
        bores = {d["label"] for d in self.measure(part) if d["kind"] == "bore"}
        self.assertEqual(bores, {"Ø6 THRU", "Ø12"})

    def test_unique_bevel(self):
        from build123d import chamfer
        part = Box(30, 20, 12)
        edge, = [e for e in part.edges() if e.center().X > 14 and e.center().Z > 5]
        dims = self.measure(chamfer(edge, 3))
        angle, = [d for d in dims if d["kind"] == "angle"]
        self.assertAlmostEqual(angle["nominalValue"], 45)
        self.assertEqual(angle["preferredView"], "front")

    def test_datum_limits_and_selected_step(self):
        dims = self.measure(mounting_plate(), datumOriginMm=[1, 2, 0], excludeIds=["overall_z"], maxDimensions=5)
        self.assertEqual([d["nominalValue"] for d in dims], [80, 46, 12, 20, 15])
        self.assertTrue(all(d["anchor"]["datumMode"] == "declared" for d in dims))
        selector = dict(id="shoulder", kind="step", axis="x", fromMm=0, toMm=62.01, toleranceMm=0.02)
        step, = self.measure(mounting_plate(), mode="selected", selectors=[selector])
        self.assertEqual(step["nominalValue"], 62)
        with self.assertRaisesRegex(ValueError, "matched 0"):
            self.measure(mounting_plate(), mode="selected", selectors=[dict(selector, fromMm=4)])

    def test_selectors(self):
        part = mounting_plate() - Pos(45, 17, 6)*Cylinder(6, 20)
        selector = dict(id="hole", kind="bore", axis="z")
        for dia, count in [(15, 0), (12, 2)]:
            with self.assertRaisesRegex(ValueError, f"matched {count}"):
                self.measure(part, mode="selected", selectors=[dict(selector, diameterMm=dia)])
        dims = self.measure(part, mode="selected", selectors=[dict(selector, centerMm=[45, 17, 0])])
        self.assertEqual([d["id"] for d in dims], ["hole"])
        self.assertEqual(dims[0]["anchor"]["centerMm"], [45, 17, 6])


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--plate":
        export_step(mounting_plate(), sys.argv[2])
    elif len(sys.argv) == 3 and sys.argv[1] == "--bracket":
        export_step(bored_bracket(), sys.argv[2])
    elif len(sys.argv) == 3 and sys.argv[1] == "--bushing":
        export_step(bushing(), sys.argv[2])
    else:
        unittest.main()
