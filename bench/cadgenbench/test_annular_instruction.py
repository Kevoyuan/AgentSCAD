"""Non-benchmark geometry and ordinary paraphrases for the STEP prose adapter."""
import unittest
from build123d import Box, Cylinder, Pos
import edit


class AnnularInstructionTests(unittest.TestCase):
    def part(self, second_bore=2):
        shape = Box(50, 20, 6)
        for x, bore in [(-14, 2), (14, second_bore)]:
            shape = shape + Pos(x, 0, 0) * Cylinder(5, 20)
            shape = shape - Pos(x, 0, 0) * Cylinder(bore, 32)
        return shape

    def test_symmetric_end_sweep_from_measured_profiles(self):
        shape = self.part()
        text = "Extend the length of two hollow bosses with an outer diameter of 10 mm from 20 mm to 28 mm by equal amounts at both ends along the Z axis."
        result, _, result_report = edit.plan(shape, edit.inspect_features(shape), text)
        self.assertAlmostEqual(result.bounding_box().size.Z, 28, places=4)
        self.assertEqual(len(result_report["annularSpans"]), 2)
        self.assertEqual(result_report["targetSpanMm"], 28)
        self.assertTrue(result.is_inside((-10, 0, 13.9)))
        self.assertFalse(result.is_inside((-14, 0, 13.9)))

    def test_missing_end_strategy_no_guess(self):
        shape = self.part()
        with self.assertRaises(ValueError):
            edit.plan(shape, edit.inspect_features(shape), "Increase the length of the bosses with 10 mm diameter from 20 mm to 28 mm.")

    def test_exact_cardinality_and_unique_geometric_family(self):
        shape = self.part()
        t = "Increase the length of one boss with 10 mm diameter from 20 mm to 28 mm symmetrically."
        with self.assertRaisesRegex(edit.AmbiguousTarget, "Expected 1"):
            edit.plan(shape, edit.inspect_features(shape), t)
        shape = self.part(second_bore=3)
        t = "Lengthen the bosses of diameter 10 mm from 20 mm to 28 mm symmetrically along their common axis."
        with self.assertRaisesRegex(edit.AmbiguousTarget, "inner diameters"):
            edit.plan(shape, edit.inspect_features(shape), t)

    def test_wrong_axis_and_manual_selectors_fail_closed(self):
        shape = self.part()
        t = "Increase the length of the bosses with 10 mm outer diameter from 20 mm to 28 mm symmetrically along the X axis."
        with self.assertRaisesRegex(edit.AmbiguousTarget, "found 0"):
            edit.plan(shape, edit.inspect_features(shape), t)
        with self.assertRaisesRegex(ValueError, "face selectors"):
            edit.plan(shape, edit.inspect_features(shape), t.replace("X axis", "Z axis"), selected=True)
