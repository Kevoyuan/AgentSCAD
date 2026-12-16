"""New, synthetic fixtures; no model, prompt, source hash, or benchmark IDs."""
import json
import tempfile
import unittest
from pathlib import Path

from build123d import Box, Cylinder, Pos, export_step, import_step
import edit


class AnnularSpanTests(unittest.TestCase):
    def part(self):
        body = Box(64, 18, 8)
        for x in (-19, 16):
            body = body + Pos(x, 0, 0) * Cylinder(6, 24)
            body = body - Pos(x, 0, 0) * Cylinder(2, 40)
        # One other smaller, unselected hole.
        return Pos(11, -7, 5) * (body - Pos(2, 0, 0) * Cylinder(1, 16))

    def op(self):
        return dict(kind="extendAnnularSpans", axis="Z", expectedCount=2,
                    expectedOuterDiameterMm=12, expectedInnerDiameterMm=4,
                    expectedSpanMm=24, targetSpanMm=31)

    def test_symmetric_batch_preserves_diameters_midpoint_and_neighbor(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            export_step(self.part(), source)
            plan = dict(version=1, sourceSha256=edit.sha256_file(source),
                        operation=self.op())
            (root / "edit-plan.json").write_text(json.dumps(plan))
            edit.edit(source, "", root)
            changed = import_step(root / "output.step")
            report = json.loads((root / "report.json").read_text())
            self.assertLess(report["outsideChangeMm3"], .001)
            self.assertEqual(len(report["measuredSpansMm"]), 2)
            for x in (-8, 27):
                for z in (-10.4, 20.4):
                    self.assertTrue(changed.is_inside((x + 3, -7, z)))
                    self.assertFalse(changed.is_inside((x + 1.8, -7, z)))
                    self.assertFalse(changed.is_inside((x + 6.1, -7, z)))
                for z in (-10.6, 20.6):
                    self.assertFalse(changed.is_inside((x + 3, -7, z)))
            self.assertFalse(changed.is_inside((13, -7, 5)))
            self.assertAlmostEqual(report["measuredVolumeDelta"], 448 * 3.141592653589793, places=4)

    def test_stale_dimensions_count_axis_and_shrink_refused(self):
        source = self.part()
        for key, wrong in (("expectedSpanMm", 16), ("expectedInnerDiameterMm", 6),
                           ("expectedOuterDiameterMm", 14), ("expectedCount", 1),
                           ("expectedCount", True), ("axis", "Y"), ("targetSpanMm", 22)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                edit.from_structured_plan(source, edit.cylinders(source), {**self.op(), key: wrong})

    def test_mismatched_openings_and_eccentric_hole_do_not_pair(self):
        ecc = Cylinder(10, 14) - Pos(1, 0, 0) * Cylinder(3, 18)
        stepped = Cylinder(10, 14) - Cylinder(3, 18) - Pos(0, 0, 5) * Cylinder(4, 8)
        for shape in (ecc, stepped):
            with self.assertRaises(ValueError):
                edit.from_structured_plan(shape, edit.cylinders(shape), {
                    **self.op(), "expectedCount": 1, "expectedSpanMm": 14,
                    "expectedOuterDiameterMm": 20, "expectedInnerDiameterMm": 6})
