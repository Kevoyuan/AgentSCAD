"""Unit tests for resizeBore with preserveEndChamfers=True."""
from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from build123d import Box, Cylinder, Plane, Solid, export_step, import_step
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.TopAbs import TopAbs_IN, TopAbs_OUT
from OCP.gp import gp_Pnt

sys.path.insert(0, str(Path(__file__).resolve().parent))
import edit  # noqa: E402


class ResizeBoreChamferTests(unittest.TestCase):
    def _build_chamfered_bore_block(self, radius=6.0, chamfer=1.0, height=20.0):
        block = Box(40.0, 40.0, height)
        bore = Cylinder(radius, height + 2.0)
        # Bottom chamfer at z = -height/2 -> -height/2 + chamfer
        c_bot = Solid.make_cone(
            radius + chamfer, radius, chamfer,
            Plane(origin=(0, 0, -height / 2.0), z_dir=(0, 0, 1)),
        )
        # Top chamfer at z = height/2 - chamfer -> height/2
        c_top = Solid.make_cone(
            radius, radius + chamfer, chamfer,
            Plane(origin=(0, 0, height / 2.0 - chamfer), z_dir=(0, 0, 1)),
        )
        return block.cut(bore).cut(c_bot).cut(c_top)

    def test_preserve_end_chamfers_widens_bore_and_both_chamfers(self):
        with TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / "source.step"
            export_step(self._build_chamfered_bore_block(), src)
            shape = import_step(src)
            bores = [f for f in edit.inspect_features(shape) if f["kind"] == "bore"]
            self.assertEqual(len(bores), 1)
            bore = bores[0]

            result, _region, report = edit.resize_bore(shape, bore, 14.0, preserve_end_chamfers=True)
            self.assertTrue(report["preserveEndChamfers"])
            self.assertEqual(len(report["endChamfers"]), 2)
            # Expected delta: cylinder pi*(7^2-6^2)*20? Note chamfered ends reduce cylinder length to 18:
            # 18 * 13 * pi + 2 * 14 * pi = 262 * pi
            expected_delta = -(18.0 * 13.0 * math.pi + 2.0 * 14.0 * math.pi)
            self.assertAlmostEqual(report["volumeDelta"], expected_delta, places=2)
            self.assertAlmostEqual(result.volume - shape.volume, expected_delta, places=2)

            out = tmp_path / "out.step"
            export_step(result, out)
            after = import_step(out)
            self.assertTrue(after.is_valid)
            self.assertEqual(len(after.solids()), 1)

            # Radial probe at chamfer mid-heights and bore middle: zero overhanging lip at R=6.8!
            clf = BRepClass3d_SolidClassifier(after.wrapped)
            for z, r_out_expected, r_in_expected in [
                (-9.5, 7.3, 7.7),
                (0.0, 6.8, 7.2),
                (9.5, 7.3, 7.7),
            ]:
                clf.Perform(gp_Pnt(r_out_expected, 0.0, z), 1e-4)
                self.assertEqual(clf.State(), TopAbs_OUT, f"Expected OUT at r={r_out_expected}, z={z}")
                clf.Perform(gp_Pnt(r_in_expected, 0.0, z), 1e-4)
                self.assertEqual(clf.State(), TopAbs_IN, f"Expected IN at r={r_in_expected}, z={z}")

            # Verify measured chamfers match target inner radius 7.0 and dr 1.0
            new_bore = dict(bore, diameter=14.0)
            after_chamfers = edit._coaxial_end_chamfers(after, new_bore)
            self.assertEqual(len(after_chamfers), 2)
            for ch in after_chamfers:
                self.assertAlmostEqual(ch["oldInnerRadiusMm"], 7.0, places=3)
                self.assertAlmostEqual(ch["radialDeltaMm"], 1.0, places=3)


if __name__ == "__main__":
    unittest.main()
