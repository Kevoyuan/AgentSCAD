"""Source-bound slot edits on synthetic furniture mounting plates."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from build123d import Box, Plane, SlotOverall, Solid, Rot, Pos, export_step, import_step
from edit import edit, sha256_file, material_mass, strict_material_cut
from step_edit_preflight import preflight


def fixture(length=18,width=6,rot=None,two=False,blind=False):
    plate=Box(80,60,8)
    def slot(x,y,l,w,h):
        p=Plane(origin=(x,y,-4))
        return Solid.extrude(p*SlotOverall(l,w).face(),(0,0,h))
    protected=Solid.make_cylinder(3,8,Plane(origin=(22,-17,-4)))
    tools=[slot(-18,10,length,width,4 if blind else 8),protected]
    if two:tools.append(slot(18,10,18,6,8))
    # independent reference constructed directly from the requested dimensions
    shape=plate.cut(*tools)
    return rot*shape if rot is not None else shape


class SlotTest(unittest.TestCase):
    def source(self,**kwargs):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.src=self.root/"source.step"
        export_step(fixture(**kwargs),self.src);self.digest=sha256_file(self.src)

    def plan(self,selector,mutation):
        return {"version":1,"sourceSha256":self.digest,"operation":{
            "kind":"selectThroughSlot","selector":selector,"mutation":mutation}}

    def run_plan(self,p):
        (self.root/"edit-plan.json").write_text(json.dumps(p))
        edit(self.src,"Structured STEP edit",self.root)

    def test_resize_length_and_width_independently(self):
        for l,w in ((24,6),(18,4),(22,8),(14,8)):
            with self.subTest(length=l,width=w):
                self.source()
                p=self.plan({"axis":"Z","coordinateMm":{"X":-18}},
                            {"kind":"resize","targetLengthMm":l,"targetWidthMm":w})
                pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
                self.assertEqual(pre["status"],"eligible")
                self.assertFalse(pre["candidateVerified"])
                self.run_plan(p)
                out=import_step(self.root/"output.step");ref=fixture(l,w)
                self.assertTrue(out.is_valid)
                for a,b in ((out,ref),(ref,out)):
                    self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
                self.assertEqual(self.digest,sha256_file(self.src))
                rpt=json.loads((self.root/"report.json").read_text())
                self.assertEqual(rpt["structuredPlan"],p)
                self.assertLessEqual(rpt["outsideChangeMm3"],.001)
                self.assertTrue(rpt["verification"])

    def test_rotated_native_axes(self):
        rot=Rot(0,90,0);self.source(rot=rot)
        self.run_plan(self.plan({"axis":"X","lengthAxis":"Z","coordinateMm":{"Z":18}},
                                {"kind":"resize","targetLengthMm":24}))
        out=import_step(self.root/"output.step");ref=fixture(24,6,rot)
        for a,b in ((out,ref),(ref,out)):self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)

    def test_ambiguous_pair_refuses_and_reports(self):
        self.source(two=True)
        p=self.plan({"axis":"Z","widthMm":6},{"kind":"resize","targetLengthMm":24})
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["status"],"needsClarification")
        self.assertEqual(len(pre["observations"]["candidates"]),2)
        with self.assertRaises(ValueError):self.run_plan(p)
        self.assertFalse((self.root/"output.step").exists())

    def test_blind_slot_not_through(self):
        self.source(blind=True)
        p=self.plan({"axis":"Z"},{"kind":"resize","targetLengthMm":24})
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertNotEqual(pre["status"],"eligible")
        with self.assertRaises(ValueError):self.run_plan(p)
        self.assertFalse((self.root/"output.step").exists())

    def test_intersecting_protected_geometry_fails(self):
        self.source(two=True)
        p=self.plan({"axis":"Z","coordinateMm":{"X":-18}},{"kind":"resize","targetLengthMm":70})
        with self.assertRaises(ValueError):self.run_plan(p)
        self.assertFalse((self.root/"output.step").exists())
        self.assertEqual(self.digest,sha256_file(self.src))

    def test_paired_openings_with_internal_obstruction_fail_material_proof(self):
        self.source()
        blocked=fixture().fuse(Pos(-18,10,0)*Box(4,8,1))
        export_step(blocked,self.src);self.digest=sha256_file(self.src)
        p=self.plan({"axis":"Z","coordinateMm":{"X":-18}},{"kind":"resize","targetLengthMm":24})
        pre=preflight(self.src,import_step(self.src),operation=p["operation"],source_sha256=self.digest)
        self.assertEqual(pre["status"],"eligible")
        with self.assertRaisesRegex(ValueError,"collar"):self.run_plan(p)
        self.assertFalse((self.root/"output.step").exists())

    def test_rank_filters_then_targets_only_one_slot(self):
        self.source(two=True)
        p=self.plan({"axis":"Z","widthMm":6,"rank":{"by":"X","order":"min"}},
                    {"kind":"resize","targetWidthMm":8})
        self.run_plan(p)
        out=import_step(self.root/"output.step");ref=fixture(18,8,two=True)
        for a,b in ((out,ref),(ref,out)):self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)

    def test_in_plane_oblique_slot_uses_measured_direction(self):
        self.source()
        def angled(length,width):
            sketch=Pos(-14,8,-4)*Rot(0,0,27)*SlotOverall(length,width).face()
            return Box(80,60,8).cut(Solid.extrude(sketch,(0,0,8)))
        export_step(angled(18,6),self.src);self.digest=sha256_file(self.src)
        p=self.plan({"axis":"Z","coordinateMm":{"X":-14}},{"kind":"resize","targetLengthMm":24})
        self.run_plan(p)
        out=import_step(self.root/"output.step");ref=angled(24,6)
        for a,b in ((out,ref),(ref,out)):self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)

    def test_readback_proves_capsule_material_even_when_edge_partition_changes(self):
        self.source()
        from typed_slot_selector import candidates
        calls=0
        def split_readback(shape):
            nonlocal calls
            calls+=1
            return candidates(shape) if calls==1 else []
        p=self.plan({"axis":"Z","coordinateMm":{"X":-18}},{"kind":"resize","targetLengthMm":24})
        with patch("typed_slot_selector.candidates",side_effect=split_readback):
            self.run_plan(p)
        out=import_step(self.root/"output.step");ref=fixture(24,6)
        for a,b in ((out,ref),(ref,out)):self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
        rpt=json.loads((self.root/"report.json").read_text())
        self.assertEqual(rpt["measuredSlot"]["basis"],"material-verified-capsule")
        self.assertEqual(rpt["slotProof"]["targetVoidMaterialMm3"],0)
        self.assertEqual(rpt["slotProof"]["missingTargetCollarMaterialMm3"],0)

    def test_equal_volume_shifted_slot_readback_is_rejected(self):
        self.source()
        wrong=Box(80,60,8).cut(
            Solid.extrude(Pos(-16,10,-4)*SlotOverall(24,6).face(),(0,0,8)),
            Solid.make_cylinder(3,8,Plane(origin=(22,-17,-4))))
        p=self.plan({"axis":"Z","coordinateMm":{"X":-18}},{"kind":"resize","targetLengthMm":24})
        with patch("typed_slot_selector.export_step",side_effect=lambda shape,path:export_step(wrong,path)):
            with self.assertRaises(ValueError):self.run_plan(p)
        self.assertFalse((self.root/"output.step").exists())

    def test_import_during_mocked_inspection_does_not_capture_reader(self):
        import importlib
        import typed_slot_selector as module
        self.source()
        try:
            with patch("build123d.import_step",side_effect=AssertionError("mocked inspection reader must not escape scope")):
                importlib.reload(module)
            self.run_plan(self.plan({"axis":"Z","coordinateMm":{"X":-18}},{"kind":"resize","targetLengthMm":24}))
            self.assertTrue((self.root/"output.step").exists())
        finally:
            importlib.reload(module)
