"""Tests for localized bore enlargement proof when whole-solid GProp drifts."""
import math
import unittest

from build123d import Box, Cylinder, Pos
from edit import (
    MaterialMismatch, ProofInconclusive, inspect_features, resize_bore,
    verify_local_bore_enlargement,
)


class BoreEnlargeLocalProofTest(unittest.TestCase):
    def _fixture(self):
        solid = (Box(60, 60, 20) - Pos(0, 0, 0) * Cylinder(8, 30)).solids()[0]
        bore = next(f for f in inspect_features(solid) if f["kind"] == "bore")
        return solid, bore

    def test_valid_enlargement_passes_local_proof(self):
        src, bore = self._fixture()
        cand, region, report = resize_bore(src, bore, 20.0)
        verify_local_bore_enlargement(src, cand, bore, region, 20.0, report, lambda _: None, check_exterior=True)
        self.assertAlmostEqual(report["outsideChangeMm3"], 0.0, places=5)
        self.assertAlmostEqual(report["measuredVolumeDelta"], -math.pi * (100 - 64) * 20, places=3)
        self.assertGreater(report["localBoreProof"]["exteriorBoundary"]["unchangedTrimmedFaces"], 0)

    def test_equal_volume_mutation_outside_edit_box_is_rejected(self):
        src, bore = self._fixture()
        cand, region, report = resize_bore(src, bore, 20.0)
        # Cut a notch and add an equal block far outside the bore edit box.
        tampered = (cand - Pos(25, 25, 0) * Box(4, 4, 4) + Pos(25, -25, 12) * Box(4, 4, 4)).solids()[0]
        self.assertAlmostEqual(tampered.volume, cand.volume, places=4)
        with self.assertRaises((MaterialMismatch, ProofInconclusive)):
            verify_local_bore_enlargement(
                src, tampered, bore, region, 20.0, report, lambda _: None, check_exterior=True
            )


    def test_geometric_exterior_fallback_passes_and_rejects_outside_mutation(self):
        from unittest.mock import patch
        from step_boundary import BoundaryProofError

        src, bore = self._fixture()
        cand, region, report = resize_bore(src, bore, 20.0)
        with patch("edit._verify_boundary_outside_box", side_effect=BoundaryProofError("re-serialized")):
            verify_local_bore_enlargement(
                src, cand, bore, region, 20.0, report, lambda _: None,
                check_exterior=True, reference=cand,
            )
        self.assertEqual(
            report["localBoreProof"]["exteriorBoundary"]["exteriorVerification"],
            "geometric-face-invariants",
        )
        tampered = (cand - Pos(25, 25, 0) * Box(4, 4, 4) + Pos(25, -25, 12) * Box(4, 4, 4)).solids()[0]
        with patch("edit._verify_boundary_outside_box", side_effect=BoundaryProofError("re-serialized")):
            with self.assertRaises(ProofInconclusive):
                verify_local_bore_enlargement(
                    src, tampered, bore, region, 20.0, report, lambda _: None,
                    check_exterior=True, reference=cand,
                )

    def test_two_shell_geometric_exterior_passes_and_rejects_cavity_tamper(self):
        src = (
            Box(60, 60, 20)
            - Cylinder(6, 30)
            - Pos(20, 0, 0) * Box(6, 6, 6)
        ).solids()[0]
        self.assertTrue(src.is_valid)
        self.assertEqual(len(src.solids()), 1)
        self.assertEqual(len(src.shells()), 2)
        bore = next(f for f in inspect_features(src) if f["kind"] == "bore")
        cand, region, report = resize_bore(src, bore, 14.0)
        self.assertEqual(len(cand.shells()), 2)
        verify_local_bore_enlargement(
            src, cand, bore, region, 14.0, report, lambda _: None,
            check_exterior=True, reference=cand,
        )
        self.assertEqual(
            report["localBoreProof"]["exteriorBoundary"]["exteriorVerification"],
            "geometric-face-invariants",
        )
        # Resize internal cavity slightly while keeping 2 shells valid.
        tampered_cavity = (cand - Pos(20, 0, 0) * Box(6.4, 6, 6)).solids()[0]
        self.assertEqual(len(tampered_cavity.shells()), 2)
        with self.assertRaises(ProofInconclusive):
            verify_local_bore_enlargement(
                src, tampered_cavity, bore, region, 14.0, report.copy(), lambda _: None,
                check_exterior=True, reference=cand,
            )
        # Add an extra internal cavity shell (3 shells vs source 2 shells).
        extra_shell = (cand - Pos(-20, 0, 0) * Box(4, 4, 4)).solids()[0]
        self.assertEqual(len(extra_shell.shells()), 3)
        with self.assertRaises(ProofInconclusive):
            verify_local_bore_enlargement(
                src, extra_shell, bore, region, 14.0, report.copy(), lambda _: None,
                check_exterior=True, reference=cand,
            )

    def test_main_module_registers_edit_alias_for_exception_identity(self):
        import subprocess
        import sys
        from pathlib import Path

        real_test = (
            "import sys, tempfile\n"
            "from pathlib import Path\n"
            "sys.path.insert(0, 'bench/cadgenbench')\n"
            "from build123d import Box, export_step\n"
            "import subprocess\n"
            "with tempfile.TemporaryDirectory() as tmp:\n"
            "    src = Path(tmp) / 'in.step'\n"
            "    export_step(Box(10, 10, 10), src)\n"
            "    out = Path(tmp) / 'out'\n"
            "    out.mkdir()\n"
            "    code = (\n"
            "        \"import sys, runpy\\n\"\n"
            "        \"sys.path.insert(0, 'bench/cadgenbench')\\n\"\n"
            "        \"sys.argv = ['bench/cadgenbench/edit.py', %r, 'unsupported edit', %r]\\n\"\n"
            "        \"try:\\n\"\n"
            "        \"    runpy.run_path('bench/cadgenbench/edit.py', run_name='__main__')\\n\"\n"
            "        \"except ValueError:\\n\"\n"
            "        \"    pass\\n\"\n"
            "        \"import material_self_check, edit\\n\"\n"
            "        \"from build123d import Box\\n\"\n"
            "        \"b = Box(2, 2, 2)\\n\"\n"
            "        \"try:\\n\"\n"
            "        \"    material_self_check.require_consistent_pair(b, b, 1.0, 0.0, 8.0, 8.0)\\n\"\n"
            "        \"except edit.ProofInconclusive:\\n\"\n"
            "        \"    print('IDENTITY_OK')\\n\"\n"
            "        \"else:\\n\"\n"
            "        \"    raise AssertionError('Expected edit.ProofInconclusive')\\n\"\n"
            "    ) % (str(src), str(out))\n"
            "    proc = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True, check=True)\n"
            "    assert 'IDENTITY_OK' in proc.stdout, proc.stdout + proc.stderr\n"
        )
        with self.subTest("subprocess __main__ alias"):
            proc = subprocess.run(
                [sys.executable, "-c", real_test],
                cwd=str(Path(__file__).resolve().parents[2]),
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


if __name__ == "__main__":
    unittest.main()
