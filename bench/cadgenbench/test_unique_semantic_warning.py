from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from build123d import Box, Cylinder, Pos, Rot, import_step
from bore_spacing_evidence import SpacingConflict
from edit import AmbiguousBoreDatum, edit, inspect_features, resize
from step_edit_preflight import preflight
import test_fill_through_bore as fixtures


RESIZE = "Decrease the diameter of the horizontal bore from 16 mm to 9 mm."
SPACE = ("Two holes with axes collinear with Y aligned along the Z axis. "
         "Increase their spacing from 19mm apart center-to-center to 28mm apart.")


def plate(count=2):
    shape = Box(80, 46, 8)
    for i in range(count):
        shape -= Pos((i - 1) * 22, 0, 0) * Cylinder(3, 16)
    return shape


class UniqueSemanticWarningTest(unittest.TestCase):
    source = fixtures.FillThroughBoreTest.source
    apply = fixtures.FillThroughBoreTest.apply
    rejected = fixtures.FillThroughBoreTest.rejected

    def test_horizontal_bore(self):
        for crossing in (False, True):
            with self.subTest(crossing=crossing):
                shape = Box(42, 34, 24) - Rot(90, 0, 0) * Cylinder(6, 50)
                if crossing:
                    shape -= Cylinder(3, 32)
                self.source(shape)
                report = self.apply(text=RESIZE)
                warning, = report["warnings"]
                self.assertEqual(warning["code"], "SOURCE_DIMENSION_MISMATCH_UNIQUE_MATCH")
                self.assertEqual((warning["axis"], warning["assumedUpAxis"]), ("Y", "Z"))
                self.assertAlmostEqual(warning["measuredDiameterMm"], 12)
                self.assertAlmostEqual(report["measured"], 9)
                if crossing:
                    self.assertLess(report["localAnnulusProof"]["missingMm3"], .001)
                    after = import_step(self.root / "output.step")
                    self.assertFalse(after.is_inside((0, 0, 5)))

    def test_interrupted_orientation_requires_more_than_half_coverage(self):
        def partial(coverage):
            return dict(kind="partial cylinder", axis="Y", diameter=12, coverage=coverage)

        graph = dict(truncated=False, ungroupedFeatureIds=[], bores=[dict(stages=[
            dict(featureId=i, profile="interruptedCylinder") for i in range(2)])])
        with patch("bore_relations.bore_relations", return_value=graph), patch("edit.resize_interrupted") as run:
            for coverage in (.25, .5, .500001):
                with self.subTest(coverage=coverage):
                    features = [partial(coverage), partial(.9)]
                    run.reset_mock()
                    run.return_value = (None, None, {})
                    if coverage > .5:
                        with self.assertRaises(AmbiguousBoreDatum):
                            resize(None, features, RESIZE.lower(), -9, absolute=True)
                        run.assert_not_called()
                    else:
                        _, _, report = resize(None, features, RESIZE.lower(), -9, absolute=True)
                        self.assertIs(run.call_args.args[3], features[1])
                        self.assertEqual(report["warnings"][0]["code"], "SOURCE_DIMENSION_MISMATCH_UNIQUE_MATCH")

    def test_shrink_terminating_in_transverse_bore(self):
        shape = Box(50, 60, 32) - Cylinder(11, 40)
        shape -= Pos(0, 16, 0) * Rot(90, 0, 0) * Cylinder(6, 32)
        self.source(shape)
        report = self.apply(text=RESIZE)
        self.assertAlmostEqual(report["measured"], 9)
        self.assertLess(report["localAnnulusProof"]["missingMm3"], .001)
        after = import_step(self.root / "output.step")
        self.assertFalse(after.is_inside((0, 10, 5)))
        self.assertTrue(after.is_inside((0, 14, 5)))

    def test_explicit_up_and_enlargement(self):
        for crossing in (False, True):
            shape = Box(42, 34, 24) - Rot(90, 0, 0) * Cylinder(6, 50)
            if crossing:
                shape -= Cylinder(3, 32)
            self.source(shape)
            report = self.apply(text="Increase the vertical bore diameter (Y-up) from 11 mm to 14 mm.")
            warning, = report["warnings"]
            self.assertIsNone(warning["assumedUpAxis"])
            self.assertEqual(warning["upAxis"], "Y")
            self.assertAlmostEqual(report["measured"], 14)

    def test_multiple_horizontal(self):
        self.source(Rot(90, 0, 0) * plate())
        with self.assertRaises(AmbiguousBoreDatum):
            edit(self.path, RESIZE.replace("9 mm", "4 mm"), self.root)
        self.assertTrue((self.root / "ambiguous.json").exists())

    def test_unique_pair(self):
        self.source(plate())
        advisory = preflight(self.path, import_step(self.path), instruction=SPACE)
        report = self.apply(text=SPACE)
        self.assertEqual(report["warnings"], advisory["warnings"])
        warning, = report["warnings"]
        self.assertEqual(warning["code"], "BORE_PAIR_SOURCE_MISMATCH_UNIQUE_MATCH")
        self.assertEqual((warning["measuredBoreAxis"], warning["measuredSpacingAxis"]), ("Z", "X"))
        self.assertAlmostEqual(warning["measuredSpacingMm"], 22)
        xs = sorted(f["center"][0] for f in inspect_features(import_step(self.root / "output.step")))
        self.assertEqual(xs, [-25, 3])

    def test_unique_pair_with_conflicting_far_end(self):
        request = SPACE.replace("Z axis.", "Z axis at the far end of the part in the X direction.")
        self.source(plate())
        advisory = preflight(self.path, import_step(self.path), instruction=request)
        report = self.apply(text=request)
        self.assertEqual(report["warnings"], advisory["warnings"])
        warning, = report["warnings"]
        self.assertEqual(warning["code"], "BORE_PAIR_SOURCE_MISMATCH_UNIQUE_MATCH")
        self.assertEqual(warning["requestedFarAxis"], "X")
        self.assertEqual(warning["datum"], "symmetricMidpoint")
        xs = sorted(f["center"][0] for f in inspect_features(import_step(self.root / "output.step")))
        self.assertEqual(xs, [-25, 3])

    def test_spacing_or_axes_alone(self):
        for request in (SPACE.replace("19mm", "22mm"),
                        SPACE.replace("with Y", "with Z").replace("the Z axis", "the X axis")):
            self.source(plate())
            report = self.apply(text=request)
            self.assertEqual(report["warnings"][0]["code"], "BORE_PAIR_SOURCE_MISMATCH_UNIQUE_MATCH")
            self.assertAlmostEqual(report["measured"], 28)

    def test_nonunique_pair(self):
        for count in (1, 3):
            self.source(plate(count))
            with self.assertRaises(SpacingConflict):
                edit(self.path, SPACE, self.root)
            self.assertTrue((self.root / "ambiguous.json").exists())

    def test_truncated_pair_catalog(self):
        self.source(plate(3))
        with patch("bore_spacing_evidence._MAX_PAIRS", 1):
            advisory = preflight(self.path, import_step(self.path), instruction=SPACE)
            self.assertTrue(advisory["observations"]["spacingWitnesses"]["catalogTruncated"])
            self.assertEqual(advisory["status"], "needsClarification")
            with self.assertRaises(SpacingConflict):
                edit(self.path, SPACE, self.root)

    def test_strict_plans(self):
        features = self.source(plate(1))
        self.rejected(dict(kind="resizeBore", featureId=0, axis="Z", centerMm=features[0]["center"],
                           expectedDiameterMm=8, targetDiameterMm=4))
        features = self.source(plate())
        members = [dict(featureId=i, axis=f["axis"], centerMm=f["center"],
                        expectedStartMm=f["start"], expectedEndMm=f["end"],
                        expectedDiameterMm=f["diameter"]) for i, f in enumerate(features)]
        self.rejected(dict(kind="relocateBorePair", members=members, spacingAxis="X",
                           expectedSpacingMm=19, targetSpacingMm=28))
        self.assertTrue((self.root / "ambiguous.json").exists())
