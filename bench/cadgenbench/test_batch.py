import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import cv2
import numpy as np
import run


class BatchTest(unittest.TestCase):
    def test_export_failure_preserves_structured_cad_cause(self):
        response = subprocess.CompletedProcess(
            args=[],
            returncode=5,
            stdout=json.dumps({
                "status": "PARTIAL",
                "errors": [{
                    "code": "EXPORT_FAILED",
                    "message": "STEP readback failed.",
                    "details": {"errors": ["A face has a vertex off the declared plane."]},
                }],
            }),
            stderr="renderer warnings:",
        )
        with (
            patch.object(subprocess, "run", return_value=response),
            self.assertRaisesRegex(ValueError, "EXPORT_FAILED.*vertex off the declared plane"),
        ):
            run.run(["agentscad", "export", "--json"])

    def test_workspace_preserves_edit_verification_from_subprocess(self):
        from workspace import workspace

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "input").mkdir()
            (root / "settings.json").write_text(json.dumps({
                "editing": True, "model": None, "text": "test", "cache": str(root),
                "vision": False, "repair": False,
            }))
            error = {"status": "INCONCLUSIVE", "reason": "invalid difference"}

            def fail_edit(*_):
                work = root / "work/input"
                work.mkdir(parents=True)
                (work / "verification-error.json").write_text(json.dumps(error))
                raise ValueError("subprocess failed")

            with patch.object(run, "sample", side_effect=fail_edit), self.assertRaises(ValueError):
                workspace(root)
            self.assertEqual(json.loads((root / "verification-error.json").read_text()), error)
            self.assertFalse((root / "model.step").exists())

    def test_edit_timeout_reports_active_stage(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input"
            source.mkdir()
            (source / "input.step").touch()
            args = SimpleNamespace(run=root, no_edit_vision=True)

            def timeout_at_difference(cmd, timeout):
                (root / "work/input/timings.json").write_text('{"active":"removed"}')
                raise subprocess.TimeoutExpired(cmd, timeout)

            with (
                patch.object(run, "run", side_effect=timeout_at_difference),
                self.assertRaisesRegex(ValueError, "300s during removed"),
            ):
                run.editing_sample(args, source, "Increase bore diameter by 2mm.")
            self.assertFalse((root / "results/input/output.step").exists())

    def test_host_build_never_requests_a_model_and_flags_mismatches(self):
        from workspace import workspace

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "input").mkdir()
            cv2.imwrite(str(root / "input/plate.png"), np.full((80, 80), 255, np.uint8))
            host = {"scad": "cube([50,30,5]);", "constraints": {"size": [50, 30, 8]}}
            (root / "settings.json").write_text(json.dumps({"host": host}))
            with patch.object(run, "cached", side_effect=AssertionError("unexpected provider")):
                workspace(root)
            summary = json.loads((root / "summary.json").read_text())
            self.assertTrue(summary["reviewRequired"])
            self.assertTrue(summary["diagnostics"]["errors"])
            self.assertEqual(summary["diagnostics"]["extents"], [50, 30, 5])
            self.assertTrue((root / "model.step").is_file())

    def test_official_editing_manifest(self):
        from build123d import Box, Cylinder, export_step

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / "data"
            case = data / "sample"
            case.mkdir(parents=True)
            (case / "description.yaml").write_text(
                "task_type: editing\ndescription: Shrink the diameter of the largest bore by 2mm.\n"
            )
            source = case / "input.step"
            export_step(Box(20, 20, 10) - Cylinder(5, 20), source)
            checker = root / "checker.py"
            checker.write_text(
                "import sys\nfrom pathlib import Path\nassert Path(sys.argv[1]).is_file()"
            )
            out = root / "output"
            argv = [
                "run.py",
                str(data),
                str(out),
                "--task",
                "editing",
                "--check",
                str(checker),
            ]
            with patch.object(sys, "argv", argv):
                run.main()
            trial = next(out.glob("run-*"))
            summary = json.loads((trial / "summary.json").read_text())
            self.assertAlmostEqual(summary["sample"]["diagnostics"]["measured"], 8)
            self.assertTrue((trial / "results/sample/output.step").is_file())

    def test_cached_batch_skips_editing_and_isolates_failed_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / "data"
            output = root / "output"
            checker = root / "fixture.py"
            checker.write_text(
                "import sys\nsys.exit(1 if '/bad/' in sys.argv[1] else 0)"
            )
            for name in ("bad", "good", "edit"):
                folder = data / name
                folder.mkdir(parents=True)
                task = "editing" if name == "edit" else "generation"
                (folder / "description.yaml").write_text(f"task: {task}")
                image = folder / "input.png"
                cv2.imwrite(str(image), np.full((32, 32), 255, np.uint8))
                digest = hashlib.sha256(image.read_bytes()).hexdigest()
                cache = output / "work" / name / digest
                cache.mkdir(parents=True)
                run.save(
                    cache / "draft.json",
                    {
                        "result": {
                            "sha256": digest,
                            "scad": "cube(10);",
                            "spec": {"features": []},
                        }
                    },
                )
                run.save(
                    cache / "constraints.json",
                    {
                        "result": {
                            "size": [10, 10, 10],
                            "holes": [],
                            "views": [{"plane": "xy", "box": [0, 0, 1000, 1000]}],
                        }
                    },
                )
            argv = [
                "run.py",
                str(data),
                str(output),
                "--check",
                str(checker),
                "--no-repair",
                "--limit",
                "2",
            ]
            with patch.object(sys, "argv", argv), self.assertRaises(SystemExit):
                run.main()
            trial = next(output.glob("run-*"))
            summary = json.loads((trial / "summary.json").read_text())
            self.assertIn("failure", summary["bad"])
            self.assertEqual(summary["edit"], "SKIP editing")
            self.assertFalse((trial / "results/bad/output.step").exists())
            self.assertTrue((trial / "results/good/output.step").is_file())
