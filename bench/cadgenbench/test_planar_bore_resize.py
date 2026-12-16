"""One plain analytic bore, two planar mouths, no whole-body re-export."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Plane, Solid, export_step, import_step
from edit import edit, inspect_features, material_mass, MaterialMismatch, ProofInconclusive
from step_graft import _entities


def cyl(r, z=0.0, x=0.0, height=5.0):
    return Solid.make_cylinder(r, height, Plane(origin=(x, 0, z)))


class PlanarBoreResizeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        self.output = self.root / "output.step"

    def run_edit(self, original, query):
        export_step(original, self.source, write_pcurves=False)
        original_hash = self.source.read_bytes()
        edit(self.source, query, self.root)
        self.assertEqual(original_hash, self.source.read_bytes())
        return json.loads((self.root / "report.json").read_text())

    def test_annular_stock_shrink_has_complete_analytic_certificate(self):
        original = cyl(16).cut(cyl(11))
        with patch("edit.verify_change", side_effect=ProofInconclusive("injected global failure")):
            report = self.run_edit(original, "Reduce the 22 mm diameter through hole to 21 mm.")
        proof = report["planarBoreResizeProof"]
        self.assertEqual(proof["method"], "complete-analytic-coaxial-annulus")
        self.assertEqual(proof["outsideChangeMm3"], 0)
        self.assertEqual(proof["oppositeChangeMm3"], 0)
        self.assertLess(proof["totalErrorMm3"], .001)
        self.assertAlmostEqual(report["measured"], 21)
        before, after = (_entities(p.read_text()) for p in (self.source, self.output))
        self.assertEqual(set(before), set(after))
        self.assertGreater(len(before), 30)
        self.assertLessEqual(sum(before[i] != after[i] for i in before), 6)

    def test_bracket_uses_local_material_proof_and_preserves_second_hole(self):
        # The rectangular envelope is interrupted by an open notch. This is
        # not eligible for the existing complete rectangular plate proof.
        shape = (Box(46, 36, 5)
                 .cut(cyl(2.5, -2.5, -9), cyl(4, -2.5, 9), cyl(6, -2.5, 23)))
        with patch("edit.verify_change", side_effect=ProofInconclusive("injected global failure")):
            report = self.run_edit(shape, "Enlarge the 8 mm diameter through hole to 9 mm.")
        proof = report["planarBoreResizeProof"]
        self.assertEqual(proof["method"], "local-two-way-material")
        self.assertLess(proof["totalErrorMm3"], .001)
        self.assertEqual(proof["oppositeChangeMm3"], 0)
        self.assertAlmostEqual(report["measured"], 9)
        self.assertTrue(any(f["kind"] == "bore" and abs(f["diameter"] - 5) < 1e-6
                            for f in inspect_features(import_step(self.output))))

    def test_same_volume_defect_cannot_be_published_as_a_replacement(self):
        import planar_bore_resize as op
        # Offset ring with equal volume, including otherwise valid topology.
        wrong = cyl(16, 0, 0.25).cut(cyl(10.5, 0, 0.25))
        with patch.object(op, "write", side_effect=lambda prep, out: export_step(wrong, out)):
            with self.assertRaises((MaterialMismatch, ProofInconclusive)):
                self.run_edit(cyl(16).cut(cyl(11)), "Reduce the 22 mm diameter through hole to 21 mm.")
        self.assertFalse(self.output.exists())
        self.assertFalse((self.root / "candidate.step").exists())
