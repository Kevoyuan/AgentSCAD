"""Equivalent split-edge slot contours on ordinary furniture mounting plates."""
import json
from pathlib import Path
import tempfile
import unittest

from build123d import (Box, Edge, Face, GeomType, Plane, Pos, Rot, Solid,
    Wire, export_step, import_step)
from build123d import SkipClean
from edit import edit, material_mass, sha256_file, strict_material_cut
from step_edit_preflight import preflight


def split_fixture(angle=0, split=90, blocked=False):
    """Same capsule, represented by extra collinear and co-circular edges."""
    p = lambda x, y: (x, y, -4)
    edges = [Edge.make_line(p(-6,-3),p(-2,-3)),
             Edge.make_line(p(-2,-3),p(6,-3))]
    for x, start in ((6,270),(-6,90)):
        if x == -6:
            edges += [Edge.make_line(p(6,3),p(1,3)),
                      Edge.make_line(p(1,3),p(-6,3))]
        for lo, hi in ((start,start+split),(start+split,start+180)):
            edges.append(Edge.make_circle(3, Plane(origin=p(x,0)), lo, hi))
    with SkipClean():
        tool = Solid.extrude(Pos(-18,10,0)*Rot(0,0,angle)*Face(Wire(edges)), (0,0,8))
        shape = Box(80,60,8).cut(tool, Solid.make_cylinder(3,8,Plane(origin=(22,-17,-4))))
        if blocked:
            shape = shape.fuse(Pos(-18,10,0)*Rot(0,0,angle)*Box(4,8,1))
    return shape


class SplitSlotTest(unittest.TestCase):
    def run_fixture(self, angle, split, blocked=False):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); source=root/"source.step"
            export_step(split_fixture(angle,split,blocked),source)
            shape=import_step(source)
            self.assertTrue(shape.is_valid)
            self.assertEqual(len(shape.solids()),1)
            self.assertTrue(any(len(w.edges())==8 for f in shape.faces().filter_by(GeomType.PLANE)
                                for w in f.inner_wires()))
            digest=sha256_file(source)
            plan={"version":1,"sourceSha256":digest,"operation":{
                "kind":"selectThroughSlot","selector":{"axis":"Z","coordinateMm":{"X":-18,"Y":10}},
                "mutation":{"kind":"resize","targetLengthMm":24}}}
            pre=preflight(source,shape,operation=plan["operation"],source_sha256=digest)
            self.assertEqual(pre["status"],"eligible",pre)
            (root/"edit-plan.json").write_text(json.dumps(plan))
            if blocked:
                with self.assertRaises(ValueError):
                    edit(source,"Structured STEP edit",root)
                self.assertFalse((root/"output.step").exists())
            else:
                edit(source,"Structured STEP edit",root)
                out=import_step(root/"output.step")
                from build123d import SlotOverall
                ref=Box(80,60,8).cut(Solid.extrude(Pos(-18,10,-4)*Rot(0,0,angle)*
                    SlotOverall(24,6).face(),(0,0,8)),
                    Solid.make_cylinder(3,8,Plane(origin=(22,-17,-4))))
                self.assertTrue(out.is_valid)
                for a,b in ((out,ref),(ref,out)):
                    self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
                self.assertEqual(sha256_file(source),digest)

    def test_split_cardinal_capsule(self):
        self.run_fixture(0,90)

    def test_split_oblique_capsule(self):
        self.run_fixture(27,65)

    def test_split_capsule_obstruction_still_rejected(self):
        self.run_fixture(0,90,blocked=True)

    def test_split_slot_and_separate_bore_transaction(self):
        from build123d import SlotOverall
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); source=root/"source.step"
            export_step(split_fixture(27,65),source)
            digest=sha256_file(source)
            plan={"version":1,"sourceSha256":digest,"operation":{
                "kind":"composeStepEdits","actions":[
                    {"family":"slot","selector":{"axis":"Z","coordinateMm":{"X":-18}},
                     "mutation":{"kind":"resize","targetLengthMm":24},"expectedCount":1},
                    {"family":"bore","selector":{"axis":"Z","diameterMm":6},
                     "mutation":{"kind":"fill"},"expectedCount":1}]}}
            pre=preflight(source,import_step(source),operation=plan["operation"],source_sha256=digest)
            self.assertEqual(pre["status"],"eligible",pre)
            (root/"edit-plan.json").write_text(json.dumps(plan))
            edit(source,"Structured STEP edit",root)
            out=import_step(root/"output.step")
            ref=Box(80,60,8).cut(Solid.extrude(Pos(-18,10,-4)*Rot(0,0,27)*
                    SlotOverall(24,6).face(),(0,0,8)))
            for a,b in ((out,ref),(ref,out)):
                self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
            self.assertEqual(sha256_file(source),digest)

    def test_rounded_rectangle_is_not_capsule(self):
        from build123d import RectangleRounded
        from typed_slot_selector import candidates
        solid=Box(80,60,8).cut(Solid.extrude(Pos(-18,10,-4)*
                    RectangleRounded(18,8,2).face(),(0,0,8)))
        self.assertEqual(candidates(solid),[])
