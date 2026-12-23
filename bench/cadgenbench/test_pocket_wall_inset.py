"""Synthetic blind pocket inset and STEP readback tests."""
import math
from pathlib import Path
import tempfile
import unittest

from build123d import (Axis, Box, GeomType, Polygon, Pos, Rot, export_step, extrude, fillet,
                      import_step)

if __package__:
    from . import pocket_wall_inset as operator
else:
    import pocket_wall_inset as operator


class PocketWallInsetTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.source = self.folder / "source.step"
        self.op = dict(kind="insetBlindPocketWalls", axis="Z", mouthPlaneMm=15,
                       mouthNormalDirection=1, sampleSliceMm=5, insetMm=3,
                       pocketRegionBoxesMm=[[[-23, -18, -9], [23, 18, 16]]])

    def execute(self, shape):
        export_step(shape, self.source)
        report = operator.execute(self.source, import_step(self.source), self.folder,
                                  {"operation": self.op}, lambda stage: None)
        result = import_step(self.folder / "candidate.step")
        self.assertTrue(result.is_valid)
        self.assertEqual((len(result.solids()), len(result.shells())), (1, 1))
        self.assertGreater(report["exteriorFacesPreserved"], 0)
        self.assertGreater(report["measuredVolumeDelta"], 0)
        for pocket in report["pockets"]:
            self.assertAlmostEqual(pocket["targetAreaMm2"], pocket["measuredAreaMm2"], places=5)
        return report, result

    def test_rounded_trapezoid(self):
        profile = Polygon((-20, -15), (20, -15), (14, 15), (-14, 15))
        tool = Pos(0, 0, -5) * extrude(profile, 25)
        tool = fillet(tool.edges().filter_by(Axis.Z), 7)
        block = Box(80, 70, 30) - tool
        for z, radius in ((15, 1), (-5, 2)):
            rim = [e for e in block.edges() if abs(e.center().Z - z) < 1e-6
                   and abs(e.center().X) < 23 and abs(e.center().Y) < 18]
            block = fillet(rim, radius)
        self.op.update(mouthFilletRadiusMm=1, floorFilletRadiusMm=2)
        report, result = self.execute(block)
        self.assertTrue(report["mouthFilletApplied"])
        self.assertTrue(report["floorFilletApplied"])
        radii = [f.radius for f in result.faces() if f.geom_type == GeomType.CYLINDER]
        for radius in (1, 2, 4):
            self.assertEqual(sum(abs(r - radius) < 1e-6 for r in radii), 4)
        # The parallel curve area formula applies until a corner collapses.
        perimeter = sum(e.length for e in tool.faces().sort_by(Axis.Z)[0].edges())
        area = tool.faces().sort_by(Axis.Z)[0].area
        self.assertAlmostEqual(report["pockets"][0]["measuredAreaMm2"],
                               area - 3 * perimeter + 9 * math.pi, places=5)

    def test_two_pockets_sloped_floor(self):
        left = Pos(-23, 0, 8) * Box(28, 32, 26)
        right = Pos(23, 0, 8) * Box(28, 32, 36)
        slope = Pos(23, 0, -4) * Rot(0, 10, 0) * Pos(0, 0, 25) * Box(60, 60, 50)
        block = Box(100, 60, 30) - left - (right & slope)
        self.op["pocketRegionBoxesMm"] = [[[x-16, -18, -10], [x+16, 18, 16]]
                                          for x in (-23, 23)]
        report, result = self.execute(block)
        self.assertEqual(report["pocketCount"], 2)
        for pocket in report["pockets"]:
            self.assertAlmostEqual(pocket["measuredAreaMm2"], 22 * 26, places=5)
        angle = math.radians(10)
        roofs = [f for f in result.faces() if abs(f.normal_at().Z - math.cos(angle)) < 1e-6]
        self.assertEqual(len(roofs), 1)
        self.assertAlmostEqual(roofs[0].center().Z, -4, places=5)
        self.assertAlmostEqual(roofs[0].area, 22 * 26 / math.cos(angle), places=5)

    def test_concave_negative_x_and_fillet_fallback(self):
        # The centroid of this U lies in the solid between its arms.
        profile = Polygon((-20, -15), (20, -15), (20, 15), (10, 15),
                          (10, -5), (-10, -5), (-10, 15), (-20, 15))
        block = Box(80, 70, 30) - Pos(0, 0, -5) * extrude(profile, 25)
        self.op.update(axis="X", mouthPlaneMm=-15, mouthNormalDirection=-1,
                       sampleSliceMm=-5, floorFilletRadiusMm=100,
                       pocketRegionBoxesMm=[[[-16, -18, -23], [7, 18, 23]]])
        report, _ = self.execute(Rot(0, -90, 0) * block)
        self.assertEqual(report["floorFilletResults"], [False])
        # Two reentrant corners retain quarter circles of radius 3.
        self.assertAlmostEqual(report["pockets"][0]["measuredAreaMm2"],
                               34 * 24 - 26 * 20 + 2 * (9 - 9 * math.pi / 4), places=5)

    def test_invalid_requests(self):
        block = Box(80, 70, 30) - Pos(0, 0, 8) * Box(26, 26, 26)
        for inset, boxes in ((-1, self.op["pocketRegionBoxesMm"]),
                             (3, [[[21, 21, -6], [30, 30, 16]]]),
                             (3, self.op["pocketRegionBoxesMm"] * 2)):
            self.op.update(insetMm=inset, pocketRegionBoxesMm=boxes)
            with self.subTest(inset=inset, boxes=boxes), self.assertRaises(operator.PocketWallInsetError):
                self.execute(block)


if __name__ == "__main__":
    unittest.main()
