"""Equivalent split-wall passages in furniture mounting blocks."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from build123d import Box,Pos,Rot,Plane,Solid,export_step,import_step
from build123d import SkipClean
from edit import edit,sha256_file,material_mass,strict_material_cut
from step_edit_preflight import preflight

def fixture(parts=(4,3,5),axis='Z',stepped=False,filled=False,diameter=6,pad=4):
    base=Box(70,50,12).fuse(Pos(20,15,6+pad/2)*Box(12,10,pad))
    with SkipClean():
        z=-6
        cutters=[]
        for i,h in enumerate(parts):
            r=4 if stepped and i==len(parts)-1 else diameter/2
            cutters.append(Solid.make_cylinder(r,h,Plane(origin=(-16,-10,z))))
            z+=h
        if not filled:base=base.cut(*cutters)
        base=base.cut(Solid.make_cylinder(2.5,12,Plane(origin=(18,-15,-6))))
    return {'Z':Rot(0,0,0),'X':Rot(0,90,0),'Y':Rot(-90,0,0)}[axis]*base

class PartitionedBoreTest(unittest.TestCase):
    def exercise(self,axis='Z',fill=False,compound=False,stepped=False,ambiguous=False):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp);src=d/'source.step';export_step(fixture(axis=axis,stepped=stepped),src)
            digest=sha256_file(src)
            selector={'axis':axis} if ambiguous else {'axis':axis,'diameterMm':6}
            mutation={'kind':'fill'} if fill else {'kind':'resize','targetDiameterMm':8}
            op={'kind':'selectStraightThroughBore','selector':selector,'mutation':mutation}
            if compound:
                a={'family':'plane','selector':{'axis':'Z','direction':1,'coordinateMm':{'X':20,'Y':15},'areaMm2':120},'mutation':{'kind':'extend','distanceMm':3},'expectedCount':1}
                b={'family':'bore','selector':selector,'mutation':mutation,'expectedCount':1}
                op={'kind':'composeStepEdits','actions':[a,b]}
            p={'version':1,'sourceSha256':digest,'operation':op}
            pre=preflight(src,import_step(src),operation=op,source_sha256=digest)
            (d/'edit-plan.json').write_text(json.dumps(p))
            if stepped or ambiguous:
                self.assertNotEqual(pre['status'],'eligible')
                with self.assertRaises(ValueError):edit(src,'Structured STEP edit',d)
                self.assertFalse((d/'output.step').exists())
                return
            self.assertEqual(pre['status'],'eligible',pre)
            self.assertEqual(pre['sourceSha256'],digest)
            edit(src,'Structured STEP edit',d)
            rpt=json.loads((d/'report.json').read_text())
            self.assertEqual(rpt['structuredPlan'],p)
            self.assertEqual(rpt['sourceNormalization']['materialDifferencesMm3'],[0,0])
            self.assertEqual(sha256_file(src),digest)
            out=import_step(d/'output.step');ref=fixture(parts=(12,),axis=axis,filled=fill,diameter=8,pad=7 if compound else 4)
            self.assertTrue(out.is_valid)
            for a,b in [(out,ref),(ref,out)]:self.assertLess(material_mass(strict_material_cut(a,b)),1e-7)
    def test_partitioned_resize(self):self.exercise()
    def test_partitioned_fill_rotated(self):self.exercise(axis='Y',fill=True)
    def test_partitioned_compound(self):self.exercise(compound=True)
    def test_real_stepped_not_flattened(self):self.exercise(stepped=True)
    def test_ambiguity_after_normalization_not_guessed(self):self.exercise(ambiguous=True)

    def test_normalized_material_mismatch_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp);src=d/'source.step';export_step(fixture(),src)
            digest=sha256_file(src)
            op={'kind':'selectStraightThroughBore','selector':{'axis':'Z','diameterMm':6},
                'mutation':{'kind':'resize','targetDiameterMm':8}}
            p={'version':1,'sourceSha256':digest,'operation':op}
            (d/'edit-plan.json').write_text(json.dumps(p))
            # The wrong source is internally valid, but not material-equivalent.
            with patch('build123d.export_step',side_effect=lambda shape,path:export_step(fixture(diameter=7),path)):
                pre=preflight(src,import_step(src),operation=op,source_sha256=digest)
                self.assertEqual(pre['reason'],'PARTITION_NORMALIZATION_UNPROVEN')
                with self.assertRaises(ValueError):edit(src,'Structured STEP edit',d)
            self.assertFalse((d/'output.step').exists())
            self.assertEqual(sha256_file(src),digest)
