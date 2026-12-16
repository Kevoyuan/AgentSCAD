"""One strict proof budget even when a Boolean representation is inconclusive."""
import unittest
from unittest.mock import patch

from build123d import Plane, Solid
from edit import ProofInconclusive, material_mass, strict_material_cut
from planar_bore_resize import Mismatch, _compare_annulus

BORE = {"axis": "Z", "center": [0., 0., 0.], "start": 0., "end": 6.}

def annulus(r=5., inner=4., x=0.):
    return Solid.make_cylinder(r, 6., Plane(origin=(x, 0, 0))).cut(
        Solid.make_cylinder(inner, 6., Plane(origin=(x, 0, 0)))
    )

class AnnularRepresentationTest(unittest.TestCase):
    def test_inconclusive_reverse_order_requires_two_exact_equivalent_replays(self):
        want, have = annulus(), annulus()
        def cut(a, b):
            if a is want and b is have:
                raise ProofInconclusive("injected coincident reverse cut")
            return strict_material_cut(a, b)
        p = _compare_annulus(have, want, BORE, cut, material_mass, inconclusive=ProofInconclusive)
        self.assertEqual(len(p["replays"]), 2)
        self.assertEqual([x["seamRotationDegrees"] for x in p["replays"]], [15, 90])
        self.assertLess(p["errorMm3"], .001)

    def test_worker_exception_class_is_not_resolved_by_module_name(self):
        class WorkerInconclusive(ValueError):
            pass
        want, have = annulus(), annulus()
        def cut(a, b):
            if a is want and b is have:
                raise WorkerInconclusive("class owned by a different Python entrypoint")
            return strict_material_cut(a, b)
        p = _compare_annulus(have, want, BORE, cut, material_mass,
                             inconclusive=WorkerInconclusive)
        self.assertEqual(len(p["replays"]), 2)

    def test_measured_wrong_location_is_never_retried(self):
        want, displaced = annulus(), annulus(x=.2)
        with patch.object(Solid, "rotate", side_effect=AssertionError("not allowed to retry a mismatch")):
            with self.assertRaises(Mismatch):
                _compare_annulus(displaced, want, BORE, strict_material_cut, material_mass, inconclusive=ProofInconclusive)

    def test_one_unusable_replay_is_not_a_pass(self):
        want, have = annulus(), annulus()
        def cut(a, b):
            if b is have:
                raise ProofInconclusive("injected missing direction")
            return strict_material_cut(a, b)
        with self.assertRaises(ProofInconclusive):
            _compare_annulus(have, want, BORE, cut, material_mass, inconclusive=ProofInconclusive)
