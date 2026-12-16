import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Align, Box, Cylinder, GeomType, Pos, export_step, fillet, import_step
from edit import MaterialMismatch, ProofInconclusive, edit


REQUEST = ("Inside the shell of the part, there are three freestanding bosses not attached to the "
           "walls of the part, visible when viewing the part in the -Z direction. Shorten these bosses "
           "so that they are 30mm from base (the inner surface of the part shell) to end.")


def fixture(*, with_bridge=False):
    base=Pos(0,0,-1)*Box(80,30,2)
    stems=[Pos(x,0,-.5)*Cylinder(5,42.5,align=(Align.CENTER,Align.CENTER,Align.MIN)) for x in (-20,0,20)]
    base=base.fuse(*stems)
    assert len(base.solids())==1
    root=[e for e in base.edges() if e.geom_type==GeomType.CIRCLE and abs(e.arc_center.Z)<1e-6]
    base=fillet(root,1)
    for x in (-20,0,20):
        base=base.cut(Pos(x,0,-3)*Cylinder(2.5,50,align=(Align.CENTER,Align.CENTER,Align.MIN)))
    if with_bridge:
        base=base.fuse(Pos(-10,0,36)*Box(14,2,2))
    return base


class AnnularBossShortenTest(unittest.TestCase):
    def test_strict_request_scope(self):
        from annular_boss_shorten import request_for
        self.assertEqual(request_for(REQUEST),("Z",1,3,30))
        self.assertIsNone(request_for(REQUEST+" Move the shell."))
        self.assertIsNone(request_for(REQUEST.replace("from base","without a base")))

    def test_keeps_the_three_through_openings_and_shared_mount(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(),source)
            edit(source,REQUEST,path)
            report=json.loads((path/"report.json").read_text())
            self.assertEqual(report["operation"],"shortenFreestandingAnnularBosses")
            self.assertEqual(report["measuredCapsMm"],[30,30,30])
            self.assertEqual(report["outsideChangeMm3"],0)
            self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"],.001)
            self.assertTrue(all(x["measuredHeightMm"]==30 for x in report["targets"]))

    def test_a_side_link_inside_the_trim_domain_is_not_guessed(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(with_bridge=True),source)
            with self.assertRaises((ProofInconclusive, MaterialMismatch)):
                edit(source,REQUEST,path)
            self.assertFalse((path/"output.step").exists())

    def test_same_volume_displaced_candidate_is_rejected(self):
        from annular_boss_shorten import write_candidate

        def shift(source, shape, request, output):
            report=write_candidate(source,shape,request,output)
            solid=import_step(output).translate((.2,0,0))
            export_step(solid,output)
            return report
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(),source)
            with patch("annular_boss_shorten.write_candidate",side_effect=shift):
                with self.assertRaises((ProofInconclusive, MaterialMismatch)):
                    edit(source,REQUEST,path)
            self.assertFalse((path/"output.step").exists())


if __name__=="__main__":
    unittest.main()
