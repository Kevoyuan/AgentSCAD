"""Measured reference-plane growth must not follow an opposite lip or guess on ties."""
import json
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Cylinder, GeomType, Pos, export_step, fillet, import_step
from edit import AmbiguousTarget, edit, from_structured_plan, inspect_features


REQUEST = ("Lengthen the only boss with no fillet at its mounting face "
           "until it is flush with the nearest other mounting hole.")


class RelativeOpeningTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def construct(self, *, ties=False, rounded=False, lower_datum=False):
        z_top = 4 if lower_datum else 10
        ys = [-8, 8] if ties else [-8]
        shape = Box(50, 40, 4) + Pos(-13, 0, 4) * Cylinder(4, 4)
        for y in ys:
            shape += Pos(10, y, (z_top + 2) / 2) * Box(8, 8, z_top - 2)
        shape -= Pos(-13, 0, 1) * Cylinder(2, 20)
        for y in ys:
            shape -= Pos(10, y, 2) * Cylinder(2, 25)
        if rounded:
            top = [e for e in shape.edges().filter_by(GeomType.CIRCLE)
                   if abs(e.radius - 4) < 1e-4 and abs(e.arc_center.Z - 6) < 1e-4]
            shape = fillet(top, 0.5)
        path = self.root / "source.step"
        export_step(shape, path)
        return path

    def test_raw_uses_same_facing_bore_plane_and_shared_executor(self):
        path = self.construct()
        edit(path, REQUEST, self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["instructionOperation"]["kind"], "extendAnnularCapToOpening")
        self.assertEqual(report["instructionOperation"]["referenceCenterMm"], [10, -8, 10])
        self.assertEqual(report["inspectionDatum"]["capCenterMm"], [-13, 0, 6])
        self.assertAlmostEqual(report["measured"], 10)
        self.assertEqual(report["outsideChangeMm3"], 0)
        self.assertTrue(import_step(self.root / "output.step").is_valid)

    def test_below_target_is_not_a_valid_extension(self):
        s = import_step(self.construct(lower_datum=True))
        with self.assertRaisesRegex(ValueError, "ahead"):
            from_structured_plan(s, inspect_features(s), {
                "kind": "extendAnnularCapToOpening", "axis": "Z", "direction": 1,
                "capCenterMm": [-13, 0, 6], "outwardDiameterMm": 8, "boreDiameterMm": 4,
                "referenceCenterMm": [10, -8, 4], "referenceDiameterMm": 4,
            })
        self.assertFalse((self.root / "output.step").exists())

    def test_two_equal_reference_distances_clarify_not_guess(self):
        path = self.construct(ties=True)
        with self.assertRaisesRegex(AmbiguousTarget, "tied"):
            edit(path, REQUEST, self.root)
        detail = json.loads((self.root / "ambiguous.json").read_text())
        self.assertEqual(len(detail["candidates"]), 2)
        self.assertFalse((self.root / "output.step").exists())

    def test_rounded_outer_rim_is_not_an_unfilleted_mount_face(self):
        path = self.construct(rounded=True)
        with self.assertRaisesRegex(AmbiguousTarget, "sharp"):
            edit(path, REQUEST, self.root)
        self.assertFalse((self.root / "output.step").exists())
