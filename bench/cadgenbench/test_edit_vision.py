import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, Rot, export_step
from edit import AmbiguousTarget, edit


class VisionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "input.step"
        self.cache = self.root / "cache"

    def run_edit(self, name, text):
        folder = self.root / name
        folder.mkdir()
        edit(self.source, text, folder, "fixture", self.cache)
        return json.loads((folder / "report.json").read_text())

    def make_mixed_axis_source(self):
        export_step(
            Box(60, 40, 20) - Pos(-20, 0, 0) * Cylinder(5, 30)
            - Cylinder(5, 30)
            - Pos(20, 0, 0) * Rot(90, 0, 0) * Cylinder(5, 50), self.source,
        )
    @patch("edit_vision.subprocess.run")
    def test_select_and_replay(self, call):
        self.make_mixed_axis_source()
        call.return_value.stdout = json.dumps({"result": {"id": 0, "conflicts": []}})
        text = "Widen the bore along the Z axis by 2mm in diameter."
        for name in ("first", "again"):
            report = self.run_edit(name, text)
            self.assertAlmostEqual(report["measured"], 12)
            self.assertEqual(report["target"]["axis"], "Z")
            self.assertEqual(report["visualSelection"]["interpretedRequest"], text.lower())
            choices = json.loads((self.root / name / "choices.json").read_text())["options"]
            self.assertEqual([choice["axis"] for choice in choices], ["Z", "Z"])
        self.assertEqual(call.call_count, 1)
        self.run_edit("direct", text.replace("Z axis", "Y axis"))
        self.assertEqual(call.call_count, 1)

    @patch("edit_vision.subprocess.run")
    def test_model_cannot_select_outside_axis_filtered_table(self, call):
        self.make_mixed_axis_source()
        # A third disallowed Y bore exists in the source, not the table.
        call.return_value.stdout = json.dumps({"result": {"id": 2, "conflicts": []}})
        with self.assertRaisesRegex(ValueError, "No plausible visual target"):
            self.run_edit("extra", "Widen the bore along the Z axis by 2mm in diameter.")
        choices = json.loads((self.root / "extra/choices.json").read_text())["options"]
        self.assertEqual([choice["axis"] for choice in choices], ["Z", "Z"])
        self.assertFalse((self.root / "extra/output.step").exists())

    @patch("edit_vision.subprocess.run")
    def test_explicit_axis_mismatch_is_not_rewritten(self, call):
        export_step(Box(40, 40, 10) - Cylinder(5, 20), self.source)
        with self.assertRaisesRegex(AmbiguousTarget, "orientation"):
            self.run_edit("wrong", "Widen the central bore along the Y axis by 2mm in diameter.")
        call.assert_not_called()
        self.assertFalse((self.root / "wrong/output.step").exists())

    @patch("edit_vision.subprocess.run")
    def test_multiple_pair_spacing_mismatch(self, call):
        export_step(
            Box(60, 40, 10)
            - Pos(-12, 0, 0) * Cylinder(3, 20)
            - Cylinder(3, 20)
            - Pos(12, 0, 0) * Cylinder(3, 20),
            self.source,
        )
        call.return_value.stdout = json.dumps({"result": {"id": 0, "conflicts": []}})
        with self.assertRaisesRegex(ValueError, "spacing conflicts"):
            self.run_edit(
                "pair",
                "Two holes collinear with Z aligned along the X axis. Increase spacing from 20mm to 30mm.",
            )
        self.assertFalse((self.root / "pair/output.step").exists())
