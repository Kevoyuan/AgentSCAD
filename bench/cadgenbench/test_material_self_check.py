"""No-edit controls cannot bless a failed Boolean or an equal-volume wrong hole."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import ProofInconclusive
from workspace import workspace


class MaterialSelfCheckTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        folder = self.root / "input"
        folder.mkdir()
        self.source = folder / "test.step"
        self.shape = Box(50, 25, 12) - Pos(-10, 0, 0) * Cylinder(3, 14)
        export_step(self.shape, self.source)

    def test_explicit_self_check_is_read_only_and_uses_independent_import(self):
        original = self.source.read_bytes()
        (self.root / "settings.json").write_text(json.dumps({"inspect": True, "materialSelfCheck": True}))
        with patch("build123d.import_step", wraps=import_step) as reader:
            workspace(self.root)
        self.assertEqual(reader.call_count, 2)
        r = json.loads((self.root / "summary.json").read_text())
        self.assertEqual(r["inspectionScope"], "materialSelfCheck")
        self.assertNotIn("features", r)
        control = r["materialSelfCheck"]
        self.assertEqual(control["status"], "pass")
        self.assertEqual(control["firstOnlyMm3"], 0)
        self.assertEqual(control["secondOnlyMm3"], 0)
        self.assertFalse(control["candidateVerified"])
        self.assertEqual(control["analyticPlate"]["status"], "EQUIVALENT")
        self.assertEqual(original, self.source.read_bytes())
        self.assertFalse(list(self.root.glob("*.step")))

    def test_invalid_cut_is_not_converted_to_zero(self):
        from material_self_check import compare_material
        with patch("edit.strict_material_cut", side_effect=ProofInconclusive("Kernel cut yielded invalid geometry")):
            r = compare_material(self.shape, self.shape)
        self.assertEqual(r["status"], "inconclusive")
        self.assertNotIn("firstOnlyMm3", r)
        self.assertIn("invalid geometry", r["reason"])

    def test_equal_volume_wrong_hole_does_not_pass_two_way_difference(self):
        from material_self_check import compare_material
        wrong = Box(50, 25, 12) - Pos(10, 0, 0) * Cylinder(3, 14)
        self.assertAlmostEqual(self.shape.volume, wrong.volume, places=7)
        r = compare_material(self.shape, wrong)
        self.assertEqual(r["status"], "measuredDifference")
        self.assertGreater(r["firstOnlyMm3"], 100)
        self.assertGreater(r["secondOnlyMm3"], 100)

    def test_contradictory_volume_is_inconclusive(self):
        from material_self_check import compare_material
        with patch("edit.strict_material_cut", return_value=self.shape):
            r = compare_material(self.shape, self.shape)
        self.assertEqual(r["status"], "inconclusive")
        self.assertIn("bounding", r["reason"])

    def test_edit_proof_does_not_report_impossible_union_as_outside_change(self):
        from edit import verify_change
        # Both fake differences are valid solids, but they cannot both be
        # the entire volume of identical copies in the same bounding box.
        with patch("edit.verified_cut", return_value=self.shape):
            with self.assertRaisesRegex(ProofInconclusive, "bounding"):
                verify_change(self.shape, import_step(self.source),
                              Box(2, 2, 2), 0,
                              {"operation": "other", "expected": 0, "volumeDelta": 0},
                              lambda stage: None)

    def test_edit_proof_reports_mass_nonclosure_as_inconclusive(self):
        from edit import verify_change
        with patch("edit.verified_cut", side_effect=[Box(1,1,1), []]):
            with self.assertRaisesRegex(ProofInconclusive, "does not close"):
                verify_change(self.shape, import_step(self.source),
                              Box(2, 2, 2), 0,
                              {"operation": "other", "expected": 0, "volumeDelta": 0},
                              lambda stage: None)

    def test_noop_diagnostic_does_not_import_bad_source_twice(self):
        self.source.write_bytes(b"ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(")
        (self.root / "settings.json").write_text(json.dumps({"inspect": True, "materialSelfCheck": True}))
        with patch("build123d.import_step", wraps=import_step) as reader:
            workspace(self.root)
        r = json.loads((self.root / "summary.json").read_text())
        self.assertEqual(reader.call_count, 1)
        self.assertEqual(r["materialSelfCheck"]["status"], "notRun")
