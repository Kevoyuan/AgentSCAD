"""Measure both axial shoulders and reject an equal-volume edit on another shaft."""
import json
import math
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import MaterialMismatch, ProofInconclusive, edit, from_structured_plan, inspect_features, sha256_file


class OuterCylinderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        # Separate full cylindrical segments sharing just the support below their shoulder.
        source = Pos(19, -13, 30) * (
            Box(48, 36, 4)
            + Pos(-14, 0, 5) * Cylinder(4, 6)
            + Pos(0, 0, 5) * Cylinder(4, 6)
            + Pos(14, 0, 5) * Cylinder(4, 6)
        )
        export_step(source, self.source)
        self.shape = import_step(self.source)
        self.features = inspect_features(self.shape)
        self.ids = [i for i,f in sorted(enumerate(self.features), key=lambda x:x[1]["center"][0])
                    if f["kind"] == "boss" and abs(f["diameter"]-8)<0.0001]
        left, middle, _ = self.ids
        self.operation = {"kind": "resizeOuterCylinders", "referenceFeatureId": middle,
                          "featureIds": [left], "expectedDiameterMm": 8, "targetDiameterMm": 6}

    def run_plan(self, operation=None):
        (self.root / "edit-plan.json").write_text(json.dumps({
            "version": 1, "sourceSha256": sha256_file(self.source),
            "operation": operation or self.operation,
        }))
        edit(self.source, "", self.root)
        return json.loads((self.root / "report.json").read_text())

    def test_exact_step_readback_preserves_other_outer_cylinders_and_shoulders(self):
        report = self.run_plan()
        self.assertAlmostEqual(report["measured"], 6)
        self.assertAlmostEqual(report["measuredVolumeDelta"], -math.pi * (16-9) * 6)
        self.assertAlmostEqual(report["outsideChangeMm3"], 0)
        self.assertAlmostEqual(report["outsideChangeMm3"] + report["missingIntendedMm3"], 0)
        result = import_step(self.root / "output.step")
        m = sorted((round(f["center"][0]), round(f["diameter"])) for f in inspect_features(result)
                   if f["kind"]=="boss")
        self.assertEqual(m, [(5, 6), (19, 8), (33, 8)])
        self.assertTrue(result.is_inside((5, -13, 31)))

    def test_anchor_cannot_also_be_selected_and_invalid_inputs_rejected(self):
        for op, match in [
            ({**self.operation, "featureIds": [self.ids[1]]}, "off the reference axis"),
            ({**self.operation, "featureIds": [self.ids[0], self.ids[0]]}, "distinct"),
            ({**self.operation, "targetDiameterMm": 8}, "differ"),
            ({**self.operation, "expectedDiameterMm": 9}, "original diameter"),
        ]:
            with self.subTest(op=op), self.assertRaisesRegex(ValueError,match):
                from_structured_plan(self.shape, self.features, op)

    def test_expand_outer_cylinder_preserves_siblings_and_inner_bore(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "hollow.step"
            part = (
                Pos(0, 0, 0) * Box(40, 24, 4)
                + Pos(-10, 0, 5) * (Cylinder(4, 6) - Cylinder(2, 6))
                + Pos(10, 0, 5) * Cylinder(4, 6)
            )
            export_step(part, src)
            sh = import_step(src)
            feats = inspect_features(sh)
            bosses = sorted(
                [(i, f) for i, f in enumerate(feats) if f["kind"] == "boss" and abs(f["diameter"] - 8) < 1e-4],
                key=lambda x: x[1]["center"][0],
            )
            target_id = bosses[0][0]
            op = {
                "kind": "resizeOuterCylinders",
                "featureIds": [target_id],
                "expectedDiameterMm": 8,
                "targetDiameterMm": 10,
            }
            (root / "edit-plan.json").write_text(json.dumps({
                "version": 1, "sourceSha256": sha256_file(src), "operation": op,
            }))
            edit(src, "", root)
            rep = json.loads((root / "report.json").read_text())
            self.assertAlmostEqual(rep["measured"], 10)
            self.assertAlmostEqual(rep["measuredVolumeDelta"], math.pi * (25 - 16) * 6)
            self.assertAlmostEqual(rep["outsideChangeMm3"], 0, places=3)
            out = import_step(root / "output.step")
            out_feats = inspect_features(out)
            bores = [f for f in out_feats if f["kind"] == "bore" and abs(f["center"][0] + 10) < 1e-4]
            self.assertEqual(len(bores), 1)
            self.assertAlmostEqual(bores[0]["diameter"], 4)
            sibling = [f for f in out_feats if f["kind"] == "boss" and abs(f["center"][0] - 10) < 1e-4]
            self.assertEqual(len(sibling), 1)
            self.assertAlmostEqual(sibling[0]["diameter"], 8)

    def test_curved_host_partial_cylinder_expand_with_base_extend(self):
        from build123d import Axis

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "curved.step"
            host = Cylinder(25, 40).rotate(Axis.X, 90)
            boss = Pos(0, 0, 26) * Cylinder(5, 8)
            bore = Pos(0, 0, 26) * Cylinder(3, 12)
            part = (host + boss - bore).solids()[0]
            export_step(part, src)
            sh = import_step(src)
            feats = inspect_features(sh)
            outer_matches = [
                (i, f) for i, f in enumerate(feats)
                if f["axis"] == "Z" and f.get("inside") is False and abs(f["diameter"] - 10) < 1e-4
            ]
            self.assertEqual(len(outer_matches), 1)
            target_id = outer_matches[0][0]
            op = {
                "kind": "resizeOuterCylinders",
                "featureIds": [target_id],
                "expectedDiameterMm": 10,
                "targetDiameterMm": 12,
                "baseExtendDirection": -1,
                "baseExtendMm": 1.5,
            }
            (root / "edit-plan.json").write_text(json.dumps({
                "version": 1, "sourceSha256": sha256_file(src), "operation": op,
            }))
            edit(src, "", root)
            rep = json.loads((root / "report.json").read_text())
            self.assertAlmostEqual(rep["measured"], 12)
            self.assertAlmostEqual(rep["outsideChangeMm3"], 0, places=3)
            out = import_step(root / "output.step")
            self.assertTrue(out.is_valid)
            self.assertEqual(len(out.solids()), 1)

    def test_equal_volume_wrong_location_cannot_be_accepted(self):
        from edit import verify_outer_resize
        expected, bands, report = from_structured_plan(self.shape,self.features,self.operation)
        wrong, _, _ = from_structured_plan(self.shape,self.features,
                                           {**self.operation,"featureIds":[self.ids[2]]})
        self.assertAlmostEqual(wrong.volume,expected.volume)
        with self.assertRaises((MaterialMismatch,ProofInconclusive)):
            verify_outer_resize(self.shape,expected,wrong,bands,report,lambda _: None)

    def test_keeps_axial_extents_even_when_a_neighbor_touches_them(self):
        from edit import verify_outer_resize
        expected, bands, report = from_structured_plan(self.shape,self.features,self.operation)
        # Keep the new outer shaft and its two planes unchanged, but cut material
        # under an unrelated shaft. That must still violate the material proof.
        wrong = expected - Pos(28,-13,29) * Box(2,2,2)
        with self.assertRaises((MaterialMismatch,ProofInconclusive)):
            verify_outer_resize(self.shape,expected,wrong,bands,report,lambda _: None)

    def test_curved_host_geometric_exterior_fallback_and_mutation_rejection(self):
        from unittest.mock import patch
        from build123d import Axis
        from edit import _verify_exterior_faces_geometrically, strict_material_cut, verify_outer_resize
        from step_boundary import BoundaryProofError

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "curved_geo.step"
            host = Cylinder(25, 40).rotate(Axis.X, 90)
            boss = Pos(0, 0, 26) * Cylinder(5, 8)
            bore = Pos(0, 0, 26) * Cylinder(3, 12)
            part = (host + boss - bore).solids()[0]
            export_step(part, src)
            sh = import_step(src)
            feats = inspect_features(sh)
            outer_matches = [
                (i, f) for i, f in enumerate(feats)
                if f["axis"] == "Z" and f.get("inside") is False and abs(f["diameter"] - 10) < 1e-4
            ]
            op = {
                "kind": "resizeOuterCylinders",
                "featureIds": [outer_matches[0][0]],
                "expectedDiameterMm": 10,
                "targetDiameterMm": 12,
                "baseExtendDirection": -1,
                "baseExtendMm": 1.5,
            }
            ref, reg, rep = from_structured_plan(sh, feats, op)
            cand_path = root / "cand.step"
            export_step(ref, cand_path)
            aft = import_step(cand_path)

            real_cut = strict_material_cut

            def fail_whole_roundtrip(left, right):
                if (left is aft and right is ref) or (left is ref and right is aft):
                    raise ProofInconclusive("simulate whole-solid roundtrip drift")
                return real_cut(left, right)

            with patch("edit.strict_material_cut", side_effect=fail_whole_roundtrip), \
                 patch("edit._verify_boundary_outside_box", side_effect=BoundaryProofError("re-serialized")):
                verify_outer_resize(sh, ref, aft, reg, rep, lambda _: None)
            self.assertEqual(rep["verification"], "local-edit-box-annular-expansion-and-exact-exterior")
            self.assertEqual(rep["roundtripProof"]["exteriorVerification"], "geometric-face-invariants")

            # Mutate a face far outside the edit box; geometric verifier must reject it.
            tampered = (aft - Pos(0, 15, -24) * Box(3, 3, 3)).solids()[0]
            with self.assertRaises(BoundaryProofError):
                _verify_exterior_faces_geometrically(
                    sh, ref, tampered, [(( -10, -10, 20), (10, 10, 35))]
                )

    def test_inconclusive_material_proof_leaves_measured_readback_without_accepting(self):
        from unittest.mock import patch
        from edit import verify_outer_resize
        expected, bands, report = from_structured_plan(self.shape, self.features, self.operation)
        from review_checkpoint import pending_readback_checkpoint
        export_step(expected, self.root / "candidate.step")
        readback = self.root / "readback.json"
        with patch("edit.strict_material_cut", side_effect=ProofInconclusive("incomplete set proof")):
            with self.assertRaisesRegex(ProofInconclusive, "incomplete set proof"):
                verify_outer_resize(self.shape, expected, expected, bands, report,
                                    lambda _: None, readback_path=readback)
        evidence = json.loads(readback.read_text())
        self.assertEqual(evidence["measuredDiametersMm"], [6])
        self.assertIsNone(evidence["outsideChangeMm3"])
        self.assertEqual(pending_readback_checkpoint(self.root, 1e-4)["measured"], 6)
        self.assertFalse((self.root / "output.step").exists())
