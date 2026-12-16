import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Align, Box, BuildSketch, Cylinder, Pos, RegularPolygon, export_step, extrude, fillet, import_step
from edit import MaterialMismatch, ProofInconclusive, axis_planar_faces, edit, sha256_file
from step_graft import _entities
from terminal_shorten import UnsupportedTerminal, select_terminal, terminal_distance, write_terminal_candidate


def fixture(*, duplicate=False, sign=1):
    with BuildSketch() as sketch:
        RegularPolygon(8, side_count=6)
    bare = extrude(sketch.sketch, amount=sign * 6)
    hexagon = fillet([e for e in bare.edges() if max(sign * e.bounding_box().max.Z,
                                                      sign * e.bounding_box().min.Z) > 1], 1)
    axial = Align.MIN if sign > 0 else Align.MAX
    other = Pos(17, 0, 0) * (hexagon if duplicate else Cylinder(4, 6, align=(Align.CENTER, Align.CENTER, axial)))
    base = Pos(0, 0, -sign) * Box(55, 24, 2)
    return (base + hexagon + other).solids()[0]


class TerminalShortenTest(unittest.TestCase):
    def test_strict_request_does_not_consume_compound_or_absolute_intent(self):
        self.assertEqual(terminal_distance("Decrease the height of the hex boss by 1 mm."), 1)
        for text in (
            "Decrease the height of the hex boss by 1 mm and drill a hole.",
            "Decrease the height of the hex boss to 1 mm.",
            "Decrease the height of every boss by 1 mm.",
        ):
            self.assertIsNone(terminal_distance(text))

    def test_wall_trim_keeps_rounded_cap_and_neighbor(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            export_step(fixture(), source)
            edit(source, "Decrease the height of the hex boss by 1 mm.", path)
            a, b = [list(axis_planar_faces(import_step(p))) for p in (source, path / "output.step")]
            def relevant(face_data):
                return sorted((d["centerMm"][0], d["centerMm"][2], d["areaMm2"])
                              for f, d in face_data if d["axis"] == "Z"
                              and d["direction"] == 1 and d["centerMm"][2] > 4)
            before, after = relevant(a), relevant(b)
            report = json.loads((path / "report.json").read_text())
            self.assertEqual(report["terminalRadiusMm"], 1)
            self.assertEqual(report["outsideChangeMm3"], 0)
            self.assertEqual(report["roundtripProof"]["protectedMm3"], [0, 0])
            self.assertLessEqual(report["roundtripProof"]["totalEvidenceErrorMm3"], 0.001)
            self.assertEqual(len(before), 2)
            self.assertEqual(len(after), 2)
            self.assertAlmostEqual(before[0][1] - after[0][1], 1, places=6)
            self.assertAlmostEqual(before[0][2], after[0][2], places=6)
            for x, y in zip(before[1], after[1]):
                self.assertAlmostEqual(x, y, places=6)

    def test_ambiguous_two_hex_terminals_fail_without_writing(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            export_step(fixture(duplicate=True), source)
            with self.assertRaises((UnsupportedTerminal, ProofInconclusive)):
                edit(source, "Decrease the height of the hex boss by 1 mm.", path)
            self.assertFalse((path / "output.step").exists())

    def test_exact_exterior_rejects_same_volume_neighbor_translation(self):
        def corrupt(source, output, target):
            report = write_terminal_candidate(source, output, target)
            current = import_step(output)
            neighbor = Cylinder(4, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
            shifted = (current - Pos(17, 0, 0) * neighbor) + Pos(17.125, 0, 0) * neighbor
            self.assertAlmostEqual(current.volume, shifted.volume, places=6)
            export_step(shifted, output)
            return report

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            export_step(fixture(), source)
            with patch("terminal_shorten.write_terminal_candidate", side_effect=corrupt):
                with self.assertRaises((ProofInconclusive, MaterialMismatch)):
                    edit(source, "Decrease the height of the hex boss by 1 mm.", path)
            # The target cap still measured correctly: reject a real change elsewhere.
            self.assertTrue((path / "readback-checkpoint.json").exists())
            self.assertFalse((path / "output.step").exists())

    def test_signed_end_in_negative_direction(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            export_step(fixture(sign=-1), source)
            edit(source, "Reduce the height of the hexagonal boss by 1.25 mm.", path)
            report = json.loads((path / "report.json").read_text())
            self.assertAlmostEqual(report["sourcePositionMm"], -6)
            self.assertAlmostEqual(report["measured"], -4.75)
            self.assertEqual(report["outsideChangeMm3"], 0)

    def test_typed_selector_does_not_infer_a_different_cap(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            export_step(fixture(duplicate=True), source)
            a = next(d for f, d in axis_planar_faces(import_step(source)) if d["axis"] == "Z"
                     and d["direction"] == 1 and abs(d["centerMm"][0]) < 0.01 and d["centerMm"][2] > 4)
            plan = {"version": 1, "sourceSha256": sha256_file(source), "operation": {
                "kind": "shortenRoundedHexTerminal", "axis": "Z", "direction": 1,
                "expectedCenterMm": a["centerMm"], "expectedAreaMm2": a["areaMm2"], "distanceMm": 1,
            }}
            (path / "edit-plan.json").write_text(json.dumps(plan))
            edit(source, "Structured STEP edit", path)
            report = json.loads((path / "report.json").read_text())
            self.assertEqual(report["structuredPlan"], plan)
            self.assertEqual(report["resolvedPlan"], plan)
            self.assertAlmostEqual(report["measured"], 5)
            (path / "output.step").unlink()
            plan["operation"]["expectedCenterMm"][0] += 0.25
            (path / "edit-plan.json").write_text(json.dumps(plan))
            with self.assertRaises(ProofInconclusive):
                edit(source, "Structured STEP edit", path)
            self.assertFalse((path / "output.step").exists())

    def test_edits_refuse_coordinate_with_unknown_consumer(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source, dry_run = path / "in.step", path / "dry.step"
            export_step(fixture(), source)
            part = import_step(source)
            target = select_terminal(part, axis_planar_faces, 1)
            write_terminal_candidate(source, dry_run, target)
            data = source.read_text(encoding="ascii")
            old, new = _entities(data), _entities(dry_run.read_text(encoding="ascii"))
            point = next(i for i, body in old.items() if new[i] != body)
            marker = data.rindex("ENDSEC;")
            source.write_text(data[:marker] + f"#{max(old)+1} = VERTEX_POINT('',#{point});\n"
                              + data[marker:], encoding="ascii")
            dry_run.unlink()
            with self.assertRaisesRegex(UnsupportedTerminal, "unrecognized or unbounded consumer"):
                write_terminal_candidate(source, dry_run, target)
            self.assertFalse(dry_run.exists())

    def test_shortening_larger_than_prismatic_bridge_fails(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            export_step(fixture(), source)
            with self.assertRaises((UnsupportedTerminal, ProofInconclusive, MaterialMismatch)):
                edit(source, "Decrease the height of the hex boss by 8 mm.", path)
            self.assertFalse((path / "output.step").exists())


if __name__ == "__main__":
    unittest.main()
