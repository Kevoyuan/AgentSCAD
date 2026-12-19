"""STEP export precision should not make equivalent furniture slot edges disappear."""
import json
from pathlib import Path
import tempfile
import unittest

from build123d import Box,Edge,Face,GeomType,Plane,Pos,Rot,Solid,SlotOverall,Wire,export_step,import_step
from build123d import SkipClean
from edit import edit,sha256_file,material_mass,strict_material_cut
from step_edit_preflight import preflight


def fixture(kink=0.0):
    """20 edge capsule, with an optional real sideways kink on one side."""
    z=-6
    edges=[]
    n=5
    for first,last,y in [(-5,5,-2.5),(5,-5,2.5)]:
        points=[(first+(last-first)*j/n,y+(kink if y<0 and j==2 else 0),z) for j in range(n+1)]
        edges.extend(Edge.make_line(a,b) for a,b in zip(points,points[1:]))
    for x,start in [(5,270),(-5,90)]:
        for j in range(n):
            edges.append(Edge.make_circle(2.5,Plane(origin=(x,0,z)),start+36*j,start+36*(j+1)))
    with SkipClean():
        section=Pos(-20,10,0)*Rot(0,0,67)*Face(Wire(edges))
        shape=Box(100,75,12).cut(Solid.extrude(section,(0,0,12)))
        shape=shape.cut(Solid.make_cylinder(3,12,Plane(origin=(25,-20,z))))
    return Pos(22,-4,4)*shape


class SlotContourPrecision(unittest.TestCase):
    def exercise(self,kink=0):
        with tempfile.TemporaryDirectory() as t:
            d=Path(t);source=d/"source.step";export_step(fixture(kink),source)
            shape=import_step(source)
            self.assertTrue(shape.is_valid)
            self.assertTrue(any(len(w.edges())==20 for f in shape.faces().filter_by(GeomType.PLANE)
                                for w in f.inner_wires()))
            digest=sha256_file(source)
            plan={"version":1,"sourceSha256":digest,"operation":{
              "kind":"selectThroughSlot","selector":{"axis":"Z","coordinateMm":{"X":2,"Y":6}},
              "mutation":{"kind":"resize","targetLengthMm":21,"targetWidthMm":6}}}
            pre=preflight(source,shape,operation=plan["operation"],source_sha256=digest)
            (d/"edit-plan.json").write_text(json.dumps(plan))
            if kink:
                self.assertNotEqual(pre["status"],"eligible")
                with self.assertRaises(ValueError):edit(source,"Structured STEP edit",d)
                self.assertFalse((d/"output.step").exists())
                return
            self.assertEqual(pre["status"],"eligible",pre)
            edit(source,"Structured STEP edit",d)
            ref=Pos(22,-4,4)*Box(100,75,12).cut(
                Solid.extrude(Pos(-20,10,-6)*Rot(0,0,67)*SlotOverall(21,6).face(),(0,0,12)),
                Solid.make_cylinder(3,12,Plane(origin=(25,-20,-6))))
            out=import_step(d/"output.step")
            for a,b in ((out,ref),(ref,out)):
                self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
            self.assertEqual(sha256_file(source),digest)

    def test_roundtrip_oblique_twenty_edge_slot(self):
        self.exercise()

    def test_actual_kink_not_equivalent_to_straight_slot(self):
        self.exercise(kink=.05)
