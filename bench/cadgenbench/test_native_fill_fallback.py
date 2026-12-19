"""Civil mounting-block fixtures: bound fill must not depend on STEP placement syntax."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from build123d import Box, Pos, Plane, Rot, Solid, export_step, import_step
from edit import MaterialMismatch, edit, material_mass, sha256_file, strict_material_cut


def plate(angle, hole=True, shift=0):
    body = Box(70, 50, 8).fuse(Pos(-22,12,6)*Box(12,10,4), Pos(22,12,6)*Box(12,10,4))
    protected = Solid.make_cylinder(3,8,Plane(origin=(18,-13,-4)))
    tools = [protected]
    if hole:
        tools.append(Solid.make_cylinder(2,8,Plane(origin=(shift,-12,-4))))
    return angle*body.cut(*tools)


class NativeFillFallbackTest(unittest.TestCase):
    def exercise(self, angle, axis, corrupt=False):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d); source=root/"source.step"
            export_step(plate(angle),source)
            digest=sha256_file(source)
            (root/"edit-plan.json").write_text(json.dumps({
                "version":1,"sourceSha256":digest,"operation":{
                    "kind":"selectStraightThroughBore","selector":{"axis":axis,"diameterMm":4},
                    "mutation":{"kind":"fill"}}}))
            if corrupt:
                from hole_fill_graft import UnsupportedHoleFill
                with patch("hole_fill_graft.prepare_source",side_effect=UnsupportedHoleFill("fixture: no raw graft")), \
                     patch("edit.export_preserving_source_uncertainty",
                           side_effect=lambda shape,path,original:export_step(plate(angle,True,shift=5),path)):
                    with self.assertRaises(MaterialMismatch):
                        edit(source,"Structured STEP edit",root)
                self.assertFalse((root/"output.step").exists())
                return
            edit(source,"Structured STEP edit",root)
            self.assertEqual(sha256_file(source),digest)
            after=import_step(root/"output.step");ref=plate(angle,False)
            for a,b in [(after,ref),(ref,after)]:
                self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
            report=json.loads((root/"report.json").read_text())
            self.assertEqual(report["verification"],"bound-bore-native-whole-material")

    def test_placed_mounting_block_fill_x_and_y(self):
        for angle,axis in [(Rot(0,90,0),"X"),(Rot(90,0,0),"Y")]:
            with self.subTest(axis=axis):self.exercise(angle,axis)


    def test_bad_export_never_publishes(self):
        self.exercise(Rot(0,90,0), "X", corrupt=True)
