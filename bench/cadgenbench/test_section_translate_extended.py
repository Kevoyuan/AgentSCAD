"""Synthetic geometry and STEP verification tests for region-scoped edits."""
import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Axis, Box, Cylinder, Pos, Rot, fillet, import_step
from OCP.gp import gp_Pnt

from bench.cadgenbench import section_translate as st


class ExtendedSectionTranslateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.output = self.folder / "candidate.step"

    def run_edit(self, solid, **options):
        op = dict(kind="sliceAndTranslateSection", axis="Z", cutPlaneMm=0,
                  deltaMm=10.0, anchor="upper")
        op.update(options)
        report = st.execute(None, solid, self.folder, {"operation": op}, lambda _: None)
        after = import_step(self.output)
        self.assertTrue(after.is_valid)
        self.assertEqual(len(after.solids()), 1)
        self.assertEqual(len(after.shells()), 1)
        return report, after

    def test_oriented_rounded_block(self):
        c, s = math.cos(math.pi / 3), math.sin(math.pi / 3)
        origin = (3, -2, 1)
        region = dict(originMm=origin, xAxis=[2*c, 2*s, 0],
                      yAxis=[c - 3*s, s + 3*c, 0],
                      minLocalMm=[-10, -5, -12], maxLocalMm=[10, 5, 9])
        transform = st._region_transform(region)
        for point, direction in zip(((1, 0, 0), (0, 1, 0), (0, 0, 1)),
                                    ((c, s, 0), (-s, c, 0), (0, 0, 1))):
            actual = gp_Pnt(*point).Transformed(transform).Coord()
            for value, start, step in zip(actual, origin, direction):
                self.assertAlmostEqual(value, start + step, places=12)

        plate = Pos(0, 0, 12) * Box(50, 40, 4)
        block = Box(20, 10, 20)
        block = fillet(block.edges().filter_by(Axis.Z), 2)
        solid = plate + Pos(3, -2, 0) * Rot(Z=60) * block
        report, after = self.run_edit(solid, orientedRegionMm=region)
        self.assertEqual(report["orientedRegionMm"], region)
        expected = (20 * 10 - (4 - math.pi) * 2**2) * 10
        self.assertAlmostEqual(after.volume - solid.volume, expected, places=5)
        self.assertAlmostEqual(after.bounding_box().min.Z, -20, places=5)
        self.assertAlmostEqual((after & plate).volume, plate.volume, places=5)
        self.assertAlmostEqual(after.bounding_box().max.Z, 14, places=5)

    def test_symmetric_ribs_with_parent_overlap(self):
        plate = Pos(0, 0, -2) * Box(40, 60, 4)
        boss = Pos(0, 0, 6) * Cylinder(7, 12)
        solid = plate + boss
        boxes = []
        for y in (-16, 16):
            solid += Pos(0, y, 4) * Box(10, 6, 8)
            # Include a thin slice of plate so both ends grow into the parent.
            boxes.append([[-5, y - 3, -0.2], [5, y + 3, 9]])
        report, after = self.run_edit(solid, axis="X", deltaMm=5.0,
                                      anchor="symmetric", regionBoxesMm=boxes)
        self.assertEqual(report["regionBoxesMm"], boxes)
        self.assertAlmostEqual(report["parentOverlapMm3"], 2 * 6 * 0.2 * 5, places=5)
        self.assertAlmostEqual(report["expectedVolumeDeltaMm3"], 2 * 6 * 8 * 5, places=5)
        self.assertAlmostEqual(after.volume - solid.volume, 2 * 6 * 8 * 5, places=5)
        self.assertAlmostEqual((after & boss).volume, boss.volume, places=5)
        for y in (-16, 16):
            rib = after & (Pos(0, y, 4) * Box(30, 8, 6))
            self.assertAlmostEqual(rib.bounding_box().min.X, -7.5, places=5)
            self.assertAlmostEqual(rib.bounding_box().max.X, 7.5, places=5)

    def test_invalid_regions(self):
        box = [[-2]*3, [2]*3]
        frame = dict(originMm=[0]*3, xAxis=[1, 0, 0], yAxis=[0, 1, 0],
                     minLocalMm=box[0], maxLocalMm=box[1])
        for options in (
            dict(orientedRegionMm=dict(frame, yAxis=[-2, 0, 0])),
            dict(orientedRegionMm=dict(frame, xAxis=[0, 0, 0])),
            dict(orientedRegionMm=dict(frame, maxLocalMm=box[0])),
            dict(regionBoxesMm=[box, [[1]*3, [3]*3]]),
            dict(regionBoxesMm=[]),
            dict(regionBoxesMm=[box]*17),
            dict(regionBoxMm=box, orientedRegionMm=frame),
            dict(regionBoxesMm=[box], cutBoxesMm=[box]),
        ):
            with self.subTest(options=options), self.assertRaises(st.SectionTranslateError):
                self.run_edit(Box(10, 10, 10), **options)

    def test_readback_fallback_and_cleanup(self):
        solid = Box(10, 10, 10)
        read = st.import_step

        # Perturb only candidate readback, leaving the noop reference intact.
        for error, drift in ((0.01, None), (0.5, 0.0), (2.0, None)):
            def perturbed(path):
                if path == self.output:
                    return Pos(0, 0, -1) * Box(10, 10, 12 + error / 100)
                return read(path)

            with self.subTest(error=error), patch.object(st, "import_step", side_effect=perturbed):
                if error > 1:
                    with self.assertRaises(st.SectionTranslateMismatch):
                        self.run_edit(solid, deltaMm=2.0)
                    self.assertFalse(self.output.exists())
                else:
                    report, _ = self.run_edit(solid, deltaMm=2.0)
                    self.assertEqual(report["verification"],
                                     "prismatic-cross-section-and-local-noop-roundtrip-readback")
                    self.assertEqual(report["exteriorFacesPreserved"], 0)
                    if drift is None:
                        self.assertIsNone(report["noopRoundtripDriftMm3"])
                    else:
                        self.assertAlmostEqual(report["noopRoundtripDriftMm3"], drift)

    def test_exterior_face_matching_and_bounds(self):
        raw = Box(10, 10, 10).wrapped
        outside = ([20]*3, [30]*3)
        self.assertEqual(st._verify_exterior(raw, raw, outside), 6)
        with self.assertRaises(st.SectionTranslateMismatch):
            st._verify_exterior(raw, (Pos(0.1, 0, 0) * Box(10, 10, 10)).wrapped, outside)
        with self.assertRaises(st.SectionTranslateMismatch):
            st._optimal_bounds((Pos(1e7, 0, 0) * Box(10, 10, 10)).wrapped)

    def test_noop_exterior_fallback(self):
        raw = Box(10, 10, 10).wrapped
        working = Box(2, 2, 2).wrapped
        outside = ([20]*3, [30]*3)
        calls = []

        def check_ext(src, after, edit_box):
            calls.append(src is raw)
            if src is raw:
                raise st.SectionTranslateMismatch("simulated raw drift")
            return 6

        with patch.object(st, "_verify_exterior", side_effect=check_ext), \
             patch.object(st, "_local_matches", return_value=True):
            result = st._verify_roundtrip(
                raw, working, working, raw, raw, 1000.0, 1000.0, 2.0
            )
        self.assertEqual(calls, [True, False])
        self.assertEqual(result["exteriorFacesPreserved"], 6)
        self.assertIsNotNone(result["noopRoundtripDriftMm3"])
