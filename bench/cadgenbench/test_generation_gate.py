"""Drawing import gates: measured evidence, not acceptance by file existence."""
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import cv2
import numpy as np
from build123d import Box, Pos, Rectangle, Compound, export_step
from workspace import check_step, host_build
from run import evaluate, drawing_step_topology, sample


class GenerationGateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.step = self.root / "part.step"
        self.preview = self.step.with_suffix(".preview.stl")

    def test_unavailable_or_ambiguous_evidence_is_not_a_closed_solid(self):
        def step(count):
            return {"format": "step", "details": {"closedShells": count, "openShells": 0}}

        for formats in [None, [], [step(-1)], [step(True)], [step(1), step(1)]]:
            with self.subTest(formats=formats), self.assertRaisesRegex(ValueError, "STEP_TOPOLOGY_UNKNOWN"):
                drawing_step_topology(json.dumps({"result": {"formats": formats}}))
        with self.assertRaisesRegex(ValueError, "STEP_TOPOLOGY_UNKNOWN"):
            drawing_step_topology("not JSON")

    def test_drawing_readback_distinguishes_closed_cavity_from_separate_material(self):
        image = self.root / "plan.png"
        cv2.imwrite(str(image), np.full((32, 32), 255, np.uint8))
        target = {"size": [10, 10, 10], "holes": [], "views": []}
        cavity = evaluate(
            self.root / "cavity",
            "difference(){cube(10,center=true);cube(2,center=true);}",
            image, target,
        )
        self.assertEqual(cavity["components"], 2)
        self.assertEqual(cavity["stepMaterial"], {"solidCount": 1, "voidCount": 1})
        self.assertEqual(cavity["errors"], [])
        separate = evaluate(
            self.root / "separate", "cube(2); translate([4,0,0]) cube(2);",
            image, {"size": [None, None, None], "holes": [], "views": []},
        )
        self.assertEqual(separate["components"], 2)
        self.assertNotIn("stepMaterial", separate)
        self.assertIn("2 disconnected shell components", separate["errors"])
        self.assertEqual(separate["stepPreflight"]["solidCount"], 2)
        self.assertIsNone(separate["stepPreflight"]["expectedSolidCount"])

    def test_solid_count_contract_runs_before_projection_write_or_native_readback(self):
        image = self.root / "plan.png"
        cv2.imwrite(str(image), np.full((32, 32), 255, np.uint8))
        scad = "cube(4); translate([6,0,0]) cube(2);"
        with patch("run.measure", side_effect=AssertionError("unexpected projection")), \
                patch("workspace.check_step", side_effect=AssertionError("unexpected STEP readback")), \
                patch("run.cached", side_effect=AssertionError("unexpected provider")):
            with self.assertRaisesRegex(ValueError, "STEP_SOLID_COUNT_MISMATCH"):
                host_build(self.root, image, {"scad": scad, "constraints": {"expectedSolidCount": 1}})
        self.assertFalse((self.root / "host/artifacts/output.step").exists())
        self.assertFalse((self.root / "model.step").exists())
        report = json.loads((self.root / "host/report.json").read_text())
        self.assertEqual(report["stepTopologyVersion"], "drawing-step-shells/4")
        evidence = json.loads((self.root / "drawing-preflight-error.json").read_text())
        self.assertEqual(evidence, report["stepPreflight"])
        self.assertEqual((evidence["expectedSolidCount"], evidence["solidCount"]), (1, 2))
        self.assertEqual(sorted(row["boundsMm"]["min"] for row in evidence["shellSamples"]),
                         [[0, 0, 0], [6, 0, 0]])

    def test_drawing_cli_surfaces_preflight_and_preserves_a_multi_solid_contract(self):
        cv2.imwrite(str(self.root / "plan.png"), np.full((32, 32), 255, np.uint8))
        (self.root / "part.scad").write_text("cube(4); translate([6,0,0]) cube(2);")
        for count in (1, 2):
            (self.root / "target.json").write_text(json.dumps({"expectedSolidCount": count}))
            cmd = ["bun", "src/cli/agentscad.ts", "drawing", "build", "plan.png",
                   "--source", "part.scad", "--constraints", "target.json", "--no-repair",
                   "--out", "out", "--workspace", str(self.root), "--json"]
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=60,
                                    env={**os.environ, "AGENTSCAD_CAD_PYTHON": sys.executable})
            payload = json.loads(result.stdout)
            self.assertEqual(payload["execution"]["llmCalls"], 0)
            if count == 1:
                self.assertEqual(result.returncode, 5, payload)
                self.assertFalse((self.root / "out").exists())
                self.assertEqual(payload["errors"][0]["code"], "VERIFICATION_FAILED")
                failure = payload["errors"][0]["details"]
                self.assertEqual(failure["measurementStage"], "pre_step_export")
                self.assertEqual(failure["drawingFailure"], "STEP_SOLID_COUNT_MISMATCH")
                self.assertEqual(failure["stepPreflight"]["solidCount"], 2)
            else:
                self.assertEqual(result.returncode, 0, payload)
                summary = json.loads((self.root / "out/summary.json").read_text())
                self.assertEqual(summary["diagnostics"]["stepPreflight"]["status"], "PASS")
                self.assertEqual(summary["diagnostics"]["stepReadback"]["solidCount"], 2)
                self.assertTrue((self.root / "out/model.step").is_file())

    def test_stray_open_shell_is_rejected_even_with_a_valid_solid(self):
        sheet = (Pos(0, 0, 12) * Rectangle(8, 8)).faces()[0]
        export_step(Compound(children=[Box(20, 12, 4), sheet]), self.step)
        with self.assertRaisesRegex(ValueError, "STEP_OPEN_SHELL"):
            check_step(self.step)
        self.assertFalse(self.preview.exists())

    def test_closed_multi_solid_is_not_a_false_positive(self):
        export_step(Compound(children=[Box(20, 12, 4), Pos(30, 0, 0) * Box(8, 8, 2)]), self.step)
        check_step(self.step)
        self.assertTrue(self.preview.exists())

    def test_labeled_solid_count_does_not_change_default_gate(self):
        parts = Compound(children=[Box(20, 12, 4), Pos(30, 0, 0) * Box(8, 8, 2)])
        export_step(parts, self.step)
        with self.assertRaisesRegex(ValueError, "STEP_SOLID_COUNT_MISMATCH: expected 1 solids, measured 2"):
            check_step(self.step, expected_solid_count=1)
        self.assertFalse(self.preview.exists())
        self.assertEqual(check_step(self.step, expected_solid_count=2)["solidCount"], 2)
        self.assertEqual(check_step(self.step)["solidCount"], 2)

    def test_a_void_does_not_count_as_a_separate_solid(self):
        part = Box(20, 12, 10) - Box(4, 4, 4)
        export_step(part, self.step)
        evidence = check_step(self.step, expected_solid_count=1)
        self.assertEqual(evidence["solidCount"], 1)
        self.assertEqual(evidence["shellCount"], 2)

    def test_preview_success_does_not_prove_every_face_was_meshed(self):
        export_step(Box(20, 12, 4), self.step)
        # Isolate a writer that returns True despite missing face triangulation.
        # A fresh imported B-rep carries no triangulation until meshed.
        with patch("build123d.export_stl", return_value=True):
            with self.assertRaisesRegex(ValueError, "STEP_UNMESHED_FACE"):
                check_step(self.step)

    def test_repair_sees_mixed_export_before_projection_or_selection(self):
        # The actual export API intentionally supports surface models.
        response = json.dumps({"result": {"formats": [{"format": "step", "details": {
            "representation": "mixed", "closedShells": 1, "openShells": 2,
        }}]}})
        with patch("run.run", return_value=response):
            report = evaluate(self.root / "draft", "cube(4);", self.root / "drawing.png", {})
        self.assertEqual(report["stepTopology"], {"closedShells": 1, "openShells": 2})
        self.assertIn("STEP_OPEN_SHELL", report["failure"])
        self.assertIn("STEP_OPEN_SHELL", (self.root / "draft/report.json").read_text())

    def test_single_repair_gets_topology_feedback_and_must_pass_real_readback(self):
        # Only the model is stubbed. Render both drafts, measure and reimport
        # the accepted candidate through the same gate as the native CLI.
        case = self.root / "example"
        case.mkdir()
        (case / "description.yaml").write_text("task: generation")
        image = case / "input.png"
        cv2.imwrite(str(image), np.full((32, 32), 255, np.uint8))
        args = SimpleNamespace(
            task="generation", run=self.root, out=self.root, no_repair=False,
            vision="stub", repair="stub", check=Path(__file__).with_name("workspace.py"),
        )
        source = "polyhedron(points=[[0,0,0],[0,20,0],[10,0,0],[0,0,3]],faces=[[2,1,0],[3,2,0],[3,1,2]"
        draft = {"sha256": hashlib.sha256(image.read_bytes()).hexdigest(),
                 "scad": source + "]);", "spec": {"features": []}}
        observations = {"size": [10, 20, 3], "holes": [], "views": []}
        with patch("run.cached", side_effect=[draft, observations, source + ",[3,0,1]]);"]) as model:
            result = sample(args, case)
        self.assertEqual(model.call_count, 3)
        self.assertEqual(result["selected"], "repair")
        feedback = json.loads(Path(model.call_args.args[1][-1]).read_text())
        self.assertIn("STEP_NO_SOLID", feedback["failure"])
        self.assertFalse((Path(model.call_args.args[1][-1]).parent / "artifacts/output.step").exists())
        self.assertEqual(feedback["stepPreflight"]["boundaryEdges"], 3)
        self.assertEqual(feedback["stepPreflight"]["edgeSamples"][0]["kind"], "boundary")
        self.assertEqual(result["diagnostics"]["stepPreflight"]["status"], "PASS")
        self.assertEqual(feedback["stepTopology"], {"closedShells": 0, "openShells": 1})
        self.assertEqual(result["diagnostics"]["stepTopology"], {"closedShells": 1, "openShells": 0})
        self.assertEqual(result["diagnostics"]["errors"], [])
        self.assertTrue((self.root / "results/example/output.step").is_file())

    def test_host_invalid_solid_produces_no_delivery_or_model_call(self):
        response = json.dumps({"result": {"formats": [{"format": "step", "details": {
            "representation": "shell_based_surface_model", "closedShells": 0, "openShells": 1,
        }}]}})
        with patch("run.run", return_value=response), patch("run.cached", side_effect=AssertionError):
            with self.assertRaisesRegex(ValueError, "STEP_NO_SOLID"):
                host_build(self.root, self.root / "drawing.png", {"scad": "cube(2);"})
        self.assertFalse((self.root / "model.step").exists())
        self.assertFalse((self.root / "summary.json").exists())
