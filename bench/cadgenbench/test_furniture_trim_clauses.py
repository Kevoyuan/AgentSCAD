"""Equivalent wording for trimming household cabinet spacers with one screw clearance."""
import json
import tempfile
import unittest
from pathlib import Path

from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
from edit import edit, material_mass, strict_material_cut
from plane_edit_intent import PlaneIntentConflict, parse
from step_edit_preflight import preflight


def spacer(axis, low, high, width, depth, offset, radius):
    part = Pos(0, 0, (low+high)/2)*Box(width, depth, high-low)
    part = part.cut(Pos(offset, 2, (low+high)/2)*Cylinder(radius, high-low+4))
    return {"Z": Rot(0,0,0), "X": Rot(0,90,0), "Y": Rot(-90,0,0)}[axis]*part


def prompts(move, fixed, hole):
    return [
        f"{move}. {fixed} and {hole}.",
        f"{move}; {fixed}; {hole}.",
        f"{move}. {hole}. {fixed}.",
        f"{move}; {hole} and {fixed}.",
        f"{move}. {fixed}. {hole}.",
    ]


class FurnitureTrimClauses(unittest.TestCase):
    def assert_exact(self, source, expected, prompt):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); src=root/"source.step"
            export_step(source,src)
            original=src.read_bytes()
            p=preflight(src,import_step(src),instruction=prompt)
            self.assertEqual(p["status"],"eligible",str(p))
            edit(src,prompt,root)
            got=import_step(root/"output.step")
            self.assertTrue(got.is_valid)
            for a,b in ((got,expected),(expected,got)):
                self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
            self.assertEqual(src.read_bytes(),original)
            rpt=json.loads((root/"report.json").read_text())
            self.assertEqual(rpt["compiledPlan"],p["observations"]["compiledPlan"])
            self.assertEqual(rpt["instructionEvidence"]["version"],"step-plane-edit-intent/3")

    def test_exact_equivalent_household_spacer_requests(self):
        for axis,lo,hi,new,direction,w,d,off,r in [
            ("Z",-5,9,5,1,42,33,6,2.4),
            ("X",-8,6,-3,-1,37,29,-5,2.1),
            ("Y",-4,11,7,1,39,26,4,2.8),
        ]:
            side=("+" if direction==1 else "-")+axis
            opposite=("-" if direction==1 else "+")+axis
            old=hi if direction==1 else lo
            fixed=lo if direction==1 else hi
            src=spacer(axis,lo,hi,w,d,off,r)
            expected=spacer(axis,lo if direction==1 else new,new if direction==1 else hi,w,d,off,r)
            move=f"Trim the {side} face from {axis}={old} mm to {axis}={new} mm"
            keep=f"Keep the {opposite} face at {axis}={fixed} mm fixed"
            for prompt in prompts(move,keep,"preserve the through-hole"):
                with self.subTest(axis=axis,prompt=prompt):
                    self.assert_exact(src,expected,prompt)

    def test_reordered_clauses_still_reject_stale_source(self):
        src_shape=spacer("Z",-5,9,42,33,6,2.4)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); src=root/"source.step"
            export_step(src_shape,src)
            for stale in (
                "Trim the top face from Z=9 mm to Z=5 mm; preserve the through-hole; keep the bottom at Z=-6 mm fixed.",
                "Trim the top face from Z=8 mm to Z=5 mm; preserve the through-hole; keep the bottom at Z=-5 mm fixed.",
            ):
                p=preflight(src,import_step(src),instruction=stale)
                self.assertEqual(p["status"],"needsClarification")
                with self.assertRaises(PlaneIntentConflict): edit(src,stale,root)
                self.assertFalse((root/"output.step").exists())

    def test_duplicate_unrecognized_or_conflicting_constraints_fail_closed(self):
        move="Trim the top face from Z=9 mm to Z=5 mm"
        keep="Keep the bottom face at Z=-5 mm fixed"
        hole="Preserve the through-hole"
        for prompt in [
            f"{move}; {keep}; {keep}.",
            f"{move}; {keep}; {hole}; {hole}.",
            f"{move}; {hole}.",
            f"{move}; {keep}; Keep the top face at Z=9 mm fixed.",
            f"{move}; {keep}; {hole}; rotate the part.",
            f"{move}; {keep}; Fill the through-hole.",
            f"{move}; {keep}; {hole} and drill a hole.",
        ]:
            with self.subTest(prompt=prompt):
                with self.assertRaises(PlaneIntentConflict): parse(prompt)

if __name__=="__main__":
    unittest.main()
