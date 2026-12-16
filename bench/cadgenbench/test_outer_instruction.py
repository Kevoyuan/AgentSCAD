import unittest

from outer_instruction import OuterSelectionConflict, compile_outer_shrink


def cylinder(center, start, end, diameter=12, kind="boss", axis="X"):
    return {"center": center, "axis": axis, "diameter": diameter,
            "kind": kind, "inside": kind == "bore", "start": start, "end": end}


class OuterInstructionTests(unittest.TestCase):
    def setUp(self):
        self.features = [
            cylinder([0, 2, 1], 0, 4), cylinder([0, -6, 8], 7, 11),
            cylinder([0, 2, 1], 14, 18), cylinder([0, 9, 3], 21, 25),
            cylinder([0, 2, 1], 28, 32),
        ]
        self.text = "reduce the diameters of the two outer cylindrical stages that do not share the main rotor centerline from 12 mm to 9mm."

    def test_selects_noncoaxial_measured_segments_not_same_diameter_main(self):
        result = compile_outer_shrink(self.features, self.text, 1e-4)
        self.assertEqual(result["referenceFeatureId"], 0)
        self.assertEqual(result["featureIds"], [1, 3])
        self.assertEqual(result["expectedDiameterMm"], 12)
        self.assertEqual(result["targetDiameterMm"], 9)

    def test_ambiguity_and_inconsistent_count_never_choose(self):
        with self.assertRaises(OuterSelectionConflict):
            compile_outer_shrink(self.features[:-1] + [cylinder([0, -6, 8], 28, 32)], self.text, 1e-4)
        with self.assertRaises(OuterSelectionConflict):
            compile_outer_shrink(self.features, self.text.replace("two", "one"), 1e-4)

    def test_partial_exterior_makes_candidate_catalogue_incomplete(self):
        with self.assertRaises(OuterSelectionConflict):
            compile_outer_shrink(self.features + [cylinder([0, 17, -4], 36, 39, kind="partial cylinder")],
                                 self.text, 1e-4)

    def test_does_not_read_through_other_edits_or_fit_internal_bores(self):
        self.assertIsNone(compile_outer_shrink(self.features, self.text[:-1] + " and remove a hole", 1e-4))
        with self.assertRaises(OuterSelectionConflict):
            compile_outer_shrink(self.features[:-2] + [cylinder([0, 9, 3], 21, 25, kind="bore"),
                                 self.features[-1]], self.text, 1e-4)

    def test_raw_edit_delegates_to_the_same_typed_operation(self):
        from unittest.mock import patch
        from edit import plan
        expected = compile_outer_shrink(self.features, self.text, 1e-4)
        with patch("edit.from_structured_plan", return_value=("model", "region", {})) as execute:
            result = plan("source", self.features, self.text)
            execute.assert_called_once_with("source", self.features, expected)
        self.assertEqual(result[2]["instructionOperation"], expected)

    def test_compound_off_axis_request_cannot_fall_back_to_bore_resize(self):
        from edit import plan
        compound = self.text[:-1] + " and remove a hole."
        with self.assertRaisesRegex(ValueError, "one unambiguous exterior"):
            plan("source", self.features + [cylinder([0, 0, 0], 0, 4, kind="bore")], compound)
