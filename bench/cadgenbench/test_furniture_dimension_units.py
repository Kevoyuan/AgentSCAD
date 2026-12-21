"""Equivalent explicit units on cabinet spacers and furniture feet."""
import json
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

from build123d import Box, Pos, export_step, import_step
from edit import edit, material_mass, strict_material_cut
from plane_edit_intent import PlaneIntentConflict, parse
from step_edit_preflight import preflight
from test_furniture_trim_clauses import spacer


def feet(short_height, x, y):
    return (Pos(0,0,-2)*Box(52,36,4)
            + Pos(x,y,short_height/2)*Box(7,9,short_height)
            + Pos(12,-5,6.35)*Box(7,9,12.7))


def expressed(value, unit):
    divisor={"mm":1,"millimetres":1,"millimeters":1,"cm":10,
             "centimeters":10,"inches":25.4,"in":25.4}[unit]
    return f"{Decimal(str(value))/Decimal(str(divisor)):f} {unit}"


class FurnitureDimensionUnits(unittest.TestCase):
    def assert_exact(self, source, expected, prompt):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); src=root/"source.step"
            export_step(source,src)
            orig=src.read_bytes()
            p=preflight(src,import_step(src),instruction=prompt)
            self.assertEqual(p["status"],"eligible",str(p))
            edit(src,prompt,root)
            got=import_step(root/"output.step")
            self.assertTrue(got.is_valid)
            for a,b in ((got,expected),(expected,got)):
                self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
            self.assertEqual(src.read_bytes(),orig)
            rpt=json.loads((root/"report.json").read_text())
            self.assertEqual(p["observations"]["compiledPlan"],rpt["compiledPlan"])

    def test_explicit_units_on_multiple_spacer_axes(self):
        for axis,lo,hi,new,direction in (
            ("Z",-5.08,12.7,7.62,1), ("X",-10.16,7.62,-5.08,-1),
            ("Y",-7.62,15.24,10.16,1),
        ):
            src=spacer(axis,lo,hi,44,31,5,2.4)
            expected=spacer(axis,lo if direction==1 else new,
                            new if direction==1 else hi,44,31,5,2.4)
            side=("+" if direction==1 else "-")+axis
            opposite=("-" if direction==1 else "+")+axis
            old=hi if direction==1 else lo
            fixed=lo if direction==1 else hi
            for units in (
                ("mm","mm","mm"),
                ("millimetres","millimetres","millimetres"),
                ("millimeters","millimeters","millimeters"),
                ("cm","cm","cm"),
                ("inches","inches","inches"),
                ("centimeters","in","mm"),
            ):
                old_s,new_s,fixed_s=[expressed(v,u) for v,u in zip((old,new,fixed),units)]
                prompt=(f"Trim the {side} face from {axis}={old_s} to {axis}={new_s}; "
                        f"preserve the through-hole; keep the {opposite} face at {axis}={fixed_s} fixed.")
                with self.subTest(axis=axis,units=units):
                    self.assert_exact(src,expected,prompt)

    def test_explicit_units_on_furniture_foot_cap(self):
        x,y,a,b=-12.7,2.54,5.08,7.62
        for units in (
            ("mm",)*4, ("millimetres",)*4, ("millimeters",)*4,
            ("cm",)*4, ("inches",)*4, ("cm","in","mm","centimeters"),
        ):
            cx,cy,old,new=[expressed(v,u) for v,u in zip((x,y,a,b),units)]
            prompt=(f"Raise just the shorter post centered at X={cx} and Y={cy} "
                    f"from Z={old} to Z={new}. Leave the taller post and base alone.")
            with self.subTest(units=units):
                self.assert_exact(feet(a,x,y),feet(b,x,y),prompt)

    def test_missing_unknown_and_multiple_units_fail_closed(self):
        for value in ("0.3", "0.3 m", "0.3 furlongs", "0.3 in cm",
                      "0.3 cm or 3 mm", "0.3e1 mm", "999999 cm"):
            text=f"Trim the top face from Z=12.7 mm to Z={value}; keep the bottom at Z=-5.08 mm fixed."
            with self.subTest(value=value):
                with self.assertRaises(PlaneIntentConflict): parse(text)

    def test_unit_conversion_cannot_override_measured_source(self):
        src_shape=spacer("Z",-5.08,12.7,44,31,5,2.4)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); src=root/"source.step"; export_step(src_shape,src)
            p="Trim the top face from Z=0.5 cm to Z=0.3 in; keep the bottom at Z=-0.2 in fixed."
            self.assertEqual(preflight(src,import_step(src),instruction=p)["status"],"needsClarification")
            with self.assertRaises(PlaneIntentConflict):edit(src,p,root)
            self.assertFalse((root/"output.step").exists())

if __name__=="__main__":
    unittest.main()
