"""Half-cylinder bore closure, equal-volume decoys, and tamper controls."""
import math
from pathlib import Path
import tempfile
import unittest

from build123d import Box, Cylinder, GeomType, Keep, Plane, Pos, Solid, export_step, import_step
from build123d.topology.shape_core import SkipClean
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain

import edit


def fixture(second_x=15, fillet_at_base=False):
    part = Box(52, 42, 18) - Cylinder(8, 28) - Pos(second_x, 9, 0) * Cylinder(2, 28)
    edge, = [e for e in part.edges() if e.geom_type == GeomType.CIRCLE and e.radius > 7.5
             and (e.arc_center.Z < 0 if fillet_at_base else e.arc_center.Z > 0)]
    part = part.fillet(2, [edge])
    left, right = part.split(Plane.YZ, keep=Keep.BOTH)
    with SkipClean():
        part = left.fuse(right)
    unify = ShapeUpgrade_UnifySameDomain(part.wrapped, True, True, False)
    for f in part.faces():
        if f.geom_type in (GeomType.TORUS, GeomType.CYLINDER):
            for e in f.edges():
                b = e.bounding_box()
                if max(abs(b.max.X), abs(b.min.X)) < 1e-8:
                    unify.KeepShape(e.wrapped)
    unify.Build()
    return Solid.cast(unify.Shape())


class BoreShrinkGraftTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name)
        self.source = self.root / "source.step"
        self.out = self.root / "candidate.step"
        export_step(fixture(), self.source)
        self.shape = import_step(self.source)
        self.target = max(edit.inspect_features(self.shape), key=lambda f: f["diameter"])

    def prepare(self):
        import bore_shrink_graft as graft
        return graft.prepare(self.source, self.shape, self.target, 11., edit.tube)

    def verify(self, prep, candidate=None):
        import bore_shrink_graft as graft
        return graft.verify(prep, self.shape, candidate or import_step(self.out),
                            boolean=edit.strict_material_boolean, cut=edit.strict_material_cut,
                            mass=edit.material_mass, mark=lambda _: None)

    def test_exact_graft_and_source_provenance(self):
        import bore_shrink_graft as graft
        prep = self.prepare()
        graft.write(prep, self.out)
        proof = self.verify(prep)
        self.assertAlmostEqual(proof["addedMm3"], math.pi*(8**2-5.5**2)*16, places=5)
        self.assertLess(proof["removedMm3"], .001)
        self.assertLess(proof["evidenceErrorMm3"], .001)
        self.assertGreater(proof["protectedTrimmedFaces"], 5)
        self.source.write_bytes(self.source.read_bytes() + b"\n")
        with self.assertRaises(graft.GraftMismatch):
            graft.write(prep, self.out)

    def test_equal_volume_protected_shift_is_not_proof(self):
        import bore_shrink_graft as graft
        prep = self.prepare()
        wrong_source, wrong_candidate = self.root / "wrong.step", self.root / "wrong-out.step"
        export_step(fixture(second_x=16), wrong_source)
        other = import_step(wrong_source)
        graft.write(graft.prepare(wrong_source, other, self.target, 11., edit.tube), wrong_candidate)
        wrong = import_step(wrong_candidate)
        self.assertAlmostEqual(wrong.volume - self.shape.volume,
                               math.pi*(8**2-5.5**2)*16, places=4)
        with self.assertRaisesRegex(graft.GraftMismatch, "protected oriented trim"):
            self.verify(prep, wrong)

    def test_wrong_aperture_cannot_publish(self):
        import bore_shrink_graft as graft
        from unittest.mock import patch
        other = graft.prepare(self.source, self.shape, self.target, 11.5, edit.tube)
        with patch.object(graft, "prepare", return_value=self.prepare()), \
                patch.object(graft, "write", side_effect=lambda _, p: p.write_text(other.text)):
            with self.assertRaises(edit.ProofInconclusive):
                edit.edit(self.source, "Shrink the diameter of the largest bore in this part by 5mm.", self.root)
        self.assertFalse((self.root / "output.step").exists())
        self.assertFalse(self.out.exists())

    def test_graft_rejected_for_two_planar_hosts(self):
        import bore_shrink_graft as graft
        export_step(Box(36, 24, 16)-Cylinder(6,24), self.source)
        self.shape = import_step(self.source)
        self.target, = edit.inspect_features(self.shape)
        with self.assertRaises(graft.GraftUnsupported):
            self.prepare()


if __name__ == "__main__":
    unittest.main()
