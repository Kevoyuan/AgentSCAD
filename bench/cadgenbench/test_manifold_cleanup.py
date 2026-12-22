"""Tests for conservative post-export manifold cleanup (ShapeUpgrade_UnifySameDomain)."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import ProofInconclusive, _cleanup_non_manifold_export, _mesh_has_non_manifold_edges


class ManifoldCleanupTest(unittest.TestCase):
    def test_clean_solid_is_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "clean.step"
            solid = (Box(20, 20, 10) - Pos(0, 0, 0) * Cylinder(4, 20)).solids()[0]
            export_step(solid, path)
            after = import_step(path)
            self.assertFalse(_mesh_has_non_manifold_edges(after.wrapped))
            cleaned, info = _cleanup_non_manifold_export(after, path, lambda _: None)
            self.assertFalse(info["applied"])
            self.assertIs(cleaned, after)

    def test_forced_cleanup_preserves_geometry_and_split_faces_merge(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "split.step"
            # Two fused coplanar boxes produce redundant split planar faces.
            solid = (Box(10, 10, 10) + Pos(10, 0, 0) * Box(10, 10, 10)).solids()[0]
            export_step(solid, path)
            after = import_step(path)
            with patch("edit._mesh_has_non_manifold_edges", side_effect=[True, False]):
                cleaned, info = _cleanup_non_manifold_export(after, path, lambda _: None)
            self.assertTrue(info["applied"])
            self.assertEqual(info["method"], "ShapeUpgrade_UnifySameDomain")
            self.assertLessEqual(info["geometryDiffMm3"], 0.001)
            self.assertLessEqual(info["facesAfter"], info["facesBefore"])
            self.assertAlmostEqual(cleaned.volume, after.volume, places=4)

    def test_cleanup_restores_backup_when_non_manifold_persists(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "persist.step"
            solid = Box(10, 10, 10)
            export_step(solid, path)
            original = path.read_bytes()
            after = import_step(path)
            with patch("edit._mesh_has_non_manifold_edges", return_value=True):
                with self.assertRaises(ProofInconclusive):
                    _cleanup_non_manifold_export(after, path, lambda _: None)
            self.assertEqual(path.read_bytes(), original)

    def test_geometric_equivalence_fallback_passes_for_identical_unified_solid(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "split_geo.step"
            solid = (Box(10, 10, 10) + Pos(10, 0, 0) * Box(10, 10, 10)).solids()[0]
            export_step(solid, path)
            after = import_step(path)
            with patch("edit._mesh_has_non_manifold_edges", side_effect=[True, False]), \
                 patch("edit.strict_material_cut", side_effect=ProofInconclusive("non-manifold cut")):
                cleaned, info = _cleanup_non_manifold_export(after, path, lambda _: None)
            self.assertTrue(info["applied"])
            self.assertEqual(info["verificationMode"], "geometric-equivalence")
            self.assertLessEqual(info["maxSurfaceDistMm"], 1e-3)
            self.assertLessEqual(info["relVolumeDiff"], 1e-5)
            self.assertAlmostEqual(cleaned.volume, after.volume, places=4)

    def test_geometric_equivalence_rejects_small_notch_and_restores_backup(self):
        from edit import _verify_cleanup_geometric_equivalence

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "notched.step"
            base = Box(20, 20, 20).solids()[0]
            # Small 0.05 mm notch on one face; volume change is tiny (~1.25e-5 relative).
            notched = (base - Pos(10, 0, 0) * Box(0.1, 1.0, 1.0)).solids()[0]
            export_step(base, path)
            original = path.read_bytes()
            after = import_step(path)
            with self.assertRaises(ProofInconclusive):
                _verify_cleanup_geometric_equivalence(after, notched)
            with patch("edit._mesh_has_non_manifold_edges", side_effect=[True, False]), \
                 patch("edit.strict_material_cut", side_effect=ProofInconclusive("non-manifold cut")), \
                 patch("edit._verify_cleanup_geometric_equivalence", side_effect=ProofInconclusive("shifted")):
                with self.assertRaises(ProofInconclusive):
                    _cleanup_non_manifold_export(after, path, lambda _: None)
            self.assertEqual(path.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
