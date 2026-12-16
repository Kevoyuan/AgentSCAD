"""Surface independent source read, kernel and single-solid eligibility facts."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Axis, Box, Compound, Pos, export_step, import_step
from edit import sha256_file
from workspace import workspace


class InspectSourceStatusTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        folder = self.root / "input"
        folder.mkdir()
        self.source = folder / "test.step"

    def inspect(self, focused=False):
        digest = sha256_file(self.source)
        settings = {"inspect": True, "text": "Inspect this bore." if focused else ""}
        (self.root / "settings.json").write_text(json.dumps(settings))
        workspace(self.root)
        report = json.loads((self.root / "summary.json").read_text())
        self.assertEqual(report["sourceSha256"], digest)
        self.assertEqual(sha256_file(self.source), digest)
        self.assertFalse((self.root / "model.step").exists())
        self.assertFalse((self.root / "work").exists())
        return report

    def assert_status(self, expected, count, valid, read="IFSelect_RetDone"):
        for focused in (False, True):
            with self.subTest(focused=focused):
                report = self.inspect(focused)
                self.assertEqual(report["valid"], valid)
                self.assertEqual(report["solids"], count)
                self.assertEqual(report["sourceStatus"], {
                    "status": expected, "readStatus": read, "kernelValid": valid,
                    "solidCount": count, "eligibleForSingleSolidEdit": expected == "validSingleSolid",
                })
                if focused and expected != "validSingleSolid":
                    self.assertEqual(report["stepEditPreflight"]["status"], "sourceInvalid")
                    self.assertFalse(report["stepEditPreflight"]["candidateVerified"])
                if not focused:
                    self.assertIn("features", report)
                    self.assertIn("planarFaces", report)

    def test_truncated_file_is_not_a_sheet_even_if_kernel_accepts_empty_compound(self):
        self.source.write_bytes(b"ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(")
        self.assert_status("parseFailed", 0, bool(import_step(self.source).is_valid),
                           "IFSelect_RetFail")

    def test_parsed_face_is_not_a_solid(self):
        export_step(Box(10, 5, 2).faces().sort_by(Axis.Z)[-1], self.source)
        self.assert_status("noSolid", 0, True)

    def test_two_valid_solids_are_not_an_invalid_solid(self):
        export_step(Compound(children=[Box(10, 8, 2), Pos(20,0,0) * Box(4,4,4)]), self.source)
        self.assert_status("multipleSolids", 2, True)

    def test_one_valid_solid_is_not_a_verified_edit(self):
        export_step(Box(10, 5, 2), self.source)
        self.assert_status("validSingleSolid", 1, True)
        self.assertFalse(self.inspect(True)["stepEditPreflight"]["candidateVerified"])

    def test_invalid_single_solid(self):
        export_step(Box(10, 5, 2), self.source)
        shape = import_step(self.source)
        with patch("build123d.import_step", return_value=shape), patch.object(
                type(shape), "is_valid", new=property(lambda self: False)):
            self.assert_status("invalidSolid", 1, False)

    def test_reader_failure_blocks_focused_advisory_even_if_import_retains_a_solid(self):
        export_step(Box(10, 5, 2), self.source)
        shape = import_step(self.source)
        self.source.write_bytes(b"ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(")
        with patch("build123d.import_step", return_value=shape):
            self.assert_status("parseFailed", 1, True, "IFSelect_RetFail")
