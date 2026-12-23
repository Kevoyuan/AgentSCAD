"""Exercise local proof with real STEP readbacks and a forced global cut failure."""
import tempfile
import unittest

from build123d import Cylinder, Pos, export_step, import_step

from circular_transition import CircularTransitionMismatch, bind, references, verify_material
from edit import ProofInconclusive, material_mass, strict_material_boolean, strict_material_cut
from test_circular_transition import chamfer, edit_member, make_chamfer, operation


def common(left, right):
    return strict_material_boolean(left, right, "common")


def readback(shape):
    with tempfile.NamedTemporaryFile(suffix=".step") as tmp:
        export_step(shape, tmp.name)
        return import_step(tmp.name)


class LocalProofTest(unittest.TestCase):
    def setUp(self):
        blank = Cylinder(10, 40)
        self.original = readback(make_chamfer(blank, (10, 20, 1), (10, -20, 1)))
        self.candidate = make_chamfer(blank, (10, -20, 1))
        op = operation(20, 1, edit_member(10, chamfer(1), {"kind": "sharp"}))
        self.regions = references(self.original, bind(self.original, op), cut=strict_material_cut,
                                  common=common, mass=material_mass)

    def verify(self, candidate, serialized=None, *, mass_drift=0.):
        after = readback(candidate if serialized is None else serialized)

        def mass(shape):
            return material_mass(shape) + (mass_drift if shape is after else 0.)

        def cut(left, right):
            if left is after and right is self.original:
                raise ProofInconclusive("Simulated global cut failure")
            return strict_material_cut(left, right)

        return verify_material(self.original, after, self.regions, lambda stage: None,
                               cut=cut, mass=mass, common=common, candidate=candidate,
                               inconclusive_exc=(ProofInconclusive,))

    def test_restored_rim(self):
        proof = self.verify(self.candidate)
        self.assertEqual(proof["verification"], "local-edit-box-and-noop-roundtrip-exterior")
        self.assertLessEqual(proof["totalErrorMm3"], .001)
        self.assertGreater(proof["unchangedExteriorFaces"], 0)
        self.assertGreater(proof["roundtripExteriorFaces"], 0)

    def test_distant_hole_before_or_after_serialization(self):
        drilled = self.candidate.cut(Pos(0, 0, -20) * Cylinder(1, 6))
        for candidate in (drilled, self.candidate):
            with self.subTest(before_export=candidate is drilled):
                with self.assertRaisesRegex(CircularTransitionMismatch, "Exterior"):
                    self.verify(candidate, drilled)

    def test_changed_distant_chamfer_with_same_face_count(self):
        changed = make_chamfer(Cylinder(10, 40), (10, -20, 2))
        with self.assertRaisesRegex(CircularTransitionMismatch, "Exterior face geometry"):
            self.verify(changed)

    def test_unexplained_readback_mass(self):
        with self.assertRaisesRegex(CircularTransitionMismatch, "mass balance"):
            self.verify(self.candidate, mass_drift=1.)

    def test_no_local_change(self):
        with self.assertRaisesRegex(CircularTransitionMismatch, "material budget"):
            self.verify(self.original)
