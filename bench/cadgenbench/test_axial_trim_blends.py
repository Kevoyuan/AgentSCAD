"""Synthetic axial trim and STEP readback tests."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from build123d import Box, Cylinder, GeomType, Pos, export_step, import_step
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.TopoDS import TopoDS_Shape

from bench.cadgenbench import axial_trim_blends
from bench.cadgenbench.axial_trim_blends import (
    capture_end_wire_blends, optimal_bounds, reapply_end_wire_blends, verify_axial_trim_readback,
)


def _block():
    block = Box(64, 40, 30) + Pos(42, 0, 0) * Box(20, 20, 20)
    block -= Pos(-10, 0, 0) * Box(24, 18, 40)
    block -= Pos(18, 0, 0) * Cylinder(3, 40)
    # A shallow recess in the arm provides faces strictly inside the core.
    block -= Pos(52, 0, 0) * Box(8, 8, 8)

    def end_edges(geometry):
        return [edge for edge in block.edges() if edge.geom_type == geometry
                and abs(abs(edge.center().Z) - 15) < 1e-6
                and edge.bounding_box().size.Z < 1e-6]

    block = block.fillet(1.0, end_edges(GeomType.LINE))
    return block.chamfer(0.5, None, end_edges(GeomType.CIRCLE))


def _arm_faces(shape):
    return sorted(tuple(round(v, 5) for v in (*lo, *hi, face.area))
                  for face in shape.faces() for lo, hi in [optimal_bounds(face)]
                  if hi[0] > 33)


class AxialTrimTests(unittest.TestCase):
    def assert_blends(self, specs):
        self.assertEqual(len(specs), 3)
        for spec, outer, kind, size in zip(
            sorted(specs, key=lambda s: max(s["span2d"]), reverse=True),
            (True, False, False), ("fillet", "fillet", "chamfer"), (1, 1, 0.5),
        ):
            self.assertEqual(spec["isOuter"], outer)
            self.assertEqual(spec["kind"], kind)
            self.assertAlmostEqual(spec["sizeMm"], size, places=5)

    def test_trim_and_readback(self):
        raw = _block()
        ends = []
        slabs = []
        for sign in (-1, 1):
            specs = capture_end_wire_blends(raw, 2, sign * 15, sign)
            self.assert_blends(specs)
            ends.append((sign * 12.5, sign, specs))
            slabs.append(Pos(0, 0, sign * 15) * Box(120, 60, 5))
        result, summary = reapply_end_wire_blends(raw.cut(*slabs), 2, ends)
        self.assertEqual(summary["refilletedWires"], 4)
        self.assertEqual(summary["refilletedEdges"], 16)
        self.assertEqual(summary["rechamferedWires"], 2)
        self.assertEqual(summary["rechamferedEdges"], 2)
        self.assertEqual(summary["unmatchedCapturedCount"], 0)
        self.assertAlmostEqual(summary["maxBlendSizeMm"], 1)
        with TemporaryDirectory() as directory:
            path = Path(directory) / "trim.step"
            export_step(result, path)
            after = import_step(path)
        proof = verify_axial_trim_readback(
            raw, result, after, 2, (-12.5, 12.5), summary, lambda stage: None,
        )
        self.assertTrue(BRepCheck_Analyzer(after.wrapped).IsValid())
        self.assertEqual(len(after.solids()), 1)
        self.assertEqual(len(after.shells()), 1)
        for shape in (result, after):
            for point, sign in zip(optimal_bounds(shape), (-1, 1)):
                self.assertAlmostEqual(point[2], sign * 12.5, places=6)
                self.assert_blends(capture_end_wire_blends(shape, 2, sign * 12.5, sign))
        self.assertEqual(_arm_faces(raw), _arm_faces(after))
        self.assertGreaterEqual(proof["coreFacesPreserved"], 5)
        self.assertLessEqual(proof["subtractiveExcessMm3"], 0.001)
        self.assertLess(proof["preExportDeltaMm3"], 0)
        self.assertAlmostEqual(proof["preExportDeltaMm3"], proof["postExportDeltaMm3"], places=4)

    def test_noop_drift_control(self):
        raw = Box(10, 10, 10)
        result = Box(10, 10, 8)
        after = Box(10, 10, 8)
        volume = axial_trim_blends._volume

        # Keep the actual STEP control, injecting drift only into mass readings.
        for residual in (0, 1):
            stages = []

            def measured(shape):
                mass = volume(shape)
                if shape.IsSame(after.wrapped):
                    return mass + 2 + residual
                if "axial_trim_noop_roundtrip" in stages:
                    return mass + 2
                return mass

            with self.subTest(residual=residual), patch.object(axial_trim_blends, "_volume", measured):
                args = (raw, result, after, 2, (-4, 4), None, stages.append)
                if residual:
                    with self.assertRaisesRegex(ValueError, "volume mismatch"):
                        verify_axial_trim_readback(*args)
                else:
                    proof = verify_axial_trim_readback(*args)
                    self.assertAlmostEqual(proof["noopRoundtripDriftMm3"], 2)
                self.assertIn("axial_trim_noop_roundtrip", stages)

    def test_reject_added_material_and_missing_core(self):
        raw = Box(10, 10, 20)
        enlarged = Box(12, 10, 16)
        with self.assertRaisesRegex(ValueError, "added"):
            verify_axial_trim_readback(raw, enlarged, enlarged, 2, (-8, 8), None, lambda stage: None)
        recess = Pos(5, 0, 0) * Box(4, 4, 4)
        after = Box(10, 10, 16)
        with self.assertRaisesRegex(ValueError, "core face"):
            verify_axial_trim_readback(
                raw - recess, after - recess, after, 2, (-8, 8), None, lambda stage: None,
            )

    def test_invalid_bounds(self):
        for shape in (TopoDS_Shape(), Pos(1e8, 0, 0) * Box(1, 1, 1)):
            with self.assertRaises(ValueError):
                optimal_bounds(shape)

    def test_sharp_caps(self):
        shape = Box(20, 20, 10) - Cylinder(3, 20)
        for sign in (-1, 1):
            specs = capture_end_wire_blends(shape.wrapped, 2, sign * 5, sign)
            self.assertEqual([s["kind"] for s in specs], ["none", "none"])
            self.assertEqual(capture_end_wire_blends(shape, 2, sign * 5, -sign), [])

    def test_check_core_seam_split_straddling_boundary(self):
        bore_sig = ("cylinder", (0.0, 0.0, 1.0), (5.0, 2.5, 0.0), 10.0)
        small_hole_sig = ("cylinder", (0.0, 0.0, 1.0), (5.0, 2.5, 0.0), 2.0)
        # Two seam-split halves (one inside [-5, 5], one straddling +5) merged into one face,
        # plus an unrelated smaller cylinder nested inside the bore's bounding box.
        raw_faces = [
            (1, 50.0, (0.0, 0.0, -4.0, 10.0, 5.0, 0.0), bore_sig),
            (1, 50.0, (0.0, 0.0, 0.0, 10.0, 5.0, 5.0), bore_sig),
            (1, 12.0, (3.0, 0.5, -2.0, 7.0, 4.5, 2.0), small_hole_sig),
        ]
        after_faces = [
            (1, 100.0, (0.0, 0.0, -4.0, 10.0, 5.0, 5.0), bore_sig),
            (1, 12.0, (3.0, 0.5, -2.0, 7.0, 4.5, 2.0), small_hole_sig),
        ]
        with patch.object(axial_trim_blends, "_face_data", side_effect=[raw_faces, after_faces]):
            count = axial_trim_blends._check_core(None, None, 2, -5.0, 5.0)
        self.assertEqual(count, 2)
        # Unmatched unrelated smaller cylinder inside the bore bbox must NOT pollute the bore area.
        raw_with_extra = [
            (1, 50.0, (0.0, 0.0, -4.0, 10.0, 5.0, 0.0), bore_sig),
            (1, 50.0, (0.0, 0.0, 0.0, 10.0, 5.0, 5.0), bore_sig),
            (1, 12.0, (3.0, 0.5, -2.0, 7.0, 4.5, 5.0), small_hole_sig),
        ]
        after_only_bore = [(1, 100.0, (0.0, 0.0, -4.0, 10.0, 5.0, 5.0), bore_sig)]
        with patch.object(axial_trim_blends, "_face_data", side_effect=[raw_with_extra, after_only_bore]):
            count = axial_trim_blends._check_core(None, None, 2, -5.0, 5.0)
        self.assertEqual(count, 1)
        # Genuinely missing area in the merged face must still fail.
        bad_after = [(1, 120.0, (0.0, 0.0, -4.0, 10.0, 5.0, 5.0), bore_sig)]
        with patch.object(axial_trim_blends, "_face_data", side_effect=[raw_faces[:2], bad_after]):
            with self.assertRaisesRegex(ValueError, "merged face"):
                axial_trim_blends._check_core(None, None, 2, -5.0, 5.0)


if __name__ == "__main__":
    unittest.main()
