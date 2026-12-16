"""Directed proof of reconstructed circular corners on independently built parts."""
import json
import unittest
from unittest.mock import patch

from build123d import Axis, Compound, Cylinder, GeomType, Pos, import_step
from OCP.BRepFilletAPI import BRepFilletAPI_MakeChamfer, BRepFilletAPI_MakeFillet

import test_fill_through_bore as fixtures


def edge(part, radius, station):
    selected, = [e for e in part.edges() if e.geom_type == GeomType.CIRCLE
                 and abs(e.arc_center.Z - station) < 1e-6 and abs(e.radius - radius) < 1e-6]
    return selected


def make_chamfer(part, *sizes):
    builder = BRepFilletAPI_MakeChamfer(part.solids()[0].wrapped)
    for radius, station, amount in sizes:
        builder.Add(amount, edge(part, radius, station).wrapped)
    builder.Build()
    assert builder.IsDone()
    return Compound.cast(builder.Shape())


def make_fillet(part, *sizes):
    builder = BRepFilletAPI_MakeFillet(part.solids()[0].wrapped)
    for radius, station, amount in sizes:
        builder.Add(amount, edge(part, radius, station).wrapped)
    builder.Build()
    assert builder.IsDone()
    return Compound.cast(builder.Shape())


def edit_member(support, old, target, center=(0, 0, 0)):
    return {"axisCenterMm": list(center), "supportRadiusMm": support, "from": old, "to": target}


def operation(station, direction, *members, axis="Z"):
    return {"kind":"replaceCircularTransitions", "axis":axis, "normalDirection":direction,
            "planePositionMm":station, "transitions":list(members)}


def fillet(r):
    return {"kind":"fillet", "radiusMm":r}


def chamfer(depth):
    return {"kind":"chamfer", "radialMm":depth, "axialMm":depth}


class CircularTransitionTest(unittest.TestCase):
    source = fixtures.FillThroughBoreTest.source
    apply = fixtures.FillThroughBoreTest.apply
    assert_shape = fixtures.FillThroughBoreTest.assert_shape
    rejected = fixtures.FillThroughBoreTest.rejected

    def test_restore_concave_root_while_preserving_bore_for_two_axes(self):
        target = Cylinder(25, 6).fuse(Pos(0,0,-6)*Cylinder(12, 10)) - Cylinder(4, 40)
        initial = make_fillet(target, (12, -3, 1.5))
        for rotate in (False, True):
            with self.subTest(rotate=rotate):
                if rotate:
                    source, reference = (form.rotate(Axis.Y, 90).translate((7, 3, 2)) for form in (initial,target))
                    op=operation(4, -1, edit_member(12, fillet(1.5), {"kind":"sharp"}, (0,3,2)), axis="X")
                else:
                    source,reference=initial,target
                    op=operation(-3, -1, edit_member(12,fillet(1.5),{"kind":"sharp"}))
                self.source(source)
                report=self.apply(op)
                self.assert_shape(reference)
                self.assertEqual(report["operation"],op["kind"])
                self.assertEqual(report["transitionEvidence"][0]["corner"],"concave")
                proof=report["roundtripProof"]
                self.assertGreater(proof["removedMm3"], 1.)
                self.assertLess(proof["addedMm3"], 1e-7)
                self.assertLessEqual(proof["totalErrorMm3"], .001)

    def test_both_rims_share_support_recovery_and_an_atomic_radius_change(self):
        target=Cylinder(22,20)-Cylinder(9,40)
        initial=make_chamfer(target,(22,10,1),(9,10,2))
        expected=make_fillet(target,(22,10,1.5),(9,10,1.5))
        self.source(initial)
        report=self.apply(operation(10,1,edit_member(22,chamfer(1),fillet(1.5)),
                                     edit_member(9,chamfer(2),fillet(1.5))))
        self.assert_shape(expected)
        self.assertEqual(len(report["transitionEvidence"]),2)
        self.assertTrue(all(x["corner"]=="convex" for x in report["transitionEvidence"]))
        self.assertGreater(report["roundtripProof"]["removedMm3"]+report["roundtripProof"]["addedMm3"],1.)
        self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"],.001)

    def test_stale_mismatched_duplicate_or_overlapping_transition_never_builds(self):
        target=Cylinder(22,20)-Cylinder(9,40)
        initial=make_chamfer(target,(22,10,1),(9,10,2))
        good=edit_member(22,chamfer(1),fillet(1.5))
        for wrong in (
            operation(10,-1,good), operation(10,1,edit_member(22,chamfer(2),fillet(1.5))),
            operation(10,1,edit_member(21,chamfer(1),fillet(1.5))), operation(10,1,good,good),
            operation(10,1,edit_member(22,chamfer(1),fillet(8)),
                      edit_member(9,chamfer(2),fillet(8))),
            operation(10,1,edit_member(22,chamfer(1),fillet(1.5),(2,0,0))),
        ):
            self.source(initial)
            self.rejected(wrong)
        self.source(initial)
        self.rejected(operation(10,1,good),digest="0"*64)

    def test_valid_added_off_target_hole_and_noop_cannot_be_substituted(self):
        shape=Cylinder(22,20)-Cylinder(9,40)
        source=make_chamfer(shape,(22,10,1))
        correct=make_fillet(shape,(22,10,1.5))
        op=operation(10,1,edit_member(22,chamfer(1),fillet(1.5)))
        for wrong in (source,correct-Pos(15,0,-7)*Cylinder(1,8)):
            self.source(source)
            with patch("circular_transition.build_result",return_value=wrong):
                self.rejected(op)

    def test_preflight_returns_measured_geometry_but_never_outputs_edit(self):
        from step_edit_preflight import preflight
        baseline=Cylinder(22,20)-Cylinder(9,40)
        self.source(make_chamfer(baseline,(22,10,1)))
        plan=operation(10,1,edit_member(22,chamfer(1),fillet(1.5)))
        source_shape=import_step(self.path)
        result=preflight(self.path,source_shape,operation=plan,source_sha256=self.digest)
        self.assertEqual(result["reason"],"CIRCULAR_TRANSITION_BOUND")
        self.assertEqual(result["executionStatus"],"notRun")
        self.assertFalse(result["candidateVerified"])
        self.assertEqual(result["observations"]["bindings"][0]["visibleRadiusMm"],21.)
        self.assertFalse((self.root/"output.step").exists())
        raw="Remove the fillet from the outer diameter of the central boss on the +Z side."
        missing=preflight(self.path,source_shape,instruction=raw)
        self.assertEqual(missing["status"],"needsClarification")
        self.rejected(text=raw+" Extend the furthest face in the +Z direction by 1 mm.")
        reason=json.loads((self.root/"step-edit-intent-preflight.json").read_text())["reason"]
        self.assertEqual(reason,"CIRCULAR_TRANSITION_SOURCE_SUPPORTS_REQUIRED")
