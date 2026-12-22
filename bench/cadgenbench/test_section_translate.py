"""Tests for general planar-section split and axial translation (sliceAndTranslateSection)."""
import json
from pathlib import Path
import tempfile
import unittest

from build123d import Align, Box, Cylinder, Pos, chamfer, export_step, import_step
from edit import edit, sha256_file
from section_translate import SectionTranslateError


class SectionTranslateTest(unittest.TestCase):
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

    def test_shorten_preserves_end_chamfers_symmetrically(self):
        # 40x30x20 block with 2 mm chamfers on top and bottom edges.
        raw = Pos(0, 0, 0) * Box(40, 30, 20)
        z_edges = [e for e in raw.edges() if abs(abs(e.center().Z) - 10) < 1e-4]
        solid = chamfer(z_edges, 2.0)
        rep, out = self._run(solid, {
            "kind": "sliceAndTranslateSection", "axis": "Z",
            "cutPlaneMm": 0.0, "deltaMm": -4.0, "anchor": "symmetric",
        })
        bb = out.bounding_box()
        self.assertAlmostEqual(bb.max.Z - bb.min.Z, 16.0, places=5)
        self.assertAlmostEqual(bb.min.Z, -8.0, places=5)
        self.assertAlmostEqual(bb.max.Z, 8.0, places=5)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], -40 * 30 * 4.0, places=3)
        # End chamfers must still exist at Z = +-8.
        top_edges = [e for e in out.edges() if abs(e.center().Z - 8.0) < 1e-4]
        self.assertTrue(any(abs(e.length - 36.0) < 1e-3 for e in top_edges))

    def test_lengthen_three_flange_legs(self):
        # Bottom base, three vertical legs, and top plate.
        base = Pos(0, 0, -10) * Box(60, 20, 4)
        top = Pos(0, 0, 10) * Box(60, 20, 4)
        legs = (
            Pos(-20, 0, 0) * Box(4, 16, 16)
            + Pos(0, 0, 0) * Box(4, 16, 16)
            + Pos(20, 0, 0) * Box(4, 16, 16)
        )
        solid = (base + top + legs).solids()[0]
        rep, out = self._run(solid, {
            "kind": "sliceAndTranslateSection", "axis": "Z",
            "cutPlaneMm": 0.0, "deltaMm": 5.0, "anchor": "lower",
        })
        bb = out.bounding_box()
        self.assertAlmostEqual(bb.min.Z, -12.0, places=5)
        self.assertAlmostEqual(bb.max.Z, 17.0, places=5)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], 3 * 4 * 16 * 5.0, places=3)

    def test_region_box_extends_local_branch_without_moving_parent(self):
        parent = Pos(0, 0, 10) * Box(80, 40, 6)
        branch = Pos(-20, 0, -10) * Box(12, 12, 34)  # Z in [-27, +7]
        solid = (parent + branch).solids()[0]
        rep, out = self._run(solid, {
            "kind": "sliceAndTranslateSection", "axis": "Z",
            "cutPlaneMm": -10.0, "deltaMm": 6.0, "anchor": "upper",
            "regionBoxMm": [[-30, -10, -30], [-10, 10, 6]],
        })
        bb = out.bounding_box()
        self.assertAlmostEqual(bb.max.Z, 13.0, places=5)
        self.assertAlmostEqual(bb.min.Z, -33.0, places=5)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], 12 * 12 * 6.0, places=3)

    def test_non_prismatic_removed_slab_rejected(self):
        # Cylinder bore centered right inside the removed Z band violates constant cross-section.
        solid = Box(40, 30, 20) - Pos(0, 0, 0) * Cylinder(3, 40, align=(Align.CENTER, Align.CENTER, Align.CENTER))
        # Rotate cylinder transverse (along X).
        from build123d import Axis
        hole = Cylinder(3, 50).rotate(Axis.Y, 90)
        solid = (Box(40, 30, 20) - hole).solids()[0]
        with self.assertRaises(SectionTranslateError):
            self._run(solid, {
                "kind": "sliceAndTranslateSection", "axis": "Z",
                "cutPlaneMm": 0.0, "deltaMm": -4.0, "anchor": "symmetric",
            })

    def _flange_bracket_fixture(self):
        # Sheet-metal-like bracket with Z-overlapping hanging tab (upper) and side ear (lower).
        # Extend attachments slightly into the plates so OCCT fuses them into one closed solid.
        lower_base = Pos(0, 0, -11) * Box(80, 40, 2)        # Z in [-12, -10]
        side_ear = Pos(37, 0, -5.5) * Box(6, 20, 11)        # attached to lower_base, Z in [-11, 0]
        upper_top = Pos(0, 0, 5) * Box(60, 30, 2)           # Z in [4, 6]
        hanging_tab = Pos(0, 12.5, -0.5) * Box(16, 5, 11)   # attached to upper_top, Z in [-6, 5]
        front_flange = Pos(0, -14, -3) * Box(50, 2, 16)     # Z in [-11, 5]
        left_flange = Pos(-29, 2.5, -3) * Box(2, 15, 16)    # Z in [-11, 5]
        right_flange = Pos(29, 2.5, -3) * Box(2, 15, 16)    # Z in [-11, 5]
        fused = lower_base.fuse(side_ear, upper_top, hanging_tab, front_flange, left_flange, right_flange)
        solids = fused.solids()
        self.assertEqual(len(solids), 1)
        return solids[0]

    def test_cut_boxes_lengthen_three_flanges_with_overlapping_attachments(self):
        solid = self._flange_bracket_fixture()
        cut_boxes = [
            [[-26.0, -16.0, -4.0], [26.0, -12.0, -2.0]],
            [[-31.0, -6.0, -4.0], [-27.0, 11.0, -2.0]],
            [[27.0, -6.0, -4.0], [31.0, 11.0, -2.0]],
        ]
        rep, out = self._run(solid, {
            "kind": "sliceAndTranslateSection", "axis": "Z",
            "cutPlaneMm": -3.0, "deltaMm": 5.0, "anchor": "lower",
            "cutBoxesMm": cut_boxes,
        })
        bb = out.bounding_box()
        self.assertAlmostEqual(bb.min.Z, -12.0, places=5)
        self.assertAlmostEqual(bb.max.Z, 11.0, places=5)
        expected_area = 50 * 2 + 2 * 15 + 2 * 15
        self.assertAlmostEqual(rep["measuredVolumeDelta"], expected_area * 5.0, places=3)
        # Raised ear attached to lower plate stays fixed; hanging tab moved +5 mm.
        self.assertTrue(out.is_inside((37.0, 0.0, -1.0)))
        self.assertFalse(out.is_inside((37.0, 0.0, 2.0)))
        self.assertTrue(out.is_inside((0.0, 12.5, 0.0)))
        self.assertFalse(out.is_inside((0.0, 12.5, -2.0)))

    def test_cut_boxes_shorten_three_flanges(self):
        solid = self._flange_bracket_fixture()
        cut_boxes = [
            [[-26.0, -16.0, -5.0], [26.0, -12.0, 0.0]],
            [[-31.0, -6.0, -5.0], [-27.0, 11.0, 0.0]],
            [[27.0, -6.0, -5.0], [31.0, 11.0, 0.0]],
        ]
        rep, out = self._run(solid, {
            "kind": "sliceAndTranslateSection", "axis": "Z",
            "cutPlaneMm": -3.0, "deltaMm": -2.0, "anchor": "lower",
            "cutBoxesMm": cut_boxes,
        })
        bb = out.bounding_box()
        self.assertAlmostEqual(bb.min.Z, -12.0, places=5)
        self.assertAlmostEqual(bb.max.Z, 4.0, places=5)
        expected_area = 50 * 2 + 2 * 15 + 2 * 15
        self.assertAlmostEqual(rep["measuredVolumeDelta"], -expected_area * 2.0, places=3)

    def test_cut_boxes_missing_flange_rejected(self):
        solid = self._flange_bracket_fixture()
        # Omit the right flange so lower and upper remain connected.
        cut_boxes = [
            [[-26.0, -16.0, -4.0], [26.0, -12.0, -2.0]],
            [[-31.0, -6.0, -4.0], [-27.0, 11.0, -2.0]],
        ]
        with self.assertRaisesRegex(SectionTranslateError, "did not disconnect"):
            self._run(solid, {
                "kind": "sliceAndTranslateSection", "axis": "Z",
                "cutPlaneMm": -3.0, "deltaMm": 5.0, "anchor": "lower",
                "cutBoxesMm": cut_boxes,
            })

    def test_cut_plane_outside_solid_rejected(self):
        solid = Box(20, 20, 10)
        with self.assertRaises(SectionTranslateError):
            self._run(solid, {
                "kind": "sliceAndTranslateSection", "axis": "Z",
                "cutPlaneMm": 20.0, "deltaMm": 5.0, "anchor": "lower",
            })


if __name__ == "__main__":
    unittest.main()
