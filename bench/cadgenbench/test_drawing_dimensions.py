"""Contract tests: dimensional evidence comes from delivered STEP, not the STL."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Pos, Rot, export_step
from drawing_dimensions import StepDimensionError, verify_dimensions
from workspace import check_step, host_build


class DrawingDimensionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.step = self.root / "fixture.step"

    def test_closed_step_measured_in_file_axes_before_preview(self):
        export_step(Pos(30, 80, -12) * Rot(0, 0, 90) * Box(20, 12, 4), self.step)
        with self.assertRaises(StepDimensionError) as err:
            check_step(self.step, dimensional_constraints={
                "size": [20, 12, 4], "sizeToleranceMm": [0.125, 0.125, 0.125],
            })
        e = err.exception.evidence
        self.assertEqual(e["status"], "MISMATCH")
        self.assertEqual([x["axis"] for x in e["axes"] if x["status"] == "MISMATCH"], ["X", "Y"])
        self.assertAlmostEqual(e["axes"][0]["measuredMm"], 12)
        self.assertAlmostEqual(e["axes"][1]["measuredMm"], 20)
        self.assertFalse(self.step.with_suffix(".preview.stl").exists())

    def test_nominal_and_tolerance_are_explicit_and_inclusive(self):
        export_step(Box(20.125, 12, 4), self.step)
        e = check_step(self.step, dimensional_constraints={
            "size": [20, None, 4], "sizeToleranceMm": [0.125, None, 0.003],
        })["dimensions"]
        self.assertEqual(e["status"], "PASS")
        self.assertEqual(e["axes"][0]["measuredMm"], 20.125)
        self.assertEqual(e["axes"][0]["upperLimitMm"], 20.125)
        self.assertEqual(e["axes"][1]["status"], "NOT_RUN")
        self.assertEqual(e["axes"][2]["status"], "PASS")

    def test_legacy_size_without_user_tolerance_is_not_a_contract(self):
        export_step(Box(20, 12, 4), self.step)
        evidence = check_step(self.step, dimensional_constraints={"size": [999, 999, 999]})
        self.assertEqual(evidence["dimensions"]["status"], "NOT_RUN")

    def test_failed_measurement_cannot_claim_contradiction_or_pass(self):
        with patch("drawing_dimensions.bounds_mm", return_value=(float("nan"), 12, 4)):
            with self.assertRaises(StepDimensionError) as err:
                verify_dimensions(Box(20, 12, 4), {"size": [20, 12, 4], "sizeToleranceMm": [1, 1, 1]})
        self.assertEqual(err.exception.evidence["status"], "INCONCLUSIVE")

    def test_stl_report_does_not_override_exported_step_mismatch(self):
        def fake_evaluate(trial, *_args):
            (trial / "artifacts").mkdir(parents=True)
            export_step(Box(22, 12, 4), trial / "artifacts/output.step")
            return {"extents": [20, 12, 4], "edgeSupport": [0.99], "errors": []}

        with patch("run.evaluate", side_effect=fake_evaluate):
            with self.assertRaises(StepDimensionError):
                host_build(self.root, self.root / "image.png", {
                    "scad": "cube([20,12,4]);",
                    "constraints": {"size": [20, 12, 4], "sizeToleranceMm": [0.125, 0.125, 0.125]},
                })
        self.assertFalse((self.root / "model.step").exists())
        self.assertFalse((self.root / "summary.json").exists())
        evidence = json.loads((self.root / "drawing-dimension-error.json").read_text())
        self.assertEqual(evidence["axes"][0]["measuredMm"], 22)
