import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build123d import Align, Box, Cylinder, Pos, export_step, fillet, import_step
from edit import AmbiguousTarget, MaterialMismatch, ProofInconclusive, edit


REQUEST = "Reduce the height of the top-rounded, cylindrical bosses by 5 mm each."


def fixture(*, hollow=False):
    a = Pos(-12, 0, 0)*Cylinder(6, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
    b = Pos(12, 0, 0)*Cylinder(5, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
    for which in ("a", "b"):
        solid = a if which == "a" else b
        top = max(solid.edges(), key=lambda e: e.center().Z)
        changed = fillet(top, 1.5)
        if which == "a":
            a = changed
        else:
            b = changed
    base = Pos(1,0,-1)*Box(52,25,2)
    decoy = Pos(24,0,0)*Cylinder(2.5, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
    solid = (base+a+b+decoy).solids()[0]
    if hollow:
        hollowing = Pos(-12,0,-3)*Cylinder(3,13,align=(Align.CENTER,Align.CENTER,Align.MIN))
        solid = solid.cut(hollowing)
    return solid


class RoundBossShortenTest(unittest.TestCase):
    def test_strict_scope(self):
        from round_boss_shorten import distance_for
        self.assertEqual(distance_for(REQUEST), 5)
        self.assertIsNone(distance_for(REQUEST+" Cut a hole."))
        self.assertIsNone(distance_for(REQUEST.replace("by 5","to 5")))

    def test_preserves_rounding_decoy_and_two_caps(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(),source)
            edit(source,REQUEST,path)
            report=json.loads((path/"report.json").read_text())
            self.assertEqual(report["operation"],"shortenRoundedCylindricalBosses")
            self.assertEqual(report["measuredCapsMm"],[9,9])
            self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"],.001)
            self.assertEqual(report["outsideChangeMm3"],0)
            self.assertEqual([x["terminalRadiusMm"] for x in report["targets"]],[1.5,1.5])

    def test_hollow_boss_is_not_silently_thinned_or_rebuilt(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(hollow=True),source)
            with self.assertRaises((AmbiguousTarget, ProofInconclusive, MaterialMismatch)):
                edit(source,REQUEST,path)
            self.assertFalse((path/"output.step").exists())
            review=json.loads((path/"ambiguous.json").read_text())
            self.assertIn("interior",review["conflicts"][0].lower())

    def test_same_volume_displaced_candidate_is_rejected(self):
        from round_boss_shorten import write_candidate

        def shift(source, shape, caps, output):
            report=write_candidate(source,shape,caps,output)
            changed=import_step(output).translate((.2,0,0))
            export_step(changed,output)
            return report

        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp); source=path/"in.step"
            export_step(fixture(),source)
            with patch("round_boss_shorten.write_candidate",side_effect=shift):
                with self.assertRaises((ProofInconclusive, MaterialMismatch)):
                    edit(source,REQUEST,path)
            self.assertFalse((path/"output.step").exists())

    def test_typed_hollow_boss_fixed_and_preserve_roof_thickness(self):
        from edit import inspect_features, sha256_file
        from round_boss_shorten import _prepare

        for mode, distance, expect_roof in (("fixed", 2.0, 2.0), ("preserveRoofThickness", 3.0, 4.0)):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as temp:
                path = Path(temp)
                source = path / "in.step"
                # Hollow boss with exterior top at Z=14 (R1.5 fillet) and interior ceiling at Z=10 (R1.0 fillet).
                ext = Pos(0, 0, 0) * Cylinder(8, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
                ext = fillet(max(ext.edges(), key=lambda e: e.center().Z), 1.5)
                base = Pos(0, 0, -2) * Box(30, 30, 4)
                cav = Pos(0, 0, -4) * Cylinder(4, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
                cav = fillet(max(cav.edges(), key=lambda e: e.center().Z), 1.0)
                solid = (base + ext - cav).solids()[0]
                export_step(solid, source)
                shape = import_step(source)
                feats = inspect_features(shape)
                op = {
                    "kind": "shortenRoundedBosses",
                    "axis": "Z",
                    "direction": 1,
                    "distanceMm": distance,
                    "interiorCeilingMode": mode,
                    "targets": [{
                        "centerMm": [0.0, 0.0, 14.0],
                        "capRadiusMm": 6.5,
                        "outerRadiusMm": 8.0,
                        "sourcePositionMm": 14.0,
                    }],
                }
                (path / "edit-plan.json").write_text(json.dumps({
                    "version": 1, "sourceSha256": sha256_file(source), "operation": op,
                }))
                edit(source, "", path)
                report = json.loads((path / "report.json").read_text())
                self.assertEqual(report["operation"], "shortenRoundedBosses")
                self.assertAlmostEqual(report["measuredCapsMm"][0], 14.0 - distance)
                self.assertLessEqual(report["roundtripProof"]["totalErrorMm3"], 0.001)
                ip = report["targets"][0]["interiorPatch"]
                self.assertAlmostEqual(ip["roofThicknessAfterMm"], expect_roof)

    def test_typed_hollow_boss_piercing_and_mismatch_rejected(self):
        from edit import sha256_file

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            ext = Pos(0, 0, 0) * Cylinder(8, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
            ext = fillet(max(ext.edges(), key=lambda e: e.center().Z), 1.5)
            base = Pos(0, 0, -2) * Box(30, 30, 4)
            cav = Pos(0, 0, -4) * Cylinder(4, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
            solid = (base + ext - cav).solids()[0]
            export_step(solid, source)
            # Piercing roof in fixed mode (14 - 5 = 9 < ceiling 10) must be rejected.
            pierce = {
                "version": 1, "sourceSha256": sha256_file(source),
                "operation": {
                    "kind": "shortenRoundedBosses", "axis": "Z", "direction": 1,
                    "distanceMm": 5.0, "interiorCeilingMode": "fixed",
                    "targets": [{"centerMm": [0.0, 0.0, 14.0], "capRadiusMm": 6.5,
                                 "outerRadiusMm": 8.0, "sourcePositionMm": 14.0}],
                },
            }
            (path / "edit-plan.json").write_text(json.dumps(pierce))
            with self.assertRaises((ProofInconclusive, MaterialMismatch)):
                edit(source, "", path)
            self.assertFalse((path / "output.step").exists())
            # Mismatched radius must also be rejected.
            mismatch = {
                **pierce,
                "operation": {**pierce["operation"], "distanceMm": 2.0,
                              "targets": [{"centerMm": [0.0, 0.0, 14.0], "capRadiusMm": 5.0,
                                           "outerRadiusMm": 8.0, "sourcePositionMm": 14.0}]},
            }
            (path / "edit-plan.json").write_text(json.dumps(mismatch))
            with self.assertRaises((ProofInconclusive, MaterialMismatch)):
                edit(source, "", path)
            self.assertFalse((path / "output.step").exists())

    def test_close_proximity_hollow_bosses_use_cylindrical_proof(self):
        from edit import sha256_file

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            source = path / "in.step"
            # Centers (-8, 0) and (4, 8): dist = sqrt(144+64) = 14.422 > 6+6=12 (2.42 mm gap),
            # yet axis-aligned AABBs overlap in X in [-2, 2] and Y in [2, 6].
            b1 = Pos(-8, 0, 0) * Cylinder(6, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
            b1 = fillet(max(b1.edges(), key=lambda e: e.center().Z), 1.0)
            b2 = Pos(4, 8, 0) * Cylinder(6, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
            b2 = fillet(max(b2.edges(), key=lambda e: e.center().Z), 1.0)
            base = Pos(-2, 4, -2) * Box(34, 30, 4)
            c1 = Pos(-8, 0, -4) * Cylinder(3, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
            c2 = Pos(4, 8, -4) * Cylinder(3, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
            solid = (base + b1 + b2 - c1 - c2).solids()[0]
            export_step(solid, source)
            plan = {
                "version": 1, "sourceSha256": sha256_file(source),
                "operation": {
                    "kind": "shortenRoundedBosses", "axis": "Z", "direction": 1,
                    "distanceMm": 3.0, "interiorCeilingMode": "preserveRoofThickness",
                    "targets": [
                        {"centerMm": [-8.0, 0.0, 14.0], "capRadiusMm": 5.0, "outerRadiusMm": 6.0, "sourcePositionMm": 14.0},
                        {"centerMm": [4.0, 8.0, 14.0], "capRadiusMm": 5.0, "outerRadiusMm": 6.0, "sourcePositionMm": 14.0},
                    ],
                },
            }
            (path / "edit-plan.json").write_text(json.dumps(plan))
            edit(source, "", path)
            rep = json.loads((path / "report.json").read_text())
            self.assertEqual(rep["measuredCapsMm"], [11.0, 11.0])
            self.assertLessEqual(rep["roundtripProof"]["totalErrorMm3"], 0.001)


if __name__=="__main__":
    unittest.main()
