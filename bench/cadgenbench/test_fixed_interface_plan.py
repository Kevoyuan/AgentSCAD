"""Public plan dispatch and geometry checks for a locally grown rounded block."""
import json
from pathlib import Path
import tempfile
import unittest

from build123d import Align, Box, Cylinder, GeomType, Pos, Rot, export_step, fillet, import_step
from edit import MaterialMismatch, ProofInconclusive, edit, sha256_file


def mechanical_fixture():
    stock = Pos(0, 0, 1.5) * Box(58, 38, 3)
    block = Pos(-9, 0, -7)*Box(18, 12, 14)
    rim_and_rails = [edge for edge in block.edges() if edge.bounding_box().min.Z < -13]
    block = fillet(rim_and_rails, 2)
    studs = [Pos(18, y, 3)*Cylinder(3.2, 9, align=(Align.CENTER, Align.CENTER, Align.MIN))
             for y in (-10, 10)]
    return (stock + block + studs[0] + studs[1]).solids()[0]


class FixedInterfacePlan(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root/"part.step"
        export_step(mechanical_fixture(), self.source)
        shape = import_step(self.source)
        plane = lambda z, s: next(f for f in shape.faces().filter_by(GeomType.PLANE)
                                  if abs(f.center().Z - z) < 1e-5 and abs(f.normal_at().Z - s) < 1e-5)
        self.cap, self.fixed, self.other = plane(-14, -1), plane(0, -1), plane(3, 1)

    def plan(self, anchor, height):
        (self.root/"edit-plan.json").write_text(json.dumps({
            "version":1,"sourceSha256":sha256_file(self.source),
            "operation":{"kind":"extendRoundedRectTerminal","axis":"Z","direction":-1,
                         "expectedCenterMm":list(self.cap.center()), "expectedAreaMm2":self.cap.area,
                         "expectedFixedCenterMm":list(anchor.center()), "expectedFixedAreaMm2":anchor.area,
                         "expectedHeightMm":height,"targetHeightMm":height+5}}))

    def test_rounding_and_two_unrelated_studs_are_preserved_by_public_route(self):
        self.plan(self.fixed,14)
        edit(self.source,"",self.root)
        r=json.loads((self.root/"report.json").read_text())
        self.assertEqual(r["operation"],"extendRoundedRectTerminal")
        self.assertAlmostEqual(r["measuredHeightMm"],19)
        self.assertAlmostEqual(r["outsideChangeMm3"],0)
        after=import_step(self.root/"output.step")
        self.assertAlmostEqual(after.bounding_box().min.Z,-19)
        for y in (-10,10):
            self.assertTrue(after.is_inside((18,y,11.5)))
            self.assertFalse(after.is_inside((18,y,12.5)))

    def test_positive_axis_with_exported_linear_spline_rim_keeps_both_studs(self):
        stock = Pos(0,0,-1.5)*Box(58,38,3)
        block = Pos(-9,0,0)*Box(18,12,14,align=(Align.CENTER,Align.CENTER,Align.MIN))
        block = fillet([e for e in block.edges() if abs(e.bounding_box().max.Z-14)<1e-6],2)
        studs = [Pos(18,y,0)*Cylinder(3.2,9,align=(Align.CENTER,Align.CENTER,Align.MIN))
                 for y in (-10,10)]
        source = self.root/"positive.step"
        export_step((stock+block+studs[0]+studs[1]).solids()[0],source)
        shape = import_step(source)
        plane = lambda z: next(f for f in shape.faces().filter_by(GeomType.PLANE)
                               if abs(f.center().Z-z)<1e-5 and abs(f.normal_at().Z-1)<1e-5)
        cap, parent = plane(14), plane(0)
        plan = {"version":1,"sourceSha256":sha256_file(source),
                "operation":{"kind":"extendRoundedRectTerminal","axis":"Z","direction":1,
                    "expectedCenterMm":list(cap.center()), "expectedAreaMm2":cap.area,
                    "expectedFixedCenterMm":list(parent.center()), "expectedFixedAreaMm2":parent.area,
                    "expectedHeightMm":14,"targetHeightMm":18}}
        (self.root/"edit-plan.json").write_text(json.dumps(plan))
        edit(source,"",self.root)
        report = json.loads((self.root/"report.json").read_text())
        self.assertAlmostEqual(report["measuredHeightMm"],18)
        self.assertAlmostEqual(report["outsideChangeMm3"],0)
        self.assertLess(report["roundtripProof"]["totalEvidenceErrorMm3"],0.001)
        after = import_step(self.root/"output.step")
        for y in (-10,10):
            self.assertTrue(after.is_inside((18,y,8.5)))
            self.assertFalse(after.is_inside((18,y,9.5)))

    def test_unbound_step_occurrence_is_rejected_without_geometry_delivery(self):
        rotated = Rot(180, 0, 0) * (Rot(0, 0, 27) * mechanical_fixture())
        source = self.root / "rotated.step"
        export_step(rotated,source)
        shape = import_step(source)
        plane = lambda z: next(f for f in shape.faces().filter_by(GeomType.PLANE)
                               if abs(f.center().Z - z) < 1e-5 and abs(f.normal_at().Z - 1) < 1e-5)
        cap, parent = plane(14), plane(0)
        plan = {"version":1,"sourceSha256":sha256_file(source),
                "operation":{"kind":"extendRoundedRectTerminal","axis":"Z","direction":1,
                    "expectedCenterMm":list(cap.center()), "expectedAreaMm2":cap.area,
                    "expectedFixedCenterMm":list(parent.center()), "expectedFixedAreaMm2":parent.area,
                    "expectedHeightMm":14,"targetHeightMm":17}}
        (self.root/"edit-plan.json").write_text(json.dumps(plan))
        with self.assertRaises((MaterialMismatch,ProofInconclusive,ValueError)):
            edit(source,"",self.root)
        self.assertFalse((self.root/"output.step").exists())

    def test_a_real_but_unrelated_anchor_does_not_authorize_an_edit(self):
        self.plan(self.other,17)
        with self.assertRaises((MaterialMismatch,ProofInconclusive,ValueError)):
            edit(self.source,"",self.root)
        self.assertFalse((self.root/"output.step").exists())
