"""Original source dimensions and frame words are constraints, not suggestions."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
from edit import AmbiguousTarget, edit, inspect_features


class BoreSourceDatumTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        self.block = Box(45, 28, 20)

    def test_explicit_original_diameter_selects_only_matching_bore(self):
        export_step(self.block - Pos(-10, 0, 0) * Cylinder(4, 30)
                    - Pos(10, 0, 0) * Cylinder(5, 30), self.source)
        edit(self.source, "Decrease the diameter of the bore from 8 mm to 6 mm.", self.root)
        bores = [f for f in inspect_features(import_step(self.root / "output.step")) if f["kind"] == "bore"]
        self.assertEqual(sorted(round(f["diameter"]) for f in bores), [6, 10])
        self.assertLess(json.loads((self.root / "report.json").read_text())["outsideChangeMm3"], .001)

    def test_wrong_original_diameter_refuses_even_when_there_is_one_candidate(self):
        export_step(self.block - Cylinder(5, 30), self.source)
        with patch("edit_vision.select") as fallback:
            with self.assertRaisesRegex(AmbiguousTarget, r"source Ø15 mm"):
                edit(self.source, "Decrease the diameter of the lone horizontal bore from 15mm to 8mm.",
                     self.root, model="never-send")
            fallback.assert_not_called()
        self.assertFalse((self.root / "output.step").exists())
        options = json.loads((self.root / "ambiguous.json").read_text())["candidates"]
        self.assertEqual([(f["axis"], round(f["diameter"])) for f in options], [("Z", 10)])

    def test_explicit_up_axis_selects_a_measured_horizontal_bore(self):
        export_step(self.block - Pos(-10, 0, 0) * Cylinder(4, 30)
                    - Pos(10, 0, 0) * Rot(90, 0, 0) * Cylinder(4, 40), self.source)
        edit(self.source, "Decrease the diameter of the lone horizontal bore (Z-up) from 8 mm to 6 mm.",
             self.root)
        bores = [f for f in inspect_features(import_step(self.root / "output.step")) if f["kind"] == "bore"]
        self.assertEqual({f["axis"]: round(f["diameter"]) for f in bores}, {"Y": 6, "Z": 8})
        self.assertLess(json.loads((self.root / "report.json").read_text())["outsideChangeMm3"], .001)

    def test_unspecified_up_axis_is_not_inferred_from_one_bore(self):
        export_step(self.block - Cylinder(5, 30), self.source)
        with self.assertRaisesRegex(AmbiguousTarget, r"up axis"):
            edit(self.source, "Decrease the diameter of the horizontal bore from 10 mm to 8 mm.", self.root)
        self.assertFalse((self.root / "output.step").exists())

    def test_selected_id_cannot_override_the_source_diameter(self):
        export_step(self.block - Cylinder(5, 30), self.source)
        (self.root / "feature-ids.json").write_text("[0]")
        with self.assertRaisesRegex(AmbiguousTarget, r"source Ø15 mm"):
            edit(self.source, "Decrease the diameter of the bore from 15 mm to 8 mm.", self.root)
        self.assertFalse((self.root / "output.step").exists())

    def test_explicit_orientation_cannot_fallback_to_wrong_axis(self):
        export_step(self.block - Cylinder(5, 30), self.source)
        with self.assertRaisesRegex(AmbiguousTarget, r"orientation"):
            edit(self.source, "Decrease the diameter of the horizontal bore (Z-up) from 10 mm to 8 mm.",
                 self.root)
        self.assertFalse((self.root / "output.step").exists())
