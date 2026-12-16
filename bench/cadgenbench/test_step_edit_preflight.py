"""Non-mutating preflight must not replace the native edit or its proofs."""
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, export_step, import_step
from step_edit_preflight import classify_intent, preflight
from test_rounded_block_extend import fixture, plan


class StepEditPreflightTest(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name)
        self.source = self.root/"part.step"

    def snapshot(self):
        return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in self.root.iterdir()}

    def mounted(self, **args):
        export_step(fixture(**args), self.source)
        return import_step(self.source)

    def test_scoped_raw_classifier_does_not_shadow_native_programs(self):
        for text in (
            "Decrease the height of the hex boss by 1 mm.",
            "Increase the distance of the furthest edge in the +Z direction by 4 mm.",
            "Decrease the diameter of the central bore by 2 mm.",
            "Extend the furthest face in the +Z direction by 4 mm.",
            "Decrease the overall thickness of the part from 14mm to 10mm and drill a hole.",
            "Drill a hole. Add a 2 mm fillet to the outer edge of this flange's +Y face.",
            "Remove the fillet from the curved lip of the housing.",
        ):
            with self.subTest(text=text):
                self.assertIsNone(classify_intent(text))

    def test_flange_radius_does_not_fall_through_to_length_error(self):
        text = ("The flange carries a bolt ring. The back is already rounded. "
                "Add a 2.5 mm fillet to the outer edge of this flange's +Y face.")
        shape = self.mounted()
        before = self.snapshot()
        result = preflight(self.source, shape, instruction=text)
        self.assertEqual((result["status"], result["reason"]),
                         ("unsupportedOperation", "FLANGE_PERIMETER_FILLET_UNSUPPORTED"))
        self.assertEqual(result["observations"]["requestedRadiusMm"], 2.5)
        self.assertEqual(result["observations"]["requestedFaceAxis"], "Y")
        self.assertEqual(result["executionStatus"], "notRun")
        self.assertEqual(before, self.snapshot())

    def test_qualifying_a_matching_thickness_does_not_supply_intent(self):
        export_step(Box(38,25,14), self.source)
        shape = import_step(self.source)
        text = "Decrease the overall thickness of the part by 4 mm from 14 mm to 10 mm."
        result = preflight(self.source, shape, instruction=text)
        self.assertEqual(result["status"], "needsClarification")
        self.assertEqual(result["proposedOperator"], "trimToAxialBounds")
        self.assertEqual(result["observations"]["matchingThicknessAxes"], ["Z"])
        self.assertIn("fixedSideOrMidplane", result["requiredFacts"])
        self.assertNotIn("plan", result)
        contradictory = preflight(self.source, shape, instruction=text.replace("by 4 mm", "by 3 mm"))
        self.assertEqual(contradictory["reason"], "CONTRADICTORY_REQUESTED_DIMENSIONS")
        self.assertEqual(set(self.snapshot()), {"part.step"})

    def test_typed_trim_only_qualifies_strict_measured_subset(self):
        export_step(Box(38,25,14), self.source)
        shape = import_step(self.source)
        s = dict(kind="trimToAxialBounds", axis="Z", expectedMinMm=-7, expectedMaxMm=7,
                 targetMinMm=-7, targetMaxMm=3)
        before = self.snapshot()
        result = preflight(self.source, shape, operation=s)
        self.assertEqual(result["status"], "eligible")
        self.assertFalse(result["candidateVerified"])
        self.assertEqual(result["sourceSha256"], before["part.step"])
        self.assertEqual(preflight(self.source, shape, operation=dict(s, expectedMaxMm=8))["reason"],
                         "SOURCE_AXIAL_BOUNDS_MISMATCH")
        self.assertEqual(preflight(self.source, shape, operation=dict(s, targetMaxMm=8))["reason"],
                         "NOT_STRICT_AXIAL_SUBSET")
        self.assertEqual(before, self.snapshot())

    def test_raw_block_needs_both_explicit_faces_without_native_rewrite(self):
        shape = self.mounted()
        text = "Increase the height of the rounded rectangular block joined to two cylindrical sections from 12 to 15 mm."
        with patch("rounded_block_extend.qualify_rounded_block_source", side_effect=AssertionError):
            result = preflight(self.source, shape, instruction=text)
        self.assertEqual(result["status"], "needsClarification")
        self.assertIn("fixedParentFace", result["requiredFacts"])
        self.assertIn("movingTerminalFace", result["requiredFacts"])
        self.assertEqual(result["observations"]["proposedHeightMm"], 15)
        self.assertEqual(set(self.snapshot()), {"part.step"})

    def test_typed_native_eligibility_does_not_serialize_candidate(self):
        shape = self.mounted(rotated=True)
        s = plan(shape)
        before = self.snapshot()
        with patch("rounded_block_extend._ENTITY") as renderer:
            renderer.sub.side_effect = AssertionError("candidate rendering forbidden")
            result = preflight(self.source, shape, operation=s, source_sha256=before["part.step"])
            self.assertFalse(renderer.sub.called)
        self.assertEqual(result["status"], "eligible")
        self.assertEqual(result["observations"]["fixedPlaneMm"], 0)
        self.assertEqual(result["observations"]["roundRadiusMm"], 1.5)
        self.assertFalse(result["candidateVerified"])
        self.assertEqual(before, self.snapshot())

    def test_coplanar_unattached_parent_is_geometry_refusal_not_wrong_face_guess(self):
        from test_rounded_block_extend import catalog
        shape = self.mounted(decoy_datum=True)
        s = plan(shape)
        other, = [a for a in catalog(shape) if abs(a["centerMm"][2]) < 1e-5 and a["centerMm"][0]>22]
        s.update(expectedFixedCenterMm=other["centerMm"], expectedFixedAreaMm2=other["areaMm2"])
        result = preflight(self.source, shape, operation=s)
        self.assertEqual(result["status"], "unsupportedGeometry")
        self.assertEqual(result["reason"], "NATIVE_RECTANGULAR_TERMINAL_TRIM_UNSUPPORTED")
        self.assertEqual(preflight(self.source, shape, operation=s, source_sha256="0"*64)["reason"],
                         "SOURCE_DIGEST_MISMATCH")
        self.assertEqual(set(self.snapshot()), {"part.step"})

    def test_post_failure_hint_omits_heavy_raw_scans_but_not_typed_checks(self):
        shape = self.mounted()
        with (patch("step_edit_preflight._measured_intervals", side_effect=AssertionError),
              patch("step_edit_preflight._rectangle_hints", side_effect=AssertionError)):
            trim = preflight(self.source, shape, include_hints=False,
                             instruction="Reduce the overall thickness of the part from 34 mm to 30 mm.")
            block = preflight(self.source, shape, include_hints=False,
                              instruction="Increase the height of the rectangular block attached to two cylindrical sections from 12 to 15 mm.")
        for result in (trim,block):
            self.assertEqual(result["status"], "needsClarification")
            self.assertFalse(result["observations"]["geometryHintsIncluded"])
            self.assertFalse(result["candidateVerified"])
        self.assertNotIn("matchingThicknessAxes", trim["observations"])
        self.assertNotIn("rectangularCapHints", block["observations"])
        self.assertEqual(preflight(self.source,shape,operation=plan(shape),include_hints=False)["status"], "eligible")
