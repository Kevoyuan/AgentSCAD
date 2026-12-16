"""Projected landmarks are measurements and cannot masquerade as visibility."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
from build123d import Box, Cylinder, Pos, Rot, export_step, import_step
import edit_vision
from edit import inspect_features


class BorePreviewProjectionTest(unittest.TestCase):
    def test_view_bases_use_the_advertised_camera_and_axis_directions(self):
        for label, point, expected in (
                ("XY", [10, 20, 30], [10, 20, 30]),
                ("XZ", [10, 20, 30], [10, 30, -20]),
                ("YZ", [10, 20, 30], [20, 30, 10])):
            with self.subTest(view=label):
                matrix = edit_vision.VIEW_BASES[label]
                np.testing.assert_array_equal(np.array(point) @ matrix, expected)
                np.testing.assert_allclose(np.cross(matrix[:, 0], matrix[:, 1]), matrix[:, 2])

    def test_bore_endpoints_take_axial_coordinates_from_measured_span(self):
        first = {"axis": "Y", "center": [11, 222, 7], "start": -8, "end": 18}
        second = {"axis": "Y", "center": [-4, 555, 3], "start": -8, "end": 18}
        options = [[first, second], [second]]
        marks = list(edit_vision._labeled_endpoints(options))
        self.assertEqual([label for label, _ in marks], ["B0a", "B0b", "B1"])
        np.testing.assert_array_equal(marks[0][1], [[11, -8, 7], [11, 18, 7]])
        np.testing.assert_array_equal(marks[1][1], [[-4, -8, 3], [-4, 18, 3]])
        self.assertEqual(first["center"], [11, 222, 7])

    def test_only_filtered_options_are_rendered_and_image_replay_is_stable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "source.step"
            export_step(Box(60, 40, 20) - Pos(-20, 0, 0) * Cylinder(5, 30)
                        - Cylinder(5, 30) - Pos(20, 0, 0) * Rot(90, 0, 0) * Cylinder(5, 50), source)
            shape = import_step(source)
            features = inspect_features(shape)
            self.assertEqual(sorted(f["axis"] for f in features if f["kind"] == "bore"), ["Y", "Z", "Z"])
            request = "widen the bore along the z axis by 2mm in diameter."
            with patch("edit_vision._labeled_endpoints", wraps=edit_vision._labeled_endpoints) as draw, \
                    patch("edit_vision.subprocess.run") as model:
                model.return_value.stdout = '{"result":{"id":0,"conflicts":[]}}'
                for run in ("first", "again"):
                    folder = root / run
                    folder.mkdir()
                    chosen, _, _ = edit_vision.select(source, shape, features, request,
                                                      folder, "fixture", root / "cache")
                    self.assertEqual(chosen[0]["axis"], "Z")
                model.assert_called_once()
                self.assertEqual(draw.call_count, 2)
                for args in draw.call_args_list:
                    self.assertEqual([group[0]["axis"] for group in args.args[0]], ["Z", "Z"])
            self.assertEqual((root / "first/views.png").read_bytes(),
                             (root / "again/views.png").read_bytes())
            with patch("edit_vision._draw_bore_labels") as off:
                edit_vision.render_views(source, shape, root)
                off.assert_not_called()
            self.assertGreater(np.count_nonzero(cv2.imread(str(root / "first/views.png"))
                                                != cv2.imread(str(root / "views.png"))), 100)
