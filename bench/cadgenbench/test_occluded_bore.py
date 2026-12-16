"""Partial-depth CAD evidence must not certify a whole-part through hole."""

import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np
import trimesh

import measure


class LocalBoreTest(unittest.TestCase):
    def measure(self, mesh):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            mesh.export(root / "model.stl")
            cv2.imwrite(str(root / "drawing.png"), np.full((30, 30), 255, np.uint8))
            return measure.measure(
                root / "model.stl", root / "drawing.png",
                {"views": [], "holes": [{"diameter": 12, "count": 1, "centers": []}],
                 "size": [None] * 3}, root,
            )

    def test_occluded_annulus_is_reported_but_not_accepted_as_through(self):
        ring = trimesh.creation.annulus(r_min=6, r_max=20, height=8, sections=24)
        cover = trimesh.creation.box(extents=[16, 16, 1]).apply_translation([0, 0, -8])
        report = self.measure(ring + cover)
        self.assertEqual(report["holes"], [])
        self.assertIn("Unmatched vertical through bore", " ".join(report["errors"]))
        supplement = report.get("localBoreEvidence", {})
        self.assertEqual(supplement.get("scope"), "STL_LOCAL_RIMS_ONLY")
        walls = supplement["walls"]
        self.assertEqual(len(walls), 1)
        self.assertEqual(walls[0]["zIntervalMm"], [-4, 4])
        self.assertAlmostEqual(walls[0]["circumscribedDiameterMm"], 12, places=3)
        self.assertEqual(walls[0]["centerFromPlanMidpointMm"], [0, 0])
        self.assertEqual(supplement["throughStatus"], "NOT_RUN")
        self.assertEqual(walls[0]["projectedBlocker"]["zMm"], -7.5)
        self.assertGreater(walls[0]["projectedBlocker"]["patchAreaMm2"], 0)

    def test_visible_through_hole_does_not_trigger_extra_work(self):
        report = self.measure(trimesh.creation.annulus(r_min=6, r_max=20, height=8, sections=64))
        self.assertEqual(report["errors"], [])
        self.assertNotIn("localBoreEvidence", report)

    def test_blind_hole_is_not_two_open_rims(self):
        # Silhouette is closed. Even a perfectly regular, inward-facing
        # vertical wall ends at a floor; the floor normal points upward.
        profile = np.array([[0, -4], [20, -4], [20, 4], [6, 4], [6, 0], [0, 0], [0, -4]])
        part = trimesh.creation.revolve(profile, sections=24)
        self.assertTrue(part.is_volume)
        report = self.measure(part)
        self.assertIn("Unmatched vertical through bore", " ".join(report["errors"]))
        self.assertEqual(report["localBoreEvidence"]["walls"], [])

        openings = report["localBoreEvidence"]["unpairedUpperRims"]
        self.assertEqual(len(openings), 1)
        self.assertEqual(openings[0]["zMm"], 4)
        self.assertEqual(openings[0]["projectedBlocker"]["zMm"], 0)

    def test_partially_obstructed_aperture_does_not_depend_on_center_probe(self):
        ring = trimesh.creation.annulus(r_min=6, r_max=20, height=8, sections=24)
        blocker = trimesh.creation.box(extents=[6, 8, 2]).apply_translation([6, 0, -7])
        evidence = measure.local_bore_evidence(ring + blocker)
        self.assertEqual(evidence["walls"][0]["projectedBlocker"]["zMm"], -6)
        self.assertEqual(evidence["throughStatus"], "NOT_RUN")

    def test_outer_boss_is_not_a_bore(self):
        report = self.measure(trimesh.creation.cylinder(radius=6, height=8, sections=24))
        self.assertEqual(report["localBoreEvidence"]["walls"], [])

    def test_asymmetric_ellipse_is_not_a_circular_wall(self):
        part = trimesh.creation.annulus(r_min=6, r_max=20, height=8, sections=48)
        part.apply_scale([1.2, 1, 1])
        report = self.measure(part)
        self.assertEqual(report["localBoreEvidence"]["walls"], [])

    def test_local_evidence_uses_plan_midpoint_and_distinct_depths(self):
        a = trimesh.creation.annulus(r_min=6, r_max=20, height=8, sections=24)
        b = a.copy().apply_translation([6, 2, -15])
        report = self.measure(a + b)
        walls = report["localBoreEvidence"]["walls"]
        self.assertEqual(len(walls), 2)
        self.assertEqual({tuple(w["centerFromPlanMidpointMm"]) for w in walls}, {(-3,-1),(3,1)})
        self.assertEqual({tuple(w["zIntervalMm"]) for w in walls}, {(-4,4),(-19,-11)})
        self.assertEqual(report["holes"], [])
