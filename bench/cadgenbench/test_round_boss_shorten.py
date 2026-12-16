import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Align, Box, Cylinder, Pos, export_step, fillet, import_step
from edit import AmbiguousTarget, MaterialMismatch, ProofInconclusive, edit


REQUEST = "Reduce the height of the top-rounded, cylindrical bosses by 5 mm each."


def fixture(*, hollow=False):
    a = Pos(-12, 0, 0)*Cylinder(6, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
    b = Pos(12, 0, 0)*Cylinder(5, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
    for which in ("a", "b"):
        solid = a if which == "a" else b
        top = max(solid.edges(), key=lambda e: e.center().Z)
        changed = fillet(top, 1.5)
        if which == "a":
            a = changed
        else:
            b = changed
    base = Pos(1,0,-1)*Box(52,25,2)
    decoy = Pos(24,0,0)*Cylinder(2.5, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
    solid = (base+a+b+decoy).solids()[0]
    if hollow:
        hollowing = Pos(-12,0,-3)*Cylinder(3,13,align=(Align.CENTER,Align.CENTER,Align.MIN))
        solid = solid.cut(hollowing)
    return solid


class RoundBossShortenTest(unittest.TestCase):
    def test_strict_scope(self):
        from round_boss_shorten import distance_for
        self.assertEqual(distance_for(REQUEST), 5)
        self.assertIsNone(distance_for(REQUEST+" Cut a hole."))
        self.assertIsNone(distance_for(REQUEST.replace("by 5","to 5")))

    def test_preserves_rounding_decoy_and_two_caps(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(),source)
            edit(source,REQUEST,path)
            report=json.loads((path/"report.json").read_text())
            self.assertEqual(report["operation"],"shortenRoundedCylindricalBosses")
            self.assertEqual(report["measuredCapsMm"],[9,9])
            self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"],.001)
            self.assertEqual(report["outsideChangeMm3"],0)
            self.assertEqual([x["terminalRadiusMm"] for x in report["targets"]],[1.5,1.5])

    def test_hollow_boss_is_not_silently_thinned_or_rebuilt(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(hollow=True),source)
            with self.assertRaises((AmbiguousTarget, ProofInconclusive, MaterialMismatch)):
                edit(source,REQUEST,path)
            self.assertFalse((path/"output.step").exists())
            review=json.loads((path/"ambiguous.json").read_text())
            self.assertIn("interior",review["conflicts"][0].lower())

    def test_same_volume_displaced_candidate_is_rejected(self):
        from round_boss_shorten import write_candidate

        def shift(source, shape, caps, output):
            report=write_candidate(source,shape,caps,output)
            changed=import_step(output).translate((.2,0,0))
            export_step(changed,output)
            return report

        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(),source)
            with patch("round_boss_shorten.write_candidate",side_effect=shift):
                with self.assertRaises((ProofInconclusive, MaterialMismatch)):
                    edit(source,REQUEST,path)
            self.assertFalse((path/"output.step").exists())


if __name__=="__main__":
    unittest.main()
