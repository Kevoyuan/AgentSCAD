"""Compound-selector transaction tests on ordinary mounting plates."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from build123d import Box, Plane, Solid, export_step, import_step
from edit import edit, sha256_file, material_mass, strict_material_cut
from step_edit_preflight import preflight


def fixture(axis):
    if axis=="Z":
        block=Box(72,52,10); transform=lambda u,v:(u,v,-5); direction=(0,0,1)
    else:
        block=Box(10,72,52); transform=lambda u,v:(-5,u,v); direction=(1,0,0)
    pts=[(-25,-14,4),(25,-14,4),(-20,12,6),(20,12,8),(0,0,5)]
    def shape(exclude=(),resize=None):
        resize=resize or {}
        return block.cut(*[Solid.make_cylinder(resize.get(i,d)/2,10,
            Plane(origin=transform(u,v),z_dir=direction)) for i,(u,v,d) in enumerate(pts) if i not in exclude])
    return shape


class CompoundTest(unittest.TestCase):
    def source(self, axis="Z"):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name); self.src=self.root/"source.step"; self.factory=fixture(axis)
        export_step(self.factory(),self.src); self.digest=sha256_file(self.src)

    def plan(self,actions,digest=None):
        return {"version":1,"sourceSha256":digest or self.digest,"operation":{
            "kind":"composeStraightThroughBoreEdits","actions":actions}}

    def action(self,selector,mutation,count=1):
        return dict(selector=selector,mutation=mutation,expectedCount=count)

    def execute(self,p,expected=None):
        (self.root/"edit-plan.json").write_text(json.dumps(p))
        if expected is None:
            with self.assertRaises(ValueError):edit(self.src,"Structured STEP edit",self.root)
            self.assertFalse((self.root/"output.step").exists())
            self.assertEqual(self.digest,sha256_file(self.src));return
        edit(self.src,"Structured STEP edit",self.root)
        out=import_step(self.root/"output.step");self.assertTrue(out.is_valid)
        for a,b in [(out,expected),(expected,out)]:
            self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
        rpt=json.loads((self.root/"report.json").read_text())
        self.assertEqual(rpt["structuredPlan"],p)
        self.assertEqual(rpt["compoundProof"]["status"],"PASS")
        self.assertEqual(self.digest,sha256_file(self.src))
        return rpt

    def test_fill_set_and_resize_in_one_transaction(self):
        for axis,other in (("Z","Y"),("X","Z")):
            with self.subTest(axis=axis):
                self.source(axis)
                p=self.plan([self.action({"axis":axis,"diameterMm":4},{"kind":"fill"},2),
                             self.action({"axis":axis,"coordinateMm":{other:12},"rank":{"by":"diameter","order":"max"}},
                                         {"kind":"resize","targetDiameterMm":9})])
                pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
                self.assertEqual(pre["status"],"eligible");self.assertEqual(len(pre["observations"]["targets"]),3)
                rpt=self.execute(p,self.factory(exclude=(0,1),resize={3:9}))
                self.assertEqual(len(rpt["compoundProof"]["steps"]),3)

    def test_ranks_are_bound_on_original_source_before_any_mutation(self):
        self.source()
        p=self.plan([self.action({"axis":"Z","coordinateMm":{"Y":12},"rank":{"by":"diameter","order":"min"}},
                                 {"kind":"resize","targetDiameterMm":9}),
                     self.action({"axis":"Z","coordinateMm":{"Y":12},"rank":{"by":"diameter","order":"max"}},
                                 {"kind":"fill"})])
        self.execute(p,self.factory(exclude=(3,),resize={2:9}))

    def test_different_axis_edit_regions_on_one_source(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.src=self.root/"source.step"
        block=Box(60,50,12)
        top=Solid.make_cylinder(2,12,Plane(origin=(-20,-12,-6)))
        def lateral(d):
            return Solid.make_cylinder(d/2,60,Plane(origin=(-30,15,0),z_dir=(1,0,0)))
        protected=Solid.make_cylinder(2.5,12,Plane(origin=(18,-10,-6)))
        export_step(block.cut(top,lateral(4),protected),self.src);self.digest=sha256_file(self.src)
        p=self.plan([self.action({"axis":"Z","coordinateMm":{"X":-20}},{"kind":"fill"}),
                     self.action({"axis":"X","coordinateMm":{"Y":15}},{"kind":"resize","targetDiameterMm":5})])
        self.execute(p,block.cut(lateral(5),protected))

    def test_duplicate_count_overlap_and_stale_fail_without_publication(self):
        for mode in ("duplicate","count","overlap","stale"):
            with self.subTest(mode=mode):
                self.source()
                actions=[self.action({"axis":"Z","coordinateMm":{"X":-25}},{"kind":"fill"})]
                if mode=="duplicate":actions.append(actions[0])
                elif mode=="count":actions[0]["expectedCount"]=2
                elif mode=="overlap":
                    actions.append(self.action({"axis":"Z","coordinateMm":{"X":-20}},{"kind":"resize","targetDiameterMm":80}))
                else:actions.append(self.action({"axis":"Z","coordinateMm":{"X":25}},{"kind":"fill"}))
                self.execute(self.plan(actions,"0"*64 if mode=="stale" else None))

    def test_second_step_failure_discards_transaction(self):
        self.source()
        p=self.plan([self.action({"axis":"Z","coordinateMm":{"X":-25}},{"kind":"fill"}),
                     self.action({"axis":"Z","coordinateMm":{"X":25}},{"kind":"fill"})])
        from compound_bore_edit import execute_one
        called=[]
        def interrupted(*args,**kwargs):
            called.append(args)
            if len(called)==2:raise ValueError("forced late failure")
            return execute_one(*args,**kwargs)
        with patch("compound_bore_edit.execute_one",side_effect=interrupted):
            self.execute(p)
        self.assertEqual(len(called),2)
        self.assertFalse((self.root/"candidate.step").exists())
        self.assertFalse(any(p.is_dir() for p in self.root.glob("compound-*")))
        failure=json.loads((self.root/"compound-failure.json").read_text())
        self.assertEqual((failure["completedSteps"],failure["failedStep"]),(1,2))
        self.assertFalse(failure["candidateVerified"])

    def test_real_second_edit_fails_on_protected_geometry(self):
        self.source()
        p=self.plan([self.action({"axis":"Z","coordinateMm":{"X":-25}},{"kind":"fill"}),
                     self.action({"axis":"Z","coordinateMm":{"X":20}},{"kind":"resize","targetDiameterMm":40})])
        self.execute(p)
        failure=json.loads((self.root/"compound-failure.json").read_text())
        self.assertEqual(failure["completedSteps"],1)
        self.assertFalse(failure["candidateVerified"])
        self.assertFalse((self.root/"output.step").exists())
