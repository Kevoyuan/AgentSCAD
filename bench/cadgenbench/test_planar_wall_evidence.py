"""Planar wall evidence is descriptive, not permission to edit."""
import unittest
from build123d import Box, Plane, Pos, Solid
from bore_relations import bore_relations
from edit import inspect_features
from planar_wall_evidence import planar_wall_evidence

def bore(y, z, radius):
    return Solid.make_cylinder(radius, 10, Plane(origin=(-5,y,z),z_dir=(1,0,0)))

class PlanarWallEvidenceTest(unittest.TestCase):
    def test_separates_same_host_opening_pair_from_non_circular_loop(self):
        shape=Box(10,60,50).cut(bore(10,-10,2),bore(10,10,2),bore(-11,0,5),
                              Pos(0,-22,0)*Box(10,5,7))
        graph=bore_relations(shape,inspect_features(shape))
        result=planar_wall_evidence(shape,graph)
        self.assertEqual(result["version"],"step-planar-wall-evidence/1")
        self.assertFalse(result["truncated"])
        faces=[x for x in result["hosts"] if x["axis"]=="X"]
        self.assertEqual(len(faces),2)
        for f in faces:
            self.assertEqual(f["innerLoopCount"],4)
            self.assertEqual(f["nonCircularInnerLoopCount"],1)
            self.assertEqual(sorted(x["diameterMm"] for x in f["qualifiedBoreOpenings"]),[4,4,10])
            pairs=f["sameCoordinatePairs"]
            self.assertIn("Y",[p["coordinateAxis"] for p in pairs])
            same_y=[p for p in pairs if p["coordinateAxis"]=="Y"]
            self.assertEqual(len(same_y),1)
            self.assertEqual(same_y[0]["coordinateMm"],10.)
            self.assertEqual(len(same_y[0]["featureIds"]),2)

    def test_no_identity_claim_for_unqualified_mouth_and_no_output_mutation(self):
        shape=Box(10,60,50).cut(bore(10,-10,2),bore(10,10,2))
        area=shape.volume
        observed=planar_wall_evidence(shape,{"bores":[],"truncated":True})
        self.assertTrue(observed["truncated"])
        self.assertEqual(shape.volume,area)
        for f in observed["hosts"]:
            self.assertEqual(f["qualifiedBoreOpenings"],[])
            self.assertEqual(f["sameCoordinatePairs"],[])
