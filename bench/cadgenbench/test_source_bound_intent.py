"""Fresh STEP parts exercise prose, binding and the existing edit operators."""
from pathlib import Path
import json
import tempfile
import unittest

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import edit, material_mass
from paired_wall_frame import classify_paired_wall
from step_edit_preflight import preflight
from test_wall_pair_edit import fixture as wall_fixture


TRIM = "Trim the top surface from Z=8 mm down to Z=4 mm; keep the bottom at Z=-7 mm fixed and retain the through-hole."
CAP = "Raise just the shorter post centered at X=-13 mm and Y=3 mm from Z=5 mm to Z=7 mm. Leave the taller post and base alone."
PAIR = ("Plug the small pair whose centre lines sit at the same Y on the minus-X exterior, "
        "on the positive-Y side of its only big opening; the far plus-X face has two big openings.")


def plate(lo, hi):
    return Pos(0, 0, (lo+hi)/2)*Box(42, 33, hi-lo) - Pos(8, 2, 0)*Cylinder(3.2, 26)


def posts(a, b):
    return (Pos(0, 0, -2)*Box(50, 31, 4)
            + Pos(-13, 3, a/2)*Box(7, 9, a) + Pos(10, -3, b/2)*Box(7, 9, b))


class SourceBoundIntentTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"

    def run_bound(self, src, expected, prompt, op):
        export_step(src, self.source, write_pcurves=False)
        before = self.source.read_bytes()
        edit(self.source, prompt, self.root)
        out = import_step(self.root/"output.step")
        self.assertAlmostEqual(material_mass(out.cut(expected)), 0, places=5)
        self.assertAlmostEqual(material_mass(expected.cut(out)), 0, places=5)
        self.assertEqual(self.source.read_bytes(), before)
        report = json.loads((self.root/"report.json").read_text())
        self.assertEqual(report["compiledPlan"]["operation"]["kind"], op)
        p = preflight(self.source, import_step(self.source), instruction=prompt)
        self.assertFalse(p["candidateVerified"])
        self.assertEqual(p["status"], "eligible")
        self.assertEqual(report["compiledPlan"], p["observations"]["compiledPlan"])

    def test_signed_extremum_with_explicit_fixed_plane(self):
        self.run_bound(plate(-7,8), plate(-7,4), TRIM, "trimToAxialBounds")

    def test_local_cap_does_not_move_global_extremum(self):
        self.run_bound(posts(5,12), posts(7,12), CAP, "extendPlanarFace")

    def test_pair_lexical_variants_bind_same_geometric_relation(self):
        source, expected = wall_fixture()
        self.run_bound(source, expected, PAIR, "fillThroughBorePair")

    def test_lower_plane_trim_is_not_a_top_trim(self):
        self.run_bound(plate(-7,8), plate(-4,8),
                       "Shorten the bottom face from Z=-7 mm to Z=-4 mm. Keep the top plane at Z=8 mm unchanged.",
                       "trimToAxialBounds")

    def test_other_native_axis_keeps_signed_opposite_face(self):
        src = Pos(4,-2,3)*Box(18,21,13)
        expected = Pos(2,-2,3)*Box(14,21,13)
        self.run_bound(src, expected,
                       "Cut back the +X plane from X=13 mm to X=9 mm; leave the -X face at X=-5 mm fixed.",
                       "trimToAxialBounds")

    def test_rejects_stale_conflicting_or_unconsumed_facts(self):
        for prompt in (TRIM.replace("Z=-7", "Z=-6"), TRIM.replace("Z=-7", "Y=-7"),
                       TRIM.replace("down to", "up to"), TRIM+" Also drill another hole.",
                       CAP.replace("X=-13", "X=10"), CAP+" Then rotate the part."):
            with self.subTest(prompt=prompt):
                src = plate(-7,8) if prompt.startswith("Trim") else posts(5,12)
                export_step(src, self.source, write_pcurves=False)
                with self.assertRaises(ValueError):
                    edit(self.source, prompt, self.root)
                self.assertFalse((self.root/"output.step").exists())

    def test_pair_extra_action_does_not_become_a_partial_edit(self):
        self.assertIsNone(classify_paired_wall(PAIR + " Then rotate the part."))
        self.assertIsNone(classify_paired_wall(PAIR.replace("plus-X", "minus-X")))
