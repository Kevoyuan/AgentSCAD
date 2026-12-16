import json
import tempfile
import unittest
from pathlib import Path

from build123d import Box, Pos, export_step
from workspace import retain_review_candidate
from review_checkpoint import record_readback_checkpoint


class ReviewCandidateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.trial = self.root / "work"
        self.trial.mkdir()
        self.file = self.trial / "candidate.step"
        export_step(Box(10, 8, 4), self.file)
        self.write_readback(4, 4)
        self.error = {"status": "INCONCLUSIVE", "reason": "Partition mass failed to converge"}

    def write_readback(self, measured, expected):
        (self.trial / "readback.json").write_text(json.dumps({
            "operation": "axialTrim", "measured": measured, "expected": expected,
        }))

    def checkpoint(self):
        record_readback_checkpoint(self.trial, json.loads(
            (self.trial / "readback.json").read_text()), 1e-4)

    def test_single_closed_candidate_uses_review_names_and_never_promotes(self):
        self.checkpoint()
        before = self.file.read_bytes()
        self.assertTrue(retain_review_candidate(self.root, self.trial, self.error))
        self.assertEqual((self.root / "review.step").read_bytes(), before)
        self.assertFalse((self.root / "model.step").exists())
        report = json.loads((self.root / "review.json").read_text())
        self.assertFalse(report["accepted"])
        self.assertTrue(report["reviewRequired"])
        self.assertEqual(report["verificationStatus"], "INCONCLUSIVE")
        self.assertEqual(report["nativeReadback"]["solidCount"], 1)

    def test_measured_mismatch_never_retained(self):
        self.write_readback(3, 4)
        self.checkpoint()
        self.assertFalse(retain_review_candidate(self.root, self.trial, self.error))
        self.write_readback(4, 4)
        self.checkpoint()
        self.assertFalse(retain_review_candidate(self.root, self.trial, {"status": "MISMATCH"}))
        self.assertFalse((self.root / "review.step").exists())

    def test_no_readback_or_multiple_solids_not_retained(self):
        (self.trial / "readback.json").unlink()
        self.assertFalse(retain_review_candidate(self.root, self.trial, self.error))
        self.write_readback(4, 4)
        export_step(Box(10, 8, 4) + Pos(20, 0, 0) * Box(10, 8, 4), self.file)
        self.checkpoint()
        self.assertFalse(retain_review_candidate(self.root, self.trial, self.error))
        self.assertFalse((self.root / "review.step").exists())

    def test_review_needs_candidate_bound_checkpoint_not_just_dimensions(self):
        self.assertFalse(retain_review_candidate(self.root, self.trial, self.error))
        self.checkpoint()
        self.assertTrue(retain_review_candidate(self.root, self.trial, self.error))
        self.file.write_bytes(self.file.read_bytes() + b"\n")
        self.assertFalse(retain_review_candidate(self.root, self.trial, self.error))

    def test_timeout_classification_uses_checkpoint_not_stage_name(self):
        import subprocess
        import run
        from types import SimpleNamespace
        from unittest.mock import patch

        source = self.root / "source"
        source.mkdir()
        (source / "source.step").write_bytes(self.file.read_bytes())
        for stage, checkpoint, opted_in, expected in (
                ("new_verifier_name_not_on_any_list", True, True, True),
                ("roundtrip_cell_1_difference", False, True, False),
                ("roundtrip_cell_1_difference", True, False, True)):
            run_dir = Path(tempfile.mkdtemp(dir=self.root))

            def interrupted(cmd, timeout):
                trial = Path(cmd[4])
                (trial / "timings.json").write_text(json.dumps({"active": stage}))
                (trial / "candidate.step").write_bytes(self.file.read_bytes())
                (trial / "readback.json").write_bytes((self.trial / "readback.json").read_bytes())
                if checkpoint:
                    record_readback_checkpoint(trial, json.loads(
                        (trial / "readback.json").read_text()), 1e-4)
                raise subprocess.TimeoutExpired(cmd, timeout)

            args = SimpleNamespace(run=run_dir, no_edit_vision=True,
                                   retain_review_candidate=opted_in)
            with patch("run.run", side_effect=interrupted):
                with self.assertRaisesRegex(ValueError, "timed out"):
                    run.editing_sample(args, source, "Trim a prepared fixture")
            trial = run_dir / "work/source"
            marker = trial / "verification-error.json"
            self.assertEqual(marker.exists(), expected)
            if expected:
                data = json.loads(marker.read_text())
                self.assertEqual(data["status"], "INCONCLUSIVE")
                if opted_in:
                    self.assertTrue(retain_review_candidate(run_dir, trial, data))
                    self.assertTrue((run_dir / "review.step").exists())
            self.assertFalse((run_dir / "model.step").exists())
