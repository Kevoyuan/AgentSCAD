"""Round-trip tests for a slanted hollow wedge with parallel offset walls."""
import math
from pathlib import Path
import tempfile
import unittest

from build123d import (Axis, Cylinder, GeomType, Polygon, Pos, Rot, export_step,
                      extrude, fillet, import_step)
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.GeomAPI import GeomAPI_PointsToBSplineSurface, GeomAPI_ProjectPointOnSurf
from OCP.TColgp import TColgp_Array2OfPnt
from OCP.gp import gp_Pnt

if __package__:
    from . import shell_corner_blend as operator
else:
    import shell_corner_blend as operator


def _shell(radius):
    def wedge(inset, height):
        apex = -inset * math.sqrt(2)
        rear = -85 + inset
        profile = Polygon((apex, 0), (rear, apex-rear), (rear, rear-apex), align=None)
        solid = extrude(profile, amount=height, both=True)
        return fillet(solid.edges().filter_by(Axis.Z).sort_by(Axis.X)[-1], radius-inset)

    # Open one end of the cavity so the boundary is a single connected shell.
    return Rot(17, 0, 0) * (wedge(0, 25) - wedge(3, 24).translate((0, 0, 2)))


def _curved_shell(radius):
    def wedge(inset, height):
        offset = 120 / math.sqrt(2)
        disk = Cylinder(120-inset, height)
        lens = (Pos(-offset, offset, 0) * disk) & (Pos(-offset, -offset, 0) * disk)
        edge = lens.edges().filter_by(Axis.Z).sort_by(Axis.X)[-1]
        return fillet(edge, radius-inset)

    return wedge(0, 50) - Pos(0, 0, 2) * wedge(3, 48)


class ShellCornerBlendTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.source = self.folder / "source.step"
        self.op = {
            "kind": "resizeThinShellCornerBlend",
            "expectedOuterRadiusMm": 18,
            "targetOuterRadiusMm": 14,
            "regionBoxMm": [[-21, -25, -31], [1, 25, 31]],
        }

    def resize(self, old, new):
        export_step(_shell(old), self.source)
        shape = import_step(self.source)
        self.op.update(expectedOuterRadiusMm=old, targetOuterRadiusMm=new)
        report = operator.execute(self.source, shape, self.folder, {"operation": self.op}, lambda _: None)
        after = import_step(self.folder / "candidate.step")
        self.assertTrue(after.is_valid)
        self.assertEqual(len(after.solids()), 1)
        self.assertEqual(len(after.shells()), 1)
        radii = sorted(f.radius for f in after.faces().filter_by(GeomType.CYLINDER))
        self.assertEqual(len(radii), 2)
        self.assertAlmostEqual(radii[0], new-3, places=6)
        self.assertAlmostEqual(radii[1], new, places=6)
        self.assertAlmostEqual(report["shellThicknessMm"], 3, places=6)
        self.assertAlmostEqual(report["measuredOuterRadiusMm"], new, places=6)
        self.assertAlmostEqual(report["measuredInnerRadiusMm"], new-3, places=6)
        self.assertGreater(report["exteriorFacesPreserved"], 0)
        self.assertAlmostEqual(after.volume, _shell(new).volume, places=4)

    def test_protect_unrelated_cylinder_and_reject_scar(self):
        box, old, _, _ = operator._parameters({"operation": self.op})
        outer, inner, thickness = operator._select(_shell(old).wrapped, box, old, None)
        back = inner.radius - 0.35*thickness
        radius = thickness / 6
        center = inner.center + back * outer.outward
        boss = Pos(*center) * Rot(17, 0, 0) * Cylinder(radius, thickness)
        protected = list(operator._local_cylinders(boss.wrapped, box))
        self.assertEqual(len(protected), 1)

        def protect(distance):
            return operator._protect_back(distance, inner.radius, inner, outer.axis,
                                          outer.outward, protected)

        self.assertAlmostEqual(protect(back), back + radius + 0.05)
        self.assertEqual(protect(back - thickness), back - thickness)
        operator._verify_cylinders(protected, boss.wrapped, box)
        cutter = Pos(*inner.center) * Rot(17, 0, 0) * Cylinder(back, 2*thickness)
        with self.assertRaisesRegex(operator.ShellCornerBlendMismatch, "Non-target cylinder"):
            operator._verify_cylinders(protected, (boss - cutter).wrapped, box)

    def test_sharpen(self):
        self.resize(18, 14)

    def test_blunt(self):
        self.op["shellThicknessMm"] = 3
        self.resize(14, 18)

    def test_curved_walls(self):
        for old, new in ((18, 14), (14, 18)):
            with self.subTest(old=old):
                export_step(_curved_shell(old), self.source)
                self.op.update(expectedOuterRadiusMm=old, targetOuterRadiusMm=new,
                               regionBoxMm=[[-32, -32, -32], [1, 32, 32]])
                operator.execute(self.source, import_step(self.source), self.folder,
                                 {"operation": self.op}, lambda _: None)
                after = import_step(self.folder / "candidate.step")
                self.assertTrue(after.is_valid)
                radii = sorted(f.radius for f in after.faces().filter_by(GeomType.CYLINDER))
                for actual, expected in zip(radii, [new-3, new, 117, 117, 120, 120], strict=True):
                    self.assertAlmostEqual(actual, expected, places=6)
                self.assertAlmostEqual(after.volume, _curved_shell(new).volume, delta=0.05)

    def test_truncated_bspline_inner_offset(self):
        thickness = 3.0

        def outer_pt(u, v):
            return (u, v, 0.015 * u * u - 0.008 * v * v + 0.004 * u * v)

        def inner_pt(u, v):
            du_dz = 0.03 * u + 0.004 * v
            dv_dz = -0.016 * v + 0.004 * u
            nx, ny, nz = -du_dz, -dv_dz, 1.0
            norm = math.sqrt(nx * nx + ny * ny + nz * nz)
            ox, oy, oz = outer_pt(u, v)
            return (ox - thickness * nx / norm, oy - thickness * ny / norm, oz - thickness * nz / norm)

        def make_face(fn, us, vs):
            arr = TColgp_Array2OfPnt(1, len(us), 1, len(vs))
            for i, u in enumerate(us, 1):
                for j, v in enumerate(vs, 1):
                    arr.SetValue(i, j, gp_Pnt(*fn(u, v)))
            surf = GeomAPI_PointsToBSplineSurface(arr, 3, 8).Surface()
            return BRepBuilderAPI_MakeFace(surf, 1e-6).Face()

        full_us = [float(i) for i in range(-40, 41, 8)]
        full_vs = [float(j) for j in range(-40, 41, 8)]
        trunc_us = [float(i) for i in range(-40, 5, 4)]
        trunc_vs = [float(j) for j in range(-40, 41, 8)]
        outer_face = make_face(outer_pt, full_us, full_vs)
        inner_face = make_face(inner_pt, trunc_us, trunc_vs)
        probes = [list(inner_pt(u, v)) for u in (20.0, 30.0) for v in (-10.0, 0.0, 10.0)]
        samples = [list(inner_pt(u, v)) for u in (-10.0, -2.0, 4.0) for v in (-10.0, 0.0, 10.0)]
        extended = operator._ensure_extended_surface(
            outer_face, inner_face, thickness, probes, sample_pts=samples
        )
        for p in probes:
            proj = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), extended)
            self.assertGreater(proj.NbPoints(), 0)
            self.assertLess(proj.LowerDistance(), 0.01)

    def test_invalid_parameters(self):
        for changes in (dict(targetOuterRadiusMm=18), dict(targetOuterRadiusMm=3, shellThicknessMm=3),
                        dict(shellThicknessMm=True), dict(expectedOuterRadiusMm=math.nan),
                        dict(regionBoxMm=[[1, 0, 0], [0, 1, 1]])):
            with self.subTest(changes=changes), self.assertRaises(operator.ShellCornerBlendError):
                operator.execute(None, None, self.folder, {"operation": self.op | changes}, lambda _: None)


if __name__ == "__main__":
    unittest.main()
