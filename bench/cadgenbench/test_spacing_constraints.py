"""Spacing is not a position: replay both fixed-datum choices on identical input."""
import json
import unittest
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, Rot, import_step
from edit import edit, inspect_features, plan
import test_fill_through_bore as fixtures


REQUEST = ("Two holes with axes collinear with Z are aligned along the X axis. "
           "Increase their spacing from 20mm apart to 30mm apart.")


def plate(xs=(-10, 10), y=30):
    sheet = Box(80, 90, 7)
    for x in xs:
        sheet -= Pos(x, y, 0) * Cylinder(2.5, 10)
    return sheet


def positions(shape):
    return sorted(f["center"][0] for f in inspect_features(shape) if f["kind"] == "bore")


class SpacingConstraintTest(unittest.TestCase):
    source = fixtures.FillThroughBoreTest.source
    apply = fixtures.FillThroughBoreTest.apply
    assert_shape = fixtures.FillThroughBoreTest.assert_shape
    rejected = fixtures.FillThroughBoreTest.rejected

    def test_fixed_side_and_unqualified_edit_have_distinct_absolute_positions(self):
        for clause, pair, anchor in ((" Keep the left hole fixed at X=-10mm.", [-10, 20], -10),
                                     (" Keep the right hole fixed at X=10mm.", [-20, 10], 10),
                                     ("", [-15, 15], None)):
            with self.subTest(clause=clause):
                features = self.source(plate())
                report = self.apply(text=REQUEST + clause)
                self.assertEqual(positions(import_step(self.root/"output.step")), pair)
                self.assert_shape(plate(pair))
                if anchor is not None:
                    compiled = report["compiledPlan"]
                    self.assertEqual(compiled["sourceSha256"], self.digest)
                    fixed = compiled["operation"]["fixedFeatureId"]
                    self.assertEqual(features[fixed]["center"][0], anchor)
                    self.assertEqual(report["operation"], "relocateBorePair")
                    proof = report["roundtripProof"]
                    self.assertEqual(len(proof["materialCells"]), 1)
                    self.assertLessEqual(proof["totalErrorMm3"], .001)
                    self.assertEqual(proof["fixedFeatureId"], fixed)
                    self.assertEqual(proof["fixedCenterMm"], [anchor, 30, 0])

    def test_in_memory_planner_obeys_position_and_rejects_an_extra_clause(self):
        shape = plate()
        features = inspect_features(shape)
        translated, _, _ = plan(shape, features, REQUEST + " Keep the left hole fixed.")
        self.assertEqual(positions(translated), [-10, 20])
        with self.assertRaises(ValueError):
            plan(shape, features, REQUEST + " Keep the left hole fixed. Move the end too.")

    def test_conflicts_and_unconsumed_constraints_never_fall_back_to_vision(self):
        for clause in (" Keep the left hole fixed at X=10mm.",
                       " Keep the right hole fixed at X=11mm.",
                       " Keep the left hole fixed at Y=30mm.",
                       " Keep the left hole fixed. Keep the right hole fixed.",
                       " Keep both centers unchanged.",
                       " Keep the midpoint and the left hole fixed.",
                       " Keep the left hole fixed. Increase its diameter to 8 mm.",
                       " Also extend the furthest surface in the +Z direction by 1 mm."):
            with self.subTest(clause=clause):
                self.source(plate())
                with patch("edit_vision.select") as select, self.assertRaises(ValueError):
                    edit(self.path, REQUEST + clause, self.root, "fixture", self.root / "cache")
                select.assert_not_called()
                self.assertFalse((self.root / "output.step").exists())
                self.assertTrue(json.loads((self.root / "ambiguous.json").read_text())["conflicts"])

    def test_translated_pair_decreases_from_positive_datum_and_replays_in_reverse_order(self):
        source = plate((-5, 15))
        self.source(source)
        request = REQUEST.replace("Increase", "Decrease").replace("30mm", "17.5 mm")
        report = self.apply(text=request + " Keep the right hole fixed at X = +15 mm.")
        self.assert_shape(plate((-2.5, 15)))
        operation = report["compiledPlan"]["operation"]
        operation["members"].reverse()
        self.source(source)
        self.apply(operation)
        self.assert_shape(plate((-2.5, 15)))
        self.source(source)
        for invalid in (False, None, -1, 123, "0"):
            self.rejected({**operation, "fixedFeatureId": invalid})
        self.rejected(operation, digest="0"*64)

    def test_ambiguous_pair_wrong_axis_or_source_spacing_never_mutates(self):
        other_row = plate() - Pos(-10, -5, 0)*Cylinder(2.5, 10) - Pos(10, -5, 0)*Cylinder(2.5, 10)
        for geometry, text in (
            (other_row, REQUEST),
            (Rot(0, 0, 90)*plate(), REQUEST.replace("X axis", "Y axis")),
            (plate((-10, 14)), REQUEST),
        ):
            self.source(geometry)
            self.rejected(text=text + " Keep the left hole fixed.")
            self.assertTrue((self.root / "ambiguous.json").exists())

    def test_far_end_requires_unique_pair_when_datum_conflicts(self):
        far = REQUEST.replace("X axis.", "X axis at the far end of the part in the Y direction.")
        nearer = plate(y=8) - Pos(-12, 30, 0)*Cylinder(2.5, 10) - Pos(12, 30, 0)*Cylinder(2.5, 10)
        two_rows = plate() - Pos(-10, -5, 0)*Cylinder(2.5, 10) - Pos(10, -5, 0)*Cylinder(2.5, 10)
        self.source(plate(y=-30))
        report = self.apply(text=far)
        self.assertEqual(report["warnings"][0]["code"], "BORE_PAIR_SOURCE_MISMATCH_UNIQUE_MATCH")
        self.assert_shape(plate((-15, 15), y=-30))
        for geometry in (nearer, two_rows):
            self.source(geometry)
            with patch("edit_vision.select") as select, self.assertRaises(ValueError):
                edit(self.path, far, self.root, "fixture", self.root / "cache")
            select.assert_not_called()
            self.assertTrue((self.root / "ambiguous.json").exists())
            self.assertFalse((self.root / "output.step").exists())
        self.source(plate())
        report = self.apply(text=far)
        self.assertEqual(report["spacingDatum"]["rowPositionMm"], 30)
        self.assert_shape(plate((-15, 15)))

    def test_secondary_spacing_action_cannot_be_swallowed_by_an_earlier_operation(self):
        text = "Extend the furthest surface in the +Z direction by 1 mm. Change the spacing to 30 mm."
        features = self.source(plate())
        with self.assertRaises(ValueError):
            plan(import_step(self.path), features, text)
        self.rejected(text=text)
        self.assertTrue((self.root / "ambiguous.json").exists())

    def test_fixed_coordinate_disambiguates_two_equal_pairs_and_preserves_the_decoys(self):
        decoys = Pos(0, -10, 0)*Cylinder(2.5, 10) + Pos(20, -10, 0)*Cylinder(2.5, 10)
        self.source(plate() - decoys)
        self.apply(text=REQUEST + " Keep the left hole fixed at X = −10 mm.")
        self.assert_shape(plate((-10,20)) - decoys)

    def test_midpoint_candidate_with_identical_spacing_and_volume_cannot_pass(self):
        from relocate_bore_pair import _candidate
        features = self.source(plate())
        original = sorted((f for f in features if f["kind"] == "bore"), key=lambda f:f["center"][0])

        def symmetric(source, before, after):
            replacements = [dict(f, center=[x,30,0]) for f,x in zip(original, (-15, 15))]
            return _candidate(source, original, replacements)

        with patch("relocate_bore_pair._candidate", side_effect=symmetric) as attempted:
            self.rejected(text=REQUEST + " Keep the left hole fixed at X=-10mm.")
        attempted.assert_called_once()
        self.assertFalse((self.root/"candidate.step").exists())
