"""Read-only real B-Rep controls for demonstrable bore topology."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Plane, Solid, export_step, import_step
from build123d.topology.shape_core import SkipClean
from bore_relations import bore_relations
from edit import inspect_features


def cutter(radius, z0, z1, x=0, y=0):
    return Solid.make_cylinder(radius,z1-z0,Plane(origin=(x,y,z0)))


def inspected(shape, *, reload=True):
    if reload:
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"solid.step"
            export_step(shape,path)
            shape=import_step(path)
    features=[{**a,"id":100+i*3} for i,a in enumerate(inspect_features(shape))]
    return shape,features


class BoreTopologyTest(unittest.TestCase):
    def test_counterbore_requires_native_shared_shoulder_and_exterior_wires(self):
        shape, f = inspected(Box(45,40,24).cut(cutter(3,-14,14),cutter(6,8,14)))
        original=deepcopy(f)
        native_faces=len(shape.faces())
        result=bore_relations(shape,f)
        self.assertEqual(f,original)
        self.assertEqual(len(shape.faces()),native_faces)
        self.assertEqual(len(result["bores"]),1)
        bore,=result["bores"]
        self.assertEqual(bore["access"],"through")
        self.assertEqual([x["diameterMm"] for x in bore["stages"]],[6,12])
        self.assertEqual(set(bore["stageIds"]),{x["id"] for x in f if x["kind"]=="bore"})
        joint,=bore["joints"]
        self.assertEqual(joint["kind"],"annularShoulder")
        self.assertAlmostEqual(joint["positionMm"],8)
        self.assertEqual(joint["face"]["direction"],1)
        self.assertEqual([x["kind"] for x in bore["ends"]],["planarOpening","planarOpening"])
        self.assertEqual([x["face"]["direction"] for x in bore["ends"]],[-1,1])
        self.assertTrue(all(x["face"]["wireRole"]=="inner" for x in bore["ends"]))
        json.dumps(result,allow_nan=False)

    def test_equal_radius_native_seam_contiguous(self):
        stock=Box(30,26,24).solids()[0]
        with SkipClean():
            split=stock.cut(cutter(4,-14,1),cutter(4,1,14))
        shape,f=inspected(split)
        result=bore_relations(shape,f)
        bore,=result["bores"]
        self.assertEqual(len(bore["stages"]),2)
        joint,=bore["joints"]
        self.assertEqual(joint["kind"],"sharedCircularRim")
        self.assertAlmostEqual(joint["positionMm"],1)
        self.assertEqual(bore["access"],"through")

    def test_coaxial_disjoint_blind_cavities_are_two_not_one(self):
        shape,f=inspected(Box(45,40,24).cut(cutter(4,-14,-2),cutter(4,3,14)))
        result=bore_relations(shape,f)
        self.assertEqual(len(result["bores"]),2)
        low,high=sorted(result["bores"],key=lambda b:b["stages"][0]["startMm"])
        self.assertEqual(low["axisCenterMm"],high["axisCenterMm"])
        self.assertEqual(low["access"],"blind")
        self.assertEqual(high["access"],"blind")
        self.assertFalse(low["joints"] or high["joints"])
        self.assertAlmostEqual(low["ends"][1]["positionMm"],-2)
        self.assertAlmostEqual(high["ends"][0]["positionMm"],3)
        self.assertEqual(low["ends"][1]["kind"],"blindFloor")
        self.assertEqual(high["ends"][0]["kind"],"blindFloor")
        self.assertEqual(low["ends"][1]["face"]["direction"],-1)
        self.assertEqual(high["ends"][0]["face"]["direction"],1)

    def test_rim_through_curved_outer_stock_is_not_an_asserted_planar_opening(self):
        # The passage radius is small enough to leave the side-oriented outer
        # tube intact, but each exterior mouth is a cylinder/surface intersection.
        stock=Solid.make_cylinder(12,40,Plane(origin=(-20,0,0),z_dir=(1,0,0)))
        shape,f=inspected(stock.cut(cutter(2,-14,14)))
        result=bore_relations(shape,f)
        self.assertTrue(result["bores"])
        self.assertNotIn("planarOpening",[e["kind"] for b in result["bores"] for e in b["ends"]])

    def test_signed_opening_binds_terminal_stage_not_coaxial_decoy(self):
        # The +Z cavity consists of a large entry stage and a smaller deeper
        # stage. The opposite cavity has the very same entry diameter/axis but
        # must neither join it nor be a candidate for the +Z opening.
        shape,f=inspected(Box(45,40,24).cut(cutter(4,1,14),cutter(6,8,14),cutter(6,-14,-2)))
        bores=bore_relations(shape,f)["bores"]
        self.assertEqual(len(bores),2)
        openings=[(b,e) for b in bores for e in b["ends"]
                  if e["kind"]=="planarOpening" and e["face"]["direction"]==1]
        [(selected,entry)]=openings
        self.assertEqual(len(selected["stageIds"]),2)
        self.assertEqual(entry["featureId"],selected["stages"][-1]["featureId"])
        self.assertEqual(entry["diameterMm"],12)
        self.assertAlmostEqual(entry["positionMm"],12)
        self.assertTrue(all(b["id"]==selected["id"] or entry["featureId"] not in b["stageIds"] for b in bores))

    def test_equal_diameter_and_station_are_not_paired_across_offset(self):
        shape,f=inspected(Box(45,40,24).cut(cutter(3,-14,14,x=-5),cutter(3,-14,14,x=5)))
        result=bore_relations(shape,f)
        self.assertEqual(len(result["bores"]),2)
        self.assertTrue(all(b["access"]=="through" and b["joints"]==[] for b in result["bores"]))
        self.assertEqual({b["axisCenterMm"][0] for b in result["bores"]},{-5,5})

    def test_duplicated_or_stale_ids_never_gain_an_opening_or_joint(self):
        shape,f=inspected(Box(20,20,20).cut(cutter(3,-12,12)))
        feature=next(x for x in f if x["kind"]=="bore")
        echoed={**feature,"id":feature["id"]+1000}
        result=bore_relations(shape,[feature,echoed])
        self.assertFalse(any(b["access"]=="through" for b in result["bores"]))
        self.assertTrue({feature["id"],echoed["id"]}<=set(result["ungroupedFeatureIds"]))
        corrupted={**feature,"diameter":float("inf")}
        result=bore_relations(shape,[corrupted])
        self.assertEqual(result["ungroupedFeatureIds"],[feature["id"]])
        json.dumps(result,allow_nan=False)

    def test_metadata_budget_is_explicit_and_never_uses_unseen_relations(self):
        shape,f=inspected(Box(20,20,20).cut(cutter(3,-12,12)))
        source=next(x for x in f if x["kind"]=="bore")
        inflated=[{**source,"id":i,"diameter":10+i} for i in range(1200)]
        result=bore_relations(shape,inflated)
        self.assertTrue(result["truncated"])
        self.assertLess(len(result["ungroupedFeatureIds"]),len(inflated))
        self.assertFalse(result["bores"])


if __name__=="__main__":
    unittest.main()
