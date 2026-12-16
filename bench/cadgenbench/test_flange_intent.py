"""Independent language entry points, one immutable geometry contract."""
import unittest
from unittest.mock import patch

from build123d import import_step

from edit import edit
import test_fill_through_bore as fixtures
from test_flange_perimeter_fillet import instruction, native, rim, source_flange


VARIANT = (
    "Fillet the outer rim of the +Z flange face with a radius of 1.25 mm; "
    "the +Z face is sharp; the -Z face is already rounded. "
    "Use the widest interior flange in the XY plane. "
    "The flange has a ring of seven through bolt holes."
)
PLAN = dict(kind="filletFlangePerimeter", referenceFrame="native",
            requestedAxis="Z", requestedDirection=1, boltCount=7, radiusMm=1.25)


RADIUS_ONLY_COMPOUND = (
    "Extend the furthest face in the +Z direction by 1 mm. "
    "At the widest XY flange near the middle of the Z direction, locate the seven bolt holes arranged on a circle. "
    "The +Z perimeter is already rounded. Apply a 1.35 mm radius to the sharp -Z outer rim only."
)


class FlangeLanguageTest(unittest.TestCase):
    def test_composable_consume_all_clauses_and_preserve_verbatim_offsets(self):
        from flange_intent import compile_instruction
        for text, frame in ((VARIANT, "flange-relative"),
                            (instruction(described_axis="Z"), "flange-relative")):
            compiled = compile_instruction(text)
            self.assertEqual(compiled.operation, {**PLAN, "referenceFrame": frame})
            self.assertEqual(set(c["fact"] for c in compiled.clauses),
                             {"section", "bolts", "rounded", "sharp", "action"})
            self.assertTrue(all(c["verbatim"] == text[c["start"]:c["end"]]
                                for c in compiled.clauses))

    def test_unconsumed_missing_repeated_or_conflicting_clauses_never_compile(self):
        from flange_intent import FlangeIntentError, compile_instruction
        for text in (
            VARIANT + " Keep the web at least 3 mm thick.",
            VARIANT + " The +Z face is sharp.",
            "Do not " + VARIANT,
            VARIANT.replace("with a radius of 1.25 mm", "with a radius of 1.25 cm"),
            VARIANT.replace("Fillet the outer rim", "Fillet the inner rim"),
            VARIANT.replace("Fillet the outer rim", "Fillet only part of the outer rim"),
            VARIANT.replace("the +Z face is sharp; ", ""),
            VARIANT.replace("the -Z face is already rounded.", ""),
            VARIANT.replace("in the XY plane.", "in the XZ plane."),
            VARIANT.replace("the +Z face is sharp", "the +Y face is sharp"),
            VARIANT.replace("the -Z face is already rounded", "the +Z face is already rounded"),
        ):
            with self.subTest(text=text), self.assertRaises(FlangeIntentError):
                compile_instruction(text)

    def test_unrelated_boss_fillet_does_not_claim_flange_family(self):
        from flange_intent import compile_instruction
        self.assertIsNone(compile_instruction("Remove the fillet of the central boss."))
        self.assertIsNone(compile_instruction("This part has an internal flange. "
                                             "Fillet the straight edge from (0,0,0) to (0,1,0) with a radius of 1 mm."))
        self.assertIsNone(compile_instruction("The flange perimeter is already rounded. "
                                             "Extend the furthest face in the +Z direction by 1 mm."))


class FlangeEntryPointTest(unittest.TestCase):
    source = fixtures.FillThroughBoreTest.source
    apply = fixtures.FillThroughBoreTest.apply
    assert_shape = fixtures.FillThroughBoreTest.assert_shape
    rejected = fixtures.FillThroughBoreTest.rejected

    def test_legacy_reordered_and_typed_share_actual_certified_shape(self):
        original = source_flange()
        reference = native(original, 1.25, rim(original, 4))
        for text, plan in ((instruction(described_axis="Z"), None), (VARIANT, None), ("", PLAN)):
            with self.subTest(text=text):
                self.source(original)
                report = self.apply(op=plan, text=text)
                self.assert_shape(reference)
                key = "structuredPlan" if plan else "compiledPlan"
                self.assertEqual(report[key], {"version":1,"sourceSha256":self.digest,
                                 "operation":plan or {**PLAN, "referenceFrame":"flange-relative"}})
                self.assertEqual(report["operation"], PLAN["kind"])
                self.assertAlmostEqual(report["measured"], 1.25)
                self.assertEqual(report["roundtripProof"]["protectedBoltPassageCount"], 7)
                self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"], .001)
                self.assertEqual("instructionEvidence" in report, plan is None)

    def test_native_frame_stale_digest_and_unbound_overrides_fail_before_build(self):
        from step_edit_preflight import preflight
        original=source_flange()
        with patch("flange_perimeter_fillet.build_native") as build:
            self.source(original)
            self.rejected({**PLAN,"requestedAxis":"Y"})
            self.source(original)
            self.rejected(PLAN,digest="0"*64)
            self.source(original)
            self.rejected({**PLAN,"boltCount":True})
            self.source(original)
            self.rejected({**PLAN,"radiusMm":float("inf")})
            self.source(original)
            self.rejected({**PLAN,"keepOtherFaces":False})
            self.source(original)
            (self.root/"feature-ids.json").write_text("[0]")
            self.rejected(PLAN)
            shape=import_step(self.path)
            typed=preflight(self.path,shape,operation=PLAN,source_sha256=self.digest)
            self.assertEqual(typed["reason"],"FLANGE_PERIMETER_BOUND")
            self.assertEqual(typed["executionStatus"],"notRun")
            self.assertFalse(typed["candidateVerified"])
            mismatch=preflight(self.path,shape,operation={**PLAN,"requestedAxis":"Y"})
            self.assertEqual(mismatch["status"],"needsClarification")
            build.assert_not_called()

    def test_unrecognized_secondary_operation_never_reaches_another_executor(self):
        self.source(source_flange())
        with (patch("flange_perimeter_fillet.build_native") as build,
              patch("edit.plan") as generic, self.assertRaises(ValueError)):
            edit(self.path,VARIANT+" Extend the part in the +Z direction by 1 mm.",self.root)
        build.assert_not_called()
        generic.assert_not_called()
        self.assertTrue((self.root/"ambiguous.json").exists())
        self.assertFalse((self.root/"output.step").exists())


    def test_radius_only_perimeter_language_cannot_leave_one_completed_sub_edit(self):
        self.source(source_flange())
        self.rejected(text=RADIUS_ONLY_COMPOUND)
        self.assertTrue((self.root/"ambiguous.json").exists())
