import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import MaterialMismatch, ProofInconclusive, verify_partitioned_roundtrip


class PartitionProofTest(unittest.TestCase):
    def part(self):
        base = Pos(0, 0, -2) * Box(40, 30, 4)
        taller = Pos(-8, 0, 4) * Cylinder(5, 8)
        shorter = Pos(8, 0, 2) * Cylinder(5, 4)
        bore = Pos(-8, 0, 0) * Cylinder(2, 20)
        return (base + taller + shorter) - bore

    def test_roundtrip_compares_both_target_and_unaffected_regions(self):
        expected = self.part()
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "part.step"
            export_step(expected, p)
            evidence = verify_partitioned_roundtrip(expected, import_step(p), "Z", [0, 4, 4 + 1e-12], lambda _: None)
        self.assertEqual(len(evidence["cells"]), 3)
        self.assertAlmostEqual(evidence["addedMm3"], 0)
        self.assertAlmostEqual(evidence["missingMm3"], 0)

    def test_wrong_cap_rejected(self):
        expected = self.part()
        surrogate = (Pos(0, 0, -2) * Box(40, 30, 4)
                     + Pos(-8, 0, 2) * Cylinder(5, 4)
                     + Pos(8, 0, 4) * Cylinder(5, 8)) - Pos(-8, 0, 0) * Cylinder(2, 20)
        with self.assertRaises((MaterialMismatch, ProofInconclusive)):
            verify_partitioned_roundtrip(expected, surrogate, "Z", [0, 4], lambda _: None)

    def test_filled_through_bore_rejected(self):
        expected = self.part()
        blocked = expected + Pos(-8, 0, 6) * Cylinder(2, 4)
        with self.assertRaises((MaterialMismatch, ProofInconclusive)):
            verify_partitioned_roundtrip(expected, blocked, "Z", [0, 4], lambda _: None)

    def test_equal_volume_changes_in_an_unaffected_cell_are_rejected(self):
        pocket = Pos(0, -7, -2) * Box(2, 2, 2)
        expected = self.part() - pocket
        edited = expected - Pos(0, 7, -2) * Box(2, 2, 2)
        edited += pocket
        self.assertAlmostEqual(expected.volume, edited.volume)
        self.assertEqual(tuple(expected.bounding_box().size), tuple(edited.bounding_box().size))
        with self.assertRaises(MaterialMismatch):
            verify_partitioned_roundtrip(expected, edited, "Z", [0, 4], lambda _: None)

    def test_invalid_difference_is_inconclusive_not_a_pass(self):
        expected = self.part()
        with patch("edit.strict_material_cut", side_effect=ProofInconclusive("invalid difference")):
            with self.assertRaises(ProofInconclusive):
                verify_partitioned_roundtrip(expected, expected, "Z", [0, 4], lambda _: None)
