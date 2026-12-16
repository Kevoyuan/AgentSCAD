import json
from collections import Counter
from dataclasses import replace
import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Box, Plane, Solid, export_step, import_step
from edit import (MaterialMismatch, ProofInconclusive, cylinders, edit, material_mass,
                  select_extreme_holes, strict_material_boolean, strict_material_cut, tube)
from hole_fill_graft import HoleFillMismatch, prepare_source, request_for, verify_candidate
from step_boundary import BoundaryProofError, _face_signature
from OCP.BRep import BRep_Builder


REQUEST = ("On the furthest face of the part in the +Z direction, lying on the XY plane, "
           "there are three holes with centerlines parallel to the Z axis. Remove these three holes.")


def tool(radius, x, z, height):
    return Solid.make_cylinder(radius, height, Plane(origin=(x, 0, z)))


def fixture():
    # The blind decoy has exactly the same volume as each selected 2 mm bore
    # but opens only on the opposite face.
    through = [tool(1, x, -6, 12) for x in (-12, 0, 12)]
    blind = tool(2, 20, -6, 3)
    return Box(50, 20, 12).cut(*through, blind), through, blind


class HoleFillGraftTest(unittest.TestCase):
    def make_source(self, path):
        part, tools, blind = fixture()
        source = path / "in.step"
        export_step(part, source)
        return source, part, tools, blind

    def test_strict_request_resolves_planes_axis_and_count(self):
        self.assertEqual(request_for(REQUEST), ("Z", 1, 3))
        self.assertEqual(request_for("On the furthest face in the +Z direction, remove these two holes."),
                         ("Z", 1, 2))
        for text in (REQUEST + " Drill one extra hole.",
                     REQUEST.replace("XY plane", "XZ plane"),
                     REQUEST.replace("Remove these three", "Remove these two")):
            self.assertIsNone(request_for(text))

    def test_source_graft_keeps_the_opposite_blind_hole(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, part, _, blind = self.make_source(path)
            edit(source, REQUEST, path)
            a = import_step(path / "output.step")
            r = json.loads((path / "report.json").read_text())
            self.assertEqual(r["verification"], "source-hole-loop-graft-and-local-material")
            self.assertEqual(r["measured"], 0)
            self.assertEqual(r["outsideChangeMm3"], 0)
            self.assertLessEqual(r["roundtripProof"]["totalErrorMm3"], 0.001)
            self.assertAlmostEqual(material_mass(a)-material_mass(part), 36*math.pi, places=5)
            self.assertAlmostEqual(material_mass(a.intersect(blind)), 0, places=5)

    def test_equal_volume_fill_at_wrong_position_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, part, tools, blind = self.make_source(path)
            wrong = part.fuse(*tools[:2], blind)
            self.assertAlmostEqual(material_mass(wrong)-material_mass(part), 36*math.pi, places=5)

            def substitute(prep, output):
                export_step(wrong, output)

            with patch("hole_fill_graft.write_candidate", side_effect=substitute):
                with self.assertRaises((ProofInconclusive, MaterialMismatch, BoundaryProofError)):
                    edit(source, REQUEST, path)
            self.assertFalse((path / "output.step").exists())

    def test_partial_plug_keeps_visible_mouth_closed_but_fails_material(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, part, tools, _ = self.make_source(path)
            wrong = part.fuse(*tools[:2], tool(1, 12, 4, 2))

            def substitute(prep, output):
                export_step(wrong, output)

            with patch("hole_fill_graft.write_candidate", side_effect=substitute):
                with self.assertRaises((ProofInconclusive, MaterialMismatch, BoundaryProofError)):
                    edit(source, REQUEST, path)
            self.assertFalse((path / "output.step").exists())

    def test_directed_local_checks_reject_wrong_location_and_other_removal(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, part, tools, blind = self.make_source(path)
            before = import_step(source)
            prep = prepare_source(source, before, select_extreme_holes(before, cylinders(before), "Z", 1, 3), tube)
            drifter = Solid.make_cylinder(.04, 12, Plane(origin=(13.07, 0, -6)))
            variants = (
                part.fuse(*tools[:2], blind),              # Same global fill, target 3 still empty.
                part.fuse(*tools).cut(drifter),           # Full fill, but protected region is removed.
            )
            for i, wrong in enumerate(variants):
                with self.subTest(i=i):
                    output = path / f"wrong-{i}.step"
                    export_step(wrong, output)
                    readback = import_step(output)
                    sig = Counter(_face_signature(f, BRep_Builder()) for f in readback.faces())
                    # Deliberately disable just the authoring/exterior guards:
                    # the independent two-way material checks must still reject.
                    false_certificate = replace(prep, candidate_text=output.read_text(), expected_boundary=sig)
                    with self.assertRaisesRegex(HoleFillMismatch, "bounded hole edit"):
                        verify_candidate(false_certificate, before, readback, output,
                                         boolean=strict_material_boolean, cut=strict_material_cut,
                                         mass=material_mass, mark=lambda _: None)

    def test_wrong_only_blind_hole_is_not_accelerated(self):
        part = Box(50, 20, 12).cut(tool(1, 0, 3, 3))
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            export_step(part, source)
            edit(source, "On the furthest face in the +Z direction, remove one hole.", path)
            r = json.loads((path / "report.json").read_text())
            self.assertNotEqual(r["verification"], "source-hole-loop-graft-and-local-material")


if __name__ == "__main__":
    unittest.main()
