"""Public raw/typed editing and negative controls for the crossed-groove operator."""
import json
from pathlib import Path
import tempfile
import unittest

from build123d import Axis, export_step, import_step
from edit import MaterialMismatch, ProofInconclusive, edit, material_mass, strict_material_boolean, strict_material_cut
from internal_groove import prepare_source, write_source_graft
from test_internal_groove import REQUEST, source_fixture


class GrooveDeliveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.step"
        export_step(source_fixture(), self.source)
        self.shape = import_step(self.source)
        self.preparation = prepare_source(self.source, self.shape)

    def test_raw_and_typed_share_geometry_and_proof(self):
        results = []
        for mode in ("raw", "typed"):
            dest = self.root / mode
            dest.mkdir()
            if mode == "typed":
                (dest / "edit-plan.json").write_text(json.dumps(self.preparation.resolved_plan))
            edit(self.source, REQUEST if mode == "raw" else "", dest)
            d = json.loads((dest / "report.json").read_text())
            self.assertEqual(d["operation"], "removeInternalBoreGroove")
            self.assertEqual(d["protectedBranchCount"], 1)
            self.assertEqual(d["protectedBoreMaterialMm3"], 0)
            self.assertEqual(d["protectedBranchMaterialMm3"], 0)
            self.assertLessEqual(d["proofErrorMm3"], .001)
            results.append((dest / "output.step").read_bytes().split(b"DATA;",1)[1])
        self.assertEqual(*results)

    def test_natural_wording_resolves_the_same_measured_groove(self):
        dest = self.root / "natural"
        dest.mkdir()
        edit(self.source, "Remove the annular groove from the largest bore while preserving the intersecting cross bores.", dest)
        report = json.loads((dest / "report.json").read_text())
        self.assertEqual(report["resolvedPlan"], self.preparation.resolved_plan)

    def test_equal_volume_wrong_fill_that_blocks_branch_is_rejected(self):
        from edit import prove_internal_groove
        path = self.root / "candidate.step"
        write_source_graft(self.preparation,path)
        candidate = import_step(path)
        # Exact added material lies inside the protected cross branch in the annulus.
        added = strict_material_boolean(self.preparation.annulus,self.preparation.branches[0].tool,"common")
        # Move the missing void to the opposite side of the same coaxial
        # ring: the volume stays the same, but the original branch is blocked.
        invalid = strict_material_cut(candidate.fuse(added), added.rotate(Axis.X, 180))
        self.assertAlmostEqual(material_mass(invalid), material_mass(candidate), places=5)
        self.assertTrue(invalid.is_valid)
        self.assertEqual(len(invalid.solids()),1)
        with self.assertRaises((MaterialMismatch,ProofInconclusive)):
            prove_internal_groove(self.shape,invalid,self.preparation,lambda _:None)
