import json
import tempfile
import unittest
from pathlib import Path

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import AmbiguousTarget, edit, inspect_features


class CentralBoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        # Off-origin sleeve; an asymmetric lug moves the bounding-box center.
        base = Cylinder(20, 12) + Pos(20, 0, 0) * Box(12, 12, 12)
        part = base - Cylinder(5, 20) - Pos(0, 0, 6) * Cylinder(9, 8)
        part -= Pos(21, 0, 0) * Cylinder(2, 20)
        export_step(Pos(37, -19, 8) * part, self.source)

    def test_unknown_stage_clarifies_using_measured_diameters_not_other_holes(self):
        with self.assertRaises(AmbiguousTarget):
            edit(self.source, "Increase the diameter of the central bore to 20mm.", self.root)
        options = json.loads((self.root / "ambiguous.json").read_text())["candidates"]
        self.assertEqual(sorted(round(f["diameter"]) for f in options), [10, 18])
        self.assertEqual({tuple(f["center"]) for f in options}, {(37, -19, 0)})
        self.assertFalse((self.root / "output.step").exists())
        self.assertTrue(all(f["basis"] == "coaxial-exterior-overlap" for f in options))

    def test_explicit_original_diameter_only_edits_matched_stage(self):
        edit(self.source, "Increase the diameter of the central bore from 18 mm to 20 mm.", self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertAlmostEqual(report["measured"], 20)
        self.assertAlmostEqual(report["outsideChangeMm3"], 0)
        bores = [round(f["diameter"]) for f in inspect_features(import_step(self.root / "output.step"))
                 if f["kind"] == "bore"]
        self.assertEqual(sorted(bores), [4, 10, 20])

    def test_explicit_wrong_stage_does_not_fall_back_to_off_axis_hole(self):
        with self.assertRaises(AmbiguousTarget):
            edit(self.source, "Increase the diameter of the central bore from 4 mm to 12 mm.", self.root)
        self.assertFalse((self.root / "output.step").exists())

    def test_explicit_diameter_does_not_choose_between_multiple_sleeve_axes(self):
        caps = Pos(-25, 0, 0) * Cylinder(14, 12) + Pos(25, 0, 0) * Cylinder(14, 12)
        joined = caps + Box(38, 6, 12)
        part = (joined - Pos(-25, 0, 0) * Cylinder(4, 20)
                - Pos(-25, 0, 6) * Cylinder(7, 8)
                - Pos(25, 0, 0) * Cylinder(5, 20)
                - Pos(25, 0, 6) * Cylinder(8, 8))
        export_step(part, self.source)
        with self.assertRaises(AmbiguousTarget):
            edit(self.source, "Increase the diameter of the central bore from 16 mm to 18 mm.", self.root)
        options = json.loads((self.root / "ambiguous.json").read_text())["candidates"]
        self.assertEqual(sorted(round(f["diameter"]) for f in options), [8, 10, 14, 16])
        self.assertFalse((self.root / "output.step").exists())
