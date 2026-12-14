import json
import math
import tempfile
import unittest
from pathlib import Path

from build123d import Box, Cylinder, Pos, export_step, import_step
from edit import edit, inspect_features, sha256_file, slot_openings, verify_change


class EditingTest(unittest.TestCase):
    def test_structured_edit_binds_source_and_feature_not_prose(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            export_step(Box(45, 28, 8) - Pos(-10, 0, 0) * Cylinder(4, 12)
                        - Pos(10, 0, 0) * Cylinder(4, 12), source)
            feature_id, bore = next(
                (i, f) for i, f in enumerate(inspect_features(import_step(source)))
                if f["kind"] == "bore" and f["center"][0] > 0
            )
            plan = {"version": 1, "sourceSha256": "0" * 64, "operation": {
                "kind": "resizeBore", "featureId": feature_id, "axis": bore["axis"],
                "centerMm": bore["center"], "expectedDiameterMm": 8, "targetDiameterMm": 6,
            }}
            plan_file = root / "edit-plan.json"
            plan_file.write_text(json.dumps(plan))
            with self.assertRaisesRegex(ValueError, "source SHA-256"):
                edit(source, "do not interpret this sentence", root)
            self.assertFalse((root / "output.step").exists())
            plan["sourceSha256"] = sha256_file(source)
            plan["operation"]["centerMm"] = [-10, 0, 0]
            plan_file.write_text(json.dumps(plan))
            with self.assertRaisesRegex(ValueError, "Feature geometry"):
                edit(source, "do not interpret this sentence", root)
            self.assertFalse((root / "output.step").exists())
            plan["operation"]["centerMm"] = bore["center"]
            plan_file.write_text(json.dumps(plan))
            edit(source, "do not interpret this sentence", root)
            report = json.loads((root / "report.json").read_text())
            self.assertEqual(report["structuredPlan"], plan)
            self.assertAlmostEqual(report["measured"], 6)
            self.assertLess(report["outsideChangeMm3"], 0.001)
            after = [f for f in inspect_features(import_step(root / "output.step")) if f["kind"] == "bore"]
            self.assertEqual(sorted(round(f["diameter"], 3) for f in after), [6, 8])

    def test_structured_disc_verifies_precondition_and_changes_only_end(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            export_step(Box(20, 20, 10) + Pos(0, 0, -5.5) * Cylinder(5, 1), source)
            feature_id, disc = next(
                (i, f) for i, f in enumerate(inspect_features(import_step(source)))
                if f["kind"] == "boss" and f["axis"] == "Z"
            )
            plan = {"version": 1, "sourceSha256": sha256_file(source), "operation": {
                "kind": "thickenEndDisc", "featureId": feature_id, "axis": disc["axis"],
                "centerMm": disc["center"], "direction": -1,
                "expectedThicknessMm": 3, "targetThicknessMm": 2,
            }}
            plan_file = root / "edit-plan.json"
            plan_file.write_text(json.dumps(plan))
            with self.assertRaisesRegex(ValueError, "measured cylindrical end disc"):
                edit(source, "", root)
            plan["operation"]["expectedThicknessMm"] = 1
            plan_file.write_text(json.dumps(plan))
            edit(source, "", root)
            report = json.loads((root / "report.json").read_text())
            self.assertAlmostEqual(report["measured"], -7)
            self.assertLess(report["outsideChangeMm3"], 0.001)

    def test_structured_trim_preserves_kept_solid_and_bore(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            export_step(Box(40, 30, 12) - Pos(8, 0, 0) * Cylinder(3, 20), source)
            plan = {"version": 1, "sourceSha256": sha256_file(source), "operation": {
                "kind": "trimToAxialBounds", "axis": "Z",
                "expectedMinMm": -6, "expectedMaxMm": 6,
                "targetMinMm": -6, "targetMaxMm": 3,
            }}
            (root / "edit-plan.json").write_text(json.dumps(plan))
            edit(source, "", root)
            report = json.loads((root / "report.json").read_text())
            self.assertAlmostEqual(report["measured"], 9)
            self.assertLess(report["outsideChangeMm3"], 0.001)
            self.assertAlmostEqual(report["measuredVolumeDelta"], -3 * (1200 - 9 * math.pi), places=3)
            result = import_step(root / "output.step")
            self.assertFalse(result.is_inside((8, 0, 0)))
            self.assertTrue(result.is_inside((12, 0, 0)))
            self.assertAlmostEqual(result.bounding_box().min.Z, -6)
            self.assertAlmostEqual(result.bounding_box().max.Z, 3)

    def test_structured_trim_rejects_stale_outward_and_unchanged_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            export_step(Box(40, 30, 12), source)
            plan_path = root / "edit-plan.json"
            for old, new, diagnostic in [(7, 3, "Measured source bounds"),
                                         (6, 8, "strict subset"),
                                         (6, 6, "strict subset")]:
                plan_path.write_text(json.dumps({"version": 1, "sourceSha256": sha256_file(source), "operation": {
                    "kind": "trimToAxialBounds", "axis": "Z", "expectedMinMm": -6,
                    "expectedMaxMm": old, "targetMinMm": -6, "targetMaxMm": new,
                }}))
                with self.assertRaisesRegex(ValueError, diagnostic):
                    edit(source, "", root)
                self.assertFalse((root / "output.step").exists())

    def test_structured_trim_rejects_disconnection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            left = Pos(-4, 0, 0) * Box(4, 4, 10)
            right = Pos(4, 0, 0) * Box(4, 4, 10)
            bridge = Pos(0, 0, 5) * Box(12, 4, 2)
            export_step(left + right + bridge, source)
            (root / "edit-plan.json").write_text(json.dumps({
                "version": 1, "sourceSha256": sha256_file(source), "operation": {
                    "kind": "trimToAxialBounds", "axis": "Z",
                    "expectedMinMm": -5, "expectedMaxMm": 6,
                    "targetMinMm": -5, "targetMaxMm": 3,
                },
            }))
            with self.assertRaisesRegex(ValueError, "changed topology"):
                edit(source, "", root)
            self.assertFalse((root / "output.step").exists())

    def test_selected_local_cap_extends_without_moving_taller_neighbor(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            base = Pos(0, 0, -1) * Box(40, 24, 2)
            cap = Pos(-8, 0, 3) * Box(6, 8, 6)
            neighbor = Pos(8, 0, 5) * Box(6, 8, 10)
            export_step(base + cap + neighbor, source)
            plan = {"version": 1, "sourceSha256": sha256_file(source), "operation": {
                "kind": "extendPlanarFace", "axis": "Z", "direction": 1,
                "expectedCenterMm": [-8, 0, 6], "expectedAreaMm2": 48, "distanceMm": 2,
            }}
            (root / "edit-plan.json").write_text(json.dumps(plan))
            edit(source, "", root)
            result = import_step(root / "output.step")
            report = json.loads((root / "report.json").read_text())
            self.assertAlmostEqual(report["measured"], 8)
            self.assertAlmostEqual(report["measuredVolumeDelta"], 96)
            self.assertLess(report["outsideChangeMm3"], 0.001)
            self.assertAlmostEqual(result.bounding_box().max.Z, 10)
            self.assertTrue(result.is_inside((-8, 0, 7)))
            self.assertFalse(result.is_inside((-8, 0, 9)))

    def test_selected_local_cap_blocks_bridge_and_stale_selector(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            base = Pos(0, 0, -1) * Box(40, 24, 2)
            left = Pos(-6, 0, 2) * Box(4, 6, 4)
            right = Pos(6, 0, 2) * Box(4, 6, 4)
            export_step(base + left + right, source)
            operation = {"kind": "extendPlanarFace", "axis": "X", "direction": 1,
                         "expectedCenterMm": [-4, 0, 2], "expectedAreaMm2": 24, "distanceMm": 10}
            for area, distance, diagnostic in [(25, 10, "Expected one measured planar face"),
                                               (24, 10, "touches unrelated source"),
                                               (24, 8, "touches unrelated source")]:
                operation["expectedAreaMm2"] = area
                operation["distanceMm"] = distance
                (root / "edit-plan.json").write_text(json.dumps({
                    "version": 1, "sourceSha256": sha256_file(source), "operation": operation,
                }))
                with self.assertRaisesRegex(ValueError, diagnostic):
                    edit(source, "", root)
                self.assertFalse((root / "output.step").exists())

    def test_multiple_local_caps_extend_atomically_and_refuse_duplicates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            base = Pos(0, 0, -1) * Box(40, 24, 2)
            left = Pos(-8, 0, 3) * Box(6, 8, 6)
            right = Pos(8, 0, 3) * Box(6, 8, 6)
            export_step(base + left + right, source)
            first = {"axis": "Z", "direction": 1, "expectedCenterMm": [-8, 0, 6],
                     "expectedAreaMm2": 48, "distanceMm": 2}
            second = {**first, "expectedCenterMm": [8, 0, 6], "distanceMm": 3}
            plan = {"version": 1, "sourceSha256": sha256_file(source),
                    "operation": {"kind": "extendPlanarFaces", "faces": [first, first]}}
            (root / "edit-plan.json").write_text(json.dumps(plan))
            with self.assertRaisesRegex(ValueError, "Selected sweeps intersect or touch"):
                edit(source, "", root)
            self.assertFalse((root / "output.step").exists())
            plan["operation"]["faces"] = [first, second]
            (root / "edit-plan.json").write_text(json.dumps(plan))
            edit(source, "", root)
            report = json.loads((root / "report.json").read_text())
            self.assertEqual(report["measuredCapsMm"], [8, 9])
            self.assertAlmostEqual(report["measuredVolumeDelta"], 240)
            self.assertLess(report["outsideChangeMm3"], 0.001)

    def test_selected_annular_cap_preserves_the_open_bore(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.step"
            geometry = (Pos(0, 0, -1) * Box(30, 30, 2)
                        + Pos(0, 0, 3) * Cylinder(6, 6)) - Cylinder(3, 30)
            export_step(geometry, source)
            (root / "edit-plan.json").write_text(json.dumps({
                "version": 1, "sourceSha256": sha256_file(source),
                "operation": {"kind": "extendPlanarFace", "axis": "Z", "direction": 1,
                              "expectedCenterMm": [0, 0, 6],
                              "expectedAreaMm2": 27 * math.pi, "distanceMm": 2},
            }))
            edit(source, "", root)
            result = import_step(root / "output.step")
            report = json.loads((root / "report.json").read_text())
            self.assertEqual(report["targetWireCount"], 2)
            self.assertAlmostEqual(report["measuredVolumeDelta"], 54 * math.pi)
            self.assertFalse(result.is_inside((0, 0, 7)))
            self.assertTrue(result.is_inside((5, 0, 7)))

    def check_edit(self, shape, request, expected):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            path = folder / "input.step"
            export_step(shape, path)
            original = path.read_bytes()
            edit(path, request, folder)
            self.assertEqual(original, path.read_bytes())
            self.assertTrue((folder / "output.step").exists())
            report = json.loads((folder / "report.json").read_text())
            self.assertAlmostEqual(report["measured"], expected, places=4)
            self.assertLess(report["outsideChangeMm3"], 0.001)

    def test_host_selects_one_of_two_ambiguous_bores(self):
        from edit import AmbiguousTarget

        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            path = folder / "input.step"
            shape = Box(50, 30, 5) - Pos(-10, 0, 0) * Cylinder(4, 8) - Pos(10, 0, 0) * Cylinder(4, 8)
            export_step(shape, path)
            request = "Shrink the diameter of the largest bore by 2mm."
            with self.assertRaises(AmbiguousTarget):
                edit(path, request, folder)
            choices = json.loads((folder / "ambiguous.json").read_text())["candidates"]
            self.assertEqual(len(choices), 2)
            (folder / "feature-ids.json").write_text(json.dumps([choices[1]["id"]]))
            edit(path, request, folder)
            result = json.loads((folder / "report.json").read_text())
            self.assertEqual(result["target"]["center"], choices[1]["center"])
            self.assertAlmostEqual(result["measured"], 6)
            self.assertLess(result["outsideChangeMm3"], 0.001)

    def test_absolute_enlargement_preserves_recessed_boss(self):
        shape = (Box(50, 50, 12) - Cylinder(10, 20)) + Pos(0, 0, 7) * Box(50, 50, 2)
        shape += Pos(0, 0, 5) * Cylinder(5, 4)
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            path = folder / "input.step"
            export_step(shape, path)
            edit(path, "Increase the diameter of the central bore to 24mm.", folder)
            report = json.loads((folder / "report.json").read_text())
            self.assertAlmostEqual(report["measured"], 24)
            self.assertLess(report["outsideChangeMm3"], 0.001)
            self.assertTrue(import_step(folder / "output.step").is_inside((0, 0, 4)))
            with self.assertRaisesRegex(ValueError, "direction"):
                edit(path, "Decrease the diameter of the central bore to 24mm.", folder)

    def test_equal_volume_changes_outside_ring_are_rejected(self):
        shape = Box(40, 40, 10) - Cylinder(6, 20)
        ring = Cylinder(7, 10) - Cylinder(6, 10)
        after = shape - ring - Pos(13, 0, 4) * Box(2, 2, 2)
        after += Pos(-13, 0, 6) * Box(2, 2, 2)
        report = {"volumeDelta": -math.pi * 130, "expected": 14}
        with self.assertRaisesRegex(ValueError, "outside edit region"):
            verify_change(shape, after, ring, 14, report, lambda _: None)

    def test_slot(self):
        from build123d import SlotOverall, extrude

        shape = Box(40, 40, 10) - extrude(SlotOverall(22, 6), amount=20, both=True)
        slots = list(slot_openings(shape))
        self.assertEqual(len(slots), 2)
        self.assertAlmostEqual(slots[0]["length"], 22)
        self.assertAlmostEqual(slots[0]["width"], 6)

    def test_faceted_bore(self):
        from build123d import RegularPolygon, extrude

        shape = Box(50, 30, 5) - extrude(
            RegularPolygon(radius=6, side_count=24), amount=10, both=True
        )
        self.check_edit(shape, "Shrink the diameter of the largest bore by 2mm.", 10)

    def test_resize(self):
        shape = Box(40, 40, 10) - Cylinder(6, 20)
        self.check_edit(shape, "Shrink the diameter of the largest bore by 5mm.", 7)
        self.check_edit(
            shape, "Widen the central bore along the Z axis by 2mm in diameter.", 14
        )

    def test_extend(self):
        self.check_edit(
            Box(30, 20, 10) - Cylinder(3, 20),
            "Extend the furthest surface in the +Z direction by 10 mm.",
            15,
        )

    def test_remove(self):
        shape = (
            Box(60, 40, 10)
            - Pos(-10, 0, 0) * Cylinder(3, 20)
            - Pos(10, 0, 0) * Cylinder(3, 20)
        )
        self.check_edit(
            shape,
            "On the furthest face in the +Z direction, remove these two holes.",
            0,
        )

    def test_spacing(self):
        shape = (
            Box(60, 40, 10)
            - Pos(-10, 0, 0) * Cylinder(3, 20)
            - Pos(10, 0, 0) * Cylinder(3, 20)
        )
        self.check_edit(
            shape,
            "Two holes with axes collinear with Z aligned along the X axis. Increase their spacing from 20mm apart to 30mm apart.",
            30,
        )
        with self.assertRaisesRegex(ValueError, "found 2"):
            self.check_edit(
                shape, "Increase the diameter of the largest bore by 1mm.", 7
            )
