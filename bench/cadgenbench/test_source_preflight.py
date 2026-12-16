import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from build123d import Box, Compound, Pos, export_step
from edit import edit


class SourcePreflightTests(unittest.TestCase):
    def assert_rejected(self, source, expected):
        with TemporaryDirectory() as work:
            folder = Path(work)
            with self.assertRaisesRegex(ValueError, "Expected a single valid solid"):
                edit(source, "Extend the top face by 2 mm in +Z.", folder)
            want = {"version": "step-edit-source-preflight/1", **expected}
            self.assertEqual(json.loads((folder / "source-preflight-error.json").read_text()), want)
            self.assertFalse((folder / "features.json").exists())
            self.assertFalse((folder / "output.step").exists())

    def test_detached_two_solids_are_not_mislabeled_invalid_brep(self):
        with TemporaryDirectory() as inputs:
            source = Path(inputs) / "two-solids.step"
            export_step(Compound(children=[Box(5, 5, 5), Pos(20, 0, 0) * Box(3, 3, 3)]), source)
            self.assert_rejected(source, {"failure": "STEP_SOURCE_SOLID_COUNT",
                "solidCount": 2, "kernelValid": None})

    def test_one_invalid_solid_remains_blocked_before_routing(self):
        source = SimpleNamespace(solids=lambda: [object()], is_valid=False)
        with patch("edit.import_step", return_value=source):
            self.assert_rejected(Path("unused.step"), {"failure": "STEP_SOURCE_INVALID_BREP",
                "solidCount": 1, "kernelValid": False})
