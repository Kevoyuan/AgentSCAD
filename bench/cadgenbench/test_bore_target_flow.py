"""Hard measured constraints and persisted bore binding precede editing."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
from edit import AmbiguousTarget, edit, inspect_features


class BoreTargetFlowTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"

    def test_select_one_axial_stage_and_record_source_bound_id(self):
        export_step(Box(40, 30, 20) - Cylinder(3, 35) - Pos(0, 0, 8) * Cylinder(5, 6), self.source)
        edit(self.source, "Increase the central bore diameter crossing Z=8 mm from 10 mm to 12 mm.", self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertAlmostEqual(report["measured"], 12)
        self.assertEqual(report["boreSelection"]["strategy"], "measured")
        self.assertEqual(report["boreSelection"]["axis"], "Z")
        self.assertAlmostEqual(report["boreSelection"]["sourceDiameterMm"], 10)
        self.assertEqual(len(report["boreSelection"]["sourceSha256"]), 64)
        self.assertEqual(report["boreSelection"]["verifiedOtherAnalyticStageCount"], 1)
        self.assertTrue(any(f["kind"] == "bore" and abs(f["diameter"]-6) < 1e-4
                            for f in inspect_features(import_step(self.root/"output.step"))))

    def test_station_outside_bound_segment_does_not_call_vision(self):
        export_step(Box(40, 30, 20) - Cylinder(3, 35) - Pos(0, 0, 8) * Cylinder(5, 6), self.source)
        with patch("edit_vision.select") as vision:
            with self.assertRaisesRegex(AmbiguousTarget, "axial station"):
                edit(self.source, "Increase the bore diameter crossing Z=0 mm from 10 mm to 12 mm.", self.root,
                     model="never-send")
            vision.assert_not_called()
        self.assertFalse((self.root/"output.step").exists())

    def test_vision_receives_only_top_ranked_measured_candidates(self):
        export_step(Box(60, 30, 12) - Pos(-16, 0, 0) * Cylinder(5, 24)
                    - Cylinder(5, 24) - Pos(16, 0, 0) * Cylinder(3, 24), self.source)
        def select(source, shape, features, text, folder, model, cache, **context):
            self.assertEqual([round(f["diameter"]) for f in features], [10, 10])
            ids = [context["source_feature_ids"][id(f)] for f in features]
            self.assertEqual(len(ids), 2)
            self.assertEqual(context["source_bore_relations"]["version"], "step-bore-relations/1")
            return [features[0]], text, {"conflicts": []}
        with patch("edit_vision.select", side_effect=select) as vision:
            edit(self.source, "Increase the largest bore diameter by 2 mm.", self.root, model="fixture")
            vision.assert_called_once()
        data = json.loads((self.root/"report.json").read_text())["boreSelection"]
        self.assertEqual(data["strategy"], "visual-within-measured-candidates")
        self.assertEqual(len(data["eligibleFeatureIds"]), 2)

    def test_opening_direction_uses_native_rim_not_just_axial_alignment(self):
        export_step(Box(40, 28, 12) - Pos(-8, 0, 5) * Cylinder(3, 8)
                    - Pos(8, 0, -5) * Cylinder(3, 8), self.source)
        edit(self.source, "Increase the bore diameter opening toward +Z from 6 mm to 8 mm.", self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertAlmostEqual(report["target"]["center"][0], -8)
        self.assertAlmostEqual(report["measured"], 8)
        self.assertEqual(report["boreOpeningDirection"], "+Z")
        self.assertEqual(report["boreSelection"]["verifiedOtherAnalyticStageCount"], 1)

    def test_missing_opening_direction_is_not_overridden_by_vision(self):
        export_step(Box(40, 28, 12) - Pos(-8, 0, 5) * Cylinder(3, 8), self.source)
        with patch("edit_vision.select") as vision:
            with self.assertRaisesRegex(AmbiguousTarget, "opening toward"):
                edit(self.source, "Increase the bore diameter opening toward -Z by 2 mm.", self.root,
                     model="never-send")
            vision.assert_not_called()
        self.assertFalse((self.root/"output.step").exists())

    def test_wrong_axis_source_hint_is_not_silently_ignored(self):
        export_step(Box(40, 30, 20) - Cylinder(3, 35), self.source)
        with self.assertRaisesRegex(AmbiguousTarget, "axial station"):
            edit(self.source, "Increase the bore diameter crossing Y=0 mm by 2 mm.", self.root)
        self.assertFalse((self.root/"output.step").exists())
