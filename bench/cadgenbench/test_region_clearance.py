"""Civil mounting plates: bounding-box overlap is not solid interference."""
import json
from pathlib import Path
import tempfile
import unittest
from build123d import Box, Pos, Rot, SlotOverall, Solid, Plane,export_step,import_step
from edit import edit,sha256_file,strict_material_cut,material_mass
from step_edit_preflight import preflight


def fixture(diameter=6,length=20,offset=0):
    slot=Solid.extrude(Pos(-18,10,-4)*Rot(0,0,27)*SlotOverall(length,4).face(),(0,0,8))
    block=Pos(offset/2,0,0)*Box(80+offset,60,8)
    tools=[slot]
    if diameter:tools.append(Solid.make_cylinder(diameter/2,8,Plane(origin=(-10,4,-4))))
    return block.cut(*tools)


class ClearanceTests(unittest.TestCase):
    def edit_fixture(self,operation,expected=None,src_shape=None):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);source=root/"source.step";export_step(fixture() if src_shape is None else src_shape,source)
            digest=sha256_file(source)
            p={"version":1,"sourceSha256":digest,"operation":operation}
            (root/"edit-plan.json").write_text(json.dumps(p))
            pre=preflight(source,import_step(source),operation=operation,source_sha256=digest)
            if expected is None:
                self.assertEqual(pre["reason"],"INTERACTING_TARGETS")
                with self.assertRaises(ValueError):edit(source,"Structured STEP edit",root)
                self.assertFalse((root/"output.step").exists())
                return
            self.assertEqual(pre["status"],"eligible")
            evidence=pre["observations"]["nativeClearances"]
            self.assertTrue(evidence)
            self.assertTrue(all(c["distanceMm"]>.0001 and c["intersectionVolumeMm3"]==0 for c in evidence))
            edit(source,"Structured STEP edit",root)
            after=import_step(root/"output.step")
            for a,b in ((after,expected),(expected,after)):
                self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
            self.assertEqual(sha256_file(source),digest)

    def test_fill_with_overlapping_boxes_and_clear_solid(self):
        self.edit_fixture({"kind":"selectStraightThroughBore","selector":{"axis":"Z","diameterMm":6},
                           "mutation":{"kind":"fill"}},fixture(diameter=0))

    def test_slot_and_bore_with_overlapping_boxes_compose(self):
        self.edit_fixture({"kind":"composeStepEdits","actions":[
            {"family":"slot","selector":{"axis":"Z","coordinateMm":{"X":-18}},
             "mutation":{"kind":"resize","targetLengthMm":22},"expectedCount":1},
            {"family":"bore","selector":{"axis":"Z","diameterMm":6},
             "mutation":{"kind":"fill"},"expectedCount":1}]},fixture(diameter=0,length=22))

    def test_real_bore_slot_intersection_still_rejected(self):
        self.edit_fixture({"kind":"selectStraightThroughBore","selector":{"axis":"Z","diameterMm":6},
                           "mutation":{"kind":"resize","targetDiameterMm":22}})

    def test_two_disjoint_diagonal_bores_with_overlapping_boxes(self):
        block=Box(50,40,8)
        holes=[Solid.make_cylinder(3,8,Plane(origin=(x,y,-4))) for x,y in ((0,0),(5,5))]
        self.edit_fixture({"kind":"composeStraightThroughBoreEdits","actions":[
            {"selector":{"axis":"Z","diameterMm":6},"expectedCount":2,"mutation":{"kind":"fill"}}]},
            block,block.cut(*holes))

    def test_tangent_contained_and_unproved_regions_fail_closed(self):
        from unittest.mock import patch
        from region_clearance import Region,disjoint
        from edit import ProofInconclusive
        bbox=[(-10,10)]*3  # force overlapping broadphase
        left=Region(bbox,lambda:Box(2,2,2),"left")
        for center,width in ((2,2),(2.00005,2),(0,.5),(1.5,2)):
            with self.subTest(center=center,width=width):
                right=Region(bbox,lambda:Pos(center,0,0)*Box(width,2 if center else .5,2 if center else .5),"right")
                proof=[]
                self.assertFalse(disjoint(left,right,proof))
                self.assertEqual(proof,[])
        right=Region(bbox,lambda:Pos(3,0,0)*Box(2,2,2),"right")
        with patch("edit.strict_material_boolean",side_effect=ProofInconclusive("synthetic kernel failure")):
            self.assertFalse(disjoint(left,right,[]))

    def test_broadphase_does_not_construct_shapes(self):
        from region_clearance import Region,disjoint
        def not_called():self.fail("native geometry not needed")
        a=Region([(0,1)]*3,not_called,"a")
        b=Region([(2,3)]*3,not_called,"b")
        evidence=[]
        self.assertTrue(disjoint(a,b,evidence))
        self.assertEqual(evidence,[])
