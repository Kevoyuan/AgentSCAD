import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
from bore_spacing_evidence import classify_spacing
from edit import edit
from step_edit_preflight import preflight

PROMPT = ("There are two holes (axes collinear with Z) aligned along the X axis at the far end of "
          "the part in the Y direction. Increase their spacing from 20mm apart center-to-center to 30mm apart.")


class BoreSpacingEvidenceTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "fixture.step"

    def test_strict_scope(self):
        self.assertIsNotNone(classify_spacing(PROMPT.lower()))
        for text in (PROMPT + " Move the end too.", PROMPT.replace("30mm", "30cm"),
                     PROMPT.replace("Increase", "Decrease"), PROMPT.replace("with Z)", "with Z"),
                     PROMPT.replace("in the Y direction", "in the X direction")):
            self.assertIsNone(classify_spacing(text.lower()))

    def fixture(self, gap, rotate=False, decoy=False):
        result = Box(60, 40, 4)
        for x in (-gap/2, gap/2):
            result -= Pos(x, 8, 0) * Cylinder(2.5, 10)
        if decoy:
            for x in (-10, 10):
                result -= Pos(x, -8, 0) * Box(4, 4, 10)
        if rotate:
            result = Rot(90, 0, 0) * result
        export_step(result, self.source)

    def test_rotated_spacing_conflict_with_non_circular_decoy(self):
        self.fixture(24, rotate=True, decoy=True)
        shape = import_step(self.source)
        advisory = preflight(self.source, shape, instruction=PROMPT)
        self.assertEqual(advisory["reason"], "BORE_PAIR_SOURCE_SPACING_CONFLICT")
        pairs = advisory["observations"]["spacingWitnesses"]["pairs"]
        self.assertEqual(len(pairs), 1)
        self.assertEqual(pairs[0]["boreAxis"], "Y")
        self.assertAlmostEqual(pairs[0]["centerSpacingMm"], 24)
        self.assertEqual(len(pairs[0]["hostFaceIds"]), 2)
        with self.assertRaises(ValueError):
            edit(self.source, PROMPT, self.root)
        self.assertFalse((self.root / "output.step").exists())
        self.assertIn("Measured candidates: 24 mm", (self.root / "ambiguous.json").read_text())
        self.assertEqual(json.loads((self.root / "step-edit-intent-preflight.json").read_text())["reason"],
                         advisory["reason"])

    def test_matching_unrotated_pair_still_executes_and_preserves_midpoint(self):
        self.fixture(20)
        a = preflight(self.source, import_step(self.source), instruction=PROMPT)
        self.assertEqual(a["status"], "notEvaluated")
        self.assertTrue(a["observations"]["spacingWitnesses"]["pairs"][0]["matchesRequestedAxes"])
        edit(self.source, PROMPT, self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertAlmostEqual(report["measured"], 30)
        self.assertAlmostEqual(sum(t["center"][0] for t in report["targets"]), 0)

    def test_matching_distance_under_rotated_frame_is_not_distance_conflict(self):
        self.fixture(20, rotate=True)
        a = preflight(self.source, import_step(self.source), instruction=PROMPT)
        self.assertEqual(a["status"], "notEvaluated")
        pair, = a["observations"]["spacingWitnesses"]["pairs"]
        self.assertTrue(pair["matchesRequestedDistance"])
        self.assertFalse(pair["matchesRequestedAxes"])
