import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Pos, export_step, import_step
from edit import AmbiguousTarget, edit, plan


class DirectionalGrowthTest(unittest.TestCase):
    def test_signed_whole_part_growth_routes_to_existing_measured_cap(self):
        shape = Pos(17, -8, 24) * Box(13, 12, 4)
        with patch("edit.from_structured_plan", return_value=(shape, None, {})) as execute:
            _, _, report = plan(shape, [], "Thicken the solid in the -X direction by 1.5 mm.")
        call = execute.call_args.args[2]
        self.assertEqual(call["kind"], "extendPlanarFace")
        self.assertEqual(call["axis"], "X")
        self.assertEqual(call["direction"], -1)
        self.assertEqual(call["distanceMm"], 1.5)
        self.assertAlmostEqual(call["expectedCenterMm"][0], 10.5)
        self.assertAlmostEqual(call["expectedAreaMm2"], 48)
        self.assertEqual(report["instructionOperation"], call)

    def test_two_extreme_caps_require_clarification(self):
        part = Box(36, 20, 4) + Pos(-8, 0, 4) * Box(6, 6, 4) + Pos(8, 0, 4) * Box(6, 6, 4)
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            source = work / "source.step"
            export_step(part, source)
            with self.assertRaises(AmbiguousTarget):
                edit(source, "Extend the part in the +Z direction by 3 mm.", work)
            self.assertFalse((work / "output.step").exists())

    def test_raw_translated_solid_roundtrip_and_fixed_opposite_face(self):
        shape = Pos(11, -9, 23) * Box(13, 12, 4)
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            source = work / "source.step"
            export_step(shape, source)
            edit(source, "Thicken the part in the +Z direction by 2.25 mm.", work)
            actual = import_step(work / "output.step").bounding_box()
            self.assertAlmostEqual(actual.min.Z, 21)
            self.assertAlmostEqual(actual.max.Z, 27.25)

    def test_local_or_compound_request_does_not_infer_global_cut(self):
        shape = Box(13, 12, 4)
        for text in (
            "Thicken the part flange in the +Z direction by 2 mm.",
            "Thicken the part in the +Z direction by 2 mm and move the mounting holes.",
        ):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, "Unsupported"):
                plan(shape, [], text)

    def test_explicit_signed_end_disc_grows_outward_and_keeps_attached_plane(self):
        from build123d import Cylinder
        from edit import cylinders
        part = Pos(17, 7, -13) * (Box(18, 19, 4) + Pos(0, 0, 3) * Cylinder(5, 2))
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            source = work / "source.step"
            export_step(part, source)
            edit(source, "The body has a 2 mm thick solid disc at its outermost end in the +Z direction. Thicken the disc to 3 mm.", work)
            output = import_step(work / "output.step")
            cap = [f for f in cylinders(output) if f["kind"] == "boss" and abs(f["diameter"] - 10) < 1e-4]
            self.assertTrue(cap)
            # A preserving STEP graft deliberately retains the original
            # cylindrical face and attaches a second coaxial face.
            cap.sort(key=lambda f: f["start"])
            self.assertAlmostEqual(cap[0]["start"], -11, places=5)
            self.assertAlmostEqual(cap[-1]["end"], -8, places=5)
            for before, after in zip(cap, cap[1:]):
                self.assertAlmostEqual(before["end"], after["start"], places=5)
                self.assertEqual(before["center"], after["center"])

    def test_end_disc_without_signed_axis_is_not_inferred(self):
        shape = Box(13, 12, 4)
        with self.assertRaisesRegex(ValueError, "Unsupported"):
            plan(shape, [], "The part has a 2mm thick disc at its furthest point. Thicken the disc to 3mm.")
