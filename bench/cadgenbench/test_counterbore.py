import json
import math
import tempfile
import unittest
from pathlib import Path
from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
import edit


class CounterboreTests(unittest.TestCase):
    def exercise(self, angle, depth, **changes):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / 'input.step'
            part = Box(36, 24, 16) - Cylinder(3, 24) - Pos(0, 0, 7) * Cylinder(6, 6)
            export_step(Pos(9, -4, 3) * Rot(angle, 0, 0) * part, source)
            shape = import_step(source)
            pairs = edit.counterbores(edit.inspect_features(shape))
            self.assertEqual(len(pairs), 1)
            op = dict(pairs[0], kind='setCounterboreDepth', targetDepthMm=depth)
            op.update(changes)
            plan = dict(version=1, sourceSha256=edit.sha256_file(source), operation=op)
            (root / 'edit-plan.json').write_text(json.dumps(plan))
            if changes or depth >= 16:
                with self.assertRaises(ValueError):
                    edit.edit(source, '', root)
                self.assertFalse((root / 'output.step').exists())
                return
            edit.edit(source, '', root)
            out = import_step(root / 'output.step')
            report = json.loads((root / 'report.json').read_text())
            self.assertAlmostEqual(report['measured'], depth, places=5)
            self.assertLess(report['outsideChangeMm3'], .001)
            self.assertAlmostEqual(out.volume - shape.volume, math.pi * 27 * (4 - depth), places=4)
            for x, z, inside in [(4.5, 8-depth-.25, True), (4.5, 8-depth+.25, False),
                                 (2, 0, False), (7, 0, True)]:
                point = Pos(9, -4, 3) * Rot(angle, 0, 0) * Pos(x, 0, z)
                self.assertEqual(out.is_inside(point.position), inside)

    def test_deepen_and_shallow_off_origin_in_both_directions(self):
        for angle, depth in [(0, 7), (90, 2), (180, 6), (-90, 3)]:
            with self.subTest(angle=angle):
                self.exercise(angle, depth)

    def test_stale_measurement_wrong_direction_breakthrough(self):
        for depth, change in [(5, dict(expectedDepthMm=2)), (5, dict(direction=-1)),
                              (5, dict(expectedPilotDiameterMm=8)), (16, {})]:
            with self.subTest(change=change):
                self.exercise(0, depth, **change)

    def test_blind_pilot_floor_preserved_and_stale_hash_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / 'input.step'
            part = Box(40, 35, 20) - Pos(0, 0, 4) * Cylinder(3, 16) - Pos(0, 0, 9) * Cylinder(6, 6)
            export_step(part, source)
            pairs = edit.counterbores(edit.inspect_features(import_step(source)))
            self.assertEqual(len(pairs), 1)
            op = dict(pairs[0], kind='setCounterboreDepth', targetDepthMm=7)
            plan = dict(version=1, sourceSha256="0" * 64, operation=op)
            path = root / 'edit-plan.json'
            path.write_text(json.dumps(plan))
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                edit.edit(source, '', root)
            self.assertFalse((root / 'output.step').exists())
            plan['sourceSha256'] = edit.sha256_file(source)
            path.write_text(json.dumps(plan))
            edit.edit(source, '', root)
            after = import_step(root / 'output.step')
            self.assertFalse(after.is_inside((0, 0, -3.9)))
            self.assertTrue(after.is_inside((0, 0, -4.1)))
            self.assertTrue(after.is_inside((4, 0, 2.9)))
            self.assertFalse(after.is_inside((4, 0, 3.1)))

    def test_separate_coaxial_blind_holes_are_not_a_counterbore(self):
        part = Box(36, 24, 16) - Pos(0, 0, -7) * Cylinder(3, 6) - Pos(0, 0, 7) * Cylinder(6, 6)
        self.assertEqual(edit.counterbores(edit.inspect_features(part)), [])
