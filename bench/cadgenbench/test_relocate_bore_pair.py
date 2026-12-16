"""Atomic two-bore relocation, including an overlapping occupied/void footprint."""
import unittest
from unittest.mock import patch
from build123d import Axis, Box, Cylinder, Pos
import test_fill_through_bore as fixtures


class RelocateBorePairTest(unittest.TestCase):
    source = fixtures.FillThroughBoreTest.source
    apply = fixtures.FillThroughBoreTest.apply
    assert_shape = fixtures.FillThroughBoreTest.assert_shape
    rejected = fixtures.FillThroughBoreTest.rejected

    def specimen(self, *, rotate=False, diameter=6, target=26):
        def sheet(distance):
            plate = Box(64, 46, 1.5)
            for x in (-distance / 2, distance / 2):
                plate -= Pos(x, 5, 0) * Cylinder(diameter / 2, 6)
            # Same-diameter decoys, including a second 22 mm pair.
            for x in (-11, 11):
                plate -= Pos(x, -10, 0) * Cylinder(diameter / 2, 6)
            if rotate:
                # Bake the transform, not an assembly instance placement.
                plate = plate.rotate(Axis.X, 90).translate((15.125, -17.5, 3.25))
            return plate
        features = self.source(sheet(22))
        members = [dict(featureId=i, axis=f["axis"], centerMm=f["center"],
                        expectedStartMm=f["start"], expectedEndMm=f["end"],
                        expectedDiameterMm=f["diameter"])
                   for i, f in enumerate(features) if f["kind"] == "bore"
                   and f["center"][2 if rotate else 1] > 0]
        self.assertEqual(len(members), 2)
        return {"kind": "relocateBorePair", "spacingAxis": "X", "expectedSpacingMm": 22,
                "targetSpacingMm": target, "members": members}, sheet(target)

    def test_signed_material_changes_and_decoys(self):
        for rotate, target in ((False, 26), (True, 16)):
            with self.subTest(rotate=rotate):
                operation, ref = self.specimen(rotate=rotate, target=target)
                report = self.apply(operation)
                self.assert_shape(ref)
                self.assertAlmostEqual(report["measured"], target)
                self.assertEqual(report["operation"], "relocateBorePair")
                proof = report["roundtripProof"]
                self.assertEqual(len(proof["materialCells"]), 2)
                self.assertGreater(proof["addedMm3"], 1.)
                self.assertAlmostEqual(proof["addedMm3"], proof["removedMm3"])
                self.assertLessEqual(proof["totalErrorMm3"], .001)
                self.assertLessEqual(report["outsideChangeMm3"], .001)

    def test_wrong_datum_or_dimension_rejected(self):
        operation, _ = self.specimen()
        first, second = operation["members"]
        for wrong in (
            {**operation, "members": [first, first]},
            {**operation, "members": [first, {**second, "expectedDiameterMm": 12}]},
            {**operation, "members": [first, {**second, "centerMm": [0, 0, 0]}]},
            {**operation, "expectedSpacingMm": 20},
            {**operation, "spacingAxis": "Z"},
            {**operation, "spacingAxis": "Y"},
            {**operation, "targetSpacingMm": 22},
            {**operation, "targetSpacingMm": 6.1},  # Padded proof boxes overlap.
            {**operation, "targetSpacingMm": 90},   # Outside the source.
            {**operation, "targetSpacingMm": float("inf")},
            {**operation, "allowClipping": True},
        ):
            with self.subTest(wrong=wrong):
                self.rejected(wrong)
        self.rejected(operation, digest="0"*64)

    def test_valid_same_spacing_wrong_location_refused(self):
        op, _ = self.specimen()
        from relocate_bore_pair import _candidate
        def wrong_location(source, before, after):
            shifted = [dict(b, center=[b["center"][0], b["center"][1]+1, 0]) for b in after]
            return _candidate(source, before, shifted)
        with patch("relocate_bore_pair._candidate", side_effect=wrong_location):
            self.rejected(op)

    def test_unrelated_point_owner_refused(self):
        from relocate_bore_pair import _candidate
        from step_graft import _entities, _refs, _kind
        op, _ = self.specimen()

        def unrelated_owner(source, before, after):
            table = _entities(source.decode("ascii"))
            # Every bore shares the same radius. Inject an unrelated point
            # owner on every cylinder to make the collision deterministic.
            rows = []
            for i, body in enumerate(b for b in table.values() if _kind(b) == "CYLINDRICAL_SURFACE"):
                point = _refs(table[_refs(body)[0]])[0]
                rows.append(f"#{max(table)+i+1}=VERTEX_POINT('',#{point});")
            altered = source.replace(b"ENDSEC;\nEND-ISO-10303-21;",
                                     ("\n".join(rows)+"\nENDSEC;\nEND-ISO-10303-21;").encode())
            return _candidate(altered, before, after)
        with patch("relocate_bore_pair._candidate", side_effect=unrelated_owner):
            with self.assertRaisesRegex(ValueError, "unrelated owners"):
                self.apply(op)
        self.assertFalse((self.root / "output.step").exists())

    def test_point_lexical_precision(self):
        from relocate_bore_pair import _moved_coordinate
        self.assertEqual(_moved_coordinate(" 1.230000E+1", 0), " 1.230000E+1")
        self.assertEqual(_moved_coordinate("3.", 3.0), "6.0")
        self.assertEqual(_moved_coordinate("1.234567890123456789", 3.0), "4.234567890123456789")

    def test_strong_local_proof_allows_only_a_redundant_integral_warning(self):
        op, reference = self.specimen()
        with patch("relocate_bore_pair._whole_delta", return_value=-.078):
            report = self.apply(op)
        self.assert_shape(reference)
        proof = report["roundtripProof"]
        accounting = proof["wholeVolumeAccounting"]
        self.assertAlmostEqual(accounting["signedResidualMm3"], -.078)
        self.assertEqual(accounting["strictLimitMm3"], .001)
        self.assertEqual(accounting["status"], "warning")
        self.assertEqual(report["warnings"][0]["code"], "RELOCATION_WHOLE_VOLUME_DRIFT")
        self.assertAlmostEqual(report["measuredVolumeDelta"], 0.)
        self.assertLessEqual(proof["totalErrorMm3"], .001)

    def test_altered_non_target_trim_still_blocks_even_with_zero_net_change(self):
        op, _ = self.specimen()
        from relocate_bore_pair import _candidate
        from build123d import import_step
        from edit import inspect_features
        decoy = next(f for f in inspect_features(import_step(self.path))
                     if f["kind"] == "bore" and f["center"][1] < 0)

        def altered(source, before, after):
            shifted = dict(decoy, center=[decoy["center"][0], -11, 0])
            return _candidate(source, [*before, decoy], [*after, shifted])
        with patch("relocate_bore_pair._candidate", side_effect=altered), \
                patch("relocate_bore_pair._whole_delta", return_value=-.078) as whole:
            with self.assertRaisesRegex(ValueError, "protected oriented trims"):
                self.apply(op)
            whole.assert_not_called()
        self.assertFalse((self.root / "output.step").exists())

    def test_unavailable_or_contradictory_local_material_cannot_warn_through(self):
        from edit import ProofInconclusive
        for issue in ("unavailable", "contradiction"):
            op, _ = self.specimen()
            fault = ({"side_effect": ProofInconclusive("Missing local evidence")}
                     if issue == "unavailable" else {"return_value": Box(1,1,1)})
            with patch("edit.strict_material_cut", **fault), \
                    patch("relocate_bore_pair._whole_delta", return_value=-.078) as whole:
                with self.assertRaises((ProofInconclusive, ValueError)):
                    self.apply(op)
                whole.assert_not_called()
            self.assertFalse((self.root / "output.step").exists())

    def test_nonfinite_integral_is_not_a_measured_warning(self):
        op, _ = self.specimen()
        with patch("relocate_bore_pair._whole_delta", return_value=float("nan")):
            with self.assertRaisesRegex(ValueError, "Nonfinite whole-solid accounting"):
                self.apply(op)
        self.assertFalse((self.root / "output.step").exists())
