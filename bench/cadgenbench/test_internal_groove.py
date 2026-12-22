"""Binding/graft tests. Independent material certification owns delivery tests."""
import tempfile
import unittest
from pathlib import Path

from build123d import Box, GeomType, Plane, Solid, export_step, import_step
from internal_groove import (
    SourceTrimInconsistent, UnsupportedGroove, matches_instruction, prepare_source, write_source_graft,
)
from step_graft import _entities, _kind, _shell


REQUEST = ("There is a groove cut out of the inside of the largest-diameter bore - remove the groove, "
           "so that the diameter of the bore is uniform except where intersected by perpendicular bores.")


def cylinder(radius, start, direction, length):
    return Solid.make_cylinder(radius, length, Plane(origin=start, z_dir=direction))


def source_fixture(*, cross_direction=1, with_second_groove=False):
    base = Box(30, 22, 22).solids()[0]
    throughout = cylinder(4, (-16, 0, 0), (1, 0, 0), 32)
    ring = cylinder(5, (-3, 0, 0), (1, 0, 0), 6)
    cuts = [throughout, ring]
    if cross_direction:
        cuts.append(cylinder(0.9, (2.6, 2, 0), (0, 0, cross_direction), 12))
    if with_second_groove:
        cuts.append(cylinder(5, (8, 0, 0), (1, 0, 0), 2))
    return base.cut(*cuts)


class InternalGrooveBindingTest(unittest.TestCase):
    def test_strict_instruction(self):
        self.assertTrue(matches_instruction(REQUEST))
        self.assertFalse(matches_instruction(REQUEST + " Drill another hole."))
        self.assertFalse(matches_instruction("Remove all grooves in the bore."))

    def test_branch_direction_is_resolved_and_seam_records_are_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            source = out / "input.step"
            candidate = out / "candidate.step"
            export_step(source_fixture(), source)
            prepared = prepare_source(source, import_step(source))
            self.assertEqual(prepared.operation["kind"], "removeInternalBoreGroove")
            self.assertEqual(prepared.operation["expectedBoreDiameterMm"], 8)
            self.assertEqual(len(prepared.branches), 1)
            self.assertEqual(prepared.branches[0].direction, 1)
            diagnostics = write_source_graft(prepared, candidate)
            before = _entities(source.read_text())
            after = _entities(candidate.read_text())
            shell, old_faces = _shell(before)
            new_shell, faces = _shell(after)
            self.assertEqual(shell, new_shell)
            self.assertEqual(set(old_faces) - set(faces), set(diagnostics["oldLocalFaceIds"]))
            self.assertEqual(set(faces) - set(old_faces), set(diagnostics["newLocalFaceIds"]))
            self.assertTrue(all(before[key] == after[key] for key in before if key != shell))
            self.assertEqual(len(diagnostics["newLocalFaceIds"]), 2)
            self.assertTrue(diagnostics["preservedRimEdgeIds"])
            self.assertTrue(all(_kind(after[int(i)]) == "EDGE_CURVE"
                                for i in diagnostics["preservedRimEdgeIds"]))

    def test_ambiguous_mirrored_donor_rim_is_not_forged(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, out = path / "input.step", path / "candidate.step"
            export_step(source_fixture(cross_direction=-1), source)
            preparation = prepare_source(source, import_step(source))
            self.assertEqual(preparation.branches[0].direction, -1)
            with self.assertRaisesRegex(UnsupportedGroove, "closed rim topology"):
                write_source_graft(preparation, out)
            self.assertFalse(out.exists())

    def test_excess_native_source_edge_tolerance_is_explicit_and_never_written(self):
        from OCP.BRep import BRep_Builder
        from OCP.TopoDS import TopoDS

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, out = path / "input.step", path / "candidate.step"
            export_step(source_fixture(), source)
            # Moderate OCCT intersection B-spline edge tolerance (<= 0.05 mm) passes preflight.
            shape_ok = import_step(source)
            for edge in shape_ok.edges().filter_by(GeomType.BSPLINE):
                BRep_Builder().UpdateEdge(TopoDS.Edge_s(edge.wrapped), 0.01)
            prep_ok = prepare_source(source, shape_ok)
            write_source_graft(prep_ok, out)
            self.assertTrue(out.exists())
            out.unlink()
            # Corrupted edge tolerance (> 0.05 mm) is still explicitly rejected.
            shape_bad = import_step(source)
            for edge in shape_bad.edges().filter_by(GeomType.BSPLINE):
                BRep_Builder().UpdateEdge(TopoDS.Edge_s(edge.wrapped), 0.5)
            prep_bad = prepare_source(source, shape_bad)
            with self.assertRaises(SourceTrimInconsistent) as caught:
                write_source_graft(prep_bad, out)
            self.assertEqual(caught.exception.code, "SOURCE_TRIM_INCONSISTENT")
            self.assertTrue(caught.exception.findings)
            self.assertFalse(out.exists())

    def test_source_digest_is_rechecked_before_writing(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, out = path / "input.step", path / "candidate.step"
            export_step(source_fixture(), source)
            preparation = prepare_source(source, import_step(source))
            source.write_bytes(source.read_bytes() + bytes([10]))
            with self.assertRaisesRegex(UnsupportedGroove, "changed"):
                write_source_graft(preparation, out)
            self.assertFalse(out.exists())

    def test_tied_grooves_require_source_bound_selector(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "input.step"
            export_step(source_fixture(with_second_groove=True), path)
            shape = import_step(path)
            with self.assertRaises(UnsupportedGroove):
                prepare_source(path, shape)
            measured = {"kind": "removeInternalBoreGroove", "axis": "X",
                        "axisCenterMm": [0., 0., 0.], "expectedBoreDiameterMm": 8.,
                        "expectedGrooveDiameterMm": 10., "expectedStartMm": -3., "expectedEndMm": 3.}
            bound = prepare_source(path, shape, measured)
            self.assertEqual(bound.operation, measured)
            measured["expectedEndMm"] += 0.2
            with self.assertRaises(UnsupportedGroove):
                prepare_source(path, shape, measured)

    def test_unrelated_exterior_face_cannot_claim_as_a_branch(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "input.step"
            export_step(source_fixture(cross_direction=0), path)
            bound = prepare_source(path, import_step(path))
            self.assertFalse(bound.branches)

    def test_prove_internal_groove_accepts_gprop_drift_and_rejects_partial_fill(self):
        from unittest.mock import patch
        from edit import MaterialMismatch, ProofInconclusive, material_mass, prove_internal_groove

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            src = root / "input.step"
            cand = root / "candidate.step"
            export_step(source_fixture(), src)
            source_shape = import_step(src)
            prep = prepare_source(src, source_shape)
            write_source_graft(prep, cand)
            after_shape = import_step(cand)
            # Clean graft passes normally.
            ok_proof = prove_internal_groove(source_shape, after_shape, prep, lambda _: None)
            self.assertLessEqual(ok_proof["outsideChangeMm3"], 0.001)
            self.assertLessEqual(ok_proof["missingIntendedMm3"], 0.001)

            # Simulate small BRepGProp drift strictly on preparation.fill (0.05 mm^3)
            # while all bidirectional Boolean sets remain exact.
            real_mass = material_mass

            def drifted_mass(shape):
                val = real_mass(shape)
                if shape is prep.fill:
                    return val - 0.05
                return val

            with patch("edit.material_mass", side_effect=drifted_mass):
                drift_proof = prove_internal_groove(source_shape, after_shape, prep, lambda _: None)
            self.assertIn("localAccounting", drift_proof)
            self.assertGreater(drift_proof["localAccounting"]["fillGPropDriftMm3"], 0.01)

            # Large mismatch (> 5e-4 * intended) must still fail closed.
            def big_drifted_mass(shape):
                val = real_mass(shape)
                if shape is prep.fill:
                    return val - 2.0
                return val

            with patch("edit.material_mass", side_effect=big_drifted_mass):
                with self.assertRaises(ProofInconclusive):
                    prove_internal_groove(source_shape, after_shape, prep, lambda _: None)

            # Unedited source (missing groove fill) must fail closed.
            with self.assertRaises((MaterialMismatch, ProofInconclusive)):
                prove_internal_groove(source_shape, source_shape, prep, lambda _: None)


if __name__ == "__main__":
    unittest.main()
