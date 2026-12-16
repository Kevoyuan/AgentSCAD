import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace

from build123d import Box, Pos, export_step

import workspace


class StepOnlyGateTest(unittest.TestCase):
    def test_valid_step_does_not_invoke_preview_writer_when_not_requested(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "single.step"
            export_step(Box(10, 12, 4), path)
            before = path.read_bytes()
            with patch("build123d.export_stl", side_effect=ValueError("broken preview")) as writer:
                with self.assertRaisesRegex(ValueError, "broken preview"):
                    workspace.check_step(path, expected_solid_count=1)
                writer.reset_mock()
                result = workspace.check_step(path, expected_solid_count=1, preview=False)
                writer.assert_not_called()
            self.assertEqual(result["solidCount"], 1)
            self.assertEqual(result["previewMeshing"], {"status": "not_requested"})
            self.assertEqual(path.read_bytes(), before)
            self.assertFalse(path.with_suffix(".preview.stl").exists())

    def test_step_only_still_rejects_multiple_solids(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "multi.step"
            export_step(Box(10, 12, 4) + Pos(30, 0, 0) * Box(10, 12, 4), path)
            with self.assertRaisesRegex(ValueError, "STEP_SOLID_COUNT_MISMATCH"):
                workspace.check_step(path, expected_solid_count=1, preview=False)

    def test_external_checker_is_not_changed_in_step_only_mode(self):
        import run
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "input"
            source.mkdir()
            from build123d import Cylinder
            export_step(Box(20, 20, 10) - Cylinder(5, 20), source / "part.step")
            checker = path / "checker.py"
            checker.write_text(
                "import sys\nfrom pathlib import Path\n"
                "assert len(sys.argv) == 2 and Path(sys.argv[1]).is_file()\n"
                "raise SystemExit(17)\n"
            )
            args = SimpleNamespace(run=path, out=path, check=checker,
                                   no_edit_vision=True, step_preview=False)
            with self.assertRaisesRegex(ValueError, "status 17"):
                run.editing_sample(args, source, "Shrink the diameter of the largest bore by 2mm.")
            self.assertFalse((path / "results/input/output.step").exists())
