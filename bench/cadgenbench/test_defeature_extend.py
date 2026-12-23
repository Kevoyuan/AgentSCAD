"""Synthetic planar cap extension tests."""
import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Axis, Box, Cylinder, Pos, Rot, export_step, fillet, import_step
from OCP.BRep import BRep_Tool

if __package__:
    from . import defeature_extend as operator
else:
    import defeature_extend as operator


def _plate(rounded=True):
    plate = Box(32, 28, 4)
    boss = Pos(0, 0, 6) * Box(12, 12, 8)
    boss = fillet(boss.edges().filter_by(Axis.Z), 2)
    if rounded:
        boss = fillet(boss.faces().sort_by(Axis.Z)[-1].outer_wire().edges(), 0.5)
    return (plate + boss) - Cylinder(2, 24)


class DefeatureExtendTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.source = self.folder / "source.step"
        self.output = self.folder / "candidate.step"

    def prepare(self, rounded=True, reverse=False):
        plate = _plate(rounded)
        export_step(Rot(0, -90, 0) * plate if reverse else plate, self.source)
        self.shape = import_step(self.source)
        faces = self.shape.faces()
        self.cap = faces.sort_by(Axis.X)[0] if reverse else faces.sort_by(Axis.Z)[-1]
        self.op = {
            "kind": "extendDefeaturedPlanarCap",
            "axis": "X" if reverse else "Z",
            "direction": -1 if reverse else 1,
            "distanceMm": 5,
            "expectedCenterMm": list(self.cap.center()),
            "expectedAreaMm2": self.cap.area,
            "outerFilletRadiusMm": 0.5,
        }

    def extend(self):
        return operator.execute(self.source, self.shape, self.folder,
                                {"operation": self.op}, lambda stage: None)

    def test_explicit_radius(self):
        self.prepare()
        report = self.extend()
        after = import_step(self.output)
        self.assertTrue(after.is_valid)
        self.assertEqual(len(after.solids()), 1)
        self.assertEqual(len(after.shells()), 1)
        self.assertTrue(BRep_Tool.IsClosed_s(after.shells()[0].wrapped))
        top = after.faces().sort_by(Axis.Z)[-1]
        self.assertAlmostEqual(top.center().Z - self.cap.center().Z, 5, places=6)
        self.assertAlmostEqual(top.area, self.cap.area, places=6)
        self.assertEqual(len(top.wires()), 2)
        section = 12**2 - (4 - math.pi) * 2**2 - math.pi * 2**2
        self.assertAlmostEqual(report["defeatedCapAreaMm2"], section, places=6)
        self.assertAlmostEqual(after.volume - self.shape.volume, section * 5, places=5)
        self.assertAlmostEqual(report["measuredVolumeDelta"], section * 5, places=5)
        # Plate top, bottom and four side faces are outside the edit box.
        self.assertEqual(report["exteriorFacesPreserved"], 6)

    def test_inferred_radius(self):
        self.prepare(reverse=True)
        del self.op["outerFilletRadiusMm"]
        self.assertAlmostEqual(self.extend()["filletRadiusMm"], 0.5, places=7)

        end = import_step(self.output).faces().sort_by(Axis.X)[0]
        self.assertAlmostEqual(end.center().X - self.cap.center().X, -5, places=6)

    def test_invalid_parameters(self):
        self.prepare()
        for key, value in (
            ("axis", "XY"), ("direction", True), ("direction", 1.0),
            ("distanceMm", 1e-4), ("distanceMm", 100001),
            ("expectedAreaMm2", math.inf), ("expectedCenterMm", [0, math.nan, 0]),
            ("outerFilletRadiusMm", None), ("outerFilletRadiusMm", 0),
        ):
            with self.subTest(key=key, value=value), patch.dict(self.op, {key: value}):
                with self.assertRaises(operator.DefeatureExtendError):
                    self.extend()

    def test_wrong_center_or_area(self):
        self.prepare()
        for key, value in (("expectedCenterMm", [0, 0, 0]), ("expectedAreaMm2", 1)):
            with self.subTest(key=key), patch.dict(self.op, {key: value}):
                with self.assertRaises(operator.DefeatureExtendError):
                    self.extend()
                self.assertFalse(self.output.exists())

    def test_sharp_cap(self):
        self.prepare(rounded=False)
        with self.assertRaisesRegex(operator.DefeatureExtendError, "Unblended"):
            self.extend()

    def test_failed_readback_removes_candidate(self):
        self.prepare()
        with patch.object(operator, "import_step", return_value=self.shape):
            with self.assertRaises(operator.DefeatureExtendMismatch):
                self.extend()
        self.assertFalse(self.output.exists())
