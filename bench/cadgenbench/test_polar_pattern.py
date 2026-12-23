"""Tests for general polar pattern count change operator (changePolarPatternCount)."""
import json
from pathlib import Path
import tempfile
import unittest

from unittest.mock import patch

from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
from edit import edit, sha256_file
import polar_pattern
from polar_pattern import PolarPatternError, PolarPatternMismatch, _verify_protruding_feature_count


class PolarPatternTest(unittest.TestCase):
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

    def _finned_disc(self, count: int):
        hub = (Cylinder(30, 8) - Cylinder(6, 12)).solids()[0]
        fins = [Rot(0, 0, k * (360.0 / count)) * (Pos(33, 0, 0) * Box(12, 3, 6)) for k in range(count)]
        fused = hub.fuse(*fins)
        self.assertEqual(len(fused.solids()), 1)
        return fused.solids()[0], hub, fins[0]

    def test_reduce_seven_fins_to_five(self):
        solid, _, _ = self._finned_disc(7)
        rep, out = self._run(solid, {
            "kind": "changePolarPatternCount",
            "axis": "Z",
            "axisCenterMm": [0.0, 0.0, 0.0],
            "sourceCount": 7,
            "targetCount": 5,
        })
        self.assertEqual(rep["sourceCount"], 7)
        self.assertEqual(rep["targetCount"], 5)
        self.assertAlmostEqual(rep["volumeErrorMm3"], 0.0, places=2)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], -2.0 * rep["meanFeatureVolumeMm3"], places=1)
        self.assertTrue(out.is_valid)
        self.assertEqual(len(out.solids()), 1)

    def test_increase_four_fins_to_six(self):
        solid, _, _ = self._finned_disc(4)
        rep, out = self._run(solid, {
            "kind": "changePolarPatternCount",
            "axis": "Z",
            "axisCenterMm": [0.0, 0.0, 0.0],
            "sourceCount": 4,
            "targetCount": 6,
        })
        self.assertEqual(rep["targetCount"], 6)
        self.assertAlmostEqual(rep["measuredVolumeDelta"], 2.0 * rep["meanFeatureVolumeMm3"], places=1)
        self.assertTrue(out.is_valid)

    def test_wrong_source_count_rejected(self):
        solid, _, _ = self._finned_disc(7)
        with self.assertRaises(PolarPatternError):
            self._run(solid, {
                "kind": "changePolarPatternCount",
                "axis": "Z",
                "axisCenterMm": [0.0, 0.0, 0.0],
                "sourceCount": 6,
                "targetCount": 5,
            })

    def _axially_protruding_disc(self, count: int, *, uneven: bool = False):
        hub = (Cylinder(30, 8) - Cylinder(6, 12)).solids()[0]
        fins = [
            Rot(0, 0, k * (360.0 / count)) * (
                Pos(33, 0, 4) * Box(12, 4.0 if (uneven and k == 0) else 3.0, 12)
            )
            for k in range(count)
        ]
        fused = hub.fuse(*fins)
        self.assertEqual(len(fused.solids()), 1)
        return fused.solids()[0], hub

    def test_protruding_slab_fallback_and_wrong_count(self):
        solid, hub = self._axially_protruding_disc(5)
        res = _verify_protruding_feature_count(solid.wrapped, hub.wrapped, 2, 5)
        self.assertIsNotNone(res)
        vols, _, info = res
        self.assertEqual(len(vols), 5)
        self.assertEqual(info["band"], "upper")
        self.assertIsNone(_verify_protruding_feature_count(solid.wrapped, hub.wrapped, 2, 4))

        uneven, hub_u = self._axially_protruding_disc(5, uneven=True)
        self.assertIsNone(_verify_protruding_feature_count(uneven.wrapped, hub_u.wrapped, 2, 5))

        orig = polar_pattern._extract_uniform_features
        calls = {"n": 0}

        def fail_on_readback(*args, **kwargs):
            calls["n"] += 1
            if calls["n"] >= 2:
                return None, None, None, None
            return orig(*args, **kwargs)

        src7, _ = self._axially_protruding_disc(7)
        with patch.object(polar_pattern, "_extract_uniform_features", side_effect=fail_on_readback):
            rep, out = self._run(src7, {
                "kind": "changePolarPatternCount",
                "axis": "Z",
                "axisCenterMm": [0.0, 0.0, 0.0],
                "sourceCount": 7,
                "targetCount": 5,
            })
        self.assertEqual(rep["verification"], "meridian-hub-extraction-and-protruding-slab-count")
        self.assertIsNone(rep["targetFeatureVolumesMm3"])
        self.assertEqual(rep["protrudingSlabVerification"]["band"], "upper")
        self.assertTrue(out.is_valid)

        calls["n"] = 0
        with (
            patch.object(polar_pattern, "_extract_uniform_features", side_effect=fail_on_readback),
            patch.object(polar_pattern, "_verify_protruding_feature_count", return_value=None),
        ):
            with self.assertRaises(PolarPatternMismatch):
                self._run(src7, {
                    "kind": "changePolarPatternCount",
                    "axis": "Z",
                    "axisCenterMm": [0.0, 0.0, 0.0],
                    "sourceCount": 7,
                    "targetCount": 5,
                })


if __name__ == "__main__":
    unittest.main()
