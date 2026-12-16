"""A named pair is bound and proven atomically, not two sequential STEP edits."""
import math
from build123d import Box, Plane, Solid
import unittest
import test_fill_through_bore as fixtures


def bore(x, y):
    return Solid.make_cylinder(2, 12, Plane(origin=(x, y, -6)))


class FillBorePairTest(unittest.TestCase):
    source = fixtures.FillThroughBoreTest.source
    apply = fixtures.FillThroughBoreTest.apply
    assert_shape = fixtures.FillThroughBoreTest.assert_shape
    rejected = fixtures.FillThroughBoreTest.rejected
    def pair_fixture(self):
        block = Box(50, 30, 12)
        source = block.cut(bore(-9, -6), bore(-9, 6), bore(9, -6), bore(9, 6))
        features = self.source(source)
        def ref(x, y):
            i, f = next((i,f) for i,f in enumerate(features)
                        if math.dist(f["center"], [x,y,0]) < 1e-5)
            return dict(featureId=i,axis=f["axis"],centerMm=f["center"],
                        expectedDiameterMm=f["diameter"],expectedStartMm=f["start"],expectedEndMm=f["end"])
        # same Y: fill the negative side of both columns; preserve the positive side.
        reference = block.cut(bore(-9, 6), bore(9, 6))
        return {"kind":"fillThroughBorePair", "sharedCoordinateAxis":"Y",
                "members":[ref(-9,-6), ref(9,-6)]}, reference, ref

    def test_pair_is_atomic_and_keeps_equal_diameter_decoys(self):
        plan,reference,_ = self.pair_fixture()
        report = self.apply(plan)
        self.assert_shape(reference)
        self.assertEqual(len(report["roundtripProof"]["materialCells"]), 2)
        self.assertAlmostEqual(report["measuredVolumeDelta"], 96*math.pi, places=5)
        self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"], .001)
        self.assertEqual(report["outsideChangeMm3"], 0)

    def test_pair_selectors_reject_wrong_location_duplicate_and_axial_constraint(self):
        plan,_,ref = self.pair_fixture()
        first,second = plan["members"]
        for wrong in (
            {**plan,"members":[first,first]},
            {**plan,"members":[first,ref(9,6)]},
            {**plan,"members":[first,{**second,"expectedEndMm":7}]},
            {**plan,"sharedCoordinateAxis":"Z"},
        ):
            with self.subTest(wrong=wrong):
                self.rejected(wrong)
