"""Unit and adversarial tests for standalone STEP comparison and verification.

Uses ordinary synthetic mounting plates with through-bores (no benchmark IDs,
no hardcoded sample coordinates). Requires build123d + OCP in the Python env.
"""

import hashlib
import tempfile
import unittest
from pathlib import Path


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _make_plate_with_bores(path: Path, bores: list[tuple[float, float, float]], size=(80.0, 50.0, 10.0)):
    from build123d import Align, Box, Cylinder, export_step

    part = Box(*size, align=(Align.CENTER, Align.CENTER, Align.MIN))
    for x, y, dia in bores:
        part = part - Cylinder(radius=dia / 2.0, height=size[2] + 2.0, align=(Align.CENTER, Align.CENTER, Align.CENTER)).translate((x, y, size[2] / 2.0))
    export_step(part, path)
    return path


class StepCompareVerifyTests(unittest.TestCase):
    def setUp(self):
        try:
            import build123d  # noqa: F401
        except ImportError:
            self.skipTest("build123d is not installed in this Python environment")
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_identical_geometry_has_zero_diff_and_noop_refused(self):
        from step_compare import compare_steps, verify_steps

        src = _make_plate_with_bores(self.root / "src.step", [(-20.0, 0.0, 8.0), (20.0, 0.0, 8.0)])
        cmp = compare_steps(src, src)
        self.assertTrue(cmp["observationsOnly"])
        self.assertEqual(cmp["materialDiff"]["status"], "measured")
        self.assertLessEqual(cmp["materialDiff"]["addedMm3"], 0.001)
        self.assertLessEqual(cmp["materialDiff"]["removedMm3"], 0.001)

        spec = {
            "version": 1,
            "sourceSha256": _sha256(src),
            "units": "mm",
            "frame": "native",
            "changeRequired": True,
            "requirements": [
                {"id": "left", "kind": "bore", "selector": {"axis": "Z", "coordinateMm": {"X": -20.0}}, "expectedDiameterMm": 8.0},
            ],
        }
        res = verify_steps(src, src, spec, spec_sha256="a" * 64)
        ids = {e["id"]: e for e in res["evidence"]}
        self.assertEqual(ids["material:changeRequired"]["status"], "FAIL")
        self.assertEqual(ids["material:changeRequired"]["details"]["reasonCode"], "NO_OP_CANDIDATE")

        spec_ok = {**spec, "acceptUnchanged": True}
        res_ok = verify_steps(src, src, spec_ok, spec_sha256="a" * 64)
        ids_ok = {e["id"]: e for e in res_ok["evidence"]}
        self.assertEqual(ids_ok["material:twoWayDiff"]["status"], "PASS")
        self.assertEqual(ids_ok["req:left"]["status"], "PASS")

    def test_exact_bore_change_passes_and_wrong_diameter_fails(self):
        from step_compare import verify_steps

        src = _make_plate_with_bores(self.root / "src.step", [(-20.0, 0.0, 8.0), (20.0, 0.0, 6.0)])
        cand_ok = _make_plate_with_bores(self.root / "cand_ok.step", [(-20.0, 0.0, 12.0), (20.0, 0.0, 6.0)])
        cand_bad = _make_plate_with_bores(self.root / "cand_bad.step", [(-20.0, 0.0, 10.5), (20.0, 0.0, 6.0)])

        spec = {
            "version": 1,
            "sourceSha256": _sha256(src),
            "units": "mm",
            "frame": "native",
            "changeRequired": True,
            "requirements": [
                {"id": "target-bore", "kind": "bore", "selector": {"axis": "Z", "coordinateMm": {"X": -20.0}}, "expectedDiameterMm": 12.0},
                {"id": "keep-right", "kind": "protectedFeature", "featureType": "bore", "selector": {"axis": "Z", "coordinateMm": {"X": 20.0}}},
            ],
        }
        res_ok = verify_steps(src, cand_ok, spec, spec_sha256="b" * 64)
        ids_ok = {e["id"]: e for e in res_ok["evidence"]}
        self.assertEqual(ids_ok["req:target-bore"]["status"], "PASS")
        self.assertEqual(ids_ok["req:keep-right"]["status"], "PASS")
        self.assertEqual(ids_ok["preservation:coverage"]["status"], "NOT_RUN")
        self.assertEqual(ids_ok["preservation:coverage"]["details"]["reasonCode"], "PRESERVATION_COVERAGE_INCOMPLETE")
        self.assertFalse(res_ok["candidateVerified"])
        self.assertEqual(res_ok["preservationCoverage"], "incomplete-declared-checks-only")
        self.assertEqual(res_ok["semanticCertification"], "not-claimed")

        res_bad = verify_steps(src, cand_bad, spec, spec_sha256="b" * 64)
        ids_bad = {e["id"]: e for e in res_bad["evidence"]}
        self.assertEqual(ids_bad["req:target-bore"]["status"], "FAIL")
        self.assertEqual(ids_bad["req:keep-right"]["status"], "PASS")

    def test_unintended_third_bore_flagged_by_coverage_and_caught_by_permitted_envelope(self):
        from step_compare import verify_steps

        src = _make_plate_with_bores(self.root / "src.step", [(-20.0, 0.0, 8.0), (20.0, 0.0, 6.0)])
        cand = _make_plate_with_bores(self.root / "cand_third.step", [(-20.0, 0.0, 12.0), (20.0, 0.0, 6.0), (0.0, 15.0, 4.0)])

        base_spec = {
            "version": 1,
            "sourceSha256": _sha256(src),
            "units": "mm",
            "frame": "native",
            "changeRequired": True,
            "requirements": [
                {"id": "target-bore", "kind": "bore", "selector": {"axis": "Z", "coordinateMm": {"X": -20.0}}, "expectedDiameterMm": 12.0},
                {"id": "keep-right", "kind": "protectedFeature", "featureType": "bore", "selector": {"axis": "Z", "coordinateMm": {"X": 20.0}}},
            ],
        }

        # Without permittedChangeBoxesMm: declared checks pass, preservation:coverage MUST stay NOT_RUN.
        res_open = verify_steps(src, cand, base_spec, spec_sha256="e" * 64)
        ids_open = {e["id"]: e for e in res_open["evidence"]}
        self.assertEqual(ids_open["req:target-bore"]["status"], "PASS")
        self.assertEqual(ids_open["req:keep-right"]["status"], "PASS")
        self.assertEqual(ids_open["preservation:coverage"]["status"], "NOT_RUN")
        self.assertEqual(ids_open["preservation:coverage"]["details"]["reasonCode"], "PRESERVATION_COVERAGE_INCOMPLETE")
        self.assertFalse(res_open["candidateVerified"])

        # With permittedChangeBoxesMm around left bore: unintended third bore MUST FAIL with witness near (0, 15, 5).
        env_spec = {
            **base_spec,
            "permittedChangeBoxesMm": [[[-28.0, -8.0, -1.0], [-12.0, 8.0, 11.0]]],
            "permittedChangeDirection": "remove",
        }
        res_env = verify_steps(src, cand, env_spec, spec_sha256="e" * 64)
        ids_env = {e["id"]: e for e in res_env["evidence"]}
        self.assertEqual(res_env["preservationCoverage"], "full-envelope-checked")
        self.assertEqual(ids_env["preservation:permittedEnvelope"]["status"], "FAIL")
        self.assertEqual(
            ids_env["preservation:permittedEnvelope"]["details"]["reasonCode"],
            "UNINTENDED_CHANGE_OUTSIDE_PERMITTED_REGION",
        )
        witness = ids_env["preservation:permittedEnvelope"]["details"]["witness"]
        self.assertAlmostEqual(witness["removedOutsideMm3"], 125.663706, delta=0.05)
        self.assertTrue(any(
            abs(w["centerMm"][0] - 0.0) < 0.1 and abs(w["centerMm"][1] - 15.0) < 0.1
            for w in witness["witnesses"]
        ))

    def test_require_exact_exterior_without_permitted_boxes_is_not_run(self):
        from step_compare import verify_steps

        src = _make_plate_with_bores(self.root / "src.step", [(-20.0, 0.0, 8.0)])
        cand = _make_plate_with_bores(self.root / "cand.step", [(-20.0, 0.0, 10.0)])
        spec = {
            "version": 1,
            "sourceSha256": _sha256(src),
            "units": "mm",
            "frame": "native",
            "changeRequired": True,
            "requirements": [
                {
                    "id": "ext",
                    "kind": "protectedRegion",
                    "regionBoxMm": [[5.0, -10.0, -1.0], [30.0, 10.0, 11.0]],
                    "requireExactExterior": True,
                },
            ],
        }
        res = verify_steps(src, cand, spec, spec_sha256="f" * 64)
        ids = {e["id"]: e for e in res["evidence"]}
        self.assertEqual(ids["req:ext"]["status"], "NOT_RUN")
        self.assertEqual(ids["req:ext"]["details"]["reasonCode"], "EXACT_EXTERIOR_REQUIRES_PERMITTED_BOXES")

    def test_dual_unit_mismatch_detected(self):
        from step_compare import verify_steps

        src = _make_plate_with_bores(self.root / "src.step", [(-20.0, 0.0, 8.0)])
        cand_in = self.root / "cand_inch.step"
        text = src.read_text(encoding="latin-1")
        replaced = text.replace(
            "SI_UNIT(.MILLI.,.METRE.)",
            "CONVERSION_BASED_UNIT('INCH',#999999)",
            1,
        )
        cand_in.write_text(replaced, encoding="latin-1")
        spec = {
            "version": 1,
            "sourceSha256": _sha256(src),
            "units": "mm",
            "frame": "native",
            "changeRequired": True,
            "acceptUnchanged": True,
            "requirements": [
                {"id": "u", "kind": "unsupported", "description": "Check unit header only"},
            ],
        }
        res = verify_steps(src, cand_in, spec, spec_sha256="1" * 64)
        ids = {e["id"]: e for e in res["evidence"]}
        self.assertEqual(ids["frame:units"]["status"], "FAIL")
        self.assertEqual(ids["frame:units"]["details"]["reasonCode"], "UNIT_MISMATCH")
        self.assertEqual(ids["frame:units"]["details"]["observed"]["source"], "mm")
        self.assertEqual(ids["frame:units"]["details"]["observed"]["candidate"], "in")

    def test_unintended_neighbor_change_fails_protected_region(self):
        from step_compare import verify_steps

        src = _make_plate_with_bores(self.root / "src.step", [(-20.0, 0.0, 8.0), (20.0, 0.0, 6.0)])
        cand_leak = _make_plate_with_bores(self.root / "cand_leak.step", [(-20.0, 0.0, 12.0), (20.0, 0.0, 8.0)])
        spec = {
            "version": 1,
            "sourceSha256": _sha256(src),
            "units": "mm",
            "frame": "native",
            "changeRequired": True,
            "requirements": [
                {"id": "target", "kind": "bore", "selector": {"axis": "Z", "coordinateMm": {"X": -20.0}}, "expectedDiameterMm": 12.0},
                {"id": "right-zone", "kind": "protectedRegion", "regionBoxMm": [[5.0, -25.0, -1.0], [41.0, 25.0, 11.0]]},
            ],
        }
        res = verify_steps(src, cand_leak, spec, spec_sha256="c" * 64)
        ids = {e["id"]: e for e in res["evidence"]}
        self.assertEqual(ids["req:target"]["status"], "PASS")
        self.assertEqual(ids["req:right-zone"]["status"], "FAIL")
        self.assertEqual(ids["req:right-zone"]["details"]["reasonCode"], "PROTECTED_REGION_CHANGED")

    def test_ambiguous_target_and_unsupported_requirement_never_pass(self):
        from step_compare import verify_steps

        src = _make_plate_with_bores(self.root / "src.step", [(-20.0, 0.0, 8.0), (20.0, 0.0, 8.0)])
        cand = _make_plate_with_bores(self.root / "cand.step", [(-20.0, 0.0, 10.0), (20.0, 0.0, 10.0)])
        spec = {
            "version": 1,
            "sourceSha256": _sha256(src),
            "units": "mm",
            "frame": "native",
            "changeRequired": True,
            "requirements": [
                {"id": "ambig", "kind": "bore", "selector": {"axis": "Z"}, "expectedDiameterMm": 10.0},
                {"id": "thread", "kind": "unsupported", "description": "Verify M10x1.5 thread pitch"},
            ],
        }
        res = verify_steps(src, cand, spec, spec_sha256="d" * 64)
        self.assertTrue(res["clarificationRequired"])
        ids = {e["id"]: e for e in res["evidence"]}
        self.assertEqual(ids["req:ambig"]["status"], "NOT_RUN")
        self.assertEqual(ids["req:ambig"]["details"]["reasonCode"], "AMBIGUOUS_TARGET")
        self.assertEqual(ids["req:thread"]["status"], "NOT_RUN")
        self.assertEqual(ids["req:thread"]["details"]["reasonCode"], "UNSUPPORTED_REQUIREMENT")


if __name__ == "__main__":
    unittest.main()
