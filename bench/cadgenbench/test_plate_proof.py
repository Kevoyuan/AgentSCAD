"""Coincident outer plate faces must not be used as evidence of material loss."""
import json
import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, Rot, export_step, import_step

import edit


def plate(radius=2, depth=2, other=-11, shift=0):
    return (Pos(shift, 0, 0) * Box(52, 33, 8)
            - Pos(11, 0, 0) * Cylinder(radius, 12)
            - Pos(other, 0, 0) * Cylinder(2, 12)
            - Pos(other, 0, 5-depth/2) * Cylinder(4, depth+2))


class PlateProofTests(unittest.TestCase):
    def run_case(self, *, radius=None, depth=None, rotation=0, substitute=None):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            src = d / "input.step"
            export_step(Rot(rotation, 0, 0) * plate(), src)
            features = edit.inspect_features(import_step(src))
            if radius:
                idx = next(i for i, f in enumerate(features) if f["center"][0] > 0)
                op = dict(kind="resizeBore", featureId=idx, axis=features[idx]["axis"],
                          centerMm=features[idx]["center"], expectedDiameterMm=4,
                          targetDiameterMm=2*radius)
                delta = math.pi * (4-radius**2) * 8
            else:
                op = dict(edit.counterbores(features)[0], kind="setCounterboreDepth",
                          targetDepthMm=depth)
                delta = math.pi * (2-depth) * 12
            (d/"edit-plan.json").write_text(json.dumps(dict(
                version=1, sourceSha256=edit.sha256_file(src), operation=op)))
            if substitute is not None:
                with patch.object(edit, "export_step", lambda _, p: export_step(substitute, p)):
                    with self.assertRaises((edit.MaterialMismatch, edit.ProofInconclusive)):
                        edit.edit(src, "", d)
                self.assertFalse((d/"output.step").exists())
                return
            with patch.object(edit, "verified_cut", side_effect=AssertionError("whole cut")), \
                    patch.object(edit, "verify_partitioned_roundtrip", side_effect=AssertionError("slab cut")):
                edit.edit(src, "", d)
            proof = json.loads((d/"report.json").read_text())
            self.assertEqual(proof["verification"], "analytic-plate-boundary")
            self.assertAlmostEqual(proof["measuredVolumeDelta"], delta, places=5)
            self.assertAlmostEqual(proof["plateProof"]["addedMm3"], max(0, delta), places=5)
            self.assertAlmostEqual(proof["plateProof"]["removedMm3"], max(0, -delta), places=5)
            self.assertLess(proof["outsideChangeMm3"], .001)
            self.assertTrue((d/"output.step").exists())

    def test_resize_both_directions(self):
        for r in (1.3, 2.8):
            with self.subTest(radius=r):
                self.run_case(radius=r)

    def test_move_shoulder_both_directions(self):
        for angle, depth in ((0, 3.2), (90, 1.1), (180, 3.2)):
            with self.subTest(angle=angle):
                self.run_case(depth=depth, rotation=angle)

    def test_same_volume_displaced_stock_and_wrong_hole_are_not_proof(self):
        self.run_case(radius=3, substitute=plate(radius=3, shift=.2))
        self.run_case(depth=3, substitute=plate(depth=3, shift=-.2))
        self.run_case(radius=3, substitute=plate(radius=3, other=-8))

    def test_self_control_and_equal_volume_wrong_location(self):
        import plate_proof
        reference = plate()
        identical = plate_proof.compare(reference, plate())
        self.assertEqual(identical["status"], "EQUIVALENT")
        self.assertEqual(identical["axis"], "Z")
        displaced = plate_proof.compare(reference, plate(other=-13))
        self.assertEqual(displaced["status"], "MISMATCH")
        tilted = Rot(5, 0, 0) * plate()
        self.assertEqual(plate_proof.compare(tilted, tilted)["status"], "INCONCLUSIVE")

    def test_rounding_budget_cannot_certify_arbitrarily_large_stock(self):
        import plate_proof
        large = Box(2500, 2500, 6) - Cylinder(5, 12)
        self.assertEqual(plate_proof.compare(large, large)["status"], "INCONCLUSIVE")
