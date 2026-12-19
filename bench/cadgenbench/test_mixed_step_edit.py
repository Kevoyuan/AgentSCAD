"""Fresh ordinary fixture: stepped mounting block with independent pads and bore."""
import json
from pathlib import Path
import tempfile
import unittest
from build123d import Box, Pos, Plane, Solid, export_step, import_step
from edit import edit, sha256_file, material_mass, strict_material_cut
from step_edit_preflight import preflight


def fixture(left=4,right=4,hole=4):
    base=Box(70,50,8)
    pads=[Pos(-22,12,4+left/2)*Box(12,10,left),Pos(22,12,4+right/2)*Box(12,10,right)]
    return base.fuse(*pads).cut(Solid.make_cylinder(hole/2,8,Plane(origin=(0,-12,-4))))


class MixedStepTest(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.src=self.root/"source.step"
        export_step(fixture(),self.src);self.digest=sha256_file(self.src)

    def plan(self,actions):
        return {"version":1,"sourceSha256":self.digest,"operation":{"kind":"composeStepEdits","actions":actions}}

    def plane(self,coords=None,count=1):
        selector={"axis":"Z","direction":1,"areaMm2":120}
        if coords:selector["coordinateMm"]=coords
        return dict(family="plane",selector=selector,mutation={"kind":"extend","distanceMm":3},expectedCount=count)

    def bore(self):
        return dict(family="bore",selector={"axis":"Z","diameterMm":4},mutation={"kind":"resize","targetDiameterMm":6},expectedCount=1)

    def run_plan(self,p):
        (self.root/"edit-plan.json").write_text(json.dumps(p))
        edit(self.src,"Structured STEP edit",self.root)

    def check(self,expected):
        out=import_step(self.root/"output.step")
        self.assertTrue(out.is_valid)
        for a,b in ((out,expected),(expected,out)):
            self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
        self.assertEqual(self.digest,sha256_file(self.src))

    def test_mixed_batch_matches_independent_reference(self):
        p=self.plan([self.plane({"X":-22}),self.bore(),self.plane({"X":22})])
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["status"],"eligible")
        self.run_plan(p);self.check(fixture(7,7,6))
        report=json.loads((self.root/"report.json").read_text())
        self.assertEqual(report["compoundProof"]["status"],"PASS")
        self.assertEqual(len(report["compoundProof"]["steps"]),3)

    def test_plane_set_no_arbitrary_tie_break(self):
        p=self.plan([self.plane(),self.bore()])
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["status"],"needsClarification")
        self.assertEqual(len(pre["observations"]["candidates"]),2)
        with self.assertRaises(ValueError):self.run_plan(p)
        self.assertFalse((self.root/"output.step").exists())

    def test_equal_plane_set_count_and_rank(self):
        a=self.plane(count=2);a["selector"]["rank"]={"by":"Z","order":"max"}
        self.run_plan(self.plan([a]));self.check(fixture(7,7,4))

    def test_single_selector(self):
        a=self.plane({"X":22})
        p={"version":1,"sourceSha256":self.digest,"operation":{"kind":"selectPlanarFace","selector":a["selector"],"mutation":a["mutation"]}}
        self.run_plan(p);self.check(fixture(4,7,4))

    def test_duplicate_plane_refused(self):
        p=self.plan([self.plane({"X":22}),self.plane({"X":22})])
        with self.assertRaises(ValueError):self.run_plan(p)
        self.assertFalse((self.root/"output.step").exists())

    def test_real_blocked_plane_after_bore_rolls_back(self):
        a=dict(family="plane",selector={"axis":"X","direction":1,"coordinateMm":{"X":-16}},
               mutation={"kind":"extend","distanceMm":40},expectedCount=1)
        p=self.plan([self.bore(),a])
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["status"],"eligible")
        with self.assertRaises(ValueError):self.run_plan(p)
        failure=json.loads((self.root/"compound-failure.json").read_text())
        self.assertEqual((failure["completedSteps"],failure["failedStep"]),(1,2))
        self.assertFalse(failure["candidateVerified"])
        self.assertFalse((self.root/"output.step").exists())
        self.assertEqual(self.digest,sha256_file(self.src))
