"""Tests for general analytic corner blend resize operator (resizeCornerBlend)."""
import json
import math
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Pos, export_step, fillet, import_step
from blend_resize import BlendResizeError
from edit import edit, sha256_file


class BlendResizeTest(unittest.TestCase):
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

    def _l_bracket_concave(self, r=10.0, h=20.0):
        # L-bracket with inner corner at (0, 0); arms span X=[0,60], Y=[0,60].
        arm_x = Pos(20, -10, 0) * Box(80, 20, h)
        arm_y = Pos(-10, 20, 0) * Box(20, 80, h)
        raw = arm_x.fuse(arm_y).solids()[0]
        inner_edge = next(
            e for e in raw.edges()
            if abs(e.center().X) < 1e-4 and abs(e.center().Y) < 1e-4 and e.length > h - 1
        )
        return fillet([inner_edge], r).solids()[0]

    def test_concave_fillet_grow_10_to_25(self):
        solid = self._l_bracket_concave(r=10.0, h=20.0)
        w1 = next(
            f for f in solid.faces()
            if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().Y > 0.99 and abs(f.center().Y) < 1e-3
        )
        w2 = next(
            f for f in solid.faces()
            if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().X > 0.99 and abs(f.center().X) < 1e-3
        )
        rep, out = self._run(solid, {
            "kind": "resizeCornerBlend",
            "axis": "Z",
            "blendType": "concave",
            "expectedCenterMm": [10.0, 10.0, 0.0],
            "expectedRadiusMm": 10.0,
            "targetRadiusMm": 25.0,
            "wall1CenterMm": [w1.center().X, w1.center().Y, w1.center().Z],
            "wall1Normal": [0.0, 1.0, 0.0],
            "wall2CenterMm": [w2.center().X, w2.center().Y, w2.center().Z],
            "wall2Normal": [1.0, 0.0, 0.0],
            "spanMm": [-10.0, 10.0],
        })
        expected_dv = (25.0**2 - 10.0**2) * (1.0 - math.pi / 4.0) * 20.0
        self.assertAlmostEqual(rep["measuredRadiusMm"], 25.0, places=4)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], expected_dv, places=2)
        self.assertLessEqual(rep["removedMm3"], 0.001)
        self.assertLessEqual(rep["outsideChangeMm3"], 0.001)
        self.assertTrue(out.is_valid)

    def test_convex_fillet_grow_5_to_15(self):
        raw = Box(60, 60, 20).solids()[0]
        edge = next(
            e for e in raw.edges()
            if abs(e.center().X - 30.0) < 1e-3 and abs(e.center().Y - 30.0) < 1e-3
        )
        solid = fillet([edge], 5.0).solids()[0]
        w1 = next(
            f for f in solid.faces()
            if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().X > 0.99 and abs(f.center().X - 30.0) < 1e-3
        )
        w2 = next(
            f for f in solid.faces()
            if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().Y > 0.99 and abs(f.center().Y - 30.0) < 1e-3
        )
        rep, out = self._run(solid, {
            "kind": "resizeCornerBlend",
            "axis": "Z",
            "blendType": "convex",
            "expectedCenterMm": [25.0, 25.0, 0.0],
            "expectedRadiusMm": 5.0,
            "targetRadiusMm": 15.0,
            "wall1CenterMm": [w1.center().X, w1.center().Y, w1.center().Z],
            "wall1Normal": [1.0, 0.0, 0.0],
            "wall2CenterMm": [w2.center().X, w2.center().Y, w2.center().Z],
            "wall2Normal": [0.0, 1.0, 0.0],
            "spanMm": [-10.0, 10.0],
        })
        expected_dv = -(15.0**2 - 5.0**2) * (1.0 - math.pi / 4.0) * 20.0
        self.assertAlmostEqual(rep["measuredRadiusMm"], 15.0, places=4)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], expected_dv, places=2)
        self.assertLessEqual(rep["addedMm3"], 0.001)
        self.assertLessEqual(rep["outsideChangeMm3"], 0.001)
        self.assertTrue(out.is_valid)

    def test_oversized_radius_and_wrong_expected_radius_rejected(self):
        solid = self._l_bracket_concave(r=10.0, h=20.0)
        w1 = next(
            f for f in solid.faces()
            if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().Y > 0.99 and abs(f.center().Y) < 1e-3
        )
        w2 = next(
            f for f in solid.faces()
            if str(f.geom_type) == "GeomType.PLANE" and f.normal_at().X > 0.99 and abs(f.center().X) < 1e-3
        )
        base_op = {
            "kind": "resizeCornerBlend",
            "axis": "Z",
            "blendType": "concave",
            "expectedCenterMm": [10.0, 10.0, 0.0],
            "expectedRadiusMm": 10.0,
            "targetRadiusMm": 90.0,  # tangent point lies far off 60 mm arm
            "wall1CenterMm": [w1.center().X, w1.center().Y, w1.center().Z],
            "wall1Normal": [0.0, 1.0, 0.0],
            "wall2CenterMm": [w2.center().X, w2.center().Y, w2.center().Z],
            "wall2Normal": [1.0, 0.0, 0.0],
            "spanMm": [-10.0, 10.0],
        }
        with self.assertRaises(BlendResizeError):
            self._run(solid, base_op)
        with self.assertRaises(BlendResizeError):
            self._run(solid, {**base_op, "expectedRadiusMm": 12.0, "targetRadiusMm": 20.0})


if __name__ == "__main__":
    unittest.main()
