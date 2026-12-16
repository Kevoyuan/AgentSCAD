"""Read-only source evidence, independent of any requested replacement shape."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from build123d import Axis, Box, Compound, Cylinder, Edge, Face, Pos, Solid, Wire, export_step, import_step

from step_edit_preflight import preflight
from test_circular_transition import make_fillet


def annulus_asymmetric():
    """Revolve two independently chosen chamfer legs, not a chamfer tool."""
    rz = [(8,-9),(8,6),(9.1,8),(20.3,8),(22,5.5),(22,-9)]
    pts = [(r,0,z) for r,z in rz]
    return Solid.revolve(Face(Wire([Edge.make_line(a,b) for a,b in
                                  zip(pts,pts[1:]+pts[:1],strict=True)])),360.,Axis.Z)


class CircularDiscoveryTest(unittest.TestCase):
    def source(self, shape):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        path=root/"original.step"
        export_step(shape,path)
        digest=hashlib.sha256(path.read_bytes()).hexdigest()
        return root,path,digest

    def test_rotated_measured_dual_legs_and_plan_binding(self):
        from circular_transition_discovery import discover
        root,path,digest=self.source(annulus_asymmetric().rotate(Axis.X,90).translate((2,-5,3)))
        measured=import_step(path)
        # Discovery may inspect support faces, but must never run the edit or a Boolean.
        with (patch("circular_transition.build_result",side_effect=AssertionError),
              patch("edit.strict_material_boolean",side_effect=AssertionError)):
            result=discover(measured,digest)
        self.assertEqual(result["status"],"completed")
        self.assertEqual(result["sourceSha256"],digest)
        self.assertEqual(result["executionStatus"],"notRun")
        self.assertFalse(result["candidateVerified"])
        rows=result["candidates"]
        self.assertEqual(len(rows),2)
        by_radius={r["planMemberFields"]["supportRadiusMm"]:r for r in rows}
        self.assertEqual(set(by_radius),{8.,22.})
        for r,radial,axial,role in ((8.,1.1,2.,"inner"),(22.,1.7,2.5,"outer")):
            row=by_radius[r]
            self.assertEqual(row["planOperationFields"]["axis"],"Y")
            self.assertEqual(row["planOperationFields"]["normalDirection"],-1)
            self.assertAlmostEqual(row["planOperationFields"]["planePositionMm"],-13.)
            member=row["planMemberFields"]
            self.assertEqual(member["axisCenterMm"],[2.,0.,3.])
            self.assertEqual(member["from"]["kind"],"chamfer")
            self.assertAlmostEqual(member["from"]["radialMm"],radial)
            self.assertAlmostEqual(member["from"]["axialMm"],axial)
            self.assertEqual(row["capLoopRole"],role)
            self.assertEqual(row["cylindricalWallRole"],"boreSurface" if role=="inner" else "exteriorSurface")
            self.assertEqual(row["selectorStatus"],"unique")
            self.assertNotIn("to",member)
            self.assertEqual(set(row["coaxialCandidateIds"]),{by_radius[30.-r]["id"]})
        fields=rows[0]["planOperationFields"]
        plan={**fields,"transitions":[{**r["planMemberFields"],"to":{"kind":"sharp"}} for r in rows]}
        advisory=preflight(path,measured,operation=plan,source_sha256=digest)
        self.assertEqual(advisory["reason"],"CIRCULAR_TRANSITION_BOUND")
        self.assertFalse(advisory["candidateVerified"])
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(),digest)
        self.assertEqual(list(root.iterdir()),[path])

    def test_fillet_and_partial_transition(self):
        from circular_transition_discovery import discover
        initial=Cylinder(21,16)
        source=make_fillet(initial,(21,8,1.7))
        _,path,digest=self.source(source)
        rows=discover(import_step(path),digest)["candidates"]
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]["planMemberFields"]["from"],{"kind":"fillet","radiusMm":1.7})
        self.assertEqual(rows[0]["corner"],"convex")
        self.assertEqual(rows[0]["radialMaterialNormalDirection"],1)
        partial=source-Pos(20,0,6)*Box(8,8,8)
        _,path,digest=self.source(partial)
        self.assertEqual(discover(import_step(path),digest)["candidates"],[])

    def test_exterior_boss_at_an_inner_loop_of_its_shoulder(self):
        from circular_transition_discovery import discover
        sharp=Cylinder(25,6).fuse(Pos(0,0,-6)*Cylinder(12,10))-Cylinder(4,40)
        filleted=make_fillet(sharp,(12,-3,1.5))
        _,path,digest=self.source(filleted)
        row,=discover(import_step(path),digest)["candidates"]
        self.assertEqual(row["capLoopRole"],"inner")
        self.assertEqual(row["cylindricalWallRole"],"exteriorSurface")
        self.assertEqual(row["radialMaterialNormalDirection"],1)
        self.assertEqual(row["corner"],"concave")
        self.assertEqual(row["planOperationFields"]["normalDirection"],-1)
        self.assertAlmostEqual(row["planMemberFields"]["supportRadiusMm"],12.)

    def test_multiple_solids_and_no_candidates_differ(self):
        from circular_transition_discovery import discover
        _,path,digest=self.source(Cylinder(19,5))
        empty=discover(import_step(path),digest)
        _,path,digest=self.source(Compound([Box(4,4,4),Pos(9,0,0)*Box(4,4,4)]))
        multi=discover(import_step(path),digest)
        self.assertEqual(empty["status"],"completed")
        self.assertEqual(empty["candidates"],[])
        self.assertEqual(multi["status"],"sourceUnsupported")
        self.assertEqual(multi["reason"],"EXPECTED_SINGLE_CLOSED_SOLID")
        self.assertEqual(multi["candidates"],[])

    def test_sharp_competing_wire_is_not_hidden_by_transition_rank(self):
        from circular_transition_discovery import discover
        rz=[(0,-5),(30,-5),(30,5),(24,5),(22,3),(22,1),(20,1),(20,5),(0,5)]
        points=[(r,0,z) for r,z in rz]
        part=Solid.revolve(Face(Wire([Edge.make_line(a,b) for a,b in
                           zip(points,points[1:]+points[:1],strict=True)])),360.,Axis.Z)
        _,path,digest=self.source(part)
        rows=discover(import_step(path),digest)["candidates"]
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]["selectorStatus"],"ambiguous")
        self.assertEqual(rows[0]["selectorMatchCount"],2)
        self.assertEqual({m["visibleRimRadiusMm"] for m in rows[0]["matchingWires"]},{20.,24.})

    def test_truncated_scan_cannot_claim_uniqueness(self):
        from circular_transition_discovery import discover
        _,path,digest=self.source(annulus_asymmetric())
        with patch("circular_transition_discovery.MAX_RETURNED_CANDIDATES",1):
            partial=discover(import_step(path),digest)
        self.assertTrue(partial["truncated"])
        self.assertEqual(partial["status"],"truncated")
        self.assertEqual(len(partial["candidates"]),1)
        self.assertNotEqual(partial["candidates"][0]["selectorStatus"],"unique")
