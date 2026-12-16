"""Full circular STEP seams can be grafted without reserializing the source."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import MaterialMismatch, ProofInconclusive, edit, inspect_features, sha256_file
from step_graft import _entities, _shell, write_source_shell_graft


class EndDiscGraftTest(unittest.TestCase):
    def make_source(self, root):
        source = root / "source.step"
        # Cylinder's circular outward cap is one periodic edge with one vertex.
        shape = Box(28, 22, 10) + Pos(3, -2, -5.5) * Cylinder(5, 1)
        export_step(shape, source)
        i, feature = next((i, f) for i, f in enumerate(inspect_features(import_step(source)))
                          if f["kind"] == "boss" and f["axis"] == "Z")
        (root / "edit-plan.json").write_text(json.dumps({
            "version": 1, "sourceSha256": sha256_file(source),
            "operation": {"kind": "thickenEndDisc", "axis": "Z", "direction": -1,
                          "featureId": i, "centerMm": feature["center"],
                          "expectedThicknessMm": 1, "targetThicknessMm": 2},
        }))
        return source

    def test_full_circle_graft_preserves_old_entities_and_proves_added_prism(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = self.make_source(root)
            edit(source, "", root)
            out = root / "output.step"
            old, new = [_entities(f.read_text()) for f in (source, out)]
            shell, _ = _shell(old)
            self.assertEqual([i for i in old if old[i] != new[i]], [shell])
            report = json.loads((root / "report.json").read_text())
            self.assertEqual(report["verification"], "source-shell-graft-and-local-material")
            self.assertAlmostEqual(report["measured"], -7)
            self.assertAlmostEqual(report["measuredDiscThicknessMm"], 2)
            self.assertEqual(report["outsideChangeMm3"], 0)

    def test_notch_in_added_cylinder_is_not_hidden_by_unchanged_source(self):
        def corrupt(source, output, sweeps, caps):
            write_source_shell_graft(source, output, sweeps, caps)
            model = import_step(output)
            # A local material loss away from the circular end cap.
            changed = model - Pos(7.85, -2, -6.5) * Box(0.35, 1.0, 0.4)
            self.assertTrue(changed.is_valid)
            export_step(changed, output)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = self.make_source(root)
            with patch("step_graft.write_source_shell_graft", side_effect=corrupt):
                with self.assertRaises((MaterialMismatch,ProofInconclusive)):
                    edit(source, "", root)
            self.assertFalse((root / "output.step").exists())
