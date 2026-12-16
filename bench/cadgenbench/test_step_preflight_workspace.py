"""Public preflight is focused, read-only, and independent of the edit stage."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, export_step
from edit import sha256_file
from workspace import workspace


class WorkspaceStepPreflightTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        folder = self.root / "input"
        folder.mkdir()
        self.source = folder / "test.step"
        export_step(Box(30, 20, 12), self.source)
        self.digest = sha256_file(self.source)

    def call(self, **args):
        (self.root / "settings.json").write_text(json.dumps({"inspect":True, **args}))
        workspace(self.root)
        self.assertEqual(self.digest, sha256_file(self.source))
        self.assertFalse((self.root / "model.step").exists())
        self.assertFalse((self.root / "work").exists())
        return json.loads((self.root / "summary.json").read_text())

    def test_explicit_intent_does_not_run_full_inventory_or_edit(self):
        with patch("edit.inspect_features", side_effect=AssertionError("unused feature inventory")), \
             patch("edit.opening_datums", side_effect=AssertionError("unused opening scan")), \
             patch("run.sample", side_effect=AssertionError("advisory requested an edit")):
            r = self.call(text="Decrease the overall thickness of the part by 2mm from 12mm to 10mm.")
        self.assertEqual(r["inspectionScope"], "editPreflight")
        self.assertEqual(r["sourceSha256"], self.digest)
        self.assertEqual(r["stepEditPreflight"]["status"], "needsClarification")
        self.assertFalse(r["stepEditPreflight"]["candidateVerified"])
        self.assertNotIn("features", r)

    def test_default_inspection_keeps_full_inventory(self):
        r = self.call(text="")
        self.assertIn("features", r)
        self.assertIn("planarFaces", r)
        self.assertNotIn("stepEditPreflight", r)

    def test_stale_typed_preflight_does_not_bind_features(self):
        with patch("edit.inspect_features", side_effect=AssertionError("unused feature inventory")), \
             patch("step_edit_preflight.preflight", side_effect=AssertionError("bound stale source")):
            r = self.call(stepPlan={"version":1,"sourceSha256":"a"*64,"operation":{"kind":"trimToAxialBounds"}})
        self.assertEqual(r["stepEditPreflight"]["reason"], "SOURCE_PLAN_MISMATCH")
        self.assertFalse(r["stepEditPreflight"]["candidateVerified"])
