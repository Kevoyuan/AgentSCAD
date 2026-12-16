"""Integration and adversarial controls for the local rounded terminal writer."""
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Cylinder, Pos, Rot, export_step, fillet, import_step
from edit import axis_planar_faces
from rounded_block_extend import (
    RoundedBlockMismatch,
    UnsupportedRoundedBlock,
    select_rounded_block,
    verify_rounded_block_readback,
    write_rounded_block_candidate,
)
from step_boundary import _face_signature
from OCP.BRep import BRep_Builder
from step_graft import _entities


def fixture(*, duplicate=False, decoy_datum=False, rotated=False):
    """Ordinary bracket with a rounded rectangular locating foot and two rear lugs."""
    foot = Pos(0, 0, -6) * Box(16, 10, 12)
    rim_and_rails = [e for e in foot.edges() if e.bounding_box().min.Z < -11]
    foot = fillet(rim_and_rails, 1.5)
    parent = Pos(0, 0, 2) * Box(44, 30, 4)
    left = Pos(-15, 0, 5) * Rot(90, 0, 0) * Cylinder(4, 17)
    right = Pos(15, 0, 5) * Rot(90, 0, 0) * Cylinder(3, 21)
    if rotated:
        foot = Rot(0,0,31) * foot
    out = parent + foot + left + right
    if duplicate:
        out = parent + Pos(-11, 0, 0) * foot + Pos(11, 0, 0) * foot + left + right
    if decoy_datum:
        out = out + Pos(25,0,3)*Box(9,8,2) + Pos(29,0,2)*Box(8,10,4)
    return out.solids()[0]


def catalog(shape):
    return [dict(data, face=f) for f, data in axis_planar_faces(shape) if data["axis"] == "Z" and data["direction"] == -1]


def plan(shape, *, x=0, distance=3):
    cap, = [a for a in catalog(shape) if abs(a["centerMm"][2] + 12) < 1e-5 and abs(a["centerMm"][0]-x)<1e-5]
    fixed = max((a for a in catalog(shape) if abs(a["centerMm"][2]) < 1e-5),
                key=lambda a:a["areaMm2"])
    return dict(kind="extendRoundedRectTerminal", axis="Z", direction=-1,
                expectedCenterMm=cap["centerMm"], expectedAreaMm2=cap["areaMm2"],
                expectedFixedCenterMm=fixed["centerMm"], expectedFixedAreaMm2=fixed["areaMm2"],
                expectedHeightMm=12, targetHeightMm=12+distance)


class RoundedBlockTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.src, self.out = self.root/"in.step", self.root/"preview.step"

    def source(self, **args):
        export_step(fixture(**args), self.src)
        return import_step(self.src)

    def test_outward_translation_preserves_both_lugs_and_parent(self):
        before = self.source()
        target = select_rounded_block(before, plan(before))
        facts = write_rounded_block_candidate(self.src, self.out, target)
        after = import_step(self.out)
        proof = verify_rounded_block_readback(before, after, facts)
        self.assertAlmostEqual(proof["measuredHeightMm"], 15)
        self.assertAlmostEqual(proof["measuredPositionMm"], -15)
        self.assertEqual(proof["outsideChangeMm3"], 0)
        self.assertLessEqual(proof["roundtripProof"]["totalEvidenceErrorMm3"], 0.001)
        self.assertEqual(facts["terminalRadiusMm"], 1.5)
        builder = BRep_Builder()
        def lugs(shape):
            return sorted(_face_signature(f, builder) for f in shape.faces()
                          if f.geom_type.name == "CYLINDER" and tuple(f.bounding_box().max)[2] > 4.5)
        self.assertEqual(len(lugs(before)), 2)
        self.assertEqual(lugs(before), lugs(after))
        one, two = (_entities(p.read_text()) for p in (self.src, self.out))
        self.assertEqual(set(one), set(two))
        self.assertTrue(any(one[k] != two[k] for k in one))
        self.assertTrue(all(two[k].startswith("CARTESIAN_POINT(") for k in one if one[k] != two[k]))

    def test_wrong_fixed_datum_and_stale_center_refuse_without_output(self):
        before = self.source()
        with self.assertRaises(UnsupportedRoundedBlock):
            select_rounded_block(before, dict(plan(before), expectedHeightMm=11))
        with self.assertRaises(UnsupportedRoundedBlock):
            select_rounded_block(before, dict(plan(before), expectedFixedCenterMm=[0,0,2]))
        with self.assertRaises(UnsupportedRoundedBlock):
            select_rounded_block(before, dict(plan(before), expectedCenterMm=[0.1,0,-12]))
        self.assertFalse(self.out.exists())

    def test_same_volume_extension_on_other_foot_is_not_accepted(self):
        before = self.source(duplicate=True)
        left = select_rounded_block(before, plan(before, x=-11))
        right = select_rounded_block(before, plan(before, x=11))
        expected_path = self.root/"known-target.step"
        correct = write_rounded_block_candidate(self.src, expected_path, left)
        write_rounded_block_candidate(self.src, self.out, right)
        raw_expected, raw_wrong = import_step(expected_path), import_step(self.out)
        self.assertAlmostEqual(raw_expected.volume, raw_wrong.volume, places=5)
        with self.assertRaisesRegex(RoundedBlockMismatch, "specified terminal"):
            verify_rounded_block_readback(before, raw_wrong, correct)

    def test_decoy_parent_face_at_same_level_is_not_an_attachment(self):
        before = self.source(decoy_datum=True)
        s = plan(before)
        decoy, = [a for a in catalog(before) if abs(a["centerMm"][2]) < 1e-5 and a["centerMm"][0]>22]
        s.update(expectedFixedCenterMm=decoy["centerMm"], expectedFixedAreaMm2=decoy["areaMm2"])
        target = select_rounded_block(before, s)
        with self.assertRaisesRegex(UnsupportedRoundedBlock, "selected protected parent"):
            write_rounded_block_candidate(self.src, self.out, target)
        self.assertFalse(self.out.exists())

    def test_rotated_rectangle_preserves_its_in_plane_placement(self):
        before = self.source(rotated=True)
        target = select_rounded_block(before, plan(before,distance=4))
        facts = write_rounded_block_candidate(self.src, self.out, target)
        proof = verify_rounded_block_readback(before, import_step(self.out), facts)
        self.assertAlmostEqual(proof["measuredHeightMm"], 16)
        self.assertEqual(proof["outsideChangeMm3"], 0)
