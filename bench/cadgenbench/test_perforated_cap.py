"""Planar cap sweeps must keep every hole, not just the net face area."""

import edit as native
import json
import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import MaterialMismatch, ProofInconclusive, edit, sha256_file
from step_graft import _entities, _shell, write_source_shell_graft


class PerforatedCapTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        # Outer rectangle, inner rectangle, and two full single-edge circles.
        shape = Box(24, 12, 4) - Box(4, 6, 8)
        for x in (-7, 7):
            shape -= Pos(x, 0, 0) * Cylinder(1, 8)
        export_step(shape, self.source)
        (self.root / "edit-plan.json").write_text(json.dumps({
            "version": 1, "sourceSha256": sha256_file(self.source),
            "operation": {"kind": "extendPlanarFace", "axis": "Z", "direction": 1,
                          "expectedCenterMm": [0, 0, 2],
                          "expectedAreaMm2": 24 * 12 - 4 * 6 - 2 * math.pi,
                          "distanceMm": 2},
        }))

    def test_only_cap_changes_in_original_shell(self):
        edit(self.source, "", self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["verification"], "source-shell-graft-and-local-material")
        self.assertEqual(report["targetWireCount"], 4)
        self.assertEqual(report["outsideChangeMm3"], 0)
        old = _entities(self.source.read_text())
        new = _entities((self.root / "output.step").read_text())
        shell, faces = _shell(old)
        self.assertEqual([i for i in old if old[i] != new[i]], [shell])
        self.assertEqual(len(set(faces) - set(_shell(new)[1])), 1)
        self.assertEqual(report["readbackIntentProof"]["unchangedTrimmedFaces"], len(faces) - 1)

    def run_with_mass_drift(self, observed, control):
        # Keep the actual STEP write/import, dimensions, trims and Booleans.
        # Isolate finite errors in the whole-solid estimator only.
        offsets = {}

        def read(path):
            result = import_step(path)
            if path.name in ("candidate.step", "no-edit.step"):
                offsets[id(result)] = (result, observed if path.name == "candidate.step" else control)
            return result

        mass = native.material_mass

        def measured(shape):
            return mass(shape) + offsets.get(id(shape), (None, 0.0))[1]

        with patch("edit.import_step", side_effect=read), patch("edit.material_mass", side_effect=measured):
            edit(self.source, "", self.root)

    def test_baseline_sized_whole_volume_difference_with_verified_geometry_warns(self):
        self.run_with_mass_drift(0.078, 0.0779)
        report = json.loads((self.root / "report.json").read_text())
        self.assertTrue((self.root / "output.step").exists())
        self.assertEqual(report["outsideChangeMm3"], 0)
        proof = report["readbackIntentProof"]
        diagnostic = proof["wholeVolumeAccounting"]
        self.assertEqual(diagnostic["status"], "warning")
        self.assertAlmostEqual(diagnostic["signedResidualMm3"], 0.078)
        self.assertAlmostEqual(diagnostic["sourceNoEditDriftMm3"], 0.0779)
        self.assertEqual(report["warnings"][0]["code"], "WHOLE_VOLUME_DRIFT")

    def test_no_edit_baseline_does_not_excuse_larger_disagreement(self):
        with self.assertRaisesRegex(ProofInconclusive, "Global readback material accounting"):
            self.run_with_mass_drift(0.078, 0.005)
        self.assertFalse((self.root / "output.step").exists())

    def test_large_baseline_does_not_create_a_large_allowance(self):
        with self.assertRaisesRegex(ProofInconclusive, "Global readback material accounting"):
            self.run_with_mass_drift(0.2, 0.2)
        self.assertFalse((self.root / "output.step").exists())

    def test_a_small_residual_is_not_calibrated_with_a_grossly_different_control(self):
        with self.assertRaisesRegex(ProofInconclusive, "Global readback material accounting"):
            self.run_with_mass_drift(0.078, 0.2)
        self.assertFalse((self.root / "output.step").exists())

    def test_equal_volume_symmetric_hole_shift_is_rejected(self):
        def corrupt(source, output, sweeps, caps):
            write_source_shell_graft(source, output, sweeps, caps)
            expected = import_step(output)
            # Shift the holes symmetrically only in the extension. Same cap area,
            # centroid, wire count, bounding box, and total volume.
            wrong = expected
            for sign in (-1, 1):
                wrong += Pos(sign * 7, 0, 3) * Cylinder(1, 2)
                wrong -= Pos(sign * 8, 0, 3) * Cylinder(1, 2)
            self.assertTrue(wrong.is_valid)
            self.assertAlmostEqual(expected.volume, wrong.volume)
            export_step(wrong, output)

        with patch("step_graft.write_source_shell_graft", side_effect=corrupt) as writer:
            with self.assertRaises((MaterialMismatch, ProofInconclusive)):
                edit(self.source, "", self.root)
            writer.assert_called_once()
        self.assertFalse((self.root / "output.step").exists())
