"""Independent synthetic orthographic reference for the HLR comparator."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import build123d as cad
import cv2
import numpy as np

if __package__:
    from . import hlr_drawing_diff as diff
else:
    import hlr_drawing_diff as diff

CAMERA = dict(viewDir=[0, 1, 0], upDir=[-1, 0, 0])
SECTION = dict(axis="X", positionMm=14, keepSide=1)


def bracket(z):
    minimum = (cad.Align.MIN,) * 3
    part = cad.Box(80, 10, 26, align=minimum) + cad.Box(32, 10, 68, align=minimum)

    def cylinder(r, y, length):
        return cad.Pos(14, y, z) * cad.Cylinder(r, length, rotation=(-90, 0, 0))

    return part + cylinder(12, 13, 6) + cylinder(9, 18, 4) - cylinder(5, 10, 24)


def reference():
    # Project the profile analytically. Screen right is -Z and down is +X.
    image = np.full((600, 560), 255, np.uint8)

    def px(x, z):
        return 484 - 6 * z, 60 + 6 * x

    profile = [(0, 0), (80, 0), (80, 26), (32, 26), (32, 68), (0, 68)]
    cv2.polylines(image, [np.array([px(*p) for p in profile])], True, 15, 2)
    for r in (12, 9, 5):
        cv2.circle(image, px(14, 48), 6 * r, 15, 2)
    for y in (22, 36, 564, 578):
        cv2.line(image, (30, y), (520, y), 232, 2)
    for x in (24, 45, 502, 530):
        cv2.line(image, (x, 18), (x, 582), 226, 1)
    cv2.putText(image, "dim", (255, 34), 0, 0.45, 228, 1)
    cv2.putText(image, "A", (8, 280), 0, 0.25, 30, 1)
    cv2.rectangle(image, (1, 1), (558, 598), 0, 1)
    return image


class DrawingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        cls.step = cls.root / "part.step"
        cls.stl = cls.root / "part.stl"
        cls.drawing = cls.root / "drawing.png"
        model = bracket(48)
        cad.export_step(model, cls.step)
        cad.export_stl(model, cls.stl)
        cv2.imwrite(str(cls.drawing), reference())

    def compare(self, model=None, **kwargs):
        return diff.compare_drawing_to_model(
            self.drawing, model or self.step, self.root / self._testMethodName, **kwargs
        )

    def test_labels(self):
        for name, kind in [
            ("DETAIL A", "detail"), ("SECTION B-B", "section"), ("sec_cc", "section"),
            ("top_plan", "ortho"), ("isometric", "iso"), ("3D view", "iso"),
            ("axon", "iso"), ("unknown", "ortho"),
        ]:
            self.assertEqual(diff.infer_kind(name), kind)

    def test_local_detail(self):
        # A depth cut through the stepped boss excludes the backing plate.
        image = np.full((360, 360), 255, np.uint8)
        for radius in (12, 9, 5):
            cv2.circle(image, (180, 180), radius * 12, 0, 2)
        drawing = self.root / "boss.png"
        cv2.imwrite(str(drawing), image)
        region = [[0, 11, 34], [28, 21, 62]]
        views = [
            dict(name="DETAIL A"), dict(name="DETAIL B", regionBoxMm=region),
            dict(name="DETAIL C", kind="ortho"), dict(name="SECTION B-B"),
        ]
        for model in (self.step, self.stl):
            result = diff.compare_drawing_to_model(
                drawing, model, self.root / model.suffix[1:], views=views,
                orientation=CAMERA, canvas_size=320,
            )
            whole, local, control, uncut = result["views"]
            self.assertEqual(whole["inferredKind"], "detail")
            self.assertIn("regionBoxMm", whole["labelWarnings"][0])
            self.assertEqual(whole["verdict"], "WARN")
            self.assertEqual(control["kind"], "ortho")
            self.assertEqual(control["verdict"], "MISMATCH")
            self.assertEqual(whole["top3"], control["top3"])
            self.assertIn("unsectioned", uncut["labelWarnings"][0])
            self.assertEqual(local["regionBoxMm"], region)
            self.assertTrue(local["roiClipSucceeded"])
            self.assertEqual(local["roiClipMethod"], "common" if model == self.step else "mesh")
            self.assertGreater(local["combinedScore"], whole["combinedScore"] + 0.3)
            # The drawing mask fills the bore, so check edge agreement directly.
            self.assertGreater(local["edgeF1_2Pct"], 0.95)
            self.assertGreater(local["silhouetteIou"], whole["silhouetteIou"] + 0.25)

    def test_roi_fallback(self):
        shape, bounds = diff.load_model(self.step)
        region = [[0, 11, 34], [28, 21, 62]]
        with patch.object(diff, "BRepAlgoAPI_Common", side_effect=RuntimeError):
            data, method = diff.prepare_region(shape, bounds, None, region)
        self.assertEqual(method, "mesh")
        self.assertTrue(np.all(data[1].vertices >= np.array(region[0]) - 1e-6))
        self.assertTrue(np.all(data[1].vertices <= np.array(region[1]) + 1e-6))

    def test_overrides(self):
        other = dict(viewDir=[1, 0, 0], upDir=[0, 0, 1])
        plane = dict(axis="Z", positionMm=20, keepSide=-1)
        views = [
            dict(name="front", viewBox=[0, 0, 1, 1]),
            dict(name="section A", orientation=other),
            dict(name="sec_B", section=plane),
        ]
        path = self.root / "views.json"
        path.write_text(json.dumps(views))
        run = subprocess.run([
            sys.executable, diff.__file__, "--drawing", str(self.drawing), "--model", str(self.step),
            "--out", str(self.root / "multi"), "--views", str(path), "--section", "X=14:1",
            "--orientation", "0,1,0:-1,0,0", "--canvas-size", "320", "--json",
        ], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        results = json.loads(run.stdout)["views"]
        for view, camera, cut in zip(results, [CAMERA, other, CAMERA], [SECTION, SECTION, plane]):
            self.assertEqual(view["section"], cut)
            self.assertEqual(view["labelWarnings"], [])
            self.assertGreater(view["sectionTriangleCount"], 0)
            for key in camera:
                self.assertEqual(view[key], camera[key])

    def test_auto(self):
        with patch.object(diff, "hlr", wraps=diff.hlr) as run:
            report = self.compare()
            self.assertEqual(run.call_count, 6)
        view = report["views"][0]
        self.assertEqual(json.loads(Path(report["reportPath"]).read_text()), report)
        self.assertEqual(cv2.imread(view["artifactPath"]).shape, (720, 1920, 3))
        self.assertEqual(len(view["top3"]), 3)
        self.assertGreaterEqual(view["silhouetteIou"], 0.85)
        self.assertGreaterEqual(view["edgeF1_2Pct"], 0.78)
        self.assertEqual(view["verdict"], "MATCH")
        for key in CAMERA:
            self.assertEqual(view[key], CAMERA[key])

    def test_projection(self):
        frames = list(diff.cameras(None, None))
        self.assertEqual(len({tuple(f.flat) for f in frames}), 24)
        np.testing.assert_allclose(np.linalg.det(frames), 1)
        shape = diff.BRepPrimAPI_MakeBox(7, 11, 13).Shape()
        data = diff.prepare(shape, np.array([[0, 0, 0], [7, 11, 13]]), None)
        for basis in frames[::4] + [diff.frame(*CAMERA.values())]:
            lines, _, _ = diff.hlr(shape, basis, False)
            projected = data[1].vertices @ basis[:2].T
            np.testing.assert_allclose(
                np.unique(lines.reshape(-1, 2), axis=0), np.unique(projected, axis=0), atol=1e-8
            )

    def test_shift(self):
        other = self.root / "shift.step"
        cad.export_step(bracket(24), other)
        good, bad = [
            self.compare(path, orientation=CAMERA)["views"][0] for path in (self.step, other)
        ]
        self.assertLess(bad["edgeF1_2Pct"], good["edgeF1_2Pct"] - 0.05)
        self.assertGreater(bad["symmetricEdgeChamferPct"], good["symmetricEdgeChamferPct"] + 0.2)

    def test_section(self):
        for model in (self.step, self.stl):
            with self.subTest(model=model):
                view = self.compare(model, section=SECTION, canvas_size=320)["views"][0]
                self.assertGreater(view["sectionTriangleCount"] + view["sectionSegmentCount"], 0)
                for panel in np.hsplit(cv2.imread(view["artifactPath"])[80:], 3)[1:]:
                    b, g, r = cv2.split(panel)
                    self.assertGreater(np.count_nonzero((r > 180) & (g < 80) & (b > 110)), 30)

    def test_batch(self):
        views = [
            dict(name="front / view", viewBox=[0, 0, 1, 1], orientation=CAMERA),
            dict(name="front / view", viewBox=[0, 0, 560, 600], orientation=CAMERA),
        ]
        result = self.compare(views=views, canvas_size=320, include_hidden=False)
        paths = {v["artifactPath"] for v in result["views"]}
        self.assertEqual(len(paths), 2)
        self.assertTrue(all(Path(p).is_file() for p in paths))
        self.assertEqual(cv2.imread(result["contactSheetPath"]).shape, (1440, 1920, 3))

    def test_invalid(self):
        for kwargs in (
            dict(views=[dict(name="view", kind="unknown")]),
            dict(views=[dict(name="view", regionBoxMm=[[0, 0, 0], [1, 0, 2]])]),
            dict(region_box_mm=[[0, 0, 0], [1, 1, float("inf")]]),
            dict(region_box_mm=[[0, 0], [1, 1]]),
            dict(region_box_mm=[[0, 0, False], [1, 1, 2]]),
            dict(model=self.root / "missing.step"),
            dict(model=self.drawing),
            dict(view_box=[0, 0, 12, 100]),
            dict(view_box=[0, 0, 1, 900]),
            dict(section=dict(SECTION, positionMm=80)),
            dict(orientation=dict(CAMERA, upDir=CAMERA["viewDir"])),
        ):
            with self.subTest(kwargs=kwargs), self.assertRaises(diff.HlrDrawingDiffError):
                self.compare(**kwargs)
        with self.assertRaises(diff.HlrDrawingDiffError):
            diff.compare_drawing_to_model(self.root / "missing.png", self.step, self.root)

    def test_cli(self):
        cmd = [
            sys.executable,
            diff.__file__,
            "--drawing",
            str(self.drawing),
            "--model",
            str(self.step),
            "--out",
            str(self.root / "cli"),
            "--orientation",
            "0,1,0:-1,0,0",
            "--json",
        ]
        run = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout)["summary"]["matchCount"], 1)
        run = subprocess.run(cmd + ["--region-box", "-1,-1,-1,90,30,80"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(json.loads(run.stdout)["views"][0]["roiClipSucceeded"])
        run = subprocess.run(cmd + ["--canvas-size", "1"], capture_output=True, text=True)
        self.assertEqual((run.returncode, run.stdout), (2, ""))
        self.assertNotIn("Traceback", run.stderr)


if __name__ == "__main__":
    unittest.main()
