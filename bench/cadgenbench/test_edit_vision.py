import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step
from edit import edit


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

    @patch("edit_vision.subprocess.run")
    def test_select_and_replay(self, call):
        export_step(Box(40, 40, 10) - Cylinder(5, 20), self.source)
        call.return_value.stdout = json.dumps(
            {"result": {"id": 0, "conflicts": ["axis"]}}
        )
        text = "Widen the central bore along the Y axis by 2mm in diameter."
        for name in ("first", "again"):
            report = self.run_edit(name, text)
            self.assertAlmostEqual(report["measured"], 12)
            self.assertIn("Axis Y vs Z", report["visualSelection"]["conflicts"])
        self.assertEqual(call.call_count, 1)
        self.run_edit("direct", text.replace("Y axis", "Z axis"))
        self.assertEqual(call.call_count, 1)

    @patch("edit_vision.subprocess.run")
    def test_spacing_mismatch(self, call):
        export_step(
            Box(60, 40, 10)
            - Pos(-12, 0, 0) * Cylinder(3, 20)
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
