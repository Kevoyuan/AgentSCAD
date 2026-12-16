"""Contract, source binding and full STEP readback for filling one through bore."""
import json
import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Plane, Pos, Solid, export_step, import_step
from edit import edit, inspect_features, material_mass, sha256_file, strict_material_cut


def cylinder(x, start=-6, height=12, radius=2):
    return Solid.make_cylinder(radius, height, Plane(origin=(x, 0, start)))


def fixture():
    block = Box(50, 24, 12).cut(Pos(-14, 0, 0) * Box(7, 9, 12))
    return block.cut(cylinder(9)), block


def operation(features, x):
    idx, target = next((idx, f) for idx, f in enumerate(features) if abs(f["center"][0]-x)<1e-5)
    return dict(kind="fillThroughBore", featureId=idx, axis=target["axis"], centerMm=target["center"],
                expectedStartMm=target["start"], expectedEndMm=target["end"],
                expectedDiameterMm=target["diameter"])


REQUEST = ("Fill the single round through hole completely. "
           "Keep the rectangular through opening and all other material unchanged.")


class FillThroughBoreTest(unittest.TestCase):
    def source(self, shape):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "source.step"
        export_step(shape, self.path)
        self.digest = sha256_file(self.path)
        return inspect_features(import_step(self.path))

    def apply(self, op=None, text="Structured STEP edit", digest=None):
        if op:
            (self.root / "edit-plan.json").write_text(json.dumps({
                "version": 1, "sourceSha256": digest or self.digest, "operation": op,
            }))
        edit(self.path, text, self.root)
        self.assertEqual(self.digest, sha256_file(self.path))
        return json.loads((self.root / "report.json").read_text())

    def assert_shape(self, reference):
        result = import_step(self.root / "output.step")
        self.assertTrue(result.is_valid)
        self.assertEqual(len(result.solids()), 1)
        for a,b in ((reference,result), (result,reference)):
            self.assertLess(material_mass(strict_material_cut(a,b)), 1e-7)

    def rejected(self, *args, **kwargs):
        with self.assertRaises(ValueError):
            self.apply(*args, **kwargs)
        self.assertFalse((self.root / "output.step").exists())
        self.assertEqual(self.digest, sha256_file(self.path))

    def test_instruction_and_typed_replay_share_one_full_proof(self):
        shape, reference = fixture()
        measured = operation(self.source(shape), 9)
        report = self.apply(text=REQUEST)
        self.assertEqual(report["compiledPlan"]["operation"], measured)
        self.assertEqual(report["compiledPlan"]["sourceSha256"], self.digest)
        self.assert_shape(reference)
        self.source(shape)
        report = self.apply(measured)
        self.assertEqual(report["structuredPlan"]["operation"], measured)
        self.assertEqual(report["verification"], "source-hole-loop-graft-and-local-material")
        self.assertAlmostEqual(report["measuredVolumeDelta"], 48*math.pi, places=5)
        self.assertEqual(report["outsideChangeMm3"], 0)
        self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"], .001)
        self.assert_shape(reference)

    def test_equal_bores_need_a_bound_target(self):
        left = Box(50,24,12).cut(cylinder(-9))
        both = left.cut(cylinder(9))
        op = operation(self.source(both),9)
        self.rejected(text="Fill the round through hole.")
        self.apply(op)
        self.assert_shape(left)

    def test_axis_coordinates_select_one_of_two_equal_holes(self):
        left = Box(50,24,12).cut(cylinder(-9))
        both = left.cut(cylinder(9))
        op = operation(self.source(both),9)
        report = self.apply(text=(
            "Fill only the 4 mm diameter through hole whose axis crosses "
            "Y = 0 mm and X = 9 mm. Keep the other one hole open."
        ))
        self.assertEqual(report["compiledPlan"]["operation"], op)
        self.assert_shape(left)

    def test_equal_bores_request_clarification_with_source_ids(self):
        self.source(Box(50,24,12).cut(cylinder(-9), cylinder(9)))
        self.rejected(text="Fill the 4 mm diameter through hole. Do not change any other hole.")
        candidates = json.loads((self.root / "ambiguous.json").read_text())["candidates"]
        self.assertEqual(len(candidates), 2)
        self.assertEqual({q["center"][0] for q in candidates}, {-9,9})
        self.assertEqual(len({q["id"] for q in candidates}), 2)

    def test_coordinate_constraints_do_not_fall_back_to_diameter(self):
        self.source(Box(50,24,12).cut(cylinder(9)))
        for selector in ("X = -9 mm and Y = 0 mm", "X = 9 mm and X = 9 mm",
                         "X = 9 mm and Z = 0 mm"):
            with self.subTest(selector=selector):
                self.rejected(text="Fill the 4 mm diameter through hole whose axis crosses " + selector + ".")

    def test_explicit_diameter_and_invariant_mismatch(self):
        shape, reference = fixture()
        self.source(shape)
        self.rejected(text="Fill the 3 mm diameter through hole.")
        self.apply(text="Fill the 4 mm diameter through hole completely.")
        self.assert_shape(reference)
        self.source(Box(50,24,12).cut(cylinder(9)))
        self.rejected(text=REQUEST)
        self.source(Box(50,24,12).cut(cylinder(9), Pos(-14,0,4)*Box(7,9,4)))
        self.rejected(text=REQUEST)

    def test_wrong_binding_never_delivers(self):
        op = operation(self.source(fixture()[0]), 9)
        for field,value in (("axis","Y"),("featureId",1),("expectedDiameterMm",5),
                            ("expectedStartMm",-7),("expectedEndMm",7),("centerMm",[1,0,0])):
            with self.subTest(field=field):
                self.rejected({**op,field:value})
        self.rejected(op,digest="0"*64)

    def test_blind_counterbore_and_side_branch_rejected(self):
        block = Box(50,24,12)
        for shape in [block.cut(cylinder(9,0,6)),block.cut(cylinder(9),cylinder(9,2,4,4)),
                      block.cut(cylinder(9), Solid.make_cylinder(1,12,Plane(origin=(9,0,0),z_dir=(0,1,0))))]:
            features = self.source(shape)
            self.rejected(text="Fill the single round through hole.")
            self.rejected(operation(features,9))

    def test_unsupported_extra_clause_or_selector_rejected(self):
        self.source(fixture()[0])
        self.rejected(text=REQUEST+" Also remove one hole furthest in the +Z direction.")
        self.rejected(text="Fill the round through hole and increase the bore diameter to 6 mm.")
        (self.root/"feature-ids.json").write_text("[0]")
        self.rejected(text=REQUEST)

    def test_equal_volume_wrong_location_cannot_be_substituted(self):
        block = Box(50,24,12)
        both = block.cut(cylinder(-9), cylinder(9))
        op = operation(self.source(both),9)
        with patch("hole_fill_graft.write_candidate",
                   side_effect=lambda prep, out: export_step(block.cut(cylinder(9)),out)) as write:
            self.rejected(op)
            write.assert_called_once()

if __name__ == "__main__":
    unittest.main()
