import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import run


class OptionalEditPreviewTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source"
        self.source.mkdir()
        (self.source / "source.step").touch()
        self.args = SimpleNamespace(
            run=self.root / "output", no_edit_vision=True,
            check=Path(run.__file__).with_name("workspace.py"), step_preview=True,
        )
        self.calls = []

    def native(self, cmd, timeout=120):
        self.calls.append(cmd)
        if cmd[1].endswith("edit.py"):
            trial = Path(cmd[4])
            (trial / "output.step").write_bytes(b"edited")
            (trial / "report.json").write_text("{}")
            return ""
        if "--step-without-preview" in cmd:
            return json.dumps({"version": "native-step-solid-count/1", "solidCount": 1})
        raise ValueError("STEP_PREVIEW_FAILED: forced preview failure")

    def test_preview_failure_after_hard_checks_keeps_verified_step(self):
        with patch("run.run", side_effect=self.native):
            summary = run.editing_sample(self.args, self.source, "Edit a test piece")
        self.assertEqual(summary["validity"], "PASS")
        self.assertEqual(summary["diagnostics"]["stepReadbackGate"]["previewMeshing"]["status"], "unavailable")
        self.assertEqual((self.args.run / "results/source/output.step").read_bytes(), b"edited")
        self.assertIn("--step-without-preview", self.calls[1])

    def test_stage_timings_keep_the_existing_gate_and_preview_separate(self):
        with patch("run.run", side_effect=self.native):
            summary = run.editing_sample(self.args, self.source, "Edit a test piece")
        timings = summary["diagnostics"]["runnerTimingsSeconds"]
        self.assertEqual(set(timings), {"requestStaging", "editWorker", "structuralChecker",
                                       "previewWorker", "artifactPublication", "total"})
        self.assertGreaterEqual(timings["total"], 0)
        self.assertTrue(all(v >= 0 for v in timings.values()))
        self.assertIn("--step-without-preview", self.calls[1])
        self.assertIn("--step-preview-only", self.calls[2])

    def test_external_checker_is_not_changed_or_suppressed(self):
        self.args.check = self.root / "independent.py"
        with patch("run.run", side_effect=self.native):
            with self.assertRaisesRegex(ValueError, "forced preview failure"):
                run.editing_sample(self.args, self.source, "Edit a test piece")
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(len(self.calls[1]), 3)
        self.assertFalse((self.args.run / "results").exists())

    def test_builtin_hard_check_failure_stays_failed(self):
        native = self.native

        def fail_hard(cmd, timeout=120):
            if "--step-without-preview" in cmd:
                raise ValueError("STEP_INVALID_BREP")
            return native(cmd, timeout)

        with patch("run.run", side_effect=fail_hard):
            with self.assertRaisesRegex(ValueError, "STEP_INVALID_BREP"):
                run.editing_sample(self.args, self.source, "Edit a test piece")
        self.assertFalse((self.args.run / "results").exists())
