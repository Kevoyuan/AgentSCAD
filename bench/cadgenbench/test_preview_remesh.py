"""Small valid CAD fixtures; no reference file or benchmark ID in this gate."""
from pathlib import Path
from unittest.mock import patch
import tempfile
import subprocess
import unittest

from OCP.BRepTools import BRepTools
from build123d import Box, Pos, Cylinder, export_step, export_stl

if __package__:
    from . import workspace
else:
    import workspace


class PreviewRemeshTest(unittest.TestCase):
    def fixture(self, p):
        shape = Box(16, 13, 10) - Pos(2, 0, 0) * Cylinder(2, 12)
        export_step(shape, p)

    def test_nearby_deflection_retries_only_incomplete_meshes(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "part.step"
            self.fixture(path)
            preview = path.with_suffix(".stl")
            inspect = workspace.unmapped_preview_faces
            for failures, expected in ((1, 0.009), (2, 0.011), (3, None)):
                with self.subTest(failures=failures):
                    preview.unlink(missing_ok=True)
                    def inspect_mesh(part):
                        if check.call_count <= failures:
                            BRepTools.Clean_s(part.faces()[0].wrapped)
                        return inspect(part)

                    with patch.object(workspace, "unmapped_preview_faces", side_effect=inspect_mesh) as check:
                        if expected is None:
                            with self.assertRaisesRegex(ValueError, "STEP_UNMESHED_FACE"):
                                workspace.remesh_preview(path, preview)
                            self.assertFalse(preview.exists())
                        else:
                            evidence = workspace.remesh_preview(path, preview)
                            self.assertEqual(evidence["linearDeflectionMm"], expected)
                            self.assertEqual(evidence["missingFaces"], [])
                            self.assertGreater(preview.stat().st_size, 84)
                        self.assertEqual(check.call_count, min(failures + 1, 3))

    def test_partial_preview_demands_real_retry_for_all_faces(self):
        def partial_writer(shape, preview, **kwargs):
            result = export_stl(shape, preview, **kwargs)
            BRepTools.Clean_s(shape.faces()[0].wrapped)
            return result
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "part.step"
            self.fixture(path)
            before = path.read_bytes()
            with patch("build123d.export_stl", side_effect=partial_writer):
                r = workspace.check_step(path, expected_solid_count=1)
            self.assertEqual(path.read_bytes(), before)
            mesh = r["previewMeshing"]
            self.assertEqual(mesh["method"], "bounded-absolute-remesh")
            self.assertEqual(len(mesh["firstMissingFaces"]), 1)
            self.assertEqual(mesh["missingFaces"], [])
            self.assertEqual(mesh["timeoutSeconds"], 30)
            self.assertGreater(path.with_suffix(".preview.stl").stat().st_size, 84)

    def test_failed_retry_still_rejects_part(self):
        def partial_writer(shape, preview, **kwargs):
            result = export_stl(shape, preview, **kwargs)
            BRepTools.Clean_s(shape.faces()[0].wrapped)
            return result
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "part.step"
            self.fixture(path)
            with patch("build123d.export_stl", side_effect=partial_writer), patch.object(
                workspace, "write_remeshed_preview", return_value={"status": 4}
            ):
                with self.assertRaisesRegex(ValueError, "STEP_UNMESHED_FACE"):
                    workspace.check_step(path, expected_solid_count=1)


    def test_deadline_is_not_a_pass(self):
        def partial_writer(shape, preview, **kwargs):
            result = export_stl(shape, preview, **kwargs)
            BRepTools.Clean_s(shape.faces()[0].wrapped)
            return result
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "part.step"
            self.fixture(path)
            with patch("build123d.export_stl", side_effect=partial_writer), patch(
                "subprocess.run", side_effect=subprocess.TimeoutExpired("remesh", 30)
            ):
                with self.assertRaisesRegex(ValueError, "exceeded 30s"):
                    workspace.check_step(path, expected_solid_count=1)
