"""Synthetic STEP readback checks for the partition fallback."""

import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step, import_step

import edit


class PartitionLocalProofTests(unittest.TestCase):
    def setUp(self):
        self.source = Box(30, 30, 20)
        self.sweep = Pos(0, 0, 12) * Box(4, 4, 4)
        self.reference = self.source.fuse(self.sweep)
        self.marks = []

    @staticmethod
    def readback(shape):
        with tempfile.NamedTemporaryFile(suffix=".step") as temp:
            export_step(shape, temp.name)
            return import_step(temp.name)

    def verify(self, candidate):
        return edit._verify_partition_local_box_fallback(
            self.source, self.reference, candidate, [self.sweep], self.marks.append,
        )

    def test_roundtrip(self):
        proof = self.verify(self.readback(self.reference))
        self.assertEqual(proof["verification"], "intended-sweep-and-local-box-noop-roundtrip")
        self.assertEqual(proof["addedMm3"], 0)
        self.assertEqual(proof["missingMm3"], 0)
        self.assertEqual(proof["cells"][0]["missingSweepMm3"], 0)
        self.assertGreater(proof["unchangedExteriorFaces"], 0)
        self.assertGreater(proof["roundtripExteriorFaces"], 0)

    def test_overlapping_boxes_keep_separate_sweeps(self):
        other = Pos(5, 0, 0) * self.sweep
        reference = self.reference.fuse(other)
        proof = edit._verify_partition_local_box_fallback(
            self.source, reference, self.readback(reference), [self.sweep, other], self.marks.append,
        )
        self.assertEqual(self.marks, ["readback_local_box_1", "readback_local_box_2"])
        first, second = proof["cells"]
        self.assertNotEqual(first["boxMm"], second["boxMm"])

    def test_changed_exterior(self):
        candidate = self.reference.cut(Pos(10, 0, 0) * Cylinder(1, 24))
        with self.assertRaisesRegex(edit.MaterialMismatch, "STEP readback.*exterior"):
            self.verify(candidate)

    def test_missing_sweep(self):
        with self.assertRaisesRegex(edit.MaterialMismatch, "Local readback box"):
            self.verify(self.source)

    def test_mass_drift(self):
        candidate = self.readback(self.reference)
        mass = edit.material_mass

        def drift(shape):
            return mass(shape) + (1.0 if shape is candidate else 0.0)

        with patch.object(edit, "material_mass", side_effect=drift):
            with self.assertRaisesRegex(edit.MaterialMismatch, "mass balance"):
                self.verify(candidate)


if __name__ == "__main__":
    unittest.main()
