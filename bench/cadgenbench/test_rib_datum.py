"""A side pair is a suggestion, not a feature identity or a datum choice."""
import json
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Pos, Rot, export_step
import edit


class RibDatumTests(unittest.TestCase):
    def part(self):
        shape = Box(50, 20, 3)
        for x in (-13, 13):
            shape += Pos(x, 0, -5.5) * Box(15, 4, 8)
        return Pos(41, 12, 8) * shape

    def request(self, shape, instruction):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "input.step"
            export_step(shape, source)
            with self.assertRaises(edit.AmbiguousTarget):
                edit.edit(source, instruction, path)
            self.assertFalse((path / "output.step").exists())
            return json.loads((path / "ambiguous.json").read_text())

    def test_two_translated_ribs_no_cross_pair_or_default_side(self):
        result = self.request(self.part(), "Increase the thickness of the bottom ribs from 4 mm to 7 mm.")
        self.assertIn("midplane", result["conflicts"][0])
        self.assertEqual(len(result["candidates"]), 2)
        for c in result["candidates"]:
            self.assertEqual(c["axis"], "Y")
            self.assertEqual(c["kind"], "sampledOpposedPlanes")
            self.assertAlmostEqual(c["materialChordMm"], 4)
            self.assertAlmostEqual(c["targetThicknessMm"], 7)
            self.assertAlmostEqual(c["minusFace"]["centerMm"][0], c["plusFace"]["centerMm"][0])
            self.assertNotIn("operation", c)

    def test_rotated_axes_and_redundant_delta(self):
        result = self.request(Rot(Z=90) * self.part(),
                              "Increase the thickness of the rectangular ribs by 3 mm each, from 4 mm to 7 mm thick.")
        self.assertEqual([x["axis"] for x in result["candidates"]], ["X", "X"])

    def test_void_interrupts_chord(self):
        part = Box(30, 4, 10) - Box(6, 2, 6)
        result = self.request(part, "Thicken the rib from 4mm to 7mm.")
        self.assertEqual(result["candidates"], [])

    def test_no_nominal_thickness_does_not_invent_targets(self):
        result = self.request(self.part(), "Increase the thickness of the vertical triangular rib sections by 2 mm each.")
        self.assertIn("original thickness", result["conflicts"][0])
        self.assertEqual(result["candidates"], [])

    def test_inconsistent_numbers_must_not_generate_plan(self):
        with self.assertRaisesRegex(ValueError, "inconsistent"):
            edit.plan(self.part(), [], "Thicken the ribs by 2mm each, from 4mm to 7mm.")

    def test_no_implicit_hole_selection(self):
        with self.assertRaisesRegex(ValueError, "measured"):
            edit.plan(self.part(), [], "Thicken the ribs from 4mm to 7mm.", selected=True)
