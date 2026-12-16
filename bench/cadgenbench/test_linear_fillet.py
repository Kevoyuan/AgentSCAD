"""Explicit linear edge fillets must preserve every other material region."""
import json
import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Pos, export_step, import_step
from edit import MaterialMismatch, edit, material_mass, sha256_file, strict_material_cut
from linear_fillet import (FilletMaterialMismatch, UnsupportedLinearFillet, bind_edge,
                           build_native_fillet, explicit_fillet, verify_fillet)


TEXT = "Fillet the straight edge from (-10, 7, 5) to (10, 7, 5) with a radius of 2 mm."


class LinearFilletTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        # Ordinary mounting-block fixture; the opposite edge is an equal-volume decoy.
        model = Box(20, 14, 10)
        export_step(model, self.source)
        self.original = import_step(self.source)
        self.request = explicit_fillet(TEXT)

    def test_explicit_edge_has_measured_analytic_radius_and_local_material(self):
        edit(self.source, TEXT, self.root)
        after = import_step(self.root / "output.step")
        report = json.loads((self.root / "report.json").read_text())
        self.assertTrue(after.is_valid)
        self.assertEqual(report["operation"], "filletLinearEdge")
        self.assertAlmostEqual(report["measured"], 2)
        self.assertAlmostEqual(-report["measuredVolumeDelta"], 20*4*(1-math.pi/4))
        self.assertEqual(report["outsideChangeMm3"], 0)
        self.assertEqual(report["readbackIntentProof"]["missingMm3"], 0)

    def test_reversed_endpoints_identify_same_typed_edge(self):
        req = {**self.request, "startMm": self.request["endMm"], "endMm": self.request["startMm"]}
        (self.root / "edit-plan.json").write_text(json.dumps({
            "version": 1, "sourceSha256": sha256_file(self.source),
            "operation": req,
        }))
        edit(self.source, "", self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["structuredPlan"]["operation"], req)
        self.assertAlmostEqual(report["measured"], 2)

    def test_unmeasured_endpoint_stops_before_kernel_and_never_delivers(self):
        with patch("linear_fillet.build_native_fillet", side_effect=AssertionError("must fail selection")):
            with self.assertRaisesRegex(UnsupportedLinearFillet, "unique original straight edge"):
                edit(self.source, TEXT.replace("10, 7, 5)", "10, 6, 5)"), self.root)
        self.assertFalse((self.root / "output.step").exists())

    def test_equivalent_volume_at_wrong_original_edge_is_not_accepted(self):
        plan = bind_edge(self.original, self.request)
        wrong_req = explicit_fillet(TEXT.replace("7, 5", "-7, 5"))
        decoy = build_native_fillet(self.original, bind_edge(self.original, wrong_req))
        good = build_native_fillet(self.original, plan)
        self.assertAlmostEqual(material_mass(decoy), material_mass(good))
        path = self.root / "wrong.step"
        export_step(decoy, path)
        with self.assertRaisesRegex(FilletMaterialMismatch, "not the intended local wedge"):
            verify_fillet(self.original, import_step(path), plan, lambda _: None,
                          mass=material_mass, cut=strict_material_cut)

    def test_non_axis_aligned_source_frame(self):
        from build123d import Rot

        angle = math.radians(30)
        cs, sn = math.cos(angle), math.sin(angle)
        export_step(Rot(0, 0, 30) * Box(20, 14, 10), self.source)
        a = [-10 * cs - 7 * sn, -10 * sn + 7 * cs, 5]
        b = [+10 * cs - 7 * sn, +10 * sn + 7 * cs, 5]
        sentence = f"Fillet the edge from ({a[0]:.10f}, {a[1]:.10f}, 5) to ({b[0]:.10f}, {b[1]:.10f}, 5) with radius 2 mm."
        edit(self.source, sentence, self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertAlmostEqual(report["measured"], 2)
        self.assertAlmostEqual(report["outsideChangeMm3"], 0)

    def test_concave_corner_cannot_silently_change_operation_sign(self):
        shape = Box(20, 14, 10) - Pos(0, 5, 4) * Box(30, 8, 6)
        export_step(shape, self.source)
        text = "Fillet the edge from (-10, 1, 1) to (10, 1, 1) with radius 1 mm."
        with self.assertRaises((MaterialMismatch, UnsupportedLinearFillet)):
            edit(self.source, text, self.root)
        self.assertFalse((self.root / "output.step").exists())

    def test_distance_exceeding_source_material_fails_closed(self):
        with self.assertRaisesRegex(MaterialMismatch, "reaches void"):
            edit(self.source, TEXT.replace("2 mm", "12 mm"), self.root)
        self.assertFalse((self.root / "output.step").exists())

    def test_extra_unrelated_hole_is_rejected(self):
        plan = bind_edge(self.original, self.request)
        delta = Pos(-5, 0, 0) * Box(2, 2, 20)
        decoy = build_native_fillet(self.original, plan) - delta
        self.assertTrue(decoy.is_valid)
        with self.assertRaisesRegex(FilletMaterialMismatch, "not the intended local wedge"):
            verify_fillet(self.original, decoy, plan, lambda _: None,
                          mass=material_mass, cut=strict_material_cut)


if __name__ == "__main__":
    unittest.main()
