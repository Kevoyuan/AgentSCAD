"""Public behavior and adversarial controls for flange perimeter fillets."""
import math
import unittest
from unittest.mock import patch

from build123d import Axis, Compound, Cylinder, GeomType, Pos, import_step
from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
from edit import edit
import test_fill_through_bore as fixtures


def instruction(bolts=7, radius=1.25, *, described_axis="Y", direction=1):
    plane = "".join(axis for axis in "XYZ" if axis != described_axis)
    sharp = ("+" if direction > 0 else "-") + described_axis
    rounded = ("-" if direction > 0 else "+") + described_axis
    return (f"The widest section of the part in the {plane} plane is a flange about halfway down "
            f"the part in the {described_axis} direction. This flange contains a ring of {bolts} bolt "
            f"holes, and the outer edge of the {rounded} face of this flange is filleted, but the "
            f"{sharp} face is not. Add a {radius} mm fillet to the outer edge of this flange's {sharp} face.")


def rim(part, station, radius=35):
    edge, = [e for e in part.edges() if e.geom_type == GeomType.CIRCLE
             and abs(e.arc_center.Z - station) < 1e-6 and abs(e.radius - radius) < 1e-6]
    return edge


def native(part, r, *edges):
    builder = BRepFilletAPI_MakeFillet(part.solids()[0].wrapped)
    for edge in edges:
        builder.Add(r, edge.wrapped)
    builder.Build()
    assert builder.IsDone()
    return Compound.cast(builder.Shape())


def source_flange(*, omit_bolt=False, rounded=True):
    part = Cylinder(35, 8).fuse(Cylinder(12, 32)) - Cylinder(6, 40)
    for k in range(7 - omit_bolt):
        a = k * 2 * math.pi / 7
        part -= Pos(24 * math.cos(a), 24 * math.sin(a), 0) * Cylinder(2.5, 12)
    return native(part, 1, rim(part, -4)) if rounded else part


class FlangePerimeterFilletTest(unittest.TestCase):
    source = fixtures.FillThroughBoreTest.source
    apply = fixtures.FillThroughBoreTest.apply
    assert_shape = fixtures.FillThroughBoreTest.assert_shape
    rejected = fixtures.FillThroughBoreTest.rejected

    def test_explicit_native_and_geometry_bound_permutation(self):
        for rotation, actual_axis, requested in ((None, "Z", "Z"), (None, "Z", "Y"),
                                                   (Axis.X, "Y", "X")):
            with self.subTest(rotation=rotation, requested=requested):
                source = source_flange()
                expected = native(source, 1.25, rim(source, 4))
                if rotation:
                    source, expected = (shape.rotate(rotation, -90).translate((4, -2, 8))
                                        for shape in (source, expected))
                self.source(source)
                report = self.apply(text=instruction(described_axis=requested))
                self.assert_shape(expected)
                self.assertEqual(report["operation"], "filletFlangePerimeter")
                self.assertEqual(report["binding"]["nativeAxis"], actual_axis)
                self.assertEqual(report["binding"]["boltPassageCount"], 7)
                self.assertEqual(report["binding"]["frameRelation"],
                                 "native" if requested == actual_axis else "unique-flange-relative")
                self.assertEqual(report["roundtripProof"]["expectedFilletPatches"], 1)
                self.assertAlmostEqual(report["measured"], 1.25)
                self.assertGreater(report["roundtripProof"]["removedMm3"], 1)
                self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"], .001)

    def test_preflight_binds_a_single_flange_but_does_not_run_an_edit(self):
        from step_edit_preflight import preflight
        self.source(source_flange())
        result = preflight(self.path, import_step(self.path), instruction=instruction())
        self.assertEqual((result["status"], result["reason"]), ("eligible", "FLANGE_PERIMETER_BOUND"))
        self.assertEqual(result["observations"]["sourceFaceAxis"], "Z")
        self.assertEqual(result["observations"]["boltPassageCount"], 7)
        self.assertEqual(result["executionStatus"], "notRun")
        self.assertFalse(result["candidateVerified"])
        self.assertFalse((self.root / "output.step").exists())
        wrong = preflight(self.path, import_step(self.path), instruction=instruction(bolts=8))
        self.assertEqual(wrong["status"], "needsClarification")

    def test_wrong_bolt_count_wrong_side_and_unconsumed_edit_do_not_mutate(self):
        for geometry, text in (
            (source_flange(omit_bolt=True), instruction()),
            (source_flange(rounded=False), instruction()),
            (source_flange(), instruction().replace("filleted, but the +Y", "filleted, but the +Z")),
            (source_flange(), instruction() + " Also widen the bolt holes by 1 mm."),
            (source_flange(), instruction().replace("contains a ring of 7", "contains a ring of 11")),
            (source_flange(), instruction(described_axis="Z", direction=-1)),
        ):
            self.source(geometry)
            self.rejected(text=text)

    def test_outside_removal_and_noop_cannot_be_substituted(self):
        source = source_flange()
        self.source(source)
        with patch("flange_perimeter_fillet.build_native", return_value=source):
            self.rejected(text=instruction())

        proper = native(source, 1.25, rim(source, 4))
        modified = proper - Pos(8, 0, 9) * Cylinder(1, 2)
        self.source(source)
        with patch("flange_perimeter_fillet.build_native", return_value=modified):
            self.rejected(text=instruction())
        self.assertFalse((self.root / "candidate.step").exists())
