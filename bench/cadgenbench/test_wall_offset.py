"""Tests for general planar wall offset operator (offsetPlanarWalls)."""
import json
import math
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
from edit import edit, sha256_file
from wall_offset import WallOffsetError


class WallOffsetTest(unittest.TestCase):
    def _run(self, solid, op):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "in.step"
            export_step(solid, src)
            (root / "edit-plan.json").write_text(json.dumps({
                "version": 1, "sourceSha256": sha256_file(src), "operation": op,
            }))
            edit(src, "", root)
            return json.loads((root / "report.json").read_text()), import_step(root / "output.step")

    def _collar_with_three_ribs(self):
        # Circular collar (R=20) with top flange (R=45) and 3 radial ribs (width=6).
        flange = Pos(0, 0, 12) * Cylinder(45, 4)
        collar = Pos(0, 0, 0) * Cylinder(20, 24)
        ribs = []
        for ang in (0, 120, 240):
            rib = Pos(0, 28, 3) * Box(6, 22, 16)
            ribs.append(Rot(0, 0, ang) * rib)
        fused = flange.fuse(collar, *ribs)
        self.assertEqual(len(fused.solids()), 1)
        return fused.solids()[0]

    def test_positive_offset_on_three_radial_ribs_with_curved_backing(self):
        solid = self._collar_with_three_ribs()
        # Find the 6 vertical planar side faces of the 3 radial ribs.
        walls = []
        for f in solid.faces():
            if str(f.geom_type) != "GeomType.PLANE":
                continue
            n = f.normal_at()
            c = f.center()
            if abs(n.Z) < 1e-3 and 100 < f.area < 400 and math.hypot(c.X, c.Y) < 35:
                dx, dy = -c.X, -c.Y
                d = dx * n.X + dy * n.Y
                bx, by = dx - d * n.X, dy - d * n.Y
                bl = math.hypot(bx, by)
                walls.append({
                    "expectedCenterMm": [c.X, c.Y, c.Z],
                    "expectedNormal": [n.X, n.Y, n.Z],
                    "expectedAreaMm2": f.area,
                    "offsetMm": 3.0,
                    "curvedNeighborBackingMm": 3.0,
                    "backingDirection": [bx / bl, by / bl, 0.0],
                })
        self.assertEqual(len(walls), 6)
        rep, out = self._run(solid, {"kind": "offsetPlanarWalls", "walls": walls})
        self.assertEqual(rep["wallCount"], 6)
        self.assertLessEqual(rep["removedMm3"], 0.001)
        self.assertLessEqual(rep["outsideChangeMm3"], 0.001)
        self.assertTrue(out.is_valid)
        self.assertEqual(len(out.solids()), 1)
        # Check thickened rib point near the curved collar boundary is strictly inside (no seam gap).
        self.assertTrue(out.is_inside((5.0, 20.0, 3.0)))

    def test_negative_offset_on_boss_wall(self):
        solid = (Box(40, 30, 10) + Pos(0, 0, 10) * Box(20, 16, 10)).solids()[0]
        target = next(
            f for f in solid.faces()
            if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().X > 0.99 and abs(f.center().X - 10.0) < 1e-3
        )
        c, n = target.center(), target.normal_at()
        rep, out = self._run(solid, {
            "kind": "offsetPlanarWalls",
            "walls": [{
                "expectedCenterMm": [c.X, c.Y, c.Z],
                "expectedNormal": [n.X, n.Y, n.Z],
                "expectedAreaMm2": target.area,
                "offsetMm": -2.0,
            }],
        })
        self.assertLessEqual(rep["addedMm3"], 0.001)
        self.assertLessEqual(rep["outsideChangeMm3"], 0.001)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], -2.0 * target.area, places=3)
        self.assertTrue(out.is_valid)

    def test_mismatched_area_and_mixed_signs_rejected(self):
        solid = Box(20, 20, 10).solids()[0]
        fx = next(f for f in solid.faces() if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().X > 0.99)
        fn = next(f for f in solid.faces() if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().X < -0.99)
        with self.assertRaises(WallOffsetError):
            self._run(solid, {
                "kind": "offsetPlanarWalls",
                "walls": [{
                    "expectedCenterMm": [fx.center().X, fx.center().Y, fx.center().Z],
                    "expectedNormal": [1.0, 0.0, 0.0],
                    "expectedAreaMm2": fx.area + 50.0,
                    "offsetMm": 2.0,
                }],
            })
        with self.assertRaises(WallOffsetError):
            self._run(solid, {
                "kind": "offsetPlanarWalls",
                "walls": [
                    {
                        "expectedCenterMm": [fx.center().X, fx.center().Y, fx.center().Z],
                        "expectedNormal": [1.0, 0.0, 0.0],
                        "expectedAreaMm2": fx.area,
                        "offsetMm": 2.0,
                    },
                    {
                        "expectedCenterMm": [fn.center().X, fn.center().Y, fn.center().Z],
                        "expectedNormal": [-1.0, 0.0, 0.0],
                        "expectedAreaMm2": fn.area,
                        "offsetMm": -2.0,
                    },
                ],
            })


if __name__ == "__main__":
    unittest.main()
