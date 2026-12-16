"""A selected bore is subject to the source dimensions in the original text."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import AmbiguousTarget, edit, inspect_features


class BoreIntentBindingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        part = Box(73, 48, 20) - Pos(-13, 2, 0) * Cylinder(5, 28) - Pos(13, -3, 0) * Cylinder(6, 28)
        export_step(part, self.source)
        self.features = inspect_features(import_step(self.source))

    def select(self, diameter):
        index = next(i for i, f in enumerate(self.features) if f["kind"] == "bore" and abs(f["diameter"]-diameter) < .001)
        (self.root / "feature-ids.json").write_text(json.dumps([index]))

    def assert_no_edit(self, request, reason):
        with patch("edit_vision.select") as fallback:
            with self.assertRaisesRegex(AmbiguousTarget, reason):
                edit(self.source, request, self.root, model="never-send")
            fallback.assert_not_called()
        self.assertFalse((self.root / "output.step").exists())
        self.assertFalse((self.root / "candidate.step").exists())

    def test_selected_id_cannot_override_inline_diameter(self):
        self.select(12)
        self.assert_no_edit("Enlarge the existing 9 mm diameter through hole to 13 mm diameter, on the same axis. Do not change any other geometry.", r"source Ø9 mm")

    def test_source_diameter_is_bound_without_selection(self):
        edit(self.source, "Increase the 10 mm diameter through bore to 13 mm diameter.", self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["sourceDiameterConstraintMm"], 10)
        output = [round(f["diameter"]) for f in inspect_features(import_step(self.root / "output.step")) if f["kind"] == "bore"]
        self.assertEqual(sorted(output), [12, 13])

    def test_source_diameter_with_from_and_in_diameter(self):
        edit(self.source, "Increase the bore from 10 mm diameter to 13 mm diameter.", self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["sourceDiameterConstraintMm"], 10)

    def test_original_diameter_reported_after_target_is_not_ignored(self):
        self.select(12)
        self.assert_no_edit("Enlarge the through bore to 13 mm. It is currently 9 mm in diameter.", r"source Ø9 mm")

    def test_unrecognized_leading_dimension_does_not_authorize_an_edit(self):
        self.select(12)
        self.assert_no_edit("Enlarge the bore whose radius is 4.5 mm to 13 mm in diameter.", r"bind|Bind")

    def test_selected_id_does_not_override_global_largest(self):
        self.select(10)
        self.assert_no_edit("Enlarge the diameter of the largest bore to 13 mm.", r"largest")

    def test_multiple_source_diameters_are_not_silently_discarded(self):
        self.select(12)
        self.assert_no_edit("Enlarge the existing 12 mm diameter or 9 mm diameter bore to 13 mm in diameter.", r"one source diameter")

if __name__ == "__main__":
    unittest.main()
