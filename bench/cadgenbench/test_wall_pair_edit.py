"""Native wall relationships can bind an atomic edit without guessed axes."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Axis, Box, Plane, Solid, export_step, import_step
from edit import edit, material_mass, MaterialMismatch, ProofInconclusive
from step_edit_preflight import preflight
from test_paired_wall_frame import PROMPT

COMPACT = ("On the exterior -X wall, fill the two smaller through holes on the +Y side "
           "of the single large hole that share the same Y coordinate. "
           "The opposite +X wall has two large holes.")



def fixture(extra_pair=False):
    block = Box(20, 84, 76)

    def cut(y, z, r, start=-10, length=20):
        return Solid.make_cylinder(r, length, Plane(origin=(start, y, z), z_dir=(1, 0, 0)))

    protected = [cut(-11, 0, 8), cut(-27, 15, 5, 6, 4), cut(27, 22, 2)]
    targets = [cut(11, -9, 2), cut(11, 9, 2)]
    if extra_pair:
        targets += [cut(32, -11, 2), cut(32, 4, 2)]
    return block.cut(*(protected + targets)), block.cut(*protected)


class WallPairEditTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        self.output = self.root / "output.step"

    def assert_bound_edit(self, shape, expected, prompt):
        export_step(shape, self.source, write_pcurves=False)
        before = self.source.read_bytes()
        advisory = preflight(self.source, import_step(self.source), instruction=prompt)
        self.assertEqual(advisory["reason"], "WALL_PAIR_NATIVE_BOUND")
        self.assertFalse(advisory["candidateVerified"])
        self.assertFalse(self.output.exists())
        edit(self.source, prompt, self.root)
        result = import_step(self.output)
        self.assertEqual(self.source.read_bytes(), before)
        self.assertAlmostEqual(material_mass(result.cut(expected)), 0, places=5)
        self.assertAlmostEqual(material_mass(expected.cut(result)), 0, places=5)
        report = json.loads((self.root / "report.json").read_text())
        self.assertEqual(report["compiledPlan"], advisory["observations"]["compiledPlan"])
        self.assertEqual(report["compiledPlan"]["operation"]["kind"], "fillThroughBorePair")
        self.assertEqual(len(report["roundtripProof"]["materialCells"]), 2)
        self.assertEqual(report["wallPairBinding"]["frame"], "native")

    def test_native_relationship_fills_only_named_pair(self):
        self.assert_bound_edit(*fixture(), PROMPT)

    def test_another_axis_and_translation_not_tied_to_fixture_coordinates(self):
        shape, expected = fixture()
        axis = Axis((0, 0, 0), (1, 1, 1))
        prompt = COMPACT.translate(str.maketrans("XYZ", "YZX"))
        self.assert_bound_edit(shape.rotate(axis, 120).translate((15, 7, -9)),
                               expected.rotate(axis, 120).translate((15, 7, -9)), prompt)

    def test_rotated_frame_remains_clarification(self):
        shape, _ = fixture()
        export_step(shape.rotate(Axis.Z, 90), self.source, write_pcurves=False)
        with self.assertRaises(ValueError):
            edit(self.source, PROMPT, self.root)
        self.assertFalse(self.output.exists())

    def test_two_matching_rows_do_not_select_either(self):
        shape, _ = fixture(extra_pair=True)
        export_step(shape, self.source, write_pcurves=False)
        with self.assertRaises(ValueError):
            edit(self.source, PROMPT, self.root)
        self.assertFalse(self.output.exists())

    def test_unconsumed_clause_does_not_apply_partial_request(self):
        shape, _ = fixture()
        export_step(shape, self.source, write_pcurves=False)
        with self.assertRaises(ValueError):
            edit(self.source, PROMPT + " Then rotate the part.", self.root)
        self.assertFalse(self.output.exists())

    def test_equal_volume_edit_that_fills_a_decoy_cannot_be_published(self):
        shape, expected = fixture()
        export_step(shape, self.source, write_pcurves=False)

        def cylinder(y, z):
            return Solid.make_cylinder(2, 20, Plane(origin=(-10, y, z), z_dir=(1, 0, 0)))

        # Fill an unrelated hole, then restore one of the intended holes.
        # The total volume and hole count match the correct edited solid.
        wrong = expected.fuse(cylinder(27, 22)).cut(cylinder(11, 9))
        self.assertAlmostEqual(wrong.volume, expected.volume, places=5)
        with patch("hole_fill_graft.write_candidate",
                   side_effect=lambda prep, out: export_step(wrong, out, write_pcurves=False)):
            with self.assertRaises((MaterialMismatch, ProofInconclusive)):
                edit(self.source, PROMPT, self.root)
        self.assertFalse(self.output.exists())
