"""Fresh ordinary workholding plates; reusable bound selectors, not case IDs."""
import json
from pathlib import Path
import tempfile
import unittest
from build123d import Box, Plane, Solid, export_step, import_step
from edit import edit, sha256_file, material_mass, strict_material_cut
from step_edit_preflight import preflight


def fixture(axis):
    if axis=="Z":
        block=Box(62,42,10); transform=lambda u,v:(u,v,-5); direction=(0,0,1)
    else:
        block=Box(10,62,42); transform=lambda u,v:(-5,u,v); direction=(1,0,0)
    def hole(u,v,d):
        return Solid.make_cylinder(d/2,10,Plane(origin=transform(u,v),z_dir=direction))
    points=[(-19,-8,3.8),(19,-8,5.6),(-16,9,3.8),(15,9,7.2)]
    def shape(exclude=None, replacement=None):
        items=[]
        for i,(u,v,d) in enumerate(points):
            if i==exclude: continue
            if replacement and replacement[0]==i:d=replacement[1]
            items.append(hole(u,v,d))
        return block.cut(*items)
    return shape


class SelectorTest(unittest.TestCase):
    def source(self, axis="Z"):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name); self.src=self.root/"source.step"; self.factory=fixture(axis)
        export_step(self.factory(),self.src); self.digest=sha256_file(self.src)

    def plan(self, selector, mutation, digest=None):
        return {"version":1,"sourceSha256":digest or self.digest,"operation":{
            "kind":"selectStraightThroughBore","selector":selector,"mutation":mutation}}

    def execute(self,p,expected=None):
        (self.root/"edit-plan.json").write_text(json.dumps(p))
        if expected is None:
            with self.assertRaises(ValueError):edit(self.src,"Structured STEP edit",self.root)
            self.assertFalse((self.root/"output.step").exists())
            self.assertEqual(self.digest,sha256_file(self.src));return
        edit(self.src,"Structured STEP edit",self.root)
        out=import_step(self.root/"output.step");self.assertTrue(out.is_valid)
        for a,b in ((out,expected),(expected,out)):
            self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
        rpt=json.loads((self.root/"report.json").read_text())
        self.assertEqual(rpt["structuredPlan"],p)
        self.assertIn("compiledPlan",rpt)
        self.assertEqual(self.digest,sha256_file(self.src))

    def test_filter_then_rank_same_thick_plate_two_axes(self):
        for axis,transverse,other in (("Z","X","Y"),("X","Y","Z")):
            with self.subTest(axis=axis):
                self.source(axis)
                p=self.plan({"axis":axis,"diameterMm":3.8,"rank":{"by":other,"order":"min"}},{"kind":"fill"})
                a=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
                self.assertEqual(a["status"],"eligible")
                bound=a["observations"]["compiledPlan"]
                self.assertEqual(bound["operation"]["centerMm"]["XYZ".index(transverse)],-19)
                self.execute(p,self.factory(exclude=0))

    def test_select_rank_and_resize_without_model_or_exact_feature_id(self):
        self.source()
        p=self.plan({"axis":"Z","coordinateMm":{"Y":9},"rank":{"by":"diameter","order":"max"}},
                    {"kind":"resize","targetDiameterMm":8.4})
        self.execute(p,self.factory(replacement=(3,8.4)))

    def test_rank_ties_are_never_silently_broken(self):
        self.source()
        p=self.plan({"axis":"Z","rank":{"by":"diameter","order":"min"}},{"kind":"fill"})
        a=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(a["status"],"needsClarification")
        self.assertEqual(len(a["observations"]["candidates"]),2)
        self.execute(p)
        diag=json.loads((self.root/"ambiguous.json").read_text())
        self.assertEqual(len(diag["candidates"]),2)

    def test_near_equal_diameters_use_existing_comparison_tolerance(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.src=self.root/"source.step"
        block=Box(50,30,10)
        def cyl(x,d):
            return Solid.make_cylinder(d/2,10,Plane(origin=(x,0,-5)))
        export_step(block.cut(cyl(-13,4.2),cyl(13,4.20004),cyl(0,7)),self.src)
        self.digest=sha256_file(self.src)
        p=self.plan({"axis":"Z","rank":{"by":"diameter","order":"min"}},{"kind":"fill"})
        self.execute(p)
        diag=json.loads((self.root/"ambiguous.json").read_text())
        self.assertEqual(len(diag["candidates"]),2)
        self.assertEqual({q["center"][0] for q in diag["candidates"]},{-13,13})

    def test_complete_inventory_required_and_blind_hole_excluded(self):
        from unittest.mock import patch
        from typed_bore_selector import bind, SelectorConflict
        from edit import inspect_features
        self.source()
        shape=import_step(self.src)
        op=self.plan({"axis":"Z","diameterMm":5.6},{"kind":"fill"})["operation"]
        with patch("typed_bore_selector.bore_relations",return_value={
                "truncated":True,"ungroupedFeatureIds":[],"coverage":{},"bores":[]}):
            with self.assertRaisesRegex(SelectorConflict,"incomplete"):
                bind(shape,inspect_features(shape),op)
        # Native blind opening is not a straight through passage; the selector
        # must not silently broaden its scope even when that opening matches.
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.src=self.root/"source.step"
        block=Box(50,30,10)
        blind=Solid.make_cylinder(1.7,3,Plane(origin=(0,0,2)))
        through=Solid.make_cylinder(3.0,10,Plane(origin=(12,0,-5)))
        export_step(block.cut(blind,through),self.src);self.digest=sha256_file(self.src)
        self.execute(self.plan({"axis":"Z","diameterMm":3.4},{"kind":"fill"}))

    def test_reject_stale_invalid_and_empty_queries(self):
        for selector,mutation,digest in [
            ({},{"kind":"fill"},None),
            ({"axis":"Z","rank":{"by":"Z","order":"max"}},{"kind":"fill"},None),
            ({"axis":"Z","coordinateMm":{"Y":700}},{"kind":"fill"},None),
            ({"axis":"Z","diameterMm":5.6},{"kind":"resize","targetDiameterMm":5.6},None),
            ({"axis":"Z","diameterMm":5.6},{"kind":"fill"},"0"*64),
            ({"axis":"Z","diameterMm":5.6,"guess":True},{"kind":"fill"},None),
        ]:
            with self.subTest(selector=selector):
                self.source()
                self.execute(self.plan(selector,mutation,digest))
