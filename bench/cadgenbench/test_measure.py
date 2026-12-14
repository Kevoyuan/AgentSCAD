import unittest

import trimesh
from measure import constraints, projection, through_holes


class DrawingTest(unittest.TestCase):
    def test_annulus(self):
        mesh = trimesh.creation.annulus(r_min=6, r_max=20, height=8, sections=64)
        holes = through_holes(*projection(mesh, "xy"))
        self.assertEqual(len(holes), 1)
        self.assertAlmostEqual(holes[0]["diameter"], 12, delta=0.15)
        self.assertEqual(holes[0]["center"], [0, 0])
        self.assertEqual(through_holes(*projection(mesh, "xz")), [])

    def test_callout_binding(self):
        spec = {
            "units": "mm",
            "features": [{"callout": "4X 12 THRU, Ø61 PCD, Ø28 THRU"}],
        }
        holes = [
            {"diameter": 12, "count": 4},
            {"diameter": 61, "count": 1},
            {"diameter": 28, "count": 1},
        ]
        self.assertEqual(
            constraints(spec, {"holes": holes})["holes"], [holes[0], holes[2]]
        )


if __name__ == "__main__":
    unittest.main()
