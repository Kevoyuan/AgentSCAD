"""Integration and adversarial regressions for a source-preserving STEP edit."""

import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Pos, PrecisionMode, export_step, import_step
from OCP.Interface import Interface_Static as IS
from OCP.STEPControl import STEPControl_Controller
from edit import MaterialMismatch, ProofInconclusive, edit, sha256_file
from step_graft import _entities, _shell, write_source_shell_graft

UNCERTAINTY = re.compile(rb"UNCERTAINTY_MEASURE_WITH_UNIT\(LENGTH_MEASURE\(([^)]+)\)")


def declared_uncertainty(path):
    match = UNCERTAINTY.search(path.read_bytes())
    return float(match[1]) if match else None


class StepSourcePrecisionTest(unittest.TestCase):
    def make_source(self, root):
        source = root / "source.step"
        shape = (Pos(0, 0, -2) * Box(20, 20, 4)
                 + Pos(0, 0, 2) * Box(5, 6, 4))
        STEPControl_Controller.Init_s()
        old = IS.RVal_s("write.precision.val")
        old_mode = IS.IVal_s("write.precision.mode")
        self.assertTrue(IS.SetRVal_s("write.precision.val", 0.01))
        try:
            export_step(shape, source, precision_mode=PrecisionMode.SESSION)
        finally:
            self.assertTrue(IS.SetRVal_s("write.precision.val", old))
            self.assertTrue(IS.SetIVal_s("write.precision.mode", old_mode))
        (root / "edit-plan.json").write_text(json.dumps({
            "version": 1, "sourceSha256": sha256_file(source),
            "operation": {"kind": "extendPlanarFace", "axis": "Z", "direction": 1,
                          "expectedCenterMm": [0, 0, 4], "expectedAreaMm2": 30,
                          "distanceMm": 2},
        }))
        return source

    def test_local_edit_preserves_source_declared_uncertainty_and_entities(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = self.make_source(root)
            self.assertAlmostEqual(declared_uncertainty(source), 0.01)
            edit(source, "", root)
            output = root / "output.step"
            self.assertAlmostEqual(declared_uncertainty(output), 0.01)
            old, new = [_entities(f.read_text()) for f in (source, output)]
            shell, _ = _shell(old)
            self.assertEqual([i for i in old if old[i] != new[i]], [shell])
            report = json.loads((root / "report.json").read_text())
            self.assertAlmostEqual(report["measured"], 6)
            self.assertEqual(report["outsideChangeMm3"], 0)
            self.assertEqual(report["verification"], "source-shell-graft-and-local-material")
            self.assertEqual(report["readbackIntentProof"]["missingMm3"], 0)

    def test_equal_volume_unrelated_geometry_is_rejected(self):
        def corrupt(source, output, sweeps, caps):
            write_source_shell_graft(source, output, sweeps, caps)
            expected = import_step(output)
            changed = (expected - (Pos(7, 0, -2) * Box(2, 2, 2))) + (Pos(-7, 0, 1) * Box(2, 2, 2))
            self.assertTrue(changed.is_valid)
            self.assertAlmostEqual(expected.volume, changed.volume)
            export_step(changed, output)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = self.make_source(root)
            with patch("step_graft.write_source_shell_graft", side_effect=corrupt):
                with self.assertRaises((MaterialMismatch, ProofInconclusive)):
                    edit(source, "", root)
            self.assertFalse((root / "output.step").exists())


    def test_shorter_readback_inside_the_local_box_is_rejected(self):
        def corrupt(source, output, sweeps, caps):
            write_source_shell_graft(source, output, sweeps, caps)
            expected = import_step(output)
            # A notch inside the verification box leaves the exterior and
            # cap plane intact, yet must fail the material-stage check.
            changed = expected - (Pos(2.45, 0, 5) * Box(0.1, 0.3, 0.2))
            self.assertTrue(changed.is_valid)
            export_step(changed, output)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = self.make_source(root)
            with patch("step_graft.write_source_shell_graft", side_effect=corrupt):
                with self.assertRaises((MaterialMismatch, ProofInconclusive)):
                    edit(source, "", root)
            self.assertFalse((root / "output.step").exists())


if __name__ == "__main__":
    unittest.main()
