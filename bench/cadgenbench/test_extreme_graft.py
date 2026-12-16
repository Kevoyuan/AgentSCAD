"""Oriented source-boundary cancellation is not a net-volume check."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, Solid, export_step, import_step
from edit import MaterialMismatch, ProofInconclusive, edit, extreme_planes, material_mass, strict_material_cut
from extreme_graft import (
    ExtremeGraftMismatch, UnsupportedExtremeGraft, extreme_extension, require_preserved_step_records,
    _signed_accounting, verify_oriented_addition,
)
from step_graft import UnsupportedStepGraft, write_source_shell_graft


TEXT = ("The furthest surface of the part in the +Z direction is flat along the XY plane. "
        "Extend this surface in the +Z direction by 2 mm.")


class ExtremeGraftTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src = self.root / "source.step"
        self.model = Box(12, 8, 4)
        self.model -= Pos(+3, 0, 0) * Cylinder(1, 8)
        self.model -= Pos(-3, 0, 0) * Cylinder(1, 8)
        export_step(self.model, self.src)
        self.original = import_step(self.src)
        _, caps = extreme_planes(self.original, "Z", 1)
        self.face, = caps
        self.sweep = Solid.extrude(self.face, (0, 0, 2))

    def export_donor(self, donor):
        candidate = self.root / "candidate.step"
        write_source_shell_graft(self.src, candidate, [donor], [{
            "axis": "Z", "sourcePositionMm": tuple(self.face.center())[2],
        }])
        return candidate

    def prove(self, candidate, face=None):
        return verify_oriented_addition(self.original, import_step(candidate),
                                        self.face if face is None else face, self.sweep,
                                        lambda _: None, mass=material_mass, cut=strict_material_cut,
                                        analytic_volume=self.face.area * 2)

    def test_one_shared_material_budget_across_duplicate_signed_measurements(self):
        _, total = _signed_accounting(50.0, 49.9993, 50.0, 0.0, 0.0)
        self.assertAlmostEqual(total, 0.0007)
        with self.assertRaisesRegex(UnsupportedExtremeGraft, "did not close"):
            _signed_accounting(50.0, 49.9994, 50.0006, 0, 0)
        with self.assertRaisesRegex(UnsupportedExtremeGraft, "did not close"):
            _signed_accounting(50.0, 49.9993, 50.0, 0.0002, 0.0002)
        with self.assertRaisesRegex(ExtremeGraftMismatch, "differs"):
            _signed_accounting(50.0, 50.0, 50.0, 0.0006, 0.0006)

    def test_explicit_signed_axes_and_plane_must_agree(self):
        self.assertEqual(extreme_extension(TEXT), ("Z", 1, 2))
        with self.assertRaises(ValueError):
            extreme_extension(TEXT.replace("surface in the +Z direction by",
                                           "surface in the -Z direction by"))
        with self.assertRaises(ValueError):
            extreme_extension(TEXT.replace("XY plane", "XZ plane"))

    def test_positive_direct_edit_skips_entire_legacy_fuse_and_booleans(self):
        with patch("edit.plan", side_effect=AssertionError("legacy plan should not run")):
            edit(self.src, TEXT, self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["verification"], "source-shell-graft-and-oriented-local-addition")
        self.assertEqual(report["targetWireCount"], 3)
        self.assertEqual(report["outsideChangeMm3"], 0)
        self.assertEqual(report["readbackIntentProof"]["missingMm3"], 0)
        self.assertEqual(len(import_step(self.root / "output.step").solids()), 1)
        require_preserved_step_records(self.src, self.root / "output.step")

    def test_wrong_removed_face_is_not_cancellable(self):
        path = self.export_donor(self.sweep)
        _, opposite = extreme_planes(self.original, "Z", -1)
        with self.assertRaisesRegex(UnsupportedExtremeGraft, "removed source face"):
            self.prove(path, opposite[0])

    def test_equal_volume_wrong_location_fails_independent_two_way_check(self):
        # Alter the local side walls half way through the extension. The base,
        # final cap, centroid of that cap, and total material volume still match.
        wrong = self.sweep - Pos(+6, 0, 3) * Box(2, 2, 0.6)
        wrong += Pos(-6, 0, 3) * Box(2, 2, 0.6)
        self.assertAlmostEqual(material_mass(wrong), material_mass(self.sweep))
        path = self.export_donor(wrong)
        with self.assertRaisesRegex(ExtremeGraftMismatch, "differs from the intended cap extrusion"):
            self.prove(path)

    def test_witnessed_mismatch_does_not_fall_back_or_deliver(self):
        wrong = self.sweep - Pos(+6, 0, 3) * Box(2, 2, 0.6)
        wrong += Pos(-6, 0, 3) * Box(2, 2, 0.6)

        def substitute(source, output, sweeps, caps):
            write_source_shell_graft(source, output, [wrong], caps)

        with patch("step_graft.write_source_shell_graft", side_effect=substitute):
            with patch("edit.plan", side_effect=AssertionError("mismatch must not fall back")):
                with self.assertRaisesRegex(MaterialMismatch, "differs from the intended cap extrusion"):
                    edit(self.src, TEXT, self.root)
        self.assertFalse((self.root / "output.step").exists())

    def test_appended_record_cannot_redefine_an_original_entity(self):
        path = self.export_donor(self.sweep)
        before = path.read_text()
        split = before.rindex("ENDSEC;")
        path.write_text(before[:split] + "#1 = CARTESIAN_POINT('', (0.,0.,0.));\n" + before[split:])
        with self.assertRaisesRegex(UnsupportedExtremeGraft, "preserve"):
            require_preserved_step_records(self.src, path)

    def test_wrong_material_outside_the_extrusion_is_not_cancellable(self):
        path = self.export_donor(self.sweep)
        wrong = import_step(path) - Pos(6, 0, 0) * Box(2, 2, 1)
        self.assertTrue(wrong.is_valid)
        export_step(wrong, path)
        with self.assertRaises((ProofInconclusive, UnsupportedExtremeGraft)):
            self.prove(path)
        with self.assertRaisesRegex(UnsupportedExtremeGraft, "preserve"):
            require_preserved_step_records(self.src, path)

    def test_unsupported_graft_uses_unchanged_strict_path(self):
        with patch("step_graft.write_source_shell_graft", side_effect=UnsupportedStepGraft("test")):
            edit(self.src, TEXT, self.root)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["verification"], "full")
        self.assertEqual(report["outsideChangeMm3"], 0)


if __name__ == "__main__":
    unittest.main()
