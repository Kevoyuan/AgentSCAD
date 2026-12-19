"""Civil slotted mounting plates: positive classification, not omitted evidence."""
import json
from pathlib import Path
import tempfile
import unittest
from build123d import Box, Pos, Plane, Rot, SlotOverall, Solid, export_step, import_step
from edit import edit, inspect_features, sha256_file, strict_material_cut, material_mass
from step_edit_preflight import preflight
from typed_bore_selector import certified_inventory, SelectorConflict


def plate(angle=0, rotation=None, hole=8, length=20, width=4, blocked=False, notch=False, protected=True):
    base=Box(80,60,8)
    slot=Solid.extrude(Pos(-18,10,-4)*Rot(0,0,angle)*SlotOverall(length,width).face(),(0,0,8))
    tools=[slot]
    if protected:tools.append(Solid.make_cylinder(3,8,Plane(origin=(24,-17,-4))))
    if hole: tools.append(Solid.make_cylinder(hole/2,8,Plane(origin=(0,-12,-4))))
    if notch: tools.append(Solid.make_cylinder(2,8,Plane(origin=(40,15,-4))))
    body=base.cut(*tools)
    if blocked: body=body.fuse(Pos(-18,10,0)*Box(2,8,1))
    return rotation*body if rotation is not None else body


class SlotBoreCoexistTest(unittest.TestCase):
    def source(self,**kwargs):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.src=self.root/"source.step";export_step(plate(**kwargs),self.src);self.digest=sha256_file(self.src)

    def plan(self,selector,mutation):
        return {"version":1,"sourceSha256":self.digest,"operation":{
            "kind":"selectStraightThroughBore","selector":selector,"mutation":mutation}}

    def execute(self,p,expected=None):
        (self.root/"edit-plan.json").write_text(json.dumps(p))
        if expected is None:
            with self.assertRaises(ValueError):edit(self.src,"Structured STEP edit",self.root)
            self.assertFalse((self.root/"output.step").exists())
            return
        edit(self.src,"Structured STEP edit",self.root)
        out=import_step(self.root/"output.step")
        for a,b in ((out,expected),(expected,out)):
            self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
        self.assertEqual(self.digest,sha256_file(self.src))

    def test_rank_excludes_certified_slot_and_fills_real_bore(self):
        for angle,axis,rot in [(0,"Z",None),(27,"Z",None),(0,"X",Rot(0,90,0))]:
            with self.subTest(angle=angle,axis=axis):
                self.source(angle=angle,rotation=rot)
                p=self.plan({"axis":axis,"rank":{"by":"diameter","order":"max"}},{"kind":"fill"})
                pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
                self.assertEqual(pre["status"],"eligible")
                self.assertEqual(pre["observations"]["eligibleCount"],2)
                self.assertEqual(len(pre["observations"]["classifiedSlots"]),1)
                self.execute(p,plate(angle=angle,rotation=rot,hole=0))

    def test_resize_preserves_slot(self):
        self.source(angle=27)
        self.execute(self.plan({"axis":"Z","diameterMm":8},{"kind":"resize","targetDiameterMm":10}),
                     plate(angle=27,hole=10))

    def test_unrelated_interrupted_or_blocked_slot_is_not_ignored(self):
        for kwargs in ({"blocked":True},{"notch":True}):
            with self.subTest(kwargs=kwargs):
                self.source(**kwargs)
                s=import_step(self.src)
                with self.assertRaisesRegex(SelectorConflict,"incomplete"):
                    certified_inventory(s,inspect_features(s))

    def test_bore_resize_that_intersects_a_slot_refused_at_binding(self):
        self.source()
        p=self.plan({"axis":"Z","diameterMm":8},{"kind":"resize","targetDiameterMm":54})
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["reason"],"INTERACTING_TARGETS")
        self.execute(p)

    def test_compound_slot_resize_and_bore_fill_both_orders(self):
        for reverse in (False,True):
            with self.subTest(reverse=reverse):
                self.source(angle=27)
                actions=[
                    {"family":"slot","selector":{"axis":"Z","coordinateMm":{"X":-18}},
                     "mutation":{"kind":"resize","targetLengthMm":24,"targetWidthMm":6},"expectedCount":1},
                    {"family":"bore","selector":{"axis":"Z","diameterMm":8},
                     "mutation":{"kind":"fill"},"expectedCount":1}]
                if reverse:actions.reverse()
                p={"version":1,"sourceSha256":self.digest,"operation":{"kind":"composeStepEdits","actions":actions}}
                pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
                self.assertEqual(pre["status"],"eligible")
                self.execute(p,plate(angle=27,hole=0,length=24,width=6))
                report=json.loads((self.root/"report.json").read_text())
                self.assertEqual(report["compoundProof"]["finalStraightThroughSlotCount"],1)
                self.assertEqual(report["compoundProof"]["finalStraightThroughBoreCount"],1)

    def test_compound_bores_retain_original_slot(self):
        self.source()
        actions=[
            {"family":"bore","selector":{"axis":"Z","diameterMm":8},
             "mutation":{"kind":"fill"},"expectedCount":1},
            {"family":"bore","selector":{"axis":"Z","diameterMm":6},
             "mutation":{"kind":"resize","targetDiameterMm":7},"expectedCount":1}]
        p={"version":1,"sourceSha256":self.digest,"operation":{"kind":"composeStepEdits","actions":actions}}
        (self.root/"edit-plan.json").write_text(json.dumps(p))
        edit(self.src,"Structured STEP edit",self.root)
        out=import_step(self.root/"output.step")
        ref=plate(hole=0).cut(Solid.make_cylinder(3.5,8,Plane(origin=(24,-17,-4))))
        for a,b in ((out,ref),(ref,out)):self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
        report=json.loads((self.root/"report.json").read_text())
        self.assertEqual(report["compoundProof"]["finalStraightThroughSlotCount"],1)

    def test_compound_slot_cannot_consume_protected_bore(self):
        self.source()
        actions=[
            {"family":"slot","selector":{"axis":"Z","coordinateMm":{"X":-18}},
             "mutation":{"kind":"resize","targetLengthMm":20,"targetWidthMm":19},"expectedCount":1},
            {"family":"bore","selector":{"axis":"Z","diameterMm":8},
             "mutation":{"kind":"fill"},"expectedCount":1}]
        # Place a nearby hole and select a larger slot contour that touches
        # the source bore. The whole transaction must refuse.
        actions[0]["mutation"]={"kind":"resize","targetLengthMm":75,"targetWidthMm":50}
        p={"version":1,"sourceSha256":self.digest,"operation":{"kind":"composeStepEdits","actions":actions}}
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["reason"],"INTERACTING_TARGETS")
        self.execute(p)

    def test_slot_uses_local_host_planes_even_with_unrelated_raised_pad(self):
        # The slot exits a local deck at Z=4; an unrelated solid pad extends
        # to Z=8. Global extrema are not the axial ends of this passage.
        self.source()
        pad=Pos(25,18,6)*Box(12,10,4)
        export_step(plate().fuse(pad),self.src);self.digest=sha256_file(self.src)
        p={"version":1,"sourceSha256":self.digest,"operation":{"kind":"composeStepEdits","actions":[
            {"family":"slot","selector":{"axis":"Z","coordinateMm":{"X":-18}},
             "mutation":{"kind":"resize","targetLengthMm":24,"targetWidthMm":6},"expectedCount":1},
            {"family":"plane","selector":{"axis":"Z","direction":1,"coordinateMm":{"X":25},"areaMm2":120},
             "mutation":{"kind":"extend","distanceMm":3},"expectedCount":1}]}}
        expected=plate(length=24,width=6).fuse(Pos(25,18,7.5)*Box(12,10,7))
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["status"],"eligible")
        self.execute(p,expected)

    def test_local_slot_with_blocked_outward_access_is_not_classified(self):
        self.source()
        columns=[Pos(x,10,7)*Box(4,8,6) for x in (-34,-2)]
        bridge=Pos(-18,10,11)*Box(36,8,2)
        export_step(plate().fuse(*columns,bridge),self.src);self.digest=sha256_file(self.src)
        s=import_step(self.src)
        with self.assertRaisesRegex(SelectorConflict,"incomplete"):
            certified_inventory(s,inspect_features(s))

    def test_minimum_diameter_ranking_does_not_pick_smaller_slot_ends(self):
        self.source(angle=27)
        p=self.plan({"axis":"Z","rank":{"by":"diameter","order":"min"}},{"kind":"fill"})
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["observations"]["compiledPlan"]["operation"]["expectedDiameterMm"],6)
        self.execute(p,plate(angle=27,protected=False))
