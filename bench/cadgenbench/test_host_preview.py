"""Drawing STEP readback must not regenerate an STL it will never deliver."""
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, export_step, export_stl
from drawing_dimensions import StepDimensionError
from workspace import host_build


class HostDrawingPreviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.step = self.root / "fixture.step"
        self.stl = self.root / "fixture.stl"
        part = Box(20, 12, 4)
        export_step(part, self.step)
        export_stl(part, self.stl)

    def evaluate(self, trial, scad, _image, _target):
        (trial / "artifacts").mkdir(parents=True)
        (trial / "model.scad").write_text(scad)
        shutil.copyfile(self.step, trial / "artifacts/output.step")
        shutil.copyfile(self.stl, trial / "artifacts/output.stl")
        return {"extents": [20, 12, 4], "edgeSupport": [0.98], "errors": []}

    def run_host(self, size, expected_count=1):
        with patch("run.evaluate", side_effect=self.evaluate), \
                patch("build123d.export_stl", side_effect=AssertionError("unused preview requested")) as preview:
            host_build(self.root, self.root / "image.png", {
                "scad": "cube([20,12,4]);",
                "constraints": {"size": size, "sizeToleranceMm": [0.125] * 3,
                                "expectedSolidCount": expected_count},
            })
        return preview

    def test_publishes_the_original_step_and_stl_without_a_secondary_preview(self):
        self.run_host([20, 12, 4]).assert_not_called()
        self.assertEqual((self.root / "model.step").read_bytes(), self.step.read_bytes())
        self.assertEqual((self.root / "model.stl").read_bytes(), self.stl.read_bytes())
        self.assertFalse((self.root / "host/artifacts/output.preview.stl").exists())
        summary = json.loads((self.root / "summary.json").read_text())
        readback = summary["diagnostics"]["stepReadback"]
        self.assertEqual(readback["previewMeshing"], {"status": "not_requested"})
        self.assertEqual(readback["solidCount"], 1)
        self.assertEqual(readback["dimensions"]["status"], "PASS")
        self.assertTrue(summary["reviewRequired"])

    def test_keeps_measured_step_dimension_mismatches_as_a_hard_failure(self):
        with self.assertRaises(StepDimensionError):
            self.run_host([22, 12, 4])
        self.assertFalse((self.root / "model.step").exists())
        self.assertFalse((self.root / "model.stl").exists())
        evidence = json.loads((self.root / "drawing-dimension-error.json").read_text())
        self.assertEqual(evidence["status"], "MISMATCH")
        self.assertEqual(evidence["axes"][0]["measuredMm"], 20)

    def test_retains_explicit_step_solid_count_gate(self):
        with self.assertRaisesRegex(ValueError, "STEP_SOLID_COUNT_MISMATCH"):
            self.run_host([20, 12, 4], expected_count=2)
        self.assertFalse((self.root / "model.step").exists())
