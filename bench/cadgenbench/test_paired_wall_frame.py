"""Planar wall relationships never silently translate a user datum."""
import unittest
from paired_wall_frame import classify_paired_wall, find_frame_witnesses
PROMPT=("There are two primary walls parallel to the YZ plane. The one further in the +X direction "
        "has two large holes, the one further in the -X direction has one large hole. For the wall "
        "further in the -X direction with one large hole, there are two smaller holes in the +Y "
        "direction from that large hole whose axes share the same Y value. Remove these two holes.")
def circle(c,d): return {"centerMm":c,"diameterMm":d}
def opening(i,c,d):
    return {**circle(c,d),"boreId":i,"featureId":i,"access":"through"}
def witness(offset=30.):
    return {"truncated":False,"hosts":[
        {"faceId":2,"axis":"Y","outwardDirection":-1,"positionMm":-85,
         "areaMm2":6000,"circularInnerLoops":[circle([5,-85,0],47),circle([offset,-85,-10],5),circle([offset,-85,10],5)],
         "qualifiedBoreOpenings":[opening(100,[offset,-85,-10],5),opening(101,[offset,-85,10],5)],
         "sameCoordinatePairs":[{"coordinateAxis":"X","featureIds":[100,101]}]},
        {"faceId":37,"axis":"Y","outwardDirection":1,"positionMm":85,
         "areaMm2":6300,"circularInnerLoops":[circle([0,85,0],96),circle([35,85,0],57)],
         "qualifiedBoreOpenings":[],"sameCoordinatePairs":[]},
    ]}
class PairedWallFrameTest(unittest.TestCase):
    def test_strict_source_constraints_not_compound_edits(self):
        p=classify_paired_wall(PROMPT)
        self.assertEqual(p["requestedWallAxis"],"X")
        self.assertEqual(p["requestedSharedAxis"],"Y")
        for text in (PROMPT+" Then rotate the part.",PROMPT.replace("YZ plane","XZ plane"),
                     PROMPT.replace("same Y value","same X value")):
            self.assertIsNone(classify_paired_wall(text))
    def test_exact_native_axis_swap_is_an_advisory_not_binding(self):
        relation=find_frame_witnesses(witness(),classify_paired_wall(PROMPT))
        self.assertEqual(relation["requestedFrameMatches"],[])
        matching=relation["alternateFrameMatches"]
        self.assertEqual(len(matching),1)
        self.assertEqual(matching[0]["requestedToStepAxes"],{"X":"Y","Y":"X","Z":"Z"})
        self.assertEqual(matching[0]["featureIds"],[100,101])
        self.assertEqual(matching[0]["requestedToStepDirections"],{"X":1,"Y":1,"Z":-1})
        self.assertFalse(relation["automaticFrameSelection"])
    def test_wrong_side_and_incomplete_catalog_cannot_establish_alignment(self):
        p=classify_paired_wall(PROMPT)
        flipped=find_frame_witnesses(witness(offset=-30.),p)["alternateFrameMatches"]
        self.assertEqual(len(flipped),1)
        self.assertEqual(flipped[0]["requestedToStepDirections"]["Y"],-1)
        self.assertEqual(find_frame_witnesses(witness(offset=5.),p)["alternateFrameMatches"],[])
        d=witness()
        d["truncated"]=True
        self.assertFalse(find_frame_witnesses(d,p)["inventoryComplete"])
